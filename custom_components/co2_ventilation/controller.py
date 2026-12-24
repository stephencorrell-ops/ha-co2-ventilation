"""Ventilation logic: runs a fan from the highest CO2 reading."""

from __future__ import annotations

from collections.abc import Callable
from datetime import datetime, timedelta
import logging
from math import isfinite
from typing import Any

from homeassistant.config_entries import ConfigEntry
from homeassistant.const import STATE_ON, STATE_UNAVAILABLE, STATE_UNKNOWN
from homeassistant.core import (
    CALLBACK_TYPE,
    CoreState,
    Event,
    EventStateChangedData,
    HomeAssistant,
    callback,
)
from homeassistant.helpers.event import (
    async_call_later,
    async_track_state_change_event,
    async_track_time_interval,
)
from homeassistant.helpers.start import async_at_started
from homeassistant.util import dt as dt_util
from homeassistant.util.percentage import ranged_value_to_percentage

from .const import (
    ACTIVITY_AUX_HEAT,
    ACTIVITY_COOLING,
    ACTIVITY_DEFROST,
    ACTIVITY_FAN_MANUAL,
    ACTIVITY_FAN_ONLY,
    ACTIVITY_FAN_REMOTE,
    ACTIVITY_HEAT_PUMP,
    ACTIVITY_HEAT_PUMP_AUX,
    ACTIVITY_IDLE,
    ACTIVITY_VENTILATING,
    AUX_HEAT_LEVEL,
    CALLER_CO2,
    CALLER_HUMIDITY,
    CALLER_MANUAL,
    CALLER_FIREPLACE,
    CALLER_REMOTE,
    CALLER_THERMOSTAT,
    CONF_CALL_G,
    CONF_G_LABEL,
    CONF_CALL_OB,
    CONF_CALL_W2,
    CONF_CALL_Y,
    CONF_BATH_HUMIDITY,
    CONF_CLIMATE,
    CONF_EXHAUST_FAN,
    CONF_FIRE_OUTDOOR,
    CONF_FIRE_TEMPS,
    CONF_FIREPLACE,
    CONF_HOUSE_HUMIDITY,
    CONF_HUMIDITY,
    CONF_HUMIDIFIER,
    CONF_HUMIDIFIER_ENTITY,
    CONF_OUTDOOR_TEMP,
    CONF_SHOWER,
    CONF_CO2_SENSORS,
    CONF_FAN_ENTITY,
    CONF_STARTUP_DELAY,
    CONF_THERMOSTAT,
    DEFAULT_MIN_RUN,
    DEFAULT_OFF_SETPOINT,
    DEFAULT_ON_SETPOINT,
    DEFAULT_SPEED,
    DEFAULT_STARTUP_DELAY,
    FAN_CALLER_CO2,
    FAN_CALLER_HUMIDIFIER,
    FAN_CALLER_OFF,
    FAN_CALLER_SHOWER,
    SPEED_BY_LEVEL,
    SPEED_LEVEL,
    SPEED_MEDIUM,
    THERMOSTAT_CALL_LEVEL,
    STATUS_DISABLED,
    STATUS_HOLDING,
    STATUS_IDLE,
    STATUS_MANUAL,
    STATUS_NO_DATA,
    STATUS_STARTING,
    STATUS_VENTILATING,
    HUMIDIFIER_KEYS,
    SHOWER_KEYS,
    THERMOSTAT_KEYS,
)
from .fireplace import Fireplace, learn_usual
from .humidifier import (
    FAN_LEVEL as HUMIDIFIER_FAN_LEVEL,
    HUM_COOLING,
    HUM_DISABLED,
    HUM_HOLDING,
    HUM_HUMIDIFYING,
    HUM_NO_DATA,
    HUM_OFF,
    HUM_RUNNING,
    HUM_SATISFIED,
    HUM_SPENT,
    HUM_TOO_WARM,
    HUM_WAITING,
    ON_MARGIN,
    HumidifierSettings,
    target_for,
    to_fahrenheit,
)
from .humidity import MODE_HIGH, MODE_LOW, ShowerHumidity
from .temp_history import async_hourly_temps
from .runtime import FanRuntimeTracker

# How often to re-check the shower timers (minimum high time, maximum run).
SHOWER_TICK = timedelta(seconds=30)
# Cooling has to run this long without the heat strips before it counts, so
# a defrost cycle (which also energizes Y and O) never looks like cooling.
COOLING_MIN = timedelta(minutes=10)
# Y + O without W2 has to last this long before it stops the humidifier:
# a defrost cycle can energize O a moment before W2.
HUMIDIFIER_COOLING_MIN = timedelta(minutes=5)
HUMIDIFIER_TICK = timedelta(seconds=30)
# If the fan is still on this long after we turned it off, ask again.
OFF_RETRY_SECONDS = 30
FIRE_TICK = timedelta(seconds=30)
FIRE_RELEARN = timedelta(hours=12)
# A temperature sensor that hasn't reported for this long doesn't count.
TEMP_STALE = timedelta(hours=3)
OFF_RETRIES = 5

_LOGGER = logging.getLogger(__name__)


