"""House humidifier: target curve, when it runs, and holding the fan on."""

from datetime import timedelta

from pytest_homeassistant_custom_component.common import (
    MockConfigEntry,
    async_fire_time_changed,
)

from homeassistant.core import HomeAssistant, ServiceCall
from homeassistant.setup import async_setup_component
from homeassistant.util import dt as dt_util

from custom_components.co2_ventilation.const import DOMAIN
from custom_components.co2_ventilation.humidifier import HumidifierSettings, target_for

FAN = "fan.ventilation"
HUM = "input_boolean.humidifier"
OUT = "sensor.outdoor"
HOUSE = "sensor.house_humidity"
STATE = "sensor.co2_ventilation_humidifier"
TARGET = "sensor.co2_ventilation_humidity_target"
G, Y, O, W2 = (f"binary_sensor.call_{k}" for k in ("g", "y", "o", "w2"))
CO2 = {"device_class": "carbon_dioxide", "unit_of_measurement": "ppm"}
STEP = 25


def test_target_curve() -> None:
    s = HumidifierSettings()
    assert target_for(45, s) == 40
    assert target_for(30, s) == 40
    assert target_for(20, s) == 35
    assert target_for(0, s) == 25
    assert target_for(-10, s) == 20
    assert target_for(-30, s) == 20  # never below the lowest target
    s.offset = -5
    assert target_for(20, s) == 30
    assert target_for(None, s) is None


def _fan(hass: HomeAssistant, on: bool, pct: int = 0) -> None:
    hass.states.async_set(
        FAN, "on" if on else "off", {"percentage_step": STEP, "percentage": pct if on else 0}
    )


async def _setup(hass: HomeAssistant, outdoor: str = "20", unit: str = "°F", house: str = "30") -> None:
    async def turn_on(call: ServiceCall) -> None:
        _fan(hass, True, call.data.get("percentage", 100))

    async def set_pct(call: ServiceCall) -> None:
        _fan(hass, True, call.data["percentage"])

    hass.services.async_register("fan", "turn_on", turn_on)
    async def turn_off(call: ServiceCall) -> None:
        _fan(hass, False)

    hass.services.async_register("fan", "set_percentage", set_pct)
    hass.services.async_register("fan", "turn_off", turn_off)
    await async_setup_component(hass, "homeassistant", {})
    await async_setup_component(hass, "input_boolean", {"input_boolean": {"humidifier": {}}})
    _fan(hass, False)
    for e in (G, Y, O, W2):
        hass.states.async_set(e, "off")
    hass.states.async_set(OUT, outdoor, {"device_class": "temperature", "unit_of_measurement": unit})
    hass.states.async_set(HOUSE, house, {"device_class": "humidity", "unit_of_measurement": "%"})
    hass.states.async_set("sensor.room", "600", CO2)
    entry = MockConfigEntry(
        domain=DOMAIN,
        title="CO2 Ventilation",
        data={
            "co2_sensors": ["sensor.room"],
            "fan_entity": FAN,
            "startup_delay": 120,
            "thermostat": {"humidity_sensor": HOUSE, "call_g": G, "call_y": Y, "call_ob": O, "call_w2": W2},
            "humidifier": {"humidifier_entity": HUM, "outdoor_temperature": OUT},
        },
        unique_id=FAN,
    )
    entry.add_to_hass(hass)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()


async def _set(hass: HomeAssistant, **calls: bool) -> None:
    for k, v in calls.items():
        hass.states.async_set({"g": G, "y": Y, "o": O, "w2": W2}[k], "on" if v else "off")
    await hass.async_block_till_done()


async def _house(hass: HomeAssistant, value: float) -> None:
    hass.states.async_set(HOUSE, str(value), {"device_class": "humidity", "unit_of_measurement": "%"})
    await hass.async_block_till_done()


async def _advance(hass: HomeAssistant, freezer, minutes: float) -> None:
    freezer.tick(timedelta(minutes=minutes))
    async_fire_time_changed(hass, dt_util.utcnow())
    await hass.async_block_till_done()


def _state(hass: HomeAssistant) -> str:
    return hass.states.get(STATE).state


def _on(hass: HomeAssistant, entity: str) -> bool:
    return hass.states.get(entity).state == "on"


async def test_waits_for_the_blower_then_runs_with_the_heat_pump(hass: HomeAssistant) -> None:
    await _setup(hass)  # 20 °F out -> target 35 %, house 30 %
    assert hass.states.get(TARGET).state == "35.0"
    assert _state(hass) == "waiting"
    assert not _on(hass, HUM) and not _on(hass, FAN)
    await _set(hass, g=True, y=True)
    assert _state(hass) == "humidifying"
    assert _on(hass, HUM)
    assert not _on(hass, FAN)  # the thermostat already runs the blower at medium


