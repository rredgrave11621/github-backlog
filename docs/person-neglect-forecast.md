# Personal and organization neglect forecasts

Backlog Atlas gives each visible organization member a dedicated dashboard at:

```text
/members?org=ORG&person=GITHUB_LOGIN
```

The dashboard combines the current deterministic backlog with a daily score/severity heat map and a seven-day neglect-score projection. The history selection, scoring, and forecast are code-driven. No LLM participates in any calculation.

The main overview applies the same calculation directly to the organization's daily total neglect scores. It does not sum or average the member projections. The organization score card keeps the latest snapshot-to-snapshot delta and displays the separate seven-day projection, expected point change, direction, and confidence beneath it.

## What the forecast means

The forecast answers one narrow question:

> If this person's recent daily neglect-score trend continues at the same average rate, approximately what will their score be seven days from the latest observation?

It does not predict whether a particular issue will close, whether someone will answer a review request, or whether future work will be assigned. It extrapolates only the already-computed neglect score.

The underlying score already includes the deterministic effects of:

- Item age and severity: NEW, WARN, CRIT, and NUKE
- GHOST status
- Repository criticality
- Assigned issues, authored pull requests, and outstanding review requests

## Data flow

1. The backlog collector reads GitHub and creates a complete snapshot approximately every 15 minutes, or after a manual refresh.
2. MariaDB stores a compact row in `person_backlog_run_summaries` for every visible member and successful run.
3. The row contains the generated time, neglect score, total actions, severity counts, GHOST count, and issue/PR/review counts.
4. The person-history API loads the requested month plus a 21-day lookback window.
5. Timestamps are converted into the configured delivery timezone.
6. If several snapshots belong to the same local calendar day, only the latest successful snapshot that day becomes a regression point.
7. The forecast uses at most the latest 14 daily points and requires at least three.

Migration `019_person_backlog_history.sql` backfills older normalized daily checkpoints. After that migration, every successful recurring refresh adds a denser per-person observation. Exact compressed reports remain the source of truth.

The API is:

```text
GET /api/snapshot/person-history?org=ORG&login=USER&month=YYYY-MM&timezone=Asia%2FHo_Chi_Minh
```

## Regression inputs

For each selected daily observation, define:

```text
(x_i, y_i)
```

where:

- `x_i` is the number of calendar days since the first selected observation.
- `y_i` is the neglect score from that day's latest snapshot.
- `n` is the number of selected daily observations, from 3 through 14.

Using calendar-day distance matters when observations are missing. For example, November 1, 2, and 5 use `x = 0, 1, 4`, not `0, 1, 2`.

The means are:

```text
x_mean = (1 / n) * sum(x_i)
y_mean = (1 / n) * sum(y_i)
```

## Slope and fitted line

The ordinary least-squares slope is:

```text
        sum((x_i - x_mean) * (y_i - y_mean))
b = ------------------------------------------------
                 sum((x_i - x_mean)^2)
```

`b` is the estimated score change per calendar day:

- `b > 0`: upward pressure
- `b < 0`: downward pressure
- `b` near zero: stable score

The intercept is:

```text
a = y_mean - b * x_mean
```

The fitted score for an observed day is:

```text
y_hat_i = a + b * x_i
```

The fitted line is used to measure trend consistency. The displayed projection is deliberately anchored to the latest real score instead of the fitted score, so the dashboard does not replace today's known state with a smoothed estimate.

## Seven-day projection

Given the latest actual score `y_latest`, the projection is:

```text
projected_score = max(0, round(y_latest + 7 * b))
change          = projected_score - y_latest
```

The lower bound prevents a negative neglect score.

### Worked example

Suppose the daily scores are:

| Day | `x` | Score `y` |
|---|---:|---:|
| November 1 | 0 | 100 |
| November 2 | 1 | 110 |
| November 3 | 2 | 120 |

Then:

```text
x_mean = 1
y_mean = 110
b      = 10 points/day
a      = 100
```

The seven-day projection is:

```text
projected_score = 120 + 7 * 10 = 190
change          = 190 - 120 = +70
```

Although these three points form a perfect line, the dashboard still reports low confidence because fewer than five days are available.

## Increase, decrease, and stable classification

Small projected movements are treated as noise. The stability threshold is:

```text
threshold = max(3, round(0.03 * y_latest))
```

Direction is assigned as follows:

```text
change > threshold   -> increase
change < -threshold  -> decrease
otherwise            -> stable
```

This prevents a large score from being labeled as increasing because of a trivial one- or two-point movement.

## Confidence and R-squared

The residual sum of squares is:

```text
SS_res = sum((y_i - y_hat_i)^2)
```

The total score variation is:

```text
SS_tot = sum((y_i - y_mean)^2)
```

The coefficient of determination is:

```text
R^2 = 1 - (SS_res / SS_tot)
```

`R^2` describes how closely recent daily scores follow the fitted line. It does not measure whether the operational assumptions behind the forecast will remain true.

Backlog Atlas maps the evidence to confidence labels:

| Condition | Confidence |
|---|---|
| Fewer than 5 observations, or `R^2 < 0.25` | Low |
| At least 5 observations and `0.25 <= R^2 < 0.65` | Medium |
| At least 5 observations and `R^2 >= 0.65` | High |

For a completely constant series, the implementation treats `R^2` as `1` and the direction as stable.

## Heat-map semantics

The personal matrix has five rows:

- SCORE: total neglect points
- NEW: actions inside the grace window
- WARN: stale actions at warning severity
- CRIT: critical stale actions
- NUKE: the oldest, highest-severity actions

Every cell is the latest successful observation for that person on that local date. Cells are not sums, averages, or maximums of the day's 15-minute scans.

## Operational limitations

- Linear regression assumes the recent average slope continues. Real work does not behave linearly.
- Severity-boundary crossings can create sudden score jumps.
- Resolving one high-scoring GHOST or NUKE item can make the score fall abruptly.
- New assignments can increase the action count without immediately increasing score because NEW actions are in the grace window.
- Missing days reduce evidence. Date gaps are respected, but the confidence label does not model every possible source of missingness.
- `R^2` measures line fit, not causal certainty.
- The projection should support prioritization, not employee-performance evaluation.

## Implementation map

- `models/neglect_score/config.py`: model thresholds and production defaults
- `models/neglect_score/regression.py`: observation parsing and OLS fitting
- `models/neglect_score/predictor.py`: projection policy and API result contract
- `models/neglect_score/cli.py`: JSON process interface
- `models/neglect_score_forecast.py`: backward-compatible Python entry point
- `lib/python-analytics.js`: asynchronous JSON runtime bridge
- `models/analytics/history.py`: personal daily selection and period aggregation
- `lib/person-history.js`: personal history API adapter and query-window export
- `lib/mariadb-report-store.js`: per-refresh persistence and history loading
- `db/migrations/019_person_backlog_history.sql`: schema and historical backfill
- `server.js`: read-only person-history API
- `public/js/app.js`: dashboard history and forecast presentation
- `public/js/core/state.js`: dashboard state and defaults
- `public/js/features/backlog/calendar.js`: shared heat-map period and rendering helpers
- `models/tests/test_neglect_score_forecast.py`: Python model unit tests
- `test/person-history.test.js`: Node.js bridge and API contract tests

