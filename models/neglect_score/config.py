"""Configuration for the deterministic neglect-score forecast."""

from dataclasses import dataclass


@dataclass(frozen=True, slots=True)
class ForecastConfig:
    """All model thresholds in one reviewable, immutable object."""

    minimum_sample_days: int = 3
    maximum_sample_days: int = 14
    default_horizon_days: int = 7
    stable_minimum_points: int = 3
    stable_score_ratio: float = 0.03
    confidence_minimum_days: int = 5
    medium_confidence_r_squared: float = 0.25
    high_confidence_r_squared: float = 0.65
    method_name: str = "14-day ordinary least squares"


DEFAULT_CONFIG = ForecastConfig()
