"""Focused tests for maintainable model components."""

import io
import json
import unittest
from datetime import date

from models.neglect_score import ForecastConfig, forecast_daily_scores
from models.neglect_score.cli import main
from models.neglect_score.regression import Observation, fit_linear_trend


class NeglectScoreComponentTests(unittest.TestCase):
    def test_regression_is_independent_from_forecast_policy(self) -> None:
        trend = fit_linear_trend(
            [
                Observation(date(2026, 11, 1), 100),
                Observation(date(2026, 11, 3), 120),
                Observation(date(2026, 11, 5), 140),
            ]
        )

        self.assertEqual(trend.slope, 10)
        self.assertEqual(trend.intercept, 100)
        self.assertEqual(trend.r_squared, 1)

    def test_forecast_policy_can_be_overridden_without_changing_model_code(self) -> None:
        config = ForecastConfig(
            minimum_sample_days=2,
            maximum_sample_days=2,
            default_horizon_days=1,
            confidence_minimum_days=2,
            method_name="test configuration",
        )
        result = forecast_daily_scores(
            [
                {"date": "2026-11-01", "score": 90},
                {"date": "2026-11-02", "score": 100},
                {"date": "2026-11-03", "score": 110},
            ],
            config=config,
        )

        self.assertEqual(result["sampleDays"], 2)
        self.assertEqual(result["horizonDays"], 1)
        self.assertEqual(result["projectedScore"], 120)
        self.assertEqual(result["method"], "test configuration")

    def test_cli_keeps_json_transport_separate_from_prediction(self) -> None:
        output = io.StringIO()
        errors = io.StringIO()
        payload = json.dumps(
            {
                "daily": [
                    {"date": "2026-11-01", "score": 100},
                    {"date": "2026-11-02", "score": 110},
                    {"date": "2026-11-03", "score": 120},
                ],
                "horizonDays": 7,
            }
        )

        exit_code = main([payload], output_stream=output, error_stream=errors)
        result = json.loads(output.getvalue())

        self.assertEqual(exit_code, 0)
        self.assertEqual(errors.getvalue(), "")
        self.assertEqual(result["projectedScore"], 190)


if __name__ == "__main__":
    unittest.main()
