"""Ventilation speed and remote fan pickers."""

from __future__ import annotations

from typing import Any

from homeassistant.components.select import SelectEntity
from homeassistant.core import HomeAssistant
try:
    from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback
except ImportError:  # Home Assistant before 2025.2
    from homeassistant.helpers.entity_platform import (
        AddEntitiesCallback as AddConfigEntryEntitiesCallback,
    )
from homeassistant.helpers.restore_state import RestoreEntity

from . import Co2VentilationConfigEntry
from .const import CONF_FIRE_TEMPS, REMOTE_OFF, REMOTE_OPTIONS, SPEEDS
from .entity import Co2VentilationEntity


async def async_setup_entry(
    hass: HomeAssistant,
    entry: Co2VentilationConfigEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
) -> None:
    controller = entry.runtime_data
    entities: list[SelectEntity] = [
        VentilationSpeedSelect(controller, "speed"),
        RemoteFanSelect(controller, "remote_fan"),
    ]
    if controller.fireplace_configured:
        entities += [
            FireplaceRoomSelect(controller, "fireplace_room"),
            FireplaceSpeedSelect(controller, "fireplace_speed"),
        ]
    async_add_entities(entities)


class VentilationSpeedSelect(Co2VentilationEntity, SelectEntity, RestoreEntity):
    """Which fan speed the CO2 routine uses. Defaults to low.

    Only takes effect when the fan is a multi-speed fan entity; a plain
    switch or input boolean just turns on.
    """

    _attr_options = SPEEDS

    async def async_added_to_hass(self) -> None:
        await super().async_added_to_hass()
        last = await self.async_get_last_state()
        if last is not None and last.state in SPEEDS:
            self.controller.speed = last.state

    @property
    def current_option(self) -> str:
        return self.controller.speed

    @property
    def icon(self) -> str:
        return {
            "low": "mdi:fan-speed-1",
            "medium_low": "mdi:fan-speed-2",
            "medium": "mdi:fan-speed-3",
            "medium_high": "mdi:fan-plus",
        }.get(self.controller.speed, "mdi:fan")

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        return {
            "speed_supported": self.controller.speed_supported,
            "percentage": self.controller.speed_percentage(),
        }

    async def async_select_option(self, option: str) -> None:
        self.controller.set_speed(option)


class RemoteFanSelect(Co2VentilationEntity, SelectEntity):
    """Runs the ventilation fan from a remote/button automation.

    Off, or a speed: the fan runs at that speed (higher if CO2 or the shower
    need more). Back to Off turns the fan off unless CO2 or the shower still
    need it. Turning the fan off any other way sets this back to Off. Always
    Off after a restart, like the fan.
    """

    _attr_options = REMOTE_OPTIONS

    @property
    def current_option(self) -> str:
        return self.controller.remote_speed if self.controller.remote_on else REMOTE_OFF

    @property
    def icon(self) -> str:
        return {
            "low": "mdi:fan-speed-1",
            "medium_low": "mdi:fan-speed-2",
            "medium": "mdi:fan-speed-3",
            "medium_high": "mdi:fan-plus",
        }.get(self.current_option, "mdi:fan-off")

    async def async_select_option(self, option: str) -> None:
        if option == REMOTE_OFF:
            self.controller.set_remote(on=False)
        else:
            self.controller.set_remote(on=True, speed=option)


class FireplaceRoomSelect(Co2VentilationEntity, SelectEntity, RestoreEntity):
    """The temperature sensor in the room with the fireplace."""

    _attr_icon = "mdi:home-thermometer"

    async def async_added_to_hass(self) -> None:
        await super().async_added_to_hass()
        last = await self.async_get_last_state()
        room = last.attributes.get("entity_id_picked") if last else None
        if room in self._sensors:
            self.controller.fire.room = room

    @property
    def _sensors(self) -> list[str]:
        return self.controller.fireplace_config[CONF_FIRE_TEMPS]

    def _names(self) -> dict[str, str]:
        """Entity id to its name, with the id added where two names match."""
        names = {}
        for entity_id in self._sensors:
            state = self.hass.states.get(entity_id)
            names[entity_id] = state.name if state else entity_id
        used = list(names.values())
        return {e: n if used.count(n) == 1 else f"{n} ({e})" for e, n in names.items()}

    @property
    def options(self) -> list[str]:
        return list(self._names().values())

    @property
    def current_option(self) -> str | None:
        return self._names().get(self.controller.fire.room)

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        return {"entity_id_picked": self.controller.fire.room}

    async def async_select_option(self, option: str) -> None:
        for entity_id, name in self._names().items():
            if name == option:
                self.controller.set_fire_room(entity_id)


class FireplaceSpeedSelect(Co2VentilationEntity, SelectEntity, RestoreEntity):
    """The fan speed for the fireplace."""

    _attr_options = SPEEDS
    _attr_icon = "mdi:fan-speed-3"

    async def async_added_to_hass(self) -> None:
        await super().async_added_to_hass()
        last = await self.async_get_last_state()
        if last is not None and last.state in SPEEDS:
            self.controller.fire_speed = last.state

    @property
    def current_option(self) -> str:
        return self.controller.fire_speed

    async def async_select_option(self, option: str) -> None:
        self.controller.set_fire_speed(option)
