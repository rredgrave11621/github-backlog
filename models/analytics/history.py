"""Daily series, quarterly weekly averages, and history forecasts."""

from collections import defaultdict
from datetime import date, timedelta
from math import floor

from ..neglect_score import forecast_daily_scores
from .observations import latest_daily, nonnegative, parse_timestamp, report_timezone

DAY = timedelta(days=1)
PERSON_FIELDS = {
    "new": "newActions",
    "warn": "warnActions",
    "crit": "criticalActions",
    "nuke": "nukeActions",
    "total": "totalActions",
    "score": "neglectScore",
    "ghosts": "ghostActions",
}
ORG_FIELDS = tuple(field for field in PERSON_FIELDS if field != "ghosts")


def _count(summary, field, alias=None):
    value = summary.get(field)
    return nonnegative(summary.get(alias) if value is None and alias else value)


def _organization_counts(summary):
    backlog = summary.get("backlog")
    if isinstance(backlog, dict):
        summary = backlog
    total = _count(summary, "totalActions")
    fresh = _count(summary, "newActions", "new")
    crit = _count(summary, "criticalActions", "critical")
    nuke = _count(summary, "nukeActions", "nuke")
    return {
        "new": fresh,
        "warn": max(0, total - fresh - crit - nuke),
        "crit": crit,
        "nuke": nuke,
        "total": total,
        "score": _count(summary, "neglectScore"),
    }


def _personal_counts(summary):
    return {field: _count(summary, field, alias) for field, alias in PERSON_FIELDS.items()}


def _weekly_averages(days, fields):
    weeks = defaultdict(list)
    for day in days:
        key = date.fromisoformat(day["date"])
        weeks[key - key.weekday() * DAY].append(day)
    result = []
    for index, entries in enumerate(weeks.values(), start=1):
        observed = [day for day in entries if day["observed"]]
        week = {
            "index": index,
            "startDate": entries[0]["date"],
            "endDate": entries[-1]["date"],
            "observed": bool(observed),
            "observedDays": len(observed),
        }
        if observed:
            week["generatedAt"] = max(observed, key=lambda day: parse_timestamp(day["generatedAt"]))["generatedAt"]
            for field in fields:
                # Match the previous JavaScript rounding for nonnegative counts.
                week[field] = floor(sum(day[field] for day in observed) / len(observed) + 0.5)
        result.append(week)
    return result


def build_history(observations, *, month, view, time_zone, start_date, end_date, kind):
    """Build a chart for inclusive ISO date bounds, with lookback for forecasting."""
    if kind not in ("organization", "person"):
        raise ValueError("History kind must be organization or person.")
    start, end = date.fromisoformat(start_date), date.fromisoformat(end_date)
    if start > end or (end - start).days > 365:
        raise ValueError("History must cover between one day and one year.")
    organization = kind == "organization"
    normalize = _organization_counts if organization else _personal_counts
    latest = latest_daily(observations, report_timezone(time_zone))
    daily = {
        day: {
            "date": day.isoformat(),
            "observed": True,
            "generatedAt": row["generatedAt"],
            **normalize(row.get("summary") or {}),
        }
        for (_, day), (_, row) in sorted(latest.items())
        if day <= end
    }
    days = []
    for offset in range((end - start).days + 1):
        day = start + offset * DAY
        days.append(daily.get(day, {"date": day.isoformat(), "observed": False}))
    observed = [day for day in days if day["observed"]]
    result = {
        "month": month,
        "view": view,
        "timeZone": time_zone,
        "period": {"startDate": start_date, "endDate": end_date},
        "days": days,
        "weeks": _weekly_averages(days, ORG_FIELDS if organization else PERSON_FIELDS) if view == "quarterly" else [],
        "observedDays": len(observed),
        "latestGeneratedAt": observed[-1]["generatedAt"] if observed else None,
        "forecast": forecast_daily_scores(list(daily.values())),
    }
    if organization:
        result["maxActions"] = max((day["total"] for day in observed), default=0)
    return result
