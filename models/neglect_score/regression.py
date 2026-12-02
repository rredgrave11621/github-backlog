"""Data preparation and ordinary least-squares regression primitives."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date
from typing import Any, Mapping, Sequence


@dataclass(frozen=True, slots=True)
class Observation:
    """One daily score observation accepted by the regression model."""

    observed_on: date
    score: float

    @classmethod
    def from_mapping(cls, value: Mapping[str, Any]) -> "Observation":
        return cls(
            observed_on=date.fromisoformat(str(value["date"])),
            score=float(value["score"]),
        )


@dataclass(frozen=True, slots=True)
class LinearTrend:
    """The fitted line and its goodness-of-fit measurement."""

    slope: float
    intercept: float
    r_squared: float


def fit_linear_trend(observations: Sequence[Observation]) -> LinearTrend:
    """Fit score against real calendar-day distance using OLS."""

    first_day = observations[0].observed_on
    points = [
        ((observation.observed_on - first_day).days, observation.score)
        for observation in observations
    ]
    x_mean = sum(x for x, _ in points) / len(points)
    y_mean = sum(y for _, y in points) / len(points)
    x_variance = sum((x - x_mean) ** 2 for x, _ in points)
    slope = (
        sum((x - x_mean) * (y - y_mean) for x, y in points) / x_variance
        if x_variance
        else 0.0
    )
    intercept = y_mean - slope * x_mean
    residual = sum((y - (intercept + slope * x)) ** 2 for x, y in points)
    total = sum((y - y_mean) ** 2 for _, y in points)
    r_squared = 1.0 if total == 0 else max(0.0, min(1.0, 1 - residual / total))
    return LinearTrend(slope=slope, intercept=intercept, r_squared=r_squared)
