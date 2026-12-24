"""Restarts and dropped connections: the fan must not be left running."""

from pytest_homeassistant_custom_component.common import async_mock_service

from homeassistant.const import EVENT_HOMEASSISTANT_STARTED
from homeassistant.core import CoreState, HomeAssistant

from .test_controller import AUTO, FAN, STATUS, _advance, _co2, _setup


async def _boot(hass: HomeAssistant, fan: str) -> None:
    hass.set_state(CoreState.not_running)
    await _setup(hass)
    await _fan(hass, fan)
    hass.set_state(CoreState.running)
    hass.bus.async_fire(EVENT_HOMEASSISTANT_STARTED)
    await hass.async_block_till_done()


async def _fan(hass: HomeAssistant, state: str) -> None:
    hass.states.async_set(FAN, state)
    await hass.async_block_till_done()


async def test_fan_that_connects_late_is_turned_off(hass: HomeAssistant, freezer) -> None:
    await _boot(hass, "unavailable")
    await _advance(hass, freezer, 121)
    await _fan(hass, "on")
    assert hass.states.get(FAN).state == "off"


async def test_fan_that_connects_late_and_off_is_then_free(hass: HomeAssistant, freezer) -> None:
    await _boot(hass, "unavailable")
    await _advance(hass, freezer, 121)
    await _fan(hass, "off")
    await _fan(hass, "on")  # by hand
    await _advance(hass, freezer, 3600)
    assert hass.states.get(FAN).state == "on"
    assert hass.states.get(STATUS).state == "manual"


async def test_late_fan_runs_for_high_co2_then_stops(hass: HomeAssistant, freezer) -> None:
    await _boot(hass, "unavailable")
    _co2(hass, "sensor.bedroom", 1000)
    await _advance(hass, freezer, 121)
    await _fan(hass, "on")
    assert hass.states.get(STATUS).state == "ventilating"
    await _advance(hass, freezer, 3600)
    _co2(hass, "sensor.bedroom", 500)
    await hass.async_block_till_done()
    assert hass.states.get(FAN).state == "off"


async def test_restart_turns_fan_off_with_auto_off(hass: HomeAssistant, freezer) -> None:
    await _boot(hass, "on")
    await hass.services.async_call("switch", "turn_off", {"entity_id": AUTO}, blocking=True)
    await _advance(hass, freezer, 121)
    assert hass.states.get(FAN).state == "off"


async def test_dropout_during_a_run_keeps_the_run(hass: HomeAssistant, freezer) -> None:
    await _setup(hass)
    _co2(hass, "sensor.bedroom", 1000)
    await hass.async_block_till_done()
    await _fan(hass, "unavailable")
    await _advance(hass, freezer, 60)
    await _fan(hass, "on")
    assert hass.states.get(STATUS).state == "ventilating"
    await _advance(hass, freezer, 3600)
    _co2(hass, "sensor.bedroom", 500)
    await hass.async_block_till_done()
    assert hass.states.get(FAN).state == "off"


async def test_dropout_keeps_a_by_hand_run(hass: HomeAssistant, freezer) -> None:
    await _setup(hass)
    await _fan(hass, "on")
    await _fan(hass, "unavailable")
    await _fan(hass, "on")
    await _advance(hass, freezer, 3600)
    assert hass.states.get(STATUS).state == "manual"


async def test_lost_off_command_is_sent_again(hass: HomeAssistant, freezer) -> None:
    await _boot(hass, "on")
    calls = async_mock_service(hass, "homeassistant", "turn_off")
    await _advance(hass, freezer, 121)
    assert len(calls) == 1
    await _advance(hass, freezer, 31)
    assert len(calls) == 2
    await _fan(hass, "off")
    await _advance(hass, freezer, 31)
    assert len(calls) == 2
