import unittest

from models.analytics import build_history, build_team_forecasts


class HistoryTests(unittest.TestCase):
    def test_local_day_cutoff_and_lookback(self):
        def snapshot(timestamp, score):
            return {"generatedAt": timestamp, "summary": {"neglectScore": score}}

        result = build_history([
            snapshot("2026-10-31T01:00:00Z", 10),
            snapshot("2026-11-01T01:00:00Z", 20),
            snapshot("2026-11-02T01:00:00Z", 300),
            snapshot("2026-11-02T07:00:00+07:00", 29),
            snapshot("2026-11-02T06:00:00Z", 30),
            snapshot("2026-11-02T17:00:00Z", 400),
            snapshot("invalid", 500),
        ], kind="organization", month="2026-11", view="monthly",
            time_zone="Asia/Ho_Chi_Minh", start_date="2026-11-01", end_date="2026-11-02")

        self.assertEqual([day["score"] for day in result["days"]], [20, 30])
        self.assertEqual(result["forecast"]["sampleDays"], 3)
        self.assertEqual(result["forecast"]["projectedScore"], 100)

    def test_quarter_weeks_average_only_observed_days_and_round_up_halves(self):
        result = build_history([
            {"generatedAt": "2026-01-01T00:00:00Z", "summary": {"backlog": {
                "totalActions": 23, "newActions": 5, "criticalActions": 7,
                "nukeActions": 3, "neglectScore": 440,
            }}},
            {"generatedAt": "2026-01-02T00:00:00Z", "summary": {
                "totalActions": 2, "new": 1, "critical": -1, "nuke": 0,
            }},
        ], kind="organization", month="2026-02", view="quarterly",
            time_zone="UTC", start_date="2026-01-01", end_date="2026-03-31")

        self.assertEqual(result["days"][0]["warn"], 8)
        self.assertEqual(result["days"][1]["warn"], 1)
        self.assertEqual(result["days"][1]["crit"], 0)
        self.assertEqual(result["maxActions"], 23)
        first, second, *_ = result["weeks"]
        self.assertEqual((first["startDate"], first["endDate"]), ("2026-01-01", "2026-01-04"))
        self.assertEqual((first["observedDays"], first["total"], first["warn"]), (2, 13, 5))
        self.assertFalse(second["observed"])

    def test_full_leap_year_does_not_turn_missing_days_into_zero(self):
        result = build_history([], kind="person", month="2028-02", view="yearly",
                               time_zone="UTC", start_date="2028-01-01", end_date="2028-12-31")
        self.assertEqual(len(result["days"]), 366)
        self.assertEqual(result["days"][59], {"date": "2028-02-29", "observed": False})
        self.assertIsNone(result["latestGeneratedAt"])


class TeamForecastTests(unittest.TestCase):
    def test_current_roster_is_case_insensitive_and_ignores_unlisted_people(self):
        roster = [
            {"login": "Alice", "teamSlug": "devops", "teamName": "DevOps", "score": 30, "actions": 2},
            {"login": "alice", "teamSlug": "sre", "score": 30, "actions": 2},
            {"login": "BOB", "teamSlug": "devops", "score": 15, "actions": 1},
        ]
        observations = [
            {"login": login, "generatedAt": f"2026-11-0{day}T06:00:00Z", "score": score}
            for day in range(1, 4)
            for login, score in (("alice", 10 * day), ("bob", 5 * day), ("unlisted", 999))
        ]
        observations.append({"login": "ALICE", "generatedAt": "2026-11-03T05:00:00Z", "score": 50})
        team, = build_team_forecasts(observations, roster)
        self.assertEqual((team["slug"], team["memberCount"], team["currentActions"]), ("devops", 2, 3))
        self.assertEqual(team["currentScore"], 45)
        self.assertEqual(team["forecast"]["currentScore"], 45)
        self.assertEqual(team["forecast"]["projectedScore"], 150)
