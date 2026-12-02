"""JSON command interface consumed by the Node.js application."""

from __future__ import annotations

import json
import sys
from typing import Any, Sequence, TextIO

from .config import DEFAULT_CONFIG
from .predictor import forecast_daily_scores


def _read_payload(arguments: Sequence[str], input_stream: TextIO) -> dict[str, Any]:
    raw_payload = arguments[0] if arguments else input_stream.read()
    payload = json.loads(raw_payload)
    if not isinstance(payload, dict):
        raise TypeError("Model payload must be a JSON object.")
    return payload


def main(
    arguments: Sequence[str] | None = None,
    *,
    input_stream: TextIO = sys.stdin,
    output_stream: TextIO = sys.stdout,
    error_stream: TextIO = sys.stderr,
) -> int:
    """Read JSON, run the model, and emit one JSON response."""

    try:
        model_arguments = sys.argv[1:] if arguments is None else arguments
        payload = _read_payload(model_arguments, input_stream)
        daily = payload.get("daily", [])
        horizon_days = int(
            payload.get("horizonDays", DEFAULT_CONFIG.default_horizon_days)
        )
        result = forecast_daily_scores(daily, horizon_days)
        json.dump(result, output_stream, separators=(",", ":"), allow_nan=False)
        output_stream.write("\n")
        return 0
    except (KeyError, TypeError, ValueError, json.JSONDecodeError) as error:
        print(f"Neglect-score model input error: {error}", file=error_stream)
        return 2
