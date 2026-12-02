"""Forecast orchestration and Backlog Atlas output contract."""

from __future__ import annotations

import math
from typing import Any, Mapping, Sequence

from .config import DEFAULT_CONFIG, ForecastConfig
from .regression import Observation, fit_linear_trend


def _javascript_round(value: float) -> int:
    """Match the previous JavaScript model's ``Math.round`` behavior."""

    return math.floor(value + 0.5)


def _json_number(value: float) -> int | float:
    """Keep whole scores as JSON integers for API compatibility."""

    return int(value) if value.is_integer() else value


def _direction(change: float, current_score: float, config: ForecastConfig) -> str:
    stable_threshold = max(
        config.stable_minimum_points,
        _javascript_round(current_score * config.stable_score_ratio),
    )
    if change > stable_threshold:
        return "increase"
    if change < -stable_threshold:
        return "decrease"
    return "stable"


def _confidence(sample_days: int, r_squared: float, config: ForecastConfig) -> str:
    if (
        sample_days < config.confidence_minimum_days
        or r_squared < config.medium_confidence_r_squared
    ):
        return "low"
    if r_squared < config.high_confidence_r_squared:
        return "medium"
    return "high"


def forecast_daily_scores(
    daily: Sequence[Mapping[str, Any]],
    horizon_days: int | None = None,
    *,
    config: ForecastConfig = DEFAULT_CONFIG,
) -> dict[str, Any]:
    """Forecast a score from the latest daily observations.

    ``daily`` must contain ISO dates and numeric scores. The optional immutable
    config makes thresholds explicit and lets future experiments supply a
    different configuration without modifying the production defaults.
    """

    selected_horizon = (
        config.default_horizon_days if horizon_days is None else horizon_days
    )
    sample = list(daily[-config.maximum_sample_days :])
    if len(sample) < config.minimum_sample_days:
        return {
            "available": False,
            "reason": (
                f"At least {config.minimum_sample_days} observed days are required."
            ),
            "sampleDays": len(sample),
        }

    observations = [Observation.from_mapping(value) for value in sample]
    trend = fit_linear_trend(observations)
    current_score = observations[-1].score
    projected_score = max(
        0,
        _javascript_round(current_score + trend.slope * selected_horizon),
    )
    change = projected_score - current_score

    return {
        "available": True,
        "method": config.method_name,
        "horizonDays": selected_horizon,
        "sampleDays": len(sample),
        "currentScore": _json_number(current_score),
        "slopePerDay": float(f"{trend.slope:.2f}"),
        "projectedScore": projected_score,
        "change": _json_number(change),
        "direction": _direction(change, current_score, config),
        "confidence": _confidence(len(sample), trend.r_squared, config),
        "rSquared": float(f"{trend.r_squared:.3f}"),
        "basedThrough": sample[-1]["date"],
    }