async def test_holds_the_fan_at_medium_until_target(hass: HomeAssistant) -> None:
    await _setup(hass)
    await _set(hass, g=True, y=True)
    await _set(hass, g=False, y=False)  # heat pump cycle ends
    assert _state(hass) == "holding"
    assert _on(hass, HUM)
    assert _on(hass, FAN)
    assert hass.states.get(FAN).attributes["percentage"] == 75  # medium
    assert hass.states.get("sensor.co2_ventilation_fan_turned_on_by").state == "humidifier"
    await _house(hass, 34)  # still below 35: keep going
    assert _on(hass, HUM)
    await _house(hass, 35)  # reached the target
    assert _state(hass) == "satisfied"
    assert not _on(hass, HUM)
    assert not _on(hass, FAN)


async def test_extra_fan_run_has_a_limit(hass: HomeAssistant, freezer) -> None:
    await _setup(hass)
    await _set(hass, g=True, y=True)
    await _set(hass, g=False, y=False)
    await _advance(hass, freezer, 59)
    assert _state(hass) == "holding"
    await _advance(hass, freezer, 2)
    assert _state(hass) == "spent"
    assert not _on(hass, HUM)
    assert not _on(hass, FAN)
    await _set(hass, y=True)  # the heat pump runs again: it may start again
    assert _state(hass) == "humidifying"


async def test_hysteresis(hass: HomeAssistant) -> None:
    await _setup(hass, house="34")  # within 2 % of 35: don't start
    await _set(hass, y=True)
    assert _state(hass) == "satisfied"
    await _house(hass, 33)
    assert _state(hass) == "humidifying"
    await _house(hass, 34.5)
    assert _state(hass) == "humidifying"


async def test_never_above_off_temperature(hass: HomeAssistant) -> None:
    await _setup(hass, outdoor="16", unit="°C")  # 60.8 °F
    await _set(hass, y=True)
    assert _state(hass) == "too_warm"
    assert not _on(hass, HUM)


async def test_defrost_keeps_it_running_cooling_stops_it(hass: HomeAssistant, freezer) -> None:
    await _setup(hass)
    await _set(hass, g=True, y=True)
    await _set(hass, o=True)  # O a moment before W2 at the start of a defrost
    await _set(hass, w2=True)
    assert _state(hass) == "humidifying"
    await _advance(hass, freezer, 10)
    assert _on(hass, HUM)
    # Y + O without W2 that lasts: air conditioning.
    await _set(hass, w2=False)
    await _advance(hass, freezer, 6)
    assert _state(hass) == "cooling"
    assert not _on(hass, HUM)


async def test_cooling_never_starts_it(hass: HomeAssistant) -> None:
    await _setup(hass)
    await _set(hass, g=True, y=True, o=True)  # AC: the Nest calls G too
    assert not _on(hass, HUM)
    assert not _on(hass, FAN)


async def test_bumps_co2_ventilation_to_medium(hass: HomeAssistant) -> None:
    await _setup(hass)
    hass.states.async_set("sensor.room", "1000", CO2)  # CO2 starts the fan at low
    await hass.async_block_till_done()
    assert _on(hass, HUM)
    assert hass.states.get(FAN).attributes["percentage"] == 75
    await _house(hass, 36)
    assert not _on(hass, HUM)
    assert hass.states.get(FAN).attributes["percentage"] == 25  # back to the CO2 speed


async def test_turning_the_fan_off_ends_the_hold(hass: HomeAssistant) -> None:
    await _setup(hass)
    await _set(hass, y=True)
    await _set(hass, y=False)
    assert _on(hass, FAN)
    _fan(hass, False)
    await hass.async_block_till_done()
    assert _state(hass) == "spent"
    assert not _on(hass, FAN)
    assert not _on(hass, HUM)


async def test_control_switch_off(hass: HomeAssistant) -> None:
    await _setup(hass)
    await _set(hass, y=True)
    assert _on(hass, HUM)
    await hass.services.async_call(
        "switch", "turn_off", {"entity_id": "switch.co2_ventilation_humidifier_control"}, blocking=True
    )
    await hass.async_block_till_done()
    assert _state(hass) == "disabled"
    assert not _on(hass, HUM)


async def test_fan_on_by_hand_is_raised_then_put_back(hass: HomeAssistant, freezer) -> None:
    await _setup(hass)
    _fan(hass, True, 25)
    await hass.async_block_till_done()
    assert _on(hass, HUM)
    assert hass.states.get(FAN).attributes["percentage"] == 75
    assert hass.states.get("sensor.co2_ventilation_fan_turned_on_by").state == "manual"
    await _advance(hass, freezer, 5)
    await _house(hass, 36)
    assert not _on(hass, HUM)
    assert _on(hass, FAN)
    assert hass.states.get(FAN).attributes["percentage"] == 25


async def test_faster_fan_by_hand_is_left_alone(hass: HomeAssistant) -> None:
    await _setup(hass)
    _fan(hass, True, 100)
    await hass.async_block_till_done()
    await _house(hass, 36)
    assert hass.states.get(FAN).attributes["percentage"] == 100
