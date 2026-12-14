"""House humidifier: steam humidifier on the return, run while the blower runs.

The target follows the outdoor temperature so the windows don't fog: the full
target at REF_OUTDOOR_F and warmer, 5 % lower for every 10 °F colder, never
below the lowest target. Above the "off above" outdoor temperature it never
runs. It only starts while something else is running the blower (anything
except air conditioning), and once running it may hold the fan on at medium
for a while to finish reaching the target.
"""

from __future__ import annotations

from dataclasses import dataclass

# What the humidifier is doing, for the Humidifier sensor.
HUM_OFF = "off"  # control switched off, or not needed
HUM_HUMIDIFYING = "humidifying"  # running with the blower on for another reason
HUM_HOLDING = "holding"  # running, holding the fan on to reach the target
HUM_WAITING = "waiting"  # below target, waiting for the blower to run
HUM_SATISFIED = "satisfied"  # at or above target
HUM_TOO_WARM = "too_warm"  # outdoors above the off-above temperature
HUM_COOLING = "cooling"  # air conditioning is running
HUM_SPENT = "spent"  # extra fan run used up; waits for the blower to run again
HUM_NO_DATA = "no_data"  # house humidity or outdoor temperature unavailable
HUM_DISABLED = "disabled"
HUM_STATES = [
    HUM_OFF,
    HUM_HUMIDIFYING,
    HUM_HOLDING,
    HUM_WAITING,
    HUM_SATISFIED,
    HUM_TOO_WARM,
    HUM_COOLING,
    HUM_SPENT,
    HUM_NO_DATA,
    HUM_DISABLED,
]
HUM_RUNNING = (HUM_HUMIDIFYING, HUM_HOLDING)

DEFAULT_TARGET = 40.0  # % RH at REF_OUTDOOR_F and warmer
DEFAULT_OFFSET = 0.0  # window fog offset, shifts the whole curve
DEFAULT_MIN_TARGET = 20.0
DEFAULT_OFF_ABOVE = 60.0  # °F outdoors
DEFAULT_EXTRA_RUN = 60.0  # minutes the fan may be held on

REF_OUTDOOR_F = 30.0
SLOPE_PER_F = 0.5  # 5 % per 10 °F
# Start this far below the target; stop at the target.
ON_MARGIN = 2.0
# Blower speed while humidifying (medium), so steam doesn't condense in the duct.
FAN_LEVEL = 3


@dataclass
class HumidifierSettings:
    target: float = DEFAULT_TARGET
    offset: float = DEFAULT_OFFSET
    min_target: float = DEFAULT_MIN_TARGET
    off_above: float = DEFAULT_OFF_ABOVE
    extra_run_minutes: float = DEFAULT_EXTRA_RUN


def target_for(outdoor_f: float | None, s: HumidifierSettings) -> float | None:
    """The humidity target for an outdoor temperature (°F)."""
    if outdoor_f is None:
        return None
    target = s.target + s.offset
    if outdoor_f < REF_OUTDOOR_F:
        target -= (REF_OUTDOOR_F - outdoor_f) * SLOPE_PER_F
    return round(max(target, s.min_target), 1)


def to_fahrenheit(value: float, unit: str | None) -> float:
    if unit in ("°C", "C"):
        return value * 9 / 5 + 32
    if unit == "K":
        return (value - 273.15) * 9 / 5 + 32
    return value
