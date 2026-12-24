"""Fireplace On: learning, starting, stopping, and the outdoor limit."""

from datetime import timedelta
from unittest.mock import patch

import pytest
from pytest_homeassistant_custom_component.common import MockConfigEntry

from homeassistant.core import HomeAssistant
from homeassistant.data_entry_flow import FlowResultType
from homeassistant.exceptions import ServiceValidationError
from homeassistant.util import dt as dt_util

from custom_components.co2_ventilation.const import DOMAIN
from custom_components.co2_ventilation.fireplace import learn_usual

from .test_humidifier import FAN, _advance, _fan
from .test_humidifier import _setup as _hum_setup

TEMP = {"device_class": "temperature", "unit_of_measurement": "°F"}
ROOMS = {"sensor.living": 70.8, "sensor.front": 70.4, "sensor.bedroom": 68.8, "sensor.basement": 65.5}
LIVING = "sensor.living"
OUTS = ("sensor.out1", "sensor.out2")
STATE = "sensor.co2_ventilation_fireplace"
ROOM = "select.co2_ventilation_fireplace_room"
SWITCH = "switch.co2_ventilation_fireplace_on"


def _hourly(fire_hours: int = 5, days: int = 14) -> dict[str, dict[int, float]]:
    """A house whose level drifts 4° a day, with a nightly fire."""
    out: dict[str, dict[int, float]] = {e: {} for e in ROOMS}
    for h in range(days * 24):
        drift = abs(h % 24 - 12) / 3 - 2
        for e, t in ROOMS.items():
            fire = 8 if e == LIVING and h % 24 >= 24 - fire_hours else 0
            out[e][h] = t + drift + fire
    return out


@pytest.mark.parametrize("fire_hours", [0, 5, 10, 14])
def test_learning_ignores_past_fires(fire_hours: int) -> None:
    usual = learn_usual(_hourly(fire_hours), LIVING)
    assert usual[LIVING] - usual["sensor.bedroom"] == pytest.approx(2.0, abs=0.11)
    assert usual["sensor.basement"] - usual["sensor.bedroom"] == pytest.approx(-3.3, abs=0.11)


def test_learning_survives_gaps_and_short_history() -> None:
    hourly = _hourly()
    hourly["sensor.basement"] = {h: t for h, t in hourly["sensor.basement"].items() if h % 3}
    hourly["sensor.new"] = {1: 70.0}
    usual = learn_usual(hourly, LIVING)
    assert usual["sensor.basement"] - usual["sensor.front"] == pytest.approx(-4.9, abs=0.11)
    assert "sensor.new" not in usual


def test_learning_with_two_sensors() -> None:
    h = _hourly()
    usual = learn_usual({k: h[k] for k in (LIVING, "sensor.front")}, LIVING)
    assert usual[LIVING] - usual["sensor.front"] == pytest.approx(0.4, abs=0.11)


def _temp(hass: HomeAssistant, entity: str, value) -> None:
    hass.states.async_set(entity, str(value), TEMP, force_update=True)


def _all(hass: HomeAssistant, fire: float = 0) -> None:
    for e, t in ROOMS.items():
        _temp(hass, e, t + (fire if e == LIVING else 0))


async def _setup(hass: HomeAssistant, outdoor=(30, 40), pick: bool = True) -> MockConfigEntry:
    with patch(
        "custom_components.co2_ventilation.controller.async_hourly_temps", return_value=_hourly()
    ):
        _all(hass)
        for e, t in zip(OUTS, outdoor):
            _temp(hass, e, t)
        await _hum_setup(hass, house="45")
        entry = hass.config_entries.async_entries(DOMAIN)[0]
        hass.config_entries.async_update_entry(
            entry,
            options={
                **entry.data,
                "fireplace": {"temperature_sensors": list(ROOMS), "outdoor_sensors": list(OUTS)},
            },
        )
        await hass.async_block_till_done(wait_background_tasks=True)
    if pick:
        await hass.services.async_call(
            "select", "select_option", {"entity_id": ROOM, "option": "living"}, blocking=True
        )
        await hass.async_block_till_done()
    return entry


def _st(hass: HomeAssistant) -> str:
    return hass.states.get(STATE).state


async def _run(hass: HomeAssistant, freezer, minutes: int, fire: float) -> None:
    for _ in range(minutes):
        _all(hass, fire)
        await _advance(hass, freezer, 1)


async def test_needs_a_room(hass: HomeAssistant, freezer) -> None:
    await _setup(hass, pick=False)
    assert _st(hass) == "pick_room"
    await _run(hass, freezer, 15, 10)
    assert hass.states.get(FAN).state == "off"


async def test_starts_after_it_lasts_and_stops_when_even(hass: HomeAssistant, freezer) -> None:
    await _setup(hass)
    assert _st(hass) == "watching"
    assert hass.states.get(STATE).attributes["above_usual"] == pytest.approx(0, abs=0.2)
    assert hass.states.get(STATE).attributes["outdoor_average"] == 35
    await _run(hass, freezer, 8, 5)
    assert _st(hass) == "waiting"
    left = hass.states.get(STATE).attributes["start_in_min"]
    assert 1 <= left <= 3
    await _run(hass, freezer, 1, 5)
    assert hass.states.get(STATE).attributes["start_in_min"] == left - 1
    assert hass.states.get(FAN).state == "off"
    await _run(hass, freezer, 3, 5)
    assert _st(hass) == "running"
    assert hass.states.get(STATE).attributes["start_in_min"] is None
    assert hass.states.get(FAN).attributes["percentage"] == 75
    assert hass.states.get("sensor.co2_ventilation_fan_turned_on_by").state == "fireplace"
    assert hass.states.get("sensor.co2_ventilation_hvac_activity").attributes["called_by"] == ["fireplace"]
    await _run(hass, freezer, 5, 3)  # between the two limits: keep going
    assert _st(hass) == "running"
    await _run(hass, freezer, 1, 1)
    assert _st(hass) == "watching"
    assert hass.states.get(FAN).state == "off"


