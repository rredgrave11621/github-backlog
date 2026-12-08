# Python analytics and forecast models

This folder keeps Backlog Atlas mathematical logic separate from data loading,
API handlers, and dashboard rendering so each model is easy to find and review.

## Historical analytics

The [analytics package](analytics/) selects the latest snapshot per local day,
builds the monthly, quarterly, and yearly heatmaps, and sums member scores by
current primary team. Organization, member, and team reports all call the same
forecast model directly from Python.

Use `models.analytics.build_history` or `models.analytics.build_team_forecasts`
for experiments on in-memory snapshots. Both functions return dictionaries or
lists of dictionaries with no database, network, or Node.js requirement.
History takes inclusive ISO date bounds; earlier observations are available for
forecast lookback and days after the requested period are excluded. Unobserved
days stay missing rather than being counted as zero in a weekly average.

The dashboard calls `python3 -B -m models.analytics` via
`lib/python-analytics.mjs` with JSON on stdin. The bridge starts one asynchronous
process per analytics request (including a single process for all team
forecasts), uses `PYTHON_BIN` if set, and times out after
`PYTHON_MODEL_TIMEOUT_MS` (default: 10,000 ms). Python needs IANA timezone
data; the dashboard Docker image includes it.

## Neglect-score forecast

The [`neglect_score`](neglect_score/) package contains the shared seven-day
projection used by both the organization overview and personal member
dashboards. [`neglect_score_forecast.py`](neglect_score_forecast.py) remains a
small compatibility entry point for older imports and commands.

It is a deterministic ordinary least-squares calculation over at most 14 daily
score observations. It requires at least three observed days and returns the
projected score, expected change, direction, confidence, and R-squared value.
It is not an LLM and does not run a separate training process.

Run the Python analytics and model tests with:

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
| Private dashboard JSON transport | `analytics/__main__.py` |
| Standalone forecast CLI | `neglect_score/cli.py` |
| History, heatmaps, and roster aggregation | `analytics/history.py` and `analytics/teams.py` |
| Public Python imports | `neglect_score/__init__.py` |
| Backward-compatible executable/import path | `neglect_score_forecast.py` |

To try just the forecast model from the command line:

```bash
python3 -m models.neglect_score '{"daily": [...], "horizonDays": 7}'
```

Keep mathematical code out of the CLI and Node.js bridge. That ensures model
experiments remain testable directly in Python.

The complete formula and operational limitations are documented in
[`docs/person-neglect-forecast.md`](../docs/person-neglect-forecast.md).
