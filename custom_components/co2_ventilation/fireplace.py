"""Fireplace On: run the house fan when the fireplace room gets too warm.

The temperature sensors are different brands in different spots, so they never
agree even with the fire out. Each one has a "usual" difference from the rest
of the house, learned from Home Assistant's history. What counts is how far the
fireplace room is above *its* usual, compared with the other sensors after
their own usual differences are taken out.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timedelta
from statistics import median

FIRE_DISABLED = "disabled"
FIRE_PICK_ROOM = "pick_room"  # no fireplace sensor chosen yet
FIRE_LEARNING = "learning"  # not enough history for the usual differences
FIRE_NO_DATA = "no_data"  # fireplace room, or every other sensor, has no reading
FIRE_NO_OUTDOOR = "no_outdoor"  # no outdoor reading, so it can't start
FIRE_TOO_WARM = "too_warm"  # outdoors is above the limit
FIRE_WATCHING = "watching"
FIRE_WAITING = "waiting"  # over the start difference, waiting for it to last
FIRE_RUNNING = "running"
FIRE_STOPPED = "stopped"  # turned off by hand; waits for the room to cool
FIRE_STATES = [
    FIRE_DISABLED,
    FIRE_PICK_ROOM,
    FIRE_LEARNING,
    FIRE_NO_DATA,
    FIRE_NO_OUTDOOR,
    FIRE_TOO_WARM,
    FIRE_WATCHING,
    FIRE_WAITING,
    FIRE_RUNNING,
    FIRE_STOPPED,
]

DEFAULT_ON_DELTA = 4.0  # °F above usual
DEFAULT_OFF_DELTA = 2.0
DEFAULT_HOLD = 10.0  # minutes it has to last
DEFAULT_OUTDOOR_BELOW = 50.0  # °F

LEARN_DAYS = 14
MIN_HOURS = 24  # of history before a sensor's usual difference counts
# Hours the fireplace room was this far from its usual are left out of learning.
FIRE_BAND = 2.0
# A run rides out a missing reading this long before it stops.
DATA_GRACE = timedelta(minutes=10)


@dataclass
class FireplaceSettings:
    on_delta: float = DEFAULT_ON_DELTA
    off_delta: float = DEFAULT_OFF_DELTA
    hold_minutes: float = DEFAULT_HOLD
    outdoor_below: float = DEFAULT_OUTDOOR_BELOW


def learn_usual(
    hourly: dict[str, dict[int, float]], room: str | None
) -> dict[str, float]:
    """Each sensor's usual difference from the house, from hourly averages.

    The house level each hour is the median of the sensors other than the
    fireplace room, so the fire can't move it. A few rounds of taking the
    usual differences back out keep the level steady when a sensor is missing.
    """
    hourly = {e: h for e, h in hourly.items() if len(h) >= MIN_HOURS}
    others = [e for e in hourly if e != room] or list(hourly)
    if len(hourly) < 2:
        return {}
    hours = sorted({h for e in others for h in hourly[e]})
    usual = dict.fromkeys(hourly, 0.0)
    for _ in range(5):
        level = {
            h: median(hourly[e][h] - usual[e] for e in others if h in hourly[e])
            for h in hours
        }
        for e in others:
            usual[e] = median(t - level[h] for h, t in hourly[e].items())
    if room in hourly and room not in others:
        diffs = sorted(t - level[h] for h, t in hourly[room].items() if h in level)
        if len(diffs) < MIN_HOURS:
            usual.pop(room)
        else:
            # Start low, then settle on the hours near it: evenings with a
            # fire sit well above and drop out.
            center = diffs[int(len(diffs) * 0.3)]
            for _ in range(5):
                center = median(d for d in diffs if abs(d - center) <= FIRE_BAND)
            usual[room] = center
    # Show them against the middle of the house.
    mid = median(usual[e] for e in others)
    return {e: round(v - mid, 1) for e, v in usual.items()}


@dataclass
class Fireplace:
    """Decides when the fireplace needs the fan."""

    settings: FireplaceSettings = field(default_factory=FireplaceSettings)
    enabled: bool = True
    room: str | None = None
    usual: dict[str, float] = field(default_factory=dict)
    state: str = FIRE_PICK_ROOM
    excess: float | None = None  # how far the room is above its usual
    diffs: dict[str, float] = field(default_factory=dict)  # every sensor's
    active: bool = False
    _over_since: datetime | None = None
    _lost_since: datetime | None = None
    _stopped: bool = False

    def _measure(self, temps: dict[str, float | None]) -> None:
        adjusted = {
            e: t - self.usual[e]
            for e, t in temps.items()
            if t is not None and e in self.usual
        }
        others = [v for e, v in adjusted.items() if e != self.room]
        self.diffs = {}
        self.excess = None
        if not others:
            return
        level = median(others)
        self.diffs = {e: round(v - level, 1) for e, v in adjusted.items()}
        self.excess = self.diffs.get(self.room)

    def set_room(self, room: str | None) -> None:
        """Choose the fireplace room. A run belongs to the room that started it."""
        if room != self.room:
            self.room = room
            self.active = self._stopped = False
            self._over_since = self._lost_since = None

    def start_in(self, now: datetime) -> float | None:
        """Minutes until the fan starts, while waiting for the warmth to last."""
        if self.state != FIRE_WAITING or self._over_since is None:
            return None
        waited = (now - self._over_since).total_seconds() / 60
        return max(self.settings.hold_minutes - waited, 0.0)

    def stop_by_hand(self) -> None:
        """Turned off by hand: stay off until the room is back near usual."""
        if self.active:
            self.active = False
            self._stopped = True
            self.state = FIRE_STOPPED

    def update(
        self, now: datetime, temps: dict[str, float | None], outdoor: float | None
    ) -> bool:
        self._measure(temps)
        self.state = self._decide(now, outdoor)
        self.active = self.state == FIRE_RUNNING
        if self.state not in (FIRE_WAITING, FIRE_RUNNING):
            self._over_since = None
        return self.active

    def _decide(self, now: datetime, outdoor: float | None) -> str:
        s = self.settings
        if not self.enabled:
            self._stopped = False
            return FIRE_DISABLED
        if not self.room:
            return FIRE_PICK_ROOM
        if self.excess is None:
            if self.active:
                self._lost_since = self._lost_since or now
                if now - self._lost_since < DATA_GRACE:
                    return FIRE_RUNNING
            ready = self.room in self.usual and len(self.usual) > 1
            return FIRE_NO_DATA if ready else FIRE_LEARNING
        self._lost_since = None
        if self.active:
            return FIRE_RUNNING if self.excess >= s.off_delta else FIRE_WATCHING
        if self._stopped:
            if self.excess >= s.off_delta:
                return FIRE_STOPPED
            self._stopped = False
        # Only a start depends on the weather; a run always finishes.
        if outdoor is None:
            return FIRE_NO_OUTDOOR
        if outdoor >= s.outdoor_below:
            return FIRE_TOO_WARM
        if self.excess < s.on_delta:
            return FIRE_WATCHING
        self._over_since = self._over_since or now
        if now - self._over_since >= timedelta(minutes=s.hold_minutes):
            return FIRE_RUNNING
        return FIRE_WAITING