async def test_another_room_or_a_cold_room_never_starts_it(hass: HomeAssistant, freezer) -> None:
    await _setup(hass)
    for _ in range(15):
        _all(hass, -8)
        _temp(hass, "sensor.basement", 90)
        await _advance(hass, freezer, 1)
    assert hass.states.get(FAN).state == "off"


async def test_outdoor_average_gates_the_start_only(hass: HomeAssistant, freezer) -> None:
    await _setup(hass, outdoor=(45, 57))  # average 51
    await _run(hass, freezer, 15, 6)
    assert _st(hass) == "too_warm"
    assert hass.states.get(FAN).state == "off"
    _temp(hass, OUTS[1], 53)  # average 49
    await _run(hass, freezer, 12, 6)
    assert _st(hass) == "running"
    _temp(hass, OUTS[1], 70)
    await _run(hass, freezer, 5, 6)
    assert _st(hass) == "running"
    _temp(hass, OUTS[0], "unavailable")
    _temp(hass, OUTS[1], "unavailable")
    await _run(hass, freezer, 2, 0)
    assert _st(hass) == "no_outdoor"
    await _run(hass, freezer, 15, 6)
    assert hass.states.get(FAN).state == "off"


async def test_off_by_hand_stays_off_until_the_room_cools(hass: HomeAssistant, freezer) -> None:
    await _setup(hass)
    await _run(hass, freezer, 12, 6)
    _fan(hass, False)
    await hass.async_block_till_done()
    await _run(hass, freezer, 20, 6)
    assert _st(hass) == "stopped"
    assert hass.states.get(FAN).state == "off"
    await _run(hass, freezer, 1, 0)
    await _run(hass, freezer, 12, 6)
    assert _st(hass) == "running"


async def test_lost_room_sensor(hass: HomeAssistant, freezer) -> None:
    await _setup(hass)
    await _run(hass, freezer, 12, 6)
    _temp(hass, LIVING, "unavailable")
    await hass.async_block_till_done()
    await _advance(hass, freezer, 5)
    assert _st(hass) == "running"
    await _advance(hass, freezer, 6)
    assert _st(hass) == "no_data"
    assert hass.states.get(FAN).state == "off"


async def test_sensor_gone_quiet_is_ignored(hass: HomeAssistant, freezer) -> None:
    await _setup(hass)
    freezer.tick(timedelta(hours=4))
    await _advance(hass, freezer, 1)
    assert _st(hass) == "no_data"


async def test_switch_and_room_change_end_the_run(hass: HomeAssistant, freezer) -> None:
    await _setup(hass)
    await _run(hass, freezer, 12, 6)
    await hass.services.async_call("switch", "turn_off", {"entity_id": SWITCH}, blocking=True)
    await hass.async_block_till_done()
    assert hass.states.get(FAN).state == "off"
    await hass.services.async_call("switch", "turn_on", {"entity_id": SWITCH}, blocking=True)
    await _run(hass, freezer, 12, 6)
    assert _st(hass) == "running"
    await hass.services.async_call(
        "select", "select_option", {"entity_id": ROOM, "option": "front"}, blocking=True
    )
    await hass.async_block_till_done()
    assert hass.states.get(FAN).state == "off"


async def test_limits_cannot_cross(hass: HomeAssistant) -> None:
    await _setup(hass)
    with pytest.raises(ServiceValidationError):
        await hass.services.async_call(
            "number",
            "set_value",
            {"entity_id": "number.co2_ventilation_fireplace_fan_off_below", "value": 4},
            blocking=True,
        )


async def test_half_filled_section_is_refused(hass: HomeAssistant) -> None:
    entry = await _setup(hass)
    flow = await hass.config_entries.options.async_init(entry.entry_id)
    result = await hass.config_entries.options.async_configure(
        flow["flow_id"],
        {
            "co2_sensors": ["sensor.room"],
            "fan_entity": FAN,
            "startup_delay": 120,
            "fireplace": {"temperature_sensors": [LIVING]},
        },
    )
    assert result["type"] is FlowResultType.FORM
    assert result["errors"] == {"base": "fireplace_incomplete"}


async def test_reads_real_history(recorder_mock, hass: HomeAssistant) -> None:
    """Long-term statistics (in °C) and, without them, recorded states."""
    from homeassistant.components.recorder.db_schema import StatisticsMeta  # noqa: F401
    from homeassistant.components.recorder.models import StatisticMeanType
    from homeassistant.components.recorder.statistics import async_import_statistics
    from pytest_homeassistant_custom_component.components.recorder.common import (
        async_wait_recording_done,
    )

    from custom_components.co2_ventilation.temp_history import async_hourly_temps

    now = dt_util.utcnow().replace(minute=0, second=0, microsecond=0)
    async_import_statistics(
        hass,
        {
            "has_sum": False,
            "mean_type": StatisticMeanType.ARITHMETIC,
            "name": None,
            "source": "recorder",
            "statistic_id": LIVING,
            "unit_class": "temperature",
            "unit_of_measurement": "°C",
        },
        [{"start": now - timedelta(hours=h), "mean": 20.0} for h in range(1, 49)],
    )
    _temp(hass, "sensor.front", 70)
    await async_wait_recording_done(hass)
    temps = await async_hourly_temps(hass, [LIVING, "sensor.front"])
    assert len(temps[LIVING]) == 48
    assert set(temps[LIVING].values()) == {68.0}
    assert "sensor.front" in temps
