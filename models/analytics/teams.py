"""Aggregate forecasts by the current primary roster."""

from collections import defaultdict

from ..neglect_score import forecast_daily_scores
from .observations import latest_daily, nonnegative, report_timezone


def _login(row):
    return str(row.get("login") or "").lower()


def build_team_forecasts(observations, roster, time_zone="UTC"):
    """Build one forecast per team; each roster member contributes at most once."""
    zone = report_timezone(time_zone)
    teams = {}
    team_by_login = {}
    for member in roster:
        login = _login(member)
        if not login or login in team_by_login:
            continue
        slug = member["teamSlug"]
        team_by_login[login] = slug
        summary = teams.setdefault(slug, {
            "slug": slug,
            "name": member.get("teamName") or slug,
            "memberCount": 0,
            "currentScore": 0,
            "currentActions": 0,
        })
        summary["memberCount"] += 1
        summary["currentScore"] += nonnegative(member.get("score"))
        summary["currentActions"] += nonnegative(member.get("actions"))
    latest = latest_daily(
        (row for row in observations if _login(row) in team_by_login),
        zone,
        subject=_login,
    )
    daily_by_team = defaultdict(lambda: defaultdict(float))
    for (login, day), (_, observation) in latest.items():
        daily_by_team[team_by_login[login]][day] += nonnegative(observation.get("score"))
    for slug, team in teams.items():
        daily = [
            {"date": day.isoformat(), "score": score}
            for day, score in sorted(daily_by_team[slug].items())
        ]
        team["observedDays"] = len(daily)
        team["forecast"] = forecast_daily_scores(daily)
    return sorted(teams.values(), key=lambda team: (-team["currentScore"], team["name"].casefold()))
