"""Shared observation parsing and latest-per-local-day selection."""

from datetime import datetime, timezone
from math import isfinite
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError


def report_timezone(name):
    try:
        return ZoneInfo(name)
    except (ValueError, ZoneInfoNotFoundError) as error:
        raise ValueError("Timezone is not supported by this server.") from error


def parse_timestamp(value):
    if not isinstance(value, str):
        return None
    try:
        # Python 3.10 accepts numeric UTC offsets but not the ISO Z suffix.
        iso_value = value[:-1] + "+00:00" if value.endswith("Z") else value
        timestamp = datetime.fromisoformat(iso_value)
        if timestamp.tzinfo is None:
            return timestamp.replace(tzinfo=timezone.utc)
        return timestamp.astimezone(timezone.utc)
    except ValueError:
        return None


def latest_daily(observations, zone, *, subject=lambda row: ""):
    """Index the latest snapshot for each subject and local calendar date."""
    latest = {}
    for row in observations:
        timestamp = parse_timestamp(row.get("generatedAt"))
        if timestamp is None:
            continue
        key = (subject(row), timestamp.astimezone(zone).date())
        current = latest.get(key)
        if current is None or timestamp > current[0]:
            latest[key] = (timestamp, row)
    return latest


def nonnegative(value):
    try:
        number = float(value)
    except (TypeError, ValueError, OverflowError):
        return 0
    return max(0, number) if isfinite(number) else 0