class Co2VentilationController:
    """Runs the fan for CO2 and, optionally, for shower humidity.

    CO2: on above the on setpoint, off below the off setpoint (after the
    minimum run). Shower: on high when the bathroom is well above the house,
    low as it dries out, off when it's back near the house.

    When both want the fan it runs at the higher speed, and it only turns off
    when neither does. The fan is only turned off automatically if this
    controller turned it on, so a fan switched on by hand stays on.
    """

    def __init__(self, hass: HomeAssistant, entry: ConfigEntry) -> None:
        self.hass = hass
        self.entry = entry

        self.on_setpoint: float = DEFAULT_ON_SETPOINT
        self.off_setpoint: float = DEFAULT_OFF_SETPOINT
        self.min_run_minutes: float = DEFAULT_MIN_RUN
        self.auto_enabled: bool = True
        self.speed: str = DEFAULT_SPEED

        self.ready = False
        self.max_co2: float | None = None
        self.max_source: str | None = None
        # The CO2 sensor that started the current CO2 run (the room that
        # crossed the on setpoint). Kept for the whole run, even if another
        # room becomes the highest; cleared when CO2 lets go of the fan.
        self.co2_trigger: str | None = None
        self.status: str = STATUS_STARTING

        self._we_turned_on = False
        # Why this controller is running the fan.
        self._co2_on = False
        self._hum_driving = False
        # Someone turned the fan off by hand during a shower: don't turn it
        # back on for this shower.
        self._hum_suppressed = False
        self._target_level: int | None = None
        # The Remote fan switch and speed, for remote/button automations.
        self.remote_on = False
        self.remote_speed: str = DEFAULT_SPEED
        self._exhaust_requested = False
        self.shower = ShowerHumidity()
        # When the air conditioning last ran (gates the bathroom exhaust fan).
        self.last_cooling: datetime | None = None
        self._cooling_since: datetime | None = None
        self._on_since: datetime | None = None
        # House humidifier.
        self.humidifier_enabled = True
        self.humidifier_settings = HumidifierSettings()
        self.humidifier_state: str = HUM_OFF
        self.humidifier_target: float | None = None
        self.outdoor_temp: float | None = None
        self._humidifying = False
        # Holding the vent fan on (at medium) for the humidifier.
        self._humid_fan = False
        self._hold_since: datetime | None = None
        self._hold_spent = False
        self._hum_cooling_since: datetime | None = None
        self._hum_requested: bool | None = None
        # Fireplace On.
        self.fire = Fireplace()
        self.fire_speed: str = SPEED_MEDIUM
        self.fire_outdoor: float | None = None
        self.fire_learned_at: datetime | None = None
        self._fire_hourly: dict[str, dict[int, float]] = {}
        self._fan_off_sent: datetime | None = None
        self._fan_on_sent: datetime | None = None
        # Last on/off the fan really reported (None = not heard from yet).
        # Kept while it's unavailable, so a dropped connection doesn't look
        # like someone turning the fan off.
        self._fan_was_on: bool | None = None
        # The speed a fan turned on by hand had before the humidifier raised it.
        self._hand_level: int | None = None
        self._off_retry: CALLBACK_TYPE | None = None
        self._pending_off: CALLBACK_TYPE | None = None
        self._startup_timer: CALLBACK_TYPE | None = None
        self._unsubs: list[CALLBACK_TYPE] = []
        self._listeners: list[Callable[[], None]] = []
        self.runtime = FanRuntimeTracker(hass, self._runtime_watched)

    # ----- configuration -------------------------------------------------

    def _conf(self, key: str, default: Any = None) -> Any:
        return self.entry.options.get(key, self.entry.data.get(key, default))

    @property
    def sensors(self) -> list[str]:
        return list(self._conf(CONF_CO2_SENSORS, []))

    @property
    def fan_entity(self) -> str:
        return self._conf(CONF_FAN_ENTITY)

    @property
    def startup_delay(self) -> float:
        return float(self._conf(CONF_STARTUP_DELAY, DEFAULT_STARTUP_DELAY))

    @property
    def thermostat(self) -> dict[str, str | None]:
        """Optional thermostat entities (Nest climate, sensors, 24 V call inputs)."""
        section = self._conf(CONF_THERMOSTAT) or {}
        return {key: section.get(key) or None for key in THERMOSTAT_KEYS}

    @property
    def g_label(self) -> str | None:
        """Custom name for a G-only call, or None for the default "Fan only"."""
        label = ((self._conf(CONF_THERMOSTAT) or {}).get(CONF_G_LABEL) or "").strip()
        return label or None

    @property
    def shower_config(self) -> dict[str, Any]:
        """Optional shower humidity entities. House humidity is a list (one
        or more sensors, averaged); older setups stored a single entity."""
        section = self._conf(CONF_SHOWER) or {}
        config: dict[str, Any] = {key: section.get(key) or None for key in SHOWER_KEYS}
        house = config[CONF_HOUSE_HUMIDITY]
        if isinstance(house, str):
            house = [house]
        config[CONF_HOUSE_HUMIDITY] = [e for e in (house or []) if e] or None
        return config

    @property
    def shower_configured(self) -> bool:
        return bool(self.shower_config[CONF_BATH_HUMIDITY])

    def house_humidity_sources(self) -> list[str]:
        """The house reference: the chosen sensors (averaged), else the
        thermostat's humidity."""
        chosen = self.shower_config[CONF_HOUSE_HUMIDITY]
        if chosen:
            return list(chosen)
        fallback = self.thermostat[CONF_HUMIDITY] or self.thermostat[CONF_CLIMATE]
        return [fallback] if fallback else []

    def house_humidity(self) -> float | None:
        """Average of the house sensors that have a reading right now."""
        readings = [
            v for v in (self._humidity_of(e) for e in self.house_humidity_sources()) if v is not None
        ]
        if not readings:
            return None
        return round(sum(readings) / len(readings), 1)

    def _humidity_of(self, entity_id: str | None) -> float | None:
        if not entity_id:
            return None
        state = self.hass.states.get(entity_id)
        if state is None or state.state in (STATE_UNKNOWN, STATE_UNAVAILABLE):
            return None
        raw = (
            state.attributes.get("current_humidity")
            if entity_id.startswith("climate.")
            else state.state
        )
        try:
            return float(raw)
        except (TypeError, ValueError):
            return None

    def humidity_diff(self) -> float | None:
        """Bathroom minus house, in humidity points."""
        bath = self._humidity_of(self.shower_config[CONF_BATH_HUMIDITY])
        house = self.house_humidity()
        if bath is None or house is None:
            return None
        return round(bath - house, 1)

    @property
    def humidifier_config(self) -> dict[str, str | None]:
        section = self._conf(CONF_HUMIDIFIER) or {}
        return {key: section.get(key) or None for key in HUMIDIFIER_KEYS}

    @property
    def humidifier_configured(self) -> bool:
        c = self.humidifier_config
        return bool(c[CONF_HUMIDIFIER_ENTITY] and c[CONF_OUTDOOR_TEMP])

    def _outdoor_f(self) -> float | None:
        state = self.hass.states.get(self.humidifier_config[CONF_OUTDOOR_TEMP] or "")
        if state is None or state.state in (STATE_UNKNOWN, STATE_UNAVAILABLE):
            return None
        try:
            value = float(state.state)
        except ValueError:
            return None
        return round(to_fahrenheit(value, state.attributes.get("unit_of_measurement")), 1)

    # ----- Fireplace On ---------------------------------------------------

    @property
    def fireplace_config(self) -> dict[str, list[str]]:
        section = self._conf(CONF_FIREPLACE) or {}
        return {key: list(section.get(key) or []) for key in (CONF_FIRE_TEMPS, CONF_FIRE_OUTDOOR)}

    @property
    def fireplace_configured(self) -> bool:
        c = self.fireplace_config
        return len(c[CONF_FIRE_TEMPS]) >= 2 and bool(c[CONF_FIRE_OUTDOOR])

    def fire_temp(self, entity_id: str) -> float | None:
        """A temperature sensor's reading in °F, or None if it's gone quiet."""
        state = self.hass.states.get(entity_id)
        if state is None or dt_util.utcnow() - state.last_reported > TEMP_STALE:
            return None
        try:
            value = float(state.state)
        except ValueError:
            return None
        if not isfinite(value):
            return None
        return round(to_fahrenheit(value, state.attributes.get("unit_of_measurement")), 1)

    @callback
    def _update_fireplace(self) -> None:
        if not self.fireplace_configured:
            return
        c = self.fireplace_config
        outdoor = [t for t in map(self.fire_temp, c[CONF_FIRE_OUTDOOR]) if t is not None]
        self.fire_outdoor = round(sum(outdoor) / len(outdoor), 1) if outdoor else None
        self.fire.update(
            dt_util.utcnow(), {e: self.fire_temp(e) for e in c[CONF_FIRE_TEMPS]}, self.fire_outdoor
        )

    async def _async_learn_fireplace(self, _now: datetime | None = None) -> None:
        """Work out each sensor's usual difference from the recorded history."""
        try:
            hourly = await async_hourly_temps(self.hass, self.fireplace_config[CONF_FIRE_TEMPS])
        except Exception:  # noqa: BLE001 - keep what we had and try again later
            _LOGGER.exception("Could not read temperature history for Fireplace On")
            return
        if any(hourly.values()):
            self._fire_hourly = hourly
            self.fire_learned_at = dt_util.utcnow()
        self._relearn()

    @callback
    def _relearn(self) -> None:
        usual = learn_usual(self._fire_hourly, self.fire.room)
        if usual:
            self.fire.usual = usual
        self.evaluate()

    @callback
    def _start_learning(self, _hass: HomeAssistant | None = None) -> None:
        self.entry.async_create_background_task(
            self.hass, self._async_learn_fireplace(), "co2_ventilation fireplace history"
        )

    @callback
    def _fire_tick(self, _now: datetime) -> None:
        self.evaluate()

    @callback
    def set_fire_room(self, entity_id: str | None) -> None:
        self.fire.set_room(entity_id)
        self._relearn()

    @callback
    def set_fire_enabled(self, enabled: bool) -> None:
        self.fire.enabled = enabled
        self.evaluate()

    @callback
    def set_fire_speed(self, speed: str) -> None:
        self.fire_speed = speed
        self.evaluate()

    @callback
    def set_fire_settings(self, **values: float) -> None:
        for key, value in values.items():
            setattr(self.fire.settings, key, value)
        self.evaluate()

    def _runtime_watched(self) -> list[str]:
        """Entities that mean the blower is running when any of them is on."""
        t = self.thermostat
        return [e for e in (t[CONF_CALL_G], t[CONF_CALL_W2], self.fan_entity) if e]

    # ----- listeners for entities ----------------------------------------

    @callback
    def add_listener(self, update: Callable[[], None]) -> CALLBACK_TYPE:
        self._listeners.append(update)

        @callback
        def remove() -> None:
            self._listeners.remove(update)

        return remove

    @callback
    def _notify(self) -> None:
        for update in list(self._listeners):
            update()

    # ----- lifecycle -----------------------------------------------------

    async def async_start(self) -> None:
        """Start tracking. Call after the entities have restored their state."""
        watched = [*self.sensors, self.fan_entity]
        if self.humidifier_configured:
            t = self.thermostat
            watched += [
                self.humidifier_config[CONF_OUTDOOR_TEMP],
                self.humidifier_config[CONF_HUMIDIFIER_ENTITY],
                *self.house_humidity_sources(),
                *(e for e in (t[CONF_CALL_G], t[CONF_CALL_Y], t[CONF_CALL_OB], t[CONF_CALL_W2], t[CONF_CLIMATE]) if e),
            ]
            self._unsubs.append(
                async_track_time_interval(self.hass, self._humidifier_tick, HUMIDIFIER_TICK)
            )
        if self.fireplace_configured:
            c = self.fireplace_config
            watched += [*c[CONF_FIRE_TEMPS], *c[CONF_FIRE_OUTDOOR]]
            self._unsubs += [
                async_track_time_interval(self.hass, self._fire_tick, FIRE_TICK),
                async_track_time_interval(self.hass, self._async_learn_fireplace, FIRE_RELEARN),
                async_at_started(self.hass, self._start_learning),
            ]
        if self.shower_configured:
            watched += [self.shower_config[CONF_BATH_HUMIDITY], *self.house_humidity_sources()]
            if self.shower_config[CONF_EXHAUST_FAN]:
                # Watch for cooling, which decides whether the exhaust may run.
                t = self.thermostat
                watched += [
                    e
                    for e in (t[CONF_CALL_Y], t[CONF_CALL_OB], t[CONF_CALL_W2], t[CONF_CLIMATE])
                    if e
                ]
            self._unsubs.append(
                async_track_time_interval(self.hass, self._shower_tick, SHOWER_TICK)
            )
        self._unsubs.append(
            async_track_state_change_event(
                self.hass, list(dict.fromkeys(watched)), self._handle_state_change
            )
        )

        if self._fan_available():
            self._fan_was_on = self._fan_is_on()
        if self.hass.state is CoreState.running:
            # Integration added or reloaded while Home Assistant is running:
            # adopt whatever the fan is doing now.
            fan = self.hass.states.get(self.fan_entity)
            if fan is not None and fan.state == STATE_ON:
                self._we_turned_on = True
                self._co2_on = True
                self._on_since = fan.last_changed
            elif not self._fan_available():
                # Not connected yet: if it turns out to be on, it's ours.
                self._we_turned_on = True
            self.ready = True
            self.evaluate()
        else:
            # Home Assistant is booting: wait for sensors to report, then
            # default the fan to off unless CO2 is already high.
            self._unsubs.append(async_at_started(self.hass, self._on_started))
        self.runtime.async_start()
        self._recompute()
        self._update_status()
        self._notify()

    @callback
    def async_stop(self) -> None:
        if self.humidifier_configured and self._humidifying:
            # Unloading: don't leave the humidifier running with nobody watching.
            self._humidifying = False
            self._sync_humidifier(force=True)
        self.runtime.async_stop()
        self._cancel_pending_off()
        self._cancel_off_retry()
        if self._startup_timer:
            self._startup_timer()
            self._startup_timer = None
        for unsub in self._unsubs:
            unsub()
        self._unsubs.clear()

    @callback
    def _on_started(self, hass: HomeAssistant) -> None:
        self._startup_timer = async_call_later(
            hass, self.startup_delay, self._startup_check
        )

    @callback
    def _startup_check(self, _now: datetime) -> None:
        self._startup_timer = None
        self.ready = True
        self._recompute()
        self._update_shower()
        self._co2_on = bool(
            self.auto_enabled
            and self.max_co2 is not None
            and self.max_co2 >= self.on_setpoint
        )
        self._sync_trigger()
        self._update_fireplace()
        if self._co2_on:
            _LOGGER.debug("Startup: CO2 %s is high, fan on", self.max_co2)
            self._we_turned_on = False  # take it over below
        if not self._fan_available():
            # Not connected yet. Treat it as ours, so when it reports on it's
            # run at the right speed, or turned off if nothing needs it.
            _LOGGER.debug("Startup: fan not available yet")
            self._we_turned_on = True
        elif self._co2_on or self._shower_level() or self.remote_on or self.fire.active:
            self._apply(force=True)
        else:
            # Whatever had it on (a remote, a timer, the humidifier) was
            # forgotten in the restart, so nothing else would turn it off.
            _LOGGER.debug("Startup: defaulting fan off")
            self._turn_fan(False)
        self._update_status()
        self._notify()

    # ----- state handling ------------------------------------------------

    @callback
    def _handle_state_change(self, event: Event[EventStateChangedData]) -> None:
        entity_id = event.data["entity_id"]
        new_state = event.data["new_state"]
        old_state = event.data["old_state"]

        if (
            entity_id == self.fan_entity
            and new_state is not None
            and new_state.state not in (STATE_UNKNOWN, STATE_UNAVAILABLE)
        ):
            # (While the fan is unavailable nothing is known to have changed.)
            was_on, is_on = self._fan_was_on, new_state.state == STATE_ON
            self._fan_was_on = is_on
            if not is_on:
                self._cancel_off_retry()
                self._hand_level = None
            if is_on and not was_on:
                self._on_since = new_state.last_changed
            elif not was_on and not is_on:
                if old_state is None or old_state.state in (STATE_UNKNOWN, STATE_UNAVAILABLE):
                    # Connected, and it was off all along: nothing to take over.
                    self._we_turned_on = False
            elif was_on and not is_on:
                # Turned off (by hand or anything else): the remote request
                # ends too, so the Remote fan switch goes off with it.
                self.remote_on = False
                if self.shower.active:
                    # Turned off during a shower: leave it off for this shower.
                    self._hum_suppressed = True
                self.fire.stop_by_hand()
                self._we_turned_on = False
                self._co2_on = False
                self._hum_driving = False
                if self._humid_fan:
                    # Turned off while holding for the humidifier: stop.
                    self._hold_spent = True
                    self._humid_fan = False
                self._target_level = None
                self._on_since = None
                self._cancel_pending_off()

        self.evaluate()

    def fan_caller(self) -> str:
        """Who has the fan on: the remote switch, CO2, shower, by hand, or off."""
        if not self._fan_is_on():
            return FAN_CALLER_OFF
        if not self._we_turned_on:
            return CALLER_MANUAL
        if self.remote_on:
            return CALLER_REMOTE
        if self._hum_driving and not self._co2_on:
            return FAN_CALLER_SHOWER
        if self.fire.active and not self._co2_on:
            return CALLER_FIREPLACE
        if self._humid_fan and not self._co2_on:
            return FAN_CALLER_HUMIDIFIER
        return FAN_CALLER_CO2

    @callback
    def _recompute(self) -> None:
        best: float | None = None
        source: str | None = None
        for entity_id in self.sensors:
            state = self.hass.states.get(entity_id)
            if state is None or state.state in (STATE_UNKNOWN, STATE_UNAVAILABLE):
                continue
            try:
                value = float(state.state)
            except ValueError:
                continue
            if best is None or value > best:
                best, source = value, entity_id
        self.max_co2 = best
        self.max_source = source

    def _fan_is_on(self) -> bool:
        state = self.hass.states.get(self.fan_entity)
        return state is not None and state.state == STATE_ON

    def _fan_available(self) -> bool:
        state = self.hass.states.get(self.fan_entity)
        return state is not None and state.state not in (STATE_UNKNOWN, STATE_UNAVAILABLE)

    def _fan_speed_count(self) -> int:
        """How many speeds the fan has (0 = not a multi-speed fan)."""
        if not self.fan_entity or not self.fan_entity.startswith("fan."):
            return 0
        state = self.hass.states.get(self.fan_entity)
        if state is None:
            return 0
        step = state.attributes.get("percentage_step")
        try:
            step = float(step)
        except (TypeError, ValueError):
            return 0
        if step <= 0 or step >= 100:
            return 0
        return max(1, round(100 / step))

    @property
    def speed_supported(self) -> bool:
        return self._fan_speed_count() > 1

    def _fan_level(self) -> int | None:
        """Which speed (1..N) the fan is running at, from its percentage."""
        if not self._fan_is_on():
            return None
        count = self._fan_speed_count()
        if count <= 1:
            return None
        state = self.hass.states.get(self.fan_entity)
        try:
            pct = float(state.attributes.get("percentage"))
        except (TypeError, ValueError):
            return None
        if pct <= 0:
            return None
        return max(1, min(count, round(pct * count / 100)))

    def _call_on(self, key: str) -> bool:
        entity_id = self.thermostat.get(key)
        if not entity_id:
            return False
        state = self.hass.states.get(entity_id)
        return state is not None and state.state == STATE_ON

    def _g_call(self) -> bool:
        """Is the thermostat (or humidifier) really calling the fan on G?

        G is tied to the motor's medium tap, and the ECM leaks voltage back
        onto it whenever the ventilation relays power another tap, so the G
        input reads on during every ventilation run. Leakage can only start
        after the vent fan does: while the vent fan is on, G counts only if it
        came on first. (A Nest fan timer, if the thermostat reports one, also
        counts.)
        """
        if not self._call_on(CONF_CALL_G):
            return False
        fan = self.hass.states.get(self.fan_entity) if self.fan_entity else None
        if fan is None or fan.state != STATE_ON:
            return True
        g = self.hass.states.get(self.thermostat[CONF_CALL_G])
        if g.last_changed < fan.last_changed:
            return True
        climate = self.thermostat.get(CONF_CLIMATE)
        state = self.hass.states.get(climate) if climate else None
        return state is not None and state.attributes.get("fan_mode") == "on"

    def hvac_activity(self) -> dict[str, Any]:
        """What the HVAC is doing, who asked for it, and the blower speed.

        Thermostat calls come from the 24 V inputs; the ventilation fan was
        turned on either by this integration (CO2) or by hand (manual).
        """
        g, y = self._g_call(), self._call_on(CONF_CALL_Y)
        o, w2 = self._call_on(CONF_CALL_OB), self._call_on(CONF_CALL_W2)
        fan_on = self._fan_is_on()
        we_did = fan_on and self._we_turned_on

        if y and o and w2:
            activity = ACTIVITY_DEFROST
        elif y and w2:
            activity = ACTIVITY_HEAT_PUMP_AUX
        elif w2:
            activity = ACTIVITY_AUX_HEAT
        elif y and o:
            activity = ACTIVITY_COOLING
        elif y:
            activity = ACTIVITY_HEAT_PUMP
        elif g:
            activity = ACTIVITY_FAN_ONLY
        elif fan_on:
            if not we_did:
                activity = ACTIVITY_FAN_MANUAL
            elif self.remote_on:
                activity = ACTIVITY_FAN_REMOTE
            else:
                activity = ACTIVITY_VENTILATING
        else:
            activity = ACTIVITY_IDLE

        called_by: list[str] = []
        if g or y or w2:
            called_by.append(CALLER_THERMOSTAT)
        if fan_on:
            if not we_did:
                called_by.append(CALLER_MANUAL)
            else:
                if self.remote_on:
                    called_by.append(CALLER_REMOTE)
                if self.fire.active:
                    called_by.append(CALLER_FIREPLACE)
                if self._co2_on or not (
                    self._hum_driving or self.remote_on or self._humid_fan or self.fire.active
                ):
                    called_by.append(CALLER_CO2)
                if self._hum_driving:
                    called_by.append(CALLER_HUMIDITY)
                if self._humid_fan and not (
                    self._co2_on or self._hum_driving or self.remote_on or self.fire.active
                ):
                    called_by.append(FAN_CALLER_HUMIDIFIER)

        # The motor runs the highest tap that's energized.
        levels = []
        if g or y:
            levels.append(THERMOSTAT_CALL_LEVEL)
        if w2:
            levels.append(AUX_HEAT_LEVEL)
        fan_level = self._fan_level()
        if fan_level:
            levels.append(fan_level)
        elif fan_on:
            levels.append(1)
        level = max(levels) if levels else None

        climate = self.thermostat.get(CONF_CLIMATE)
        climate_state = self.hass.states.get(climate) if climate else None
        return {
            "activity": activity,
            "called_by": called_by,
            "thermostat_name": climate_state.name if climate_state else None,
            "g_label": self.g_label,
            "ventilating": we_did,
            "fan_speed": SPEED_BY_LEVEL.get(level) if level else None,
            "fan_level": level,
            "calls": {"g": g, "y": y, "o": o, "w2": w2},
            "co2_source": self.max_source if we_did and CALLER_CO2 in called_by else None,
            "co2_ppm": self.max_co2 if we_did and CALLER_CO2 in called_by else None,
            "co2_trigger": self.co2_trigger if we_did and self._co2_on else None,
            "humidity_diff": self.shower.diff if self.shower_configured else None,
            "shower_mode": self.shower.mode if self.shower_configured else None,
            "humidifying": self._humidifying,
            "humidifier_state": self.humidifier_state if self.humidifier_configured else None,
            "humidity_target": self.humidifier_target,
        }

    def speed_percentage(self) -> int | None:
        """Fan percentage for the selected speed, or None if not a speed fan."""
        count = self._fan_speed_count()
        if count <= 1:
            return None
        level = min(SPEED_LEVEL.get(self.speed, 1), count)
        return ranged_value_to_percentage((1, count), level)

    @callback
    def evaluate(self) -> None:
        """Decide what the fan should do now."""
        self._recompute()
        if self.ready:
            self._update_shower()
            self._decide_co2()
            self._update_fireplace()
            self._decide_humidifier()
            self._apply()
            self._sync_humidifier()
        self._sync_trigger()
        self._update_status()
        self._notify()

    @callback
    def _decide_co2(self) -> None:
        """Does CO2 want the fan? Keeps hysteresis and the minimum run."""
        if self.auto_enabled and self.max_co2 is not None:
            if self.max_co2 >= self.on_setpoint:
                self._cancel_pending_off()
                self._co2_on = True
            elif self.max_co2 < self.off_setpoint:
                if self._co2_on:
                    remaining = self.min_run_remaining() if self._fan_is_on() else 0
                    if remaining <= 0:
                        self._co2_on = False
                        self._cancel_pending_off()
                    elif self._pending_off is None:
                        self._pending_off = async_call_later(
                            self.hass, remaining, self._pending_off_fired
                        )
            else:
                # Between the setpoints: keep doing what we're doing.
                self._cancel_pending_off()
        elif not self.auto_enabled:
            self._cancel_pending_off()

    @callback
    def _sync_trigger(self) -> None:
        """Remember which room started a CO2 run; forget it when the run ends."""
        if not self._co2_on:
            self.co2_trigger = None
        elif self.co2_trigger is None:
            self.co2_trigger = self.max_source

    # ----- house humidifier -----------------------------------------------

    def _blower_reason(self) -> bool:
        """Is something other than the humidifier running the blower?

        Anything counts except air conditioning: the thermostat's fan, heat
        pump or strips (defrost has W2 on), CO2, the shower, the remote, or
        the fan turned on by hand.
        """
        g, y, o, w2 = (
            self._g_call(),
            self._call_on(CONF_CALL_Y),
            self._call_on(CONF_CALL_OB),
            self._call_on(CONF_CALL_W2),
        )
        if self._cooling_now():
            # Air conditioning (the Nest calls G with it too): doesn't count.
            g = False
        if g or w2 or (y and not o):
            return True
        if self._co2_on or self._shower_level() or self.remote_on or self.fire.active:
            return True
        # On by hand, unless it's still going off after we turned it off.
        return self._fan_is_on() and not self._we_turned_on and not self._fan_off_pending()

    def _fan_off_pending(self) -> bool:
        return (
            self._fan_off_sent is not None
            and dt_util.utcnow() - self._fan_off_sent < timedelta(seconds=20)
        )

    def _thermostat_running(self) -> bool:
        return any(self._call_on(k) for k in (CONF_CALL_G, CONF_CALL_Y, CONF_CALL_W2))

    def _thermostat_blower(self) -> bool:
        """Is a thermostat call already running the blower at medium or above?"""
        return (
            self._g_call()
            or self._call_on(CONF_CALL_W2)
            or (self._call_on(CONF_CALL_Y) and not self._call_on(CONF_CALL_OB))
        )

    def _cooling_blocks(self, now: datetime) -> bool:
        """Air conditioning (not a defrost cycle) for HUMIDIFIER_COOLING_MIN."""
        if not self._cooling_now():
            self._hum_cooling_since = None
            return False
        if self._hum_cooling_since is None:
            self._hum_cooling_since = now
        return now - self._hum_cooling_since >= HUMIDIFIER_COOLING_MIN

    @callback
    def _decide_humidifier(self) -> None:
        """Should the humidifier run, and does it need to hold the fan on?"""
        self._humid_fan = False
        if not self.humidifier_configured:
            self._humidifying = False
            return
        now = dt_util.utcnow()
        s = self.humidifier_settings
        self.outdoor_temp = self._outdoor_f()
        self.humidifier_target = target_for(self.outdoor_temp, s)
        house = self.house_humidity()
        reason = self._blower_reason()
        if reason:
            self._hold_since = None
            self._hold_spent = False
        elif self._humidifying and self._cooling_now() and self._thermostat_running():
            # Y + O without W2 not long enough to be air conditioning yet
            # (likely the start of a defrost): carry on as if the blower's
            # still running for heat.
            reason = True

        def stop(state: str) -> None:
            self._humidifying = False
            self._hold_since = None
            self.humidifier_state = state

        if not self.humidifier_enabled:
            return stop(HUM_DISABLED)
        if house is None or self.outdoor_temp is None:
            return stop(HUM_NO_DATA)
        if self.outdoor_temp >= s.off_above:
            return stop(HUM_TOO_WARM)
        if self._cooling_blocks(now):
            return stop(HUM_COOLING)

        target = self.humidifier_target
        if self._humidifying:
            if house >= target:
                return stop(HUM_SATISFIED)
        elif house > target - ON_MARGIN:
            return stop(HUM_SATISFIED)

        if reason:
            self._humidifying = True
            self.humidifier_state = HUM_HUMIDIFYING
        elif self._hold_spent:
            return stop(HUM_SPENT)
        elif not self._humidifying:
            return stop(HUM_WAITING)
        else:
            # Whatever was running the blower stopped: hold the fan on.
            if self._hold_since is None:
                self._hold_since = now
            if (now - self._hold_since).total_seconds() >= s.extra_run_minutes * 60:
                self._hold_spent = True
                return stop(HUM_SPENT)
            self.humidifier_state = HUM_HOLDING

        # Keep the blower at medium or above while steaming.
        self._humid_fan = not self._thermostat_blower()

    def hold_remaining(self) -> float | None:
        """Minutes left in the extra fan run, while holding."""
        if self._hold_since is None or self.humidifier_state != HUM_HOLDING:
            return None
        ran = (dt_util.utcnow() - self._hold_since).total_seconds() / 60
        return max(self.humidifier_settings.extra_run_minutes - ran, 0.0)

    @callback
    def _sync_humidifier(self, force: bool = False) -> None:
        """Turn the humidifier entity on or off to match."""
        entity = self.humidifier_config[CONF_HUMIDIFIER_ENTITY]
        if not entity or not self.humidifier_configured:
            return
        want = self._humidifying
        state = self.hass.states.get(entity)
        is_on = state is not None and state.state == STATE_ON
        if want == is_on and not force:
            self._hum_requested = want
            return
        if want == self._hum_requested and not force and state is not None:
            # Already asked; give it a tick to change before asking again.
            return
        self._hum_requested = want
        self.hass.async_create_task(
            self.hass.services.async_call(
                "homeassistant",
                "turn_on" if want else "turn_off",
                {"entity_id": entity},
                blocking=True,
            ),
            eager_start=True,
        )

    @callback
    def _humidifier_tick(self, _now: datetime) -> None:
        # Runs the hold timer and the cooling delay, and re-sends the
        # humidifier command if the entity didn't follow the last one.
        self._hum_requested = None
        self.evaluate()

    @callback
    def set_humidifier_enabled(self, enabled: bool) -> None:
        self.humidifier_enabled = enabled
        self.evaluate()

    @callback
    def set_humidifier_settings(self, **values: float) -> None:
        for key, value in values.items():
            setattr(self.humidifier_settings, key, value)
        self.evaluate()

    @callback
    def _update_shower(self) -> None:
        if not self.shower_configured:
            return
        now = dt_util.utcnow()
        self._track_cooling(now)
        self.shower.update(self.humidity_diff(), now)
        if not self.shower.active:
            self._hum_suppressed = False
        self._apply_exhaust()

    @callback
    def _track_cooling(self, now: datetime) -> None:
        """Record cooling once it has run COOLING_MIN without a break."""
        if not self.shower_config[CONF_EXHAUST_FAN]:
            return
        if not self._cooling_now():
            self._cooling_since = None
            return
        if self._cooling_since is None:
            self._cooling_since = now
        if now - self._cooling_since >= COOLING_MIN:
            self.last_cooling = now

    def _cooling_now(self) -> bool:
        """Is the air conditioning running? From the 24 V calls, else the thermostat.

        Y + O alone is cooling; Y + O with W2 is a defrost cycle.
        """
        if self.thermostat[CONF_CALL_Y] and self.thermostat[CONF_CALL_OB]:
            return (
                self._call_on(CONF_CALL_Y)
                and self._call_on(CONF_CALL_OB)
                and not self._call_on(CONF_CALL_W2)
            )
        climate = self.thermostat[CONF_CLIMATE]
        state = self.hass.states.get(climate) if climate else None
        return state is not None and state.attributes.get("hvac_action") == "cooling"

    def exhaust_allowed(self) -> bool:
        """The exhaust fan may start only if cooling ran recently."""
        if self.last_cooling is None:
            return False
        window = timedelta(days=self.shower.settings.exhaust_cooling_days)
        return dt_util.utcnow() - self.last_cooling <= window

    def _shower_level(self) -> int | None:
        """Fan speed the shower wants: top speed on high, speed 1 on low."""
        if not self.shower_configured or self._hum_suppressed:
            return None
        if self.shower.mode == MODE_HIGH:
            return max(self._fan_speed_count(), 1)
        if self.shower.mode == MODE_LOW:
            return 1
        return None

    @callback
    def _apply(self, force: bool = False) -> None:
        """Run the fan at the highest speed anything wants, or turn it off."""
        if not self._fan_available():
            return  # Its next report brings us back here.
        levels: list[int] = []
        if self._co2_on:
            levels.append(SPEED_LEVEL.get(self.speed, 1))
        shower = self._shower_level()
        if shower:
            levels.append(shower)
        if self.remote_on:
            levels.append(SPEED_LEVEL.get(self.remote_speed, 1))
        if self.fire.active:
            levels.append(SPEED_LEVEL.get(self.fire_speed, 1))
        if self._humid_fan:
            levels.append(HUMIDIFIER_FAN_LEVEL)
        elif self._humidifying and self._we_turned_on and levels:
            # Steaming with our vent fan running: at least medium.
            levels.append(HUMIDIFIER_FAN_LEVEL)
        fan_on = self._fan_is_on()

        if levels:
            target = max(levels)
            if not fan_on:
                self._hum_driving = bool(shower)
                if not (
                    self._we_turned_on
                    and self._target_level == target
                    and self._fan_on_sent is not None
                    and dt_util.utcnow() - self._fan_on_sent < timedelta(seconds=10)
                ):
                    # (Skip if we just asked and the fan hasn't reported on yet.)
                    self._turn_fan(True, target)
            elif self._we_turned_on:
                self._hum_driving = bool(shower)
                if target != self._target_level:
                    self._set_level(target)
            elif self.remote_on:
                # The remote asked for it: take the fan over at its speed.
                self._we_turned_on = True
                self._hum_driving = bool(shower)
                self._set_level(target)
            elif self._co2_on and not shower:
                # Already running by hand: take over so it shuts off once CO2
                # is back down, but leave its speed alone.
                self._we_turned_on = True
                self._target_level = self._fan_level()
            elif force:
                self._we_turned_on = True
                self._hum_driving = bool(shower)
                self._set_level(target)
            # Otherwise a fan someone turned on by hand is left as it is,
            # except that the humidifier needs it at medium (below).
        elif fan_on and self._we_turned_on:
            self._turn_fan(False)
        else:
            self._hum_driving = False
        self._apply_hand_speed()

    @callback
    def _apply_hand_speed(self) -> None:
        """Raise a fan turned on by hand to medium while steaming, then put
        it back to the speed it had. It stays a by-hand run throughout."""
        if self._we_turned_on or not self._fan_is_on():
            self._hand_level = None
            return
        level = self._fan_level()
        if level is None:
            return
        raised = min(HUMIDIFIER_FAN_LEVEL, self._fan_speed_count())
        if self._humid_fan:
            if level < raised:
                self._hand_level = level
                self._send_level(raised)
        elif self._hand_level is not None:
            # Back to their speed, unless they've picked another one since.
            if level == raised:
                self._send_level(self._hand_level)
            self._hand_level = None

    @callback
    def _apply_exhaust(self) -> None:
        """Run the bathroom exhaust fan for the shower, in cooling season only.

        It starts only if the air conditioning ran within the cooling window;
        once started it runs to the end of that shower.
        """
        exhaust = self.shower_config[CONF_EXHAUST_FAN]
        if not exhaust:
            return
        want = self.shower.active and (self._exhaust_requested or self.exhaust_allowed())
        if want == self._exhaust_requested:
            return
        self._exhaust_requested = want
        state = self.hass.states.get(exhaust)
        if want and (state is None or state.state != STATE_ON):
            service = "turn_on"
        elif not want and state is not None and state.state == STATE_ON:
            service = "turn_off"
        else:
            return
        self.hass.async_create_task(
            self.hass.services.async_call(
                "homeassistant", service, {"entity_id": exhaust}, blocking=True
            ),
            eager_start=True,
        )

    @callback
    def _shower_tick(self, now: datetime) -> None:
        if self.shower.mode != "off":
            self.evaluate()
        elif self._cooling_since is not None:
            # A long cooling run has no state changes; check its length here.
            had = self.last_cooling
            self._track_cooling(dt_util.utcnow())
            if self.last_cooling != had:
                self._notify()

    def min_run_remaining(self) -> float:
        """Seconds left before the fan may be turned off."""
        if self._on_since is None:
            return 0
        ran = (dt_util.utcnow() - self._on_since).total_seconds()
        return max(self.min_run_minutes * 60 - ran, 0)

    @callback
    def _pending_off_fired(self, _now: datetime) -> None:
        self._pending_off = None
        self.evaluate()

    @callback
    def _cancel_pending_off(self) -> None:
        if self._pending_off is not None:
            self._pending_off()
            self._pending_off = None

    def _level_percentage(self, level: int) -> int | None:
        count = self._fan_speed_count()
        if count <= 1:
            return None
        return ranged_value_to_percentage((1, count), min(max(level, 1), count))

    @callback
    def _set_level(self, level: int) -> None:
        self._target_level = level
        self._send_level(level)

    @callback
    def _send_level(self, level: int) -> None:
        percentage = self._level_percentage(level)
        if percentage is None:
            return
        self.hass.async_create_task(
            self.hass.services.async_call(
                "fan",
                "set_percentage",
                {"entity_id": self.fan_entity, "percentage": percentage},
                blocking=True,
            ),
            eager_start=True,
        )

    @callback
    def _cancel_off_retry(self) -> None:
        if self._off_retry is not None:
            self._off_retry()
            self._off_retry = None

    @callback
    def _check_off(self, tries: int) -> None:
        """The fan was told to turn off: ask again if it's still on."""

        @callback
        def check(_now: datetime) -> None:
            self._off_retry = None
            if self._we_turned_on or not self._fan_was_on:
                return
            if self._fan_is_on():
                _LOGGER.debug("Fan still on after turning it off, asking again")
                self._turn_fan(False, tries=tries - 1)
            else:
                # Dropped off the network: turn it off when it's back.
                self._we_turned_on = True

        self._cancel_off_retry()
        if tries > 0:
            self._off_retry = async_call_later(self.hass, OFF_RETRY_SECONDS, check)

    @callback
    def _turn_fan(self, on: bool, level: int | None = None, tries: int = OFF_RETRIES) -> None:
        if on:
            self._cancel_off_retry()
            self._we_turned_on = True
            self._fan_off_sent = None
            self._fan_on_sent = dt_util.utcnow()
            if not self._fan_is_on():
                self._on_since = dt_util.utcnow()
            if level is None:
                level = SPEED_LEVEL.get(self.speed, 1)
            self._target_level = level
        else:
            self._we_turned_on = False
            self._co2_on = False
            self._hum_driving = False
            self._humid_fan = False
            self._target_level = None
            self._fan_off_sent = dt_util.utcnow()
            self._cancel_pending_off()
            if self._fan_is_on():
                self._check_off(tries)

        percentage = self._level_percentage(level) if on else None
        if percentage is not None:
            # Multi-speed fan: run it at the selected ventilation speed.
            call = self.hass.services.async_call(
                "fan",
                "turn_on",
                {"entity_id": self.fan_entity, "percentage": percentage},
                blocking=True,
            )
        else:
            call = self.hass.services.async_call(
                "homeassistant",
                "turn_on" if on else "turn_off",
                {"entity_id": self.fan_entity},
                blocking=True,
            )
        self.hass.async_create_task(call, eager_start=True)

    @callback
    def _update_status(self) -> None:
        if not self.ready:
            self.status = STATUS_STARTING
        elif not self.auto_enabled:
            self.status = STATUS_DISABLED
        elif self._fan_is_on():
            if not self._we_turned_on:
                self.status = STATUS_MANUAL
            elif self._pending_off is not None:
                self.status = STATUS_HOLDING
            else:
                self.status = STATUS_VENTILATING
        elif self.max_co2 is None:
            self.status = STATUS_NO_DATA
        else:
            self.status = STATUS_IDLE

    # ----- setters used by the entities ----------------------------------

    @callback
    def set_speed(self, speed: str) -> None:
        """Pick the CO2 ventilation speed; applies right away if CO2 is running the fan."""
        self.speed = speed
        if self.ready and self._we_turned_on and self._fan_is_on():
            self._apply()
        self._notify()

    @callback
    def set_remote(self, on: bool | None = None, speed: str | None = None) -> None:
        """Remote fan switch and speed, for button/remote automations.

        On runs the fan at the remote speed (or higher if CO2 or the shower
        want more); off turns it off unless CO2 or the shower still need it.
        """
        if speed is not None:
            self.remote_speed = speed
        if on is not None:
            self.remote_on = on
        self.evaluate()

    @callback
    def set_shower_enabled(self, enabled: bool) -> None:
        self.shower.enabled = enabled
        self.evaluate()

    @callback
    def set_shower_settings(self, **values: float) -> None:
        for key, value in values.items():
            setattr(self.shower.settings, key, value)
        self.evaluate()

    @callback
    def set_auto_enabled(self, enabled: bool) -> None:
        self.auto_enabled = enabled
        self.evaluate()

    @callback
    def set_setpoints(
        self,
        on_setpoint: float | None = None,
        off_setpoint: float | None = None,
        min_run_minutes: float | None = None,
    ) -> None:
        if on_setpoint is not None:
            self.on_setpoint = on_setpoint
        if off_setpoint is not None:
            self.off_setpoint = off_setpoint
        if min_run_minutes is not None:
            self.min_run_minutes = min_run_minutes
            # Re-plan any pending shutoff with the new minimum.
            self._cancel_pending_off()
        self.evaluate()
