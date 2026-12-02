# Forecast models

This folder keeps Backlog Atlas prediction logic separate from data loading,
API handlers, and dashboard rendering so each model is easy to find and review.

## Neglect-score forecast

The [`neglect_score`](neglect_score/) package contains the shared seven-day
projection used by both the organization overview and personal member
dashboards. [`neglect_score_forecast.py`](neglect_score_forecast.py) remains a
small compatibility entry point for older imports and commands.

It is a deterministic ordinary least-squares calculation over at most 14 daily
score observations. It requires at least three observed days and returns the
projected score, expected change, direction, confidence, and R-squared value.
It is not an LLM and does not run a separate training process. Node.js calls it
through the JSON process bridge in `lib/neglect-score-model.mjs`.

Run the Python model tests with:

```bash
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s models/tests -p 'test_*.py'
```

Future prediction models should be implemented in Python in this directory.
Add third-party ML dependencies to a dedicated Python requirements file when a
model actually needs them; the current model intentionally uses only the Python
standard library.

### Maintenance map

| Change | File |
|---|---|
| Sample size, horizon, stability, or confidence thresholds | `neglect_score/config.py` |
| Observation parsing or ordinary least-squares math | `neglect_score/regression.py` |
| Projection, direction, confidence, or API response fields | `neglect_score/predictor.py` |
| JSON command transport used by Node.js | `neglect_score/cli.py` |
| Public Python imports | `neglect_score/__init__.py` |
| Backward-compatible executable/import path | `neglect_score_forecast.py` |

The production bridge runs the package with:

```bash
python3 -m models.neglect_score '{"daily": [...], "horizonDays": 7}'
```

Keep mathematical code out of the CLI and Node.js bridge. That ensures model
experiments remain testable directly in Python.

The complete formula and operational limitations are documented in
[`docs/person-neglect-forecast.md`](../docs/person-neglect-forecast.md).
