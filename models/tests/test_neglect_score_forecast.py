"""Tests for the Python neglect-score model."""

import unittest

from models.neglect_score_forecast import forecast_daily_scores


class NeglectScoreForecastTests(unittest.TestCase):
    def test_projects_linear_daily_growth(self) -> None:
        result = forecast_daily_scores(
            [
                {"date": "2026-11-01", "score": 100},
                {"date": "2026-11-02", "score": 110},
                {"date": "2026-11-03", "score": 120},
            ]
        )

        self.assertTrue(result["available"])
        self.assertEqual(result["slopePerDay"], 10.0)
        self.assertEqual(result["projectedScore"], 190)
        self.assertEqual(result["direction"], "increase")
        self.assertEqual(result["confidence"], "low")

    def test_requires_three_observed_days(self) -> None:
        result = forecast_daily_scores(
            [
                {"date": "2026-11-01", "score": 10},
                {"date": "2026-11-02", "score": 20},
            ]
        )

        self.assertEqual(
            result,
            {
                "available": False,
                "reason": "At least 3 observed days are required.",
                "sampleDays": 2,
            },
        )

    def test_respects_calendar_gaps(self) -> None:
        result = forecast_daily_scores(
            [
                {"date": "2026-11-01", "score": 100},
                {"date": "2026-11-03", "score": 120},
                {"date": "2026-11-05", "score": 140},
            ]
        )

        self.assertEqual(result["slopePerDay"], 10.0)
        self.assertEqual(result["projectedScore"], 210)


if __name__ == "__main__":
    unittest.main()
