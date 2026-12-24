"""Hourly temperatures from Home Assistant's own history."""

from __future__ import annotations

from datetime import datetime, timedelta

from homeassistant.const import UnitOfTemperature
from homeassistant.core import HomeAssistant
from homeassistant.util import dt as dt_util

from .fireplace import LEARN_DAYS, MIN_HOURS
from .humidifier import to_fahrenheit

HOUR = 3600


async def async_hourly_temps(
    hass: HomeAssistant, entity_ids: list[str]
) -> dict[str, dict[int, float]]:
    """Average °F per hour for each sensor over the last LEARN_DAYS."""
    if not entity_ids or "recorder" not in hass.config.components:
        return {}
    from homeassistant.components.recorder import get_instance

    units = {}
    for entity_id in entity_ids:
        state = hass.states.get(entity_id)
        units[entity_id] = state.attributes.get("unit_of_measurement") if state else None
    return await get_instance(hass).async_add_executor_job(_read, hass, units)


def _read(hass: HomeAssistant, units: dict[str, str | None]) -> dict[str, dict[int, float]]:
    from homeassistant.components.recorder.statistics import statistics_during_period

    end = dt_util.utcnow()
    start = end - timedelta(days=LEARN_DAYS)
    rows = statistics_during_period(
        hass,
        start,
        end,
        set(units),
        "hour",
        {"temperature": UnitOfTemperature.FAHRENHEIT},
        {"mean"},
    )
    out: dict[str, dict[int, float]] = {}
    for entity_id, unit in units.items():
        temps = {
            int(r["start"] // HOUR): r["mean"]
            for r in rows.get(entity_id, [])
            if r.get("mean") is not None
        }
        if len(temps) < MIN_HOURS:
            # No long-term statistics for this one: use the recorded readings.
            temps = _from_states(hass, entity_id, unit, start, end) or temps
        out[entity_id] = temps
    return out


def _from_states(
    hass: HomeAssistant, entity_id: str, unit: str | None, start: datetime, end: datetime
) -> dict[int, float]:
    """The reading in effect at each half hour past the hour."""
    from homeassistant.components.recorder.history import state_changes_during_period

    states = state_changes_during_period(
        hass, start, end, entity_id, no_attributes=True
    ).get(entity_id.lower(), [])
    temps: dict[int, float] = {}
    for i, state in enumerate(states):
        try:
            value = to_fahrenheit(float(state.state), unit)
        except ValueError:
            continue
        since = state.last_updated.timestamp()
        until = states[i + 1].last_updated.timestamp() if i + 1 < len(states) else end.timestamp()
        hour = int(since // HOUR)
        while hour * HOUR + HOUR / 2 < until:
            if hour * HOUR + HOUR / 2 >= since:
                temps[hour] = value
            hour += 1
    return temps
