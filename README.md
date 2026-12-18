# Backlog Atlas

A scheduled GitHub accountability tool that generates a per-person backlog report, a repository test-health audit, and a deterministic GHCR vulnerability inventory. MariaDB is the operational report index; immutable JSON and Markdown remain the audit/export format.

Backlog Atlas separates **current scoring** from **historical forecasting**. Node.js collects GitHub evidence and scores each open action using a versioned policy. Python reads the resulting scores to build history charts and a seven-day projection. The forecast never changes a score, severity, or alert.

## Quick start

From the cloned repository, with Docker and Compose installed, run:

```sh
docker compose up --build
```

1. Open <http://localhost:4173>. No `.env` file, host-side Node.js, or manual database setup is needed.
2. Choose **Set up administrator** and enter the setup key printed in the Compose output.
3. Enter an organization login and its read-only GitHub token on **Home**, then choose **Add & collect**. Repeat for each organization. No GitHub token is required in `.env` or on the command line.

Edit `x-deploy` in [compose.yaml](compose.yaml) for a custom port, dashboard URL, database, or worker settings. See the [Docker operations guide](docs/installation.md) for background mode and existing installations.

For Kubernetes, see the [Helm chart](deploy/README.md).

## Contents

- [Architecture and data flow](#how-the-components-work-together)
- [Data lifecycle](#data-lifecycle)
- [Accountability and scoring](#accountability-and-scoring)
- [Seven-day forecast model](#seven-day-forecast-model)
- [Docker operations](docs/installation.md)
- [Dashboard and API boundaries](#dashboard-and-api-boundaries)
- [Generate both reports in one cycle](#generate-both-reports-in-one-cycle)
- [Deterministic three-way test execution audit](#deterministic-three-way-test-execution-audit)
- [Scheduled delivery configuration](#scheduled-delivery-configuration)
- [Google Chat and Gmail delivery](#google-chat-and-gmail-delivery)
- [Development and verification](#development-and-verification)
- [Project layout](#project-layout)
- [Troubleshooting](#troubleshooting)

## How the components work together

```mermaid
flowchart LR
    GH[GitHub API] --> BACKLOG[Backlog collection and scoring]
    GH --> CI[Workflow inventory and test-health audits]
    GHCR[GitHub Container Registry] --> SCAN[Trivy image scans]
    BACKLOG --> DATA[(MariaDB and report files)]
    CI --> DATA
    SCAN --> DATA
    DATA --> API[Node.js dashboard API]
    UI[Browser dashboard] <-->|Same-origin HTTP| API
    API <-->|JSON over stdin/stdout| PY[Python history and forecasts]
    API -. Queue manual refresh .-> BACKLOG
    DATA --> DELIVERY[Notification worker]
    DELIVERY --> CHAT[Google Chat reports and reminders]
    DELIVERY --> EMAIL[Gmail weekly reports]
```

The [browser UI](public/) renders reports and sends requests to [the Node.js server](server.js). The server owns administrator authorization and storage access; GitHub tokens, delivery credentials, and database access stay server-side. The long-running collectors and notification worker run separately from HTTP requests.

For chart and trend endpoints, Node.js queries compact history rows and invokes [the Python analytics package](models/analytics/) asynchronously via [a JSON bridge](lib/python-analytics.js). Python works on report observations; the analytics package can run without a database or network connection. Current action scoring remains in [the Node.js collector](lib/github-backlog.js).

The major runtime components are:

| Compose service | Container | Responsibility | Lifetime |
|---|---|---|---|
| `mariadb` | `backlog-atlas-mariadb` | Report index, auth state, schedules, recipient mappings, and delivery history | Long-running |
| `db-secrets` | Compose-managed | Prepares persistent MariaDB credential files before startup | One-shot |
| `db-init` | `backlog-atlas-db-init` | Applies checksum-protected schema migrations using the dashboard image | One-shot job at startup |
| `app` | `backlog-atlas-dashboard` | Serves the static UI and local JSON API on port 4173 | Long-running |
| `backlog-collector` | `backlog-atlas-backlog-collector` | Collects issues, PRs, reviews, members, owners, bot evidence, and scores every 15 minutes or on demand | Long-running |
| `ci-collector` | `backlog-atlas-ci-collector` | Inventories GitHub Actions workflow-file presence every 5 minutes | Long-running |
| `test-health-audit` | `backlog-atlas-test-health-audit` | Runs queued strict test-file, CI-wiring, and observed-runner audits manually or once per configured local day | Long-running |
| `trivy-scan` | `backlog-atlas-trivy-scan` | Discovers GHCR packages and scans the newest tagged immutable digest sequentially; supports all-package schedules and one-package on-demand scans | Long-running |
| `notification-delivery` | `backlog-atlas-notification-delivery` | Sends Google Chat reports/reminders and weekly per-person Gmail summaries | Long-running |
| `runner` | `backlog-atlas-report-runner` | Generates the complete backlog and strict test-health reports | On-demand `tools` profile |

The [component image inventory](docs/installation.md#component-images) lists the separately published dashboard, collector, auditor, notification, and Trivy images.

Named volumes survive normal container recreation:

| Volume | Contents |
|---|---|
| `backlog-data` | Immutable reports, latest-report pointers, refresh control/status files, organization registry, and private GitHub/Chat/Gmail credentials |
| `mariadb-data` | MariaDB data files |
| `db-secrets` | Database credential files generated at startup or initialized from explicit passwords |
| `trivy-cache` | Trivy vulnerability databases; each image scan uses an isolated in-memory artifact cache, while registry credentials live in a temporary directory removed after each scan |

### Continuous backlog path

One scheduled or manual backlog refresh flows through the system as follows:

1. `backlog-collector` reads the organizations connected by an administrator on Home. Every collector uses only the selected organization's token.
2. It checks GitHub's current core and Search API budgets. If the configured reserves would be crossed, it waits for reset instead of publishing a partial result.
3. `lib/github-backlog.js` enumerates repositories, token-visible members, assigned issues, authored PRs, pending review requests, comments, reviews, and timeline evidence through `gh api`.
4. `lib/repository-ownership.js` adds token-visible direct repository admins and organization team assignments. Missing GitHub permission becomes explicit `unavailable` evidence, not a guessed owner.
5. Deterministic code assigns accountable people, computes age/severity, finds the last human interaction, counts configured bot activity, marks GHOST items, and calculates scores.
6. The collector writes a timestamped JSON snapshot with mode `0600` and indexes it in a MariaDB transaction. A failed refresh does not overwrite previous snapshots.
7. While a dashboard page is open, the browser checks for a newer snapshot every minute. Home only loads the organization list and administrator status.

The normal dashboard refresh queues work instead of collecting GitHub data in the HTTP request. The API writes `/app/data/backlog-refresh-request.json`, and the worker publishes progress to `/app/data/backlog-refresh-status.json`. Both files live in the shared `backlog-data` volume. Request IDs let the browser match a completion to its request.

### Complete report-cycle path

`npm run cycle -- --org YOUR_ORG` is the authoritative two-report run:

1. Verify GitHub authentication.
2. Run `collectBacklog()` to build all repository, member, ownership, item, bot, age, severity, and score evidence.
3. Run `collectTestHealth()` against the same repository inventory to inspect test paths plus actual GitHub Actions runs, jobs, and runner steps.
4. Optionally generate deterministic English briefs from the already-computed person/item evidence.
5. Write one immutable cycle directory and its SHA-256 manifest.
6. Persist the completed backlog, test-health report, and summaries to MariaDB in one transaction.

The five-minute `ci-collector` component is intentionally cheaper and answers only “does a workflow file exist?” It does not replace the strict execution audit and cannot promote a repository to `runs-in-CI`.

### Read and delivery path

`server.js` loads the newest valid report across MariaDB and immutable files, exposes it through `/api`, and serves the dependency-free UI in `public/`. The browser never calls GitHub directly.

The notification worker reads the schedule, member roles, recipient mappings, and reminder-event ledger from MariaDB, private Google Chat and Gmail credentials from `backlog-data`, and the latest reports from the shared report loaders. Administrators explicitly classify mapped members as `developer` or `manager`; Backlog Atlas does not infer employment roles from GitHub permissions. When weekly delivery is due and the backlog is fresh, Google Chat receives its organization message, leaderboard, and mapped per-person thread. Enabled developer work emails receive one personal report card: all severity and work-type totals followed by NUKE and CRIT actions ranked by points. Enabled manager work emails receive two separate messages: the organization member ranking with exactly one highest-scoring item per person, plus the manager's own personal report card. A manager with no open actions still receives a zero-action all-clear personal card. Gmail is weekly-only and never receives priority reminders or acknowledgement lifecycle mail. Google Chat handles the continuous reminder stream. Unique delivery keys and persisted send history prevent duplicates after restarts.


## MariaDB storage

The official Node.js MariaDB connector uses a bounded connection pool. All tables use InnoDB, `utf8mb4`, foreign keys, and UTC timestamps. The initial schema is [db/migrations/001_initial.sql](db/migrations/001_initial.sql).

The complete relationship model, write/read paths, retention rules, lossless compaction procedure, and optional future cold-archive design are documented in [docs/database-design.md](docs/database-design.md). The personal dashboard's daily history selection, regression equations, confidence rules, and limitations are documented in [docs/person-neglect-forecast.md](docs/person-neglect-forecast.md).

For Docker, database settings are grouped under `x-deploy.database` in [compose.yaml](compose.yaml). Follow the [external database setup](docs/installation.md#external-mariadb) to store credentials privately and migrate existing data.

When running without Compose, set the container's runtime environment directly. For example:

```text
STORAGE_DRIVER=mariadb
MARIADB_HOST=mariadb
MARIADB_PORT=3306
MARIADB_DATABASE=backlog_atlas
MARIADB_USER=backlog_atlas
MARIADB_PASSWORD_FILE=/path/to/app-password
MARIADB_CONNECTION_LIMIT=6
MARIADB_REQUIRED=true
```

Run the migration command from a network-authorized deployment job:

```bash
npm run db:migrate
npm run db:import -- --data-dir data
```

`db:init` combines both operations. Migrations are ordered, checksum-protected, and serialized with a MariaDB advisory lock. The importer is idempotent; legacy test-health artifacts with incomplete classifications are rejected while their valid backlog half can still be indexed.

The health endpoint, `GET /api/health`, reports database connectivity. With `MARIADB_REQUIRED=true`, a disconnected database makes the endpoint return HTTP 503. Backlog refresh request and status files remain on the shared volume; the `refresh_requests` table is not the active backlog queue.

## Data lifecycle

**Reports do not move to an archive or expire after 30 or 90 days.** Backlog Atlas keeps the original snapshot history; it saves storage by compressing exact reports and indexing detailed items less frequently.

### From GitHub to stored history

1. **Collect.** A scheduled or manual run reads GitHub, scores the open actions under the active policy, and creates a timestamped JSON snapshot on the `backlog-data` volume. When work closes, it stops appearing as open in later snapshots. Earlier snapshots still show what was open at that time.
2. **Store.** When MariaDB is enabled, a transaction records the run, its policy version, the exact report and summary rows. The run becomes `completed` with the rest of that transaction. A database write failure rolls back its database changes; the separate file copy may already exist.
3. **Read.** The current dashboard reads the newest valid snapshot and compares it with the preceding one. History charts read compact summary rows instead of decompressing every report. Python selects the latest observation per **local** calendar day for charts and forecasts; it does not overwrite the stored samples.

| Representation | What is kept | What reads it |
|---|---|---|
| Exact report — `backlog_reports` | One full gzip-compressed JSON payload per completed backlog run, with SHA-256 of the uncompressed JSON | Latest report, snapshot comparisons, and point-in-time retrieval |
| Summary history — `backlog_run_summaries`, `person_backlog_run_summaries` | Organization totals and per-person score and action counts for each completed run; visible members with no actions receive a zero observation | Heatmaps and the [seven-day forecast](#seven-day-forecast-model) |
| Detailed relational index — `backlog_items`, `accountability_actions` | The first eligible detail checkpoint per organization per **UTC** day during normal collection | Queries that need individual work items and the people responsible for them |
| Timestamped JSON files — `backlog-data` | File snapshots and report artifacts, separate from the database | Exports, legacy import, and fallback for applicable snapshot reads |

For example, if an organization's first successful run of a UTC day is at 02:00 and another finishes at 02:15, both runs retain a full report and summary rows. Only the 02:00 run needs the detailed index in normal collection. The 02:15 report remains readable even though its detailed rows were never duplicated.

### Retention and older snapshots

There is no automatic 30-day or 90-day deletion or cold-storage move for report history. Select a past period in the dashboard to see historical summaries. To recover the **exact** list of work at a particular collection time, use the timestamped JSON file or the exact report attached to that MariaDB run. For compressed reports, the reader decompresses the payload, verifies SHA-256 when present, then parses the JSON. The main dashboard's latest-snapshot endpoint is not an arbitrary-timestamp snapshot browser.

### Lossless compaction and backups

Older installations can compact legacy data in resumable batches:

```bash
docker compose --profile maintenance run --rm db-compact
```

The compactor compresses legacy JSON and verifies the replacement before clearing the uncompressed copy. Where several legacy detail checkpoints exist for one organization and UTC day with compressed reports and stored hashes, it keeps the newest of those checkpoints and removes redundant derived rows. Exact report payloads and summary history stay in MariaDB. InnoDB can reuse the freed space; the host's database files may not immediately shrink.

Back up `mariadb-data`, `db-secrets`, and `backlog-data` securely. Keeping data in Docker volumes across deployments does not protect it from disk loss or accidental volume deletion. See the [database design](docs/database-design.md) for table relationships, verification, and the proposed (not implemented) cold archive.

To reclaim space from raw Trivy reports, preview the cleanup with `docker compose run --rm --no-deps trivy-scan node scripts/prune-container-artifacts.js`. Add `--apply` to permanently remove eligible files. This keeps the newest successful raw scan per package and platform, the latest full scan, and files touched in the previous 24 hours. Only superseded files linked to stored scan runs are eligible; MariaDB findings and backlog files are unchanged. For daily cleanup, set `CONTAINER_SCAN_PRUNE_ARTIFACTS=true` and recreate `trivy-scan`.

## Run the draft

```bash
npm start
```

Open <http://localhost:4173>. Home lists saved organizations and links to their backlog reports. To set up a fresh instance with Docker, follow the [Quick start](#quick-start).

## Dashboard and API boundaries

The dashboard has six user-facing areas:

- **Home** — the default `/` page for choosing a saved organization or connecting a new one as an administrator; dashboard navigation and report requests stay out of the way until opening an organization
- **Backlog** — `/backlog` or `/backlog?org=ORG` for organization totals, ranking, filters, severity transitions, trends, and per-person queues
- **Members** — `/members` for active GitHub members, team assignments, and personal reports
- **Organization** — `/organization` for repository metadata, token-visible ownership evidence, backlog totals, policy tier, test health, and image risk
- **Repository health** — a dedicated, bookmarkable `/repository-health` page with two deterministic subsections: exact `runs-in-CI`, `present-but-not-running`, and `no-tests` classifications, plus digest-pinned Trivy findings for the newest tagged GHCR package version. Image results include CRITICAL/HIGH counts, CRITICAL/HIGH-only fixable totals, explicit no-fix-patch evidence, failures, and one-package or all-package manual scans. Automatic scanning uses a configurable 12-hour per-package cooldown by default, selects the oldest expired package, runs one package at a time, and publishes each result immediately.
- **Settings** — a dedicated, bookmarkable `/settings` page for weekly report timing, Google Chat reminder control, Google Chat webhook, Gmail account, personal sample sends, member roles, and recipient mappings

The browser is a view/controller over stored reports. Collection credentials remain on the server/worker side, and the browser never makes direct GitHub API calls.

Image Security refreshes the token-visible GHCR package list separately from Trivy (about hourly). It lists one row per package, not one per tag or digest. **Scanned**, **Failed**, **Not yet scanned**, and **No tagged image** are distinct states. Packages without a scan result are eligible for the one-package cooldown queue; packages no longer in the visible inventory leave the current view without deleting historical results.

The dashboard loads image counts without vulnerability details (`/api/container-security/latest?org=ORG&view=summary`). **View** loads findings for one package at its exact scan time. The existing endpoint without `view=summary` still returns the full report for automation. Team projections are loaded when opening the Members directory.

Trivy allows 15 minutes per image by default. Set `CONTAINER_SCAN_TIMEOUT_MINUTES` (1–60) and recreate `trivy-scan` to adjust it. This does not change the scan cooldown.

Important endpoints:

| Method | Endpoint | Purpose |
|---|---|---|
| `GET` | `/api/health` | Process and MariaDB health |
| `GET` | `/api/policy` | Active public scoring/test policy |
| `GET` | `/api/snapshot/latest?org=ORG` | Latest backlog plus recalculated metrics and trends |
| `GET` | `/api/snapshot/calendar?org=ORG&month=YYYY-MM&timezone=TZ` | Organization daily severity history |
| `GET` | `/api/snapshot/person-history?org=ORG&login=USER&month=YYYY-MM&timezone=TZ` | Daily personal score/severity history and deterministic seven-day trend |
| `GET` | `/api/snapshot/team-forecasts?org=ORG&timezone=TZ` | Current-roster team totals and deterministic seven-day trends |
| `GET` | `/api/test-health/latest?org=ORG` | Latest strict three-way test audit |
| `GET/POST` | `/api/test-health/audit?org=ORG` | Read audit status or queue an admin-only manual audit |
| `PUT` | `/api/test-health/audit/schedule?org=ORG` | Save the admin-only daily time/timezone schedule |
| `GET` | `/api/ci-inventory/latest?org=ORG` | Latest workflow-presence inventory |
| `GET` | `/api/organizations` | Registered organizations |
| `GET` | `/api/backlog/refresh/status` | Refresh-worker status |
| `POST` | `/api/backlog/refresh` | Queue an on-demand organization refresh |
| `GET/POST/DELETE` | `/api/admin/session` | Inspect, create, or end an admin session |
| `POST` | `/api/admin/setup` | Create the first administrator |
| `GET/PUT/DELETE` | `/api/github-auth` | Inspect, save/verify, or disconnect the GitHub credential |
| `GET/PUT` | `/api/schedule` | Read or update the delivery schedule |
| `GET/PUT/DELETE` | `/api/google-chat` | Inspect, save, or remove the Chat webhook |
| `PUT` | `/api/google-chat/recipients` | Save GitHub-login to work-email/Google Chat identity mappings |
| `POST` | `/api/google-chat/test` | Send a bounded Chat webhook test |
| `POST` | `/api/google-chat/overall` | Send the current overall report and leaderboard |
| `GET/PUT/DELETE` | `/api/gmail` | Inspect, verify, or remove Gmail SMTP settings |
| `POST` | `/api/gmail/person-sample` | Send the highest-action person's real report to the configured sample recipient |
| `POST` | `/api/gmail/manager-sample` | Send the real manager member-ranking report to the configured sample recipient |

`GET /api/backlog` remains as a legacy live endpoint.

## Connect live GitHub data

Start with `docker compose up --build`, create the administrator on Home, and connect each organization there. Administrators can choose **⋮ → Change credential** next to a saved organization. **Remove organization** disconnects its token and stops scheduled work and delivery; reports remain available by their existing links, and the organization can be reconnected later. Tokens are stored in private files on `backlog-data`.

The server uses `gh api` internally for read-only GitHub calls. It does not accept a GitHub token from Docker environment variables or a preauthenticated CLI session.

## Generate both reports in one cycle

After connecting the organization in the UI, this optional command regenerates the per-person backlog and repository test-health audit together:

```bash
docker compose --profile tools run --rm runner npm run cycle -- --org YOUR_ORG
```

Each cycle writes:

- `backlog.json` — deterministic issues, authored PRs, review requests, ages, last-human evidence, GHOST flags, and scores
- `test-health.json` — deterministic repository trees, detected tests, CI test commands, latest GitHub Actions runs, and health states
- `summaries.json` — deterministic English person briefs
- `backlog.md` and `test-health.md` — rendered human-facing reports
- `manifest.json` — artifact boundaries, byte sizes, and SHA-256 hashes

The complete cycle is under `data/cycles/<cycle-id>/`. Compatibility copies of the latest backlog and test-health JSON are written to `data/` for the dashboard APIs.

Use `--no-summaries` to skip the person briefs. Run `npm run cycle -- --help` for all options.

## CI workflow inventory — presence only

To inventory GitHub Actions workflow presence across every organization repository without inspecting tests or runs:

```bash
npm run ci-inventory -- --org YOUR_ORG
```

A repository is `has-workflow` only when its complete default-branch tree contains at least one file directly under `.github/workflows/` ending in `.yml` or `.yaml`. Otherwise it is `no-workflow`. The report records every matching path and refuses to publish if a repository tree is truncated or unreadable.

The presence-only inventory remains available from `GET /api/ci-inventory/latest` for automation and diagnostics. The main dashboard now uses the stricter test-health report described below, because finding a workflow file does not prove that tests execute.

### Five-minute automatic refresh

The `ci-collector` Docker service runs one inventory immediately and then repeats five minutes after each completed attempt. Failed attempts leave the last valid report untouched. The browser polls the latest full test-health artifact every five minutes, so a newly generated report cycle appears without a page reload; it does not rerun the API-expensive full audit every five minutes.

After connecting the organization on Home, follow the worker with:

```bash
docker compose logs -f ci-collector
```

The interval defaults to `300` seconds and can be changed with `CI_REFRESH_SECONDS` (minimum 60 seconds).

### Manual and configurable daily strict audit

The **Test health** panel has two separate controls for the expensive, evidence-complete audit:

- **Run audit now** queues one durable MariaDB request. Repeated clicks reuse the pending/running request instead of overlapping scans.
- **Daily audit** accepts a local time and IANA timezone. The scheduler creates at most one request per organization and local calendar date after that time.

The `test-health-audit` worker polls the queue every 30 seconds, enumerates all repositories, detects matched test files and CI test commands, then inspects the latest default-branch GitHub Actions jobs and runner steps. The UI shows queued/running progress and loads the new report when it completes. If any repository has incomplete GitHub evidence, the run is marked failed and the previous valid report remains visible; no guessed classification is published.

Manual execution and schedule changes require an administrator session because a full organization audit can consume many GitHub API requests. Reading audit state and the last completed report remains public. Configure worker polling with `TEST_HEALTH_AUDIT_POLL_SECONDS` (10–3600) and parallel repository collection with `TEST_HEALTH_CONCURRENCY` (1–12).

### Fresh backlog automation and on-demand refresh

The `backlog-collector` service collects stale issues, authored pull requests, and unanswered review requests immediately at startup and then 15 minutes after every completed attempt. The longer cadence protects GitHub's 30-request-per-minute Search API budget while the CI workflow inventory remains on its separate five-minute schedule.

Before every scan, the worker reads GitHub's current rate-limit counters. By default it starts only when at least 1,150 core requests and 6 search requests remain, leaving reserves of 750 core and 5 search requests after the estimated scan cost. When budget is low, it defers until GitHub's reset time instead of publishing incomplete data.

The ↻ button requests a fresh server-side collection and follows its status until the new snapshot is ready. Concurrent clicks do not start overlapping scans. The app container has no GitHub token: refresh requests and worker status travel through the shared data volume.

Use **Home → Add organization → Add & collect** to register another organization. The dashboard sends the organization to the authenticated worker, waits for a successful collection, and only then saves it. Saved organizations appear on Home and are refreshed in subsequent scheduled cycles. The token must have read access to every organization you add.

Relevant local endpoints:

```text
GET  /api/organizations
POST /api/backlog/refresh
GET  /api/backlog/refresh/status
```

Configure the cadence with `BACKLOG_REFRESH_SECONDS` (minimum 300), and the protected budget with `BACKLOG_CORE_RESERVE` and `BACKLOG_SEARCH_RESERVE`.

## Collect only the backlog snapshot

Connect the organization on Home first. The optional command below uses the token already saved on the shared Docker volume:

```bash
docker compose --profile tools run --rm runner npm run collect -- --org YOUR_ORG
```

Or start with one or more repositories:

```bash
docker compose --profile tools run --rm runner npm run collect -- --repo YOUR_ORG/itim
docker compose --profile tools run --rm runner npm run collect -- --repo YOUR_ORG/api --repo YOUR_ORG/console
```

Snapshots are written to `data/*.json` with file mode `0600` and are ignored by Git. They include:

- Active repository inventory and criticality policy
- Organization members visible to the authenticated token, including members with zero stale actions
- Per-person issues, authored PRs, and outstanding review requests
- NEW items in the 0–6 day grace window, tagged separately and scored at zero
- General PR comments, submitted reviews, and inline review comments, with deterministic Qodo/CodeRabbit actor counts used for GHOST detection and dashboard sorting
- Deterministic severity and neglect scores
- Collection query, truncation warning, and failed-detail diagnostics

Use `--stdout` for pipelines or `--out path/report.json` for an explicit destination. Run `npm run collect -- --help` for every option.

When the web app starts, it automatically loads the newest valid snapshot across MariaDB and the immutable `data/` files. No sample preview is loaded when collected data is unavailable. The snapshot endpoint is read-only:

```text
GET /api/snapshot/latest
GET /api/snapshot/latest?org=YOUR_ORG
```

The endpoint recalculates unique-item versus accountability-action metrics, performs a GHOST and identity audit, and compares the newest snapshot with the previous snapshot from the same organization. With only one snapshot, trend status is `baseline`; the next collection produces real score deltas, new work, resolved work, severity escalation, and new GHOST counts.

The backlog toolbar can filter to **Bot activity** and sort people and their PR/review items by **Bot comments**. Bot identities and counts are collected in code from issue comments, submitted reviews, and inline pull-request review comments. Comment bodies are never stored; only actor, interaction type, timestamp, and GitHub URL are retained as evidence.

## Scoring and repository policy

All thresholds, points, GHOST bot logins, multipliers, and repository classifications live in [config/backlog-policy.json](config/backlog-policy.json). The file is validated when the server or collector starts; invalid policy prevents startup rather than silently producing incorrect scores.

After changing policy, collect a fresh snapshot so the stored item scores reflect the new rules. Docker Compose mounts `./config` read-only into both the dashboard and collector containers. The active public policy is available at `GET /api/policy`.

## Accountability and scoring

The scoring unit is one **accountability action**. A tracked issue contributes one action per assignee, a tracked PR contributes one action for its author, and each pending PR review contributes one action for the requested user or team. Unassigned issues and PRs without a usable author go into shared queues. A PR can be one unique work item and still contribute several action scores.

### How age becomes severity

`age = max(0, floor((collection_time - reference_time) / 24 hours))`

| Action | Reference time and inclusion rule |
|---|---|
| New issue or authored PR | Creation time during the initial grace window. |
| Older issue or authored PR | Last GitHub update. The action is tracked only after its last update reaches the configured stale threshold (default: 7 whole days). |
| Pending review | Latest matching `review_requested` event for that user or team; falls back to PR creation time when no matching event is available. |

| Age, using the default policy | Severity | Base points |
|---:|---|---:|
| 0–6 days | NEW | 0 |
| 7–29 days | WARN | 8 |
| 30–89 days | CRIT | 25 |
| 90+ days | NUKE | 60 |

An exact repository name of `itim` raises the minimum severity to CRIT **after** the NEW grace window; it still reaches NUKE at day 90. These defaults come from [`config/backlog-policy.json`](config/backlog-policy.json).

### How severity becomes points

```text
action_score = 0                                                    if NEW
action_score = Math.round(base_points × repo_factor × ghost_factor)  otherwise

person_score = sum of that person's action scores
org_score    = sum of all action scores, including shared queues
```

- **Repository factor:** standard repositories ×1; `itim` ×2; lenient repositories ×0.5. Lenient names match configured tokens such as `internal`, `sandbox`, or `lab`, separated by a dash, underscore, or dot (or as the whole name).
- **GHOST factor:** ×1.75 when at least one configured bot interaction is observed and no human reply is observed in the collected comments and review evidence; otherwise ×1. Missing or incomplete interaction evidence is tracked separately.
- **Rounding:** round once per action after applying both factors, then sum the rounded scores.

| Example action | Calculation | Score |
|---|---|---:|
| Standard action aged 12 days | WARN: `8 × 1 × 1` | 8 |
| Standard GHOST action aged 45 days | CRIT: `round(25 × 1 × 1.75)` | 44 |
| GHOST action in `itim` aged 12 days | CRIT floor: `round(25 × 2 × 1.75)` | 88 |
| Lenient repository action aged 100 days | NUKE: `60 × 0.5 × 1` | 30 |

The organization score sums responsibilities, not distinct GitHub issues and PRs. The separate unique-work-item count deduplicates by repository and item number. Member-team totals use the current primary roster so a secondary team association does not add the same member's score again.

## Seven-day forecast model

The Python model answers: **If the recent score trend continues, what might the score be seven days after the latest observation?** It uses ordinary least squares (OLS) and refits to the available history when requested. It does not predict issue closures or individual behavior.

1. Convert snapshot timestamps to the requested timezone and keep the latest observation per local calendar day. Missing days are not filled with zeros.
2. Use the most recent **3–14 observed days**. For organization and member views, the query includes a 21-day lookback before the selected period; observations after the period are excluded. Quarterly charts display weekly averages of observed days, but the forecast still uses daily points.
3. Fit score `y` against elapsed calendar days `x`. For example, days 1, 2, and 5 become `x = 0, 1, 4`; the gap is preserved.

```text
slope = Σ[(xᵢ − mean(x)) × (yᵢ − mean(y))] / Σ[(xᵢ − mean(x))²]
intercept = mean(y) − slope × mean(x)
fitted_score(x) = intercept + slope × x

projected_score = max(0, round(latest_actual_score + 7 × slope))
projected_change = projected_score − latest_actual_score
stable_band = max(3, round(0.03 × latest_actual_score))
```

The fitted line estimates the slope and R², but the projection starts from the **last actual score**. Direction is increasing above the positive stable band, decreasing below its negative, and stable within it. For example, scores of 100, 110, and 140 on days 1, 2, and 5 give a slope of +10 points/day and a seven-day projection of **210** from the latest actual score of 140.

| Sample and fit | Confidence label |
|---|---|
| Fewer than 3 observed days | No projection |
| 3–4 days, or R² below 0.25 | Low |
| At least 5 days and 0.25 ≤ R² < 0.65 | Medium |
| At least 5 days and R² ≥ 0.65 | High |

`R² = 1 − Σ(yᵢ − fitted_score(xᵢ))² / Σ(yᵢ − mean(y))²`. The model treats a constant score series as R² = 1 and clamps other results to 0–1. R² measures fit to **past** data; the labels are not probabilities or prediction intervals. A closure, severity jump, or roster change can move the score abruptly.

Organization projections use organization scores directly; they are not the sum of member projections. Team projections use the current primary-team roster, summing each member's latest available score per local day. They do not reconstruct past team assignments.

See the [detailed forecast methodology](docs/person-neglect-forecast.md), [regression implementation](models/neglect_score/regression.py), and [model defaults](models/neglect_score/config.py).

## Organization member directory

The dashboard’s top-level **Members** navigation opens `/members`, a directory separate from the repository-focused **Organization** page. It lists every member returned by `GET /orgs/{org}/members`, joins members to their deterministic stale-action count and neglect score, and keeps zero-backlog members visible. Personal dashboards use `/members?person=LOGIN`; older organization person links are normalized to this route. During the same collection, Backlog Atlas reads every token-visible organization team and `GET /orgs/{org}/teams/{team_slug}/members`. The directory groups members by one primary display team while retaining all visible memberships on each member card.

Primary-team selection is deterministic and does not use prediction: an administrator override wins; otherwise the first visible GitHub team in name/slug order is used; a member with no visible team evidence is placed in the **Outsource** fallback category. Outsource is a dashboard grouping and is not presented as a GitHub-reported membership. Administrators can choose or clear the override under **Settings → Member teams, roles & delivery identities**. Clearing it restores automatic grouping. The override stores only a team slug in `google_chat_recipients.primary_team_slug`; GitHub remains the source of truth for the complete multi-team membership list. If the token cannot enumerate a team, the snapshot marks team evidence incomplete instead of guessing a GitHub classification.

**Outsource** also includes accounts with open backlog actions that were not returned in the visible organization roster. They appear separately under **Not in visible roster** and contribute to the Outsource score, severity totals, and forecast. This does not verify their GitHub membership or change the settings roster. Unassigned work and shared team queues are excluded.

For Backlog Atlas categorization, the token-visible GitHub `CI` team is treated as an alias of `SRE`. CI memberships and saved CI primary overrides appear under SRE, duplicate CI/SRE memberships collapse to one association, and CI is not rendered as a separate dashboard or settings category. The alias behaves like a normal membership and does not automatically make SRE primary; the standard administrator-override-then-alphabetical selection still applies. This display rule does not rename or delete the actual GitHub team.

The directory renders compact, collapsible team summaries ordered by current neglect score. A member appears in the **Primary members** section of their selected display team and also appears in the **Secondary members** section of every other GitHub team they belong to; each occurrence retains the member’s individual neglect score. The summary’s total, actions, and seven-day projection remain primary-roster-only so a multi-team member is never double-counted in organization accountability totals. The subtitle also reports linked points across primary and secondary associations as contextual—not additive—risk.

The projection aggregates each member’s latest daily score under the **current** primary-team roster and passes those daily totals through the same deterministic Python ordinary-least-squares model used by the organization and personal dashboards. It requires at least three observed days; it does not attempt to infer historical team membership.

For each member, the collector checks organization contribution activity over the previous 365 days. A member with no observed organization commits, issues, pull requests, reviews, or collected human comments is temporarily hidden until activity returns. If GitHub does not expose enough activity evidence, the status is `unknown` and the member remains visible.

GitHub may omit hidden memberships unless the token and authenticating user have sufficient organization access. The dashboard therefore labels the count as **token-visible** and stores the API visibility warning in the snapshot rather than claiming the list is universally complete.

## Repository directory

The **Repositories** navigation lists every repository returned by the organization inventory, including repositories with no tracked backlog. It joins repository metadata, deduplicated open work, accountability actions, neglect score, criticality policy, and the latest test-health classification without making another browser-side GitHub request.

Filters cover active repositories, repositories with tracked backlog, and archived repositories. Sorting supports name, neglect score, open work, and test-health gaps. Clicking a repository name opens that repository on GitHub; clicking the arrow button opens the internal detail modal with state, ownership, test evidence, and highest-priority work.

## English backlog summaries

Backlog briefs are generated locally from tracked items and scores. When the dashboard loads an older snapshot, it regenerates the brief without rewriting stored history. Python forecasts continue to use historical scores.

## Deterministic three-way test execution audit

Every organization repository—including archived repositories and forks—is assigned exactly one report classification:

- `runs-in-CI` — unit/integration test files exist and a matching, non-skipped test step was observed in the latest default-branch GitHub Actions runner execution; a failed test step still counts as executed
- `present-but-not-running` — test files exist, but no matching runner execution was observed; merely finding a workflow file or test command does not count
- `no-tests` — a complete default-branch tree contains no files matching the explicit unit/integration test rules

Repository trees, CI files, workflow runs, jobs, and individual runner steps are read through `gh api`. Path, command, and runner-step patterns live in `config/backlog-policy.json`. External CI configuration is recorded, but without GitHub Actions runner-step evidence it is conservatively classified as `present-but-not-running`.

Strict evidence mode is the default. If any repository tree, CI file, workflow metadata, run, or job evidence required for classification cannot be read, the cycle fails without writing a guessed three-way report.

The latest deterministic test-health JSON is available from `GET /api/test-health/latest` after the first full cycle. The dashboard exposes three filters (`Runs in CI`, `Tests not integrated`, `No tests`) and shows, per repository, detected suite kinds and file paths, CI configuration and command evidence, observed runner steps, and the deterministic reason for the classification.

## Scheduled delivery configuration

The dashboard's **Settings** page (`/settings`) lets you choose the weekly report day, time, and timezone, and enable Google Chat priority reminders separately. The selected timezone controls weekly delivery, the reminder work window (Monday–Friday, 08:00–17:30), and displayed timestamps. Existing schedules without timezone data default to `Asia/Ho_Chi_Minh`. With MariaDB configured, the schedule is saved to `delivery_schedules` and mirrored to the shared data volume for rollback compatibility. It is available through:

```text
GET /api/schedule
PUT /api/schedule
```

Schedule changes require an authenticated dashboard administrator. Weekly delivery can be armed after Google Chat or Gmail is configured. Priority reminders require Google Chat because Gmail is weekly-only. One schedule controls the weekly cycle for both channels.

## Google Chat and Gmail delivery

The `notification-delivery` service supports two independent channels. Google Chat uses an incoming Space webhook and keeps its weekly organization report, leaderboard, mapped per-person messages, and reminder stream in Chat. Gmail uses authenticated Gmail SMTP with a Google App Password and sends one multipart HTML/plain-text personal backlog per enabled work-email mapping during the weekly cycle.

Gmail report links use `BACKLOG_DASHBOARD_URL` as their base. Personal cards open `/members?org=ORG&person=LOGIN`. The manager card opens `/backlog?org=ORG`, and each ranked member links directly to their personal dashboard. The base URL must be reachable by recipients.

Each cycle begins with the colorful organization summary, followed by a deterministic top-three human neglect leaderboard in the same thread. Shared queues and bot identities are excluded. Every ranked entry names its highest-scoring stale item and adds a short English remark based on the item evidence.

1. Create a Space and add the intended team members.
2. In Google Chat, open **Apps & integrations → Add webhooks** and copy the webhook URL.
3. Sign in as a dashboard administrator and open **Settings** from the sidebar.
4. Save the masked webhook URL. Saving does not send a message.
5. Add a numeric Google Chat user ID for each GitHub member who should be mentioned.
6. Use **Send test** to make the first external post.
7. Enable scheduled delivery and save the weekday/time.

The webhook is stored as `/app/data/google-chat-webhook` with mode `0600` in the private `backlog-data` volume and is never stored in MariaDB or returned to the browser. Cross-channel recipient mappings and idempotent delivery history are stored in MariaDB. A mapping may contain a work email, Google Chat numeric user ID, or both. Weekly Gmail sends use the mapped work email; the Gmail configuration's sample recipient is used only by the explicit highest-count sample action. Disconnecting Google Chat leaves weekly delivery armed when Gmail is connected but disables reminders because Gmail never sends them.

The worker waits for a backlog snapshot no older than `NOTIFICATION_MAX_SNAPSHOT_AGE_MINUTES` (30 by default). Its unique key is organization plus local calendar week/day, so container restarts cannot produce a second scheduled delivery for the same date. People are mentioned in Google Chat only when they have an enabled numeric Chat ID and open actions.

### Continuous WARN/CRIT/NUKE reminders

The reminder switch enables a bounded workday stream: Monday–Friday from 08:00 inclusive until 17:30 exclusive in the schedule timezone. NEW work remains in the weekly report only. WARN actions are eligible for up to two bounded digests at two and five days after the selected weekly report day; an occurrence outside the workday window is skipped. CRIT actions become eligible 120 minutes after their previous logical reminder, and NUKE actions become eligible after 60 minutes. The organization emits no more than one logical priority reminder per 60 minutes. Manual channel tests and the separately scheduled weekly report are not restricted by this reminder window.

For every due CRIT or NUKE action, code calculates `dueRatio × scoreFactor × ageBoost × fairness`. `dueRatio` is elapsed minutes divided by the level interval; `scoreFactor` is `1 + itemScore / 60`; `ageBoost` grows from 1 to 2 as an item moves beyond its severity threshold; and `fairness` is `1 / (1 + reminders sent to that person in the previous six hours)`. The highest result wins, with a stable hash used only to break exact ties. The existing item score already contains severity, GHOST, and repository-criticality effects. Shared queues, bots, NEW, and WARN actions are excluded from the individual priority queue.

One unique database delivery key is claimed before every fanout, and each successful logical priority send is recorded in `priority_reminder_events`, so restarts and overlapping polls cannot bypass the global or same-item interval. Every Google Chat reminder is an independent top-level message. The Chat client serializes requests at least 1.1 seconds apart and retries HTTP 429, server, and transient network failures with bounded exponential backoff. Reminder selection, timing, and message evidence are deterministic; no LLM participates.

Each CRIT/NUKE reminder includes an **Acknowledge for 24h** control. Google Chat uses an `openLink` card button when `BACKLOG_DASHBOARD_URL` is HTTPS; for an internal HTTP dashboard it emits a normal Chat hyperlink instead, because Google Chat upgrades card-button HTTP targets to HTTPS. The control opens `/acknowledge` on the configured dashboard, where the user confirms the action before any state changes. The link contains a signed, expiring bearer token scoped to the exact organization and accountability action. Backlog Atlas stores only the resulting acknowledgement—not the token—and excludes that action from reminder selection until `snoozed_until`. If GitHub still reports the action after 24 hours, its normal CRIT/NUKE interval resumes automatically.

The signing key is generated automatically on first use and stored at `/app/data/acknowledgement-secret` with file mode `0600` in the shared private Docker volume. Treat acknowledgement links as bearer links: anyone who receives one can pause that exact action, but cannot alter the signed owner, repository, type, number, or snooze duration. A `GET` only validates and displays the confirmation page; the MariaDB write happens through an explicit `POST`, preventing link-preview crawlers from acknowledging reminders.

The first successful acknowledgement posts one Google Chat confirmation in the original reminder thread when the signed reminder contains a thread key. Gmail does not receive acknowledgement mail. Reopening the page or replaying the same POST while the acknowledgement is active neither extends the window nor sends duplicate confirmations. Since this is a bearer-link flow rather than channel OAuth, confirmation text says the reminder was acknowledged *for* the mapped owner and does not claim the clicker's identity was verified.

When the 24-hour window expires, the notification worker checks it during the next workday reminder window. If the exact action is gone or is no longer CRIT/NUKE, the acknowledgement is closed silently. If it remains CRIT/NUKE, the worker sends one **Acknowledgement expired · still unresolved** Google Chat message, marks the expiry notification complete, and resumes normal priority reminders. Failed expiry sends are released for retry after 15 minutes within a later work window. The expiry notice is also recorded as a logical priority send, so the global 60-minute gap prevents an ordinary reminder from following immediately.

Everything posted in the Space is visible to all Space members. Treat the webhook URL as a password and rotate it from Google Chat if it is ever exposed.

Admin-protected delivery-settings endpoints:

```text
GET|PUT|DELETE /api/google-chat
PUT            /api/google-chat/recipients
POST           /api/google-chat/test
POST           /api/google-chat/overall
GET|PUT|DELETE /api/gmail
POST           /api/gmail/person-sample
PUT            /api/schedule
```

### Gmail setup

1. Enable 2-Step Verification on the Google account used as the sender.
2. Create a Google App Password for Backlog Atlas. Do not enter the account's normal password.
3. In **Settings → Gmail**, enter the sender account, 16-character App Password, and your sample-recipient email.
4. Select **Save changes**. First setup and sender/App Password changes verify SMTP authentication without sending mail. Changing only the sample recipient reuses the stored credential and does not ask for the App Password again.
5. Map GitHub members to work emails under **Delivery identities**.
6. Select **Send highest-count sample** to send the real personal report for the human with the most open actions only to your sample-recipient address.

The normalized Gmail configuration is stored in `/app/data/gmail.json` with mode `0600`. API and UI status expose only sender/sample-recipient addresses and never return the App Password. Weekly Gmail delivery sends each mapped person only their own backlog. It sends at most once per weekly delivery claim and never sends reminders or acknowledgement lifecycle messages.

Compose sets `DELIVERY_SETTINGS_ADMIN_REQUIRED=true`. Google Chat and Gmail credentials, recipient mappings, personal sample sends, manual Chat reports, and schedule changes require an authenticated administrator session. Report dashboards remain visible without signing in.

## Development and verification

Node.js 20 or newer and Python 3.10 or newer with an IANA timezone database are
required for running outside Docker. npm
rejects installs on older Node.js runtimes, and `.nvmrc` selects Node 20 for
local development. The Docker image installs both runtimes automatically.

Node.js source files use the `.js` extension and ES module syntax
(`"type": "module"` in `package.json`). The dashboard entry point is `server.js`.

```bash
npm install
npm start
```

Run the three standard verification commands before packaging a change:

```bash
npm run check
npm test
docker compose config --quiet
```

Available commands:

| Command | Purpose |
|---|---|
| `npm start` | Start the dashboard/API server |
| `npm run collect` | Collect one deterministic backlog snapshot |
| `npm run ci-inventory` | Collect workflow-file presence only |
| `npm run ci-collector` | Run the recurring CI workflow inventory collector |
| `npm run test-health` | Run one strict test-health audit from the command line |
| `npm run test-health-audit` | Run the manual/daily audit queue worker |
| `npm run backlog-collector` | Run the recurring and on-demand backlog collector |
| `npm run notification-delivery` | Run the Google Chat + Gmail schedule poller |
| `npm run cycle` | Generate both complete reports and optional summaries |
| `npm run db:migrate` | Apply MariaDB migrations |
| `npm run db:import` | Import valid JSON history idempotently |
| `npm run db:init` | Migrate and import |
| `npm run check` | Parse-check the server, libraries, scripts, browser JavaScript, and JavaScript tests |
| `npm run test:model` | Run the Python analytics and prediction unit tests |
| `npm test` | Run the Python and Node.js suites, including the analytics bridge |

For new mathematical features, use the [Python analytics and model packages](models/README.md).
The Node.js server still handles HTTP, authentication, database access, and
static assets. Collection, scans, and delivery workers are also unchanged.
This split lets analytics evolve without a data migration or a dashboard rewrite.

## Project layout

```text
backlog-atlas/
├── compose.yaml                    # Packaged multi-container runtime
├── Dockerfile                      # Dashboard, collector, test auditor, and notification build targets
├── server.js                      # HTTP server, API routing, static files
├── config/
│   └── backlog-policy.json         # Severity, GHOST, repo, and test rules
├── public/
│   ├── index.html                  # Dashboard structure and dialogs
│   ├── styles.css                  # Responsive visual system
│   └── js/
│       ├── app.js                  # Page wiring, report loading, and refresh timers
│       ├── core/                   # State, routing, DOM helpers, dates, and report cache
│       ├── features/
│       │   ├── acknowledgement/    # Reminder acknowledgement page
│       │   ├── backlog/            # Search, work-item cards, and heat-map helpers
│       │   └── repository-health/  # Test audits and image security
│       └── shared/                 # Member directory used by the browser and server
├── lib/
│   ├── python-analytics.js        # Async Node.js-to-Python analytics bridge
│   ├── github-backlog.js          # GitHub backlog/member collector
│   ├── repository-ownership.js    # Token-visible admins and teams
│   ├── report-core.js             # Person aggregation and trends
│   ├── repo-test-health.js        # Strict executed-test audit
│   ├── repository-audit-schedule.js # Daily schedule and durable request queue
│   ├── ci-inventory.js            # Workflow-file presence inventory
│   ├── summaries.js               # Deterministic English backlog briefs
│   ├── mariadb*.js                # Connection, migrations, report store
│   ├── snapshot-store.js          # Backlog file/DB loading
│   ├── google-chat-*.js           # Webhook formatting and delivery state
│   ├── priority-reminders.js      # Work-window slots and item selection
│   ├── gmail.js                   # Gmail SMTP storage, formatting, and delivery
│   └── admin-auth.js              # Admin credentials and sessions
├── models/
│   ├── analytics/                  # Daily, weekly, member, and team calculations
│   ├── neglect_score/              # Config, regression, predictor, and CLI
│   ├── neglect_score_forecast.py   # Compatibility model entry point
│   └── tests/                      # Python model unit tests
├── scripts/
│   ├── run-cycle.js               # Full two-report orchestrator
│   ├── backlog-refresh.js         # 15-minute/on-demand worker
│   ├── ci-refresh.js              # 5-minute presence worker
│   ├── collect-test-health.js      # One strict audit and persistence
│   ├── repository-audit-worker.js  # Manual/daily strict-audit worker
│   ├── google-chat-delivery.js    # Scheduled multi-channel sender
│   └── *database*.js              # Migration/import entry points
├── db/migrations/                  # Ordered MariaDB schema migrations
└── test/                           # Deterministic Node test suite
```

## Troubleshooting

### The dashboard has no data

Check the token, organization, and worker state:

```bash
docker compose logs --tail=200 backlog-collector
docker compose logs --tail=200 app
```

Open `/api/backlog/refresh/status`. A failed attempt deliberately keeps the last valid snapshot; a `deferred` state means the GitHub rate-budget guard is waiting for reset.

### A saved token did not trigger a visible refresh

Confirm `backlog-collector` is running and shares `backlog-data` with `app`. The UI queues the request, but the authenticated worker performs the GitHub scan.

### A repository has a workflow but is not `runs-in-CI`

That can be correct. Workflow presence and executed-test evidence are different. A YAML file or test folder is insufficient; the strict audit needs a matching, non-skipped runner step in the latest default-branch Actions execution. Run a full cycle to refresh that evidence:

```bash
docker compose --profile tools run --rm runner npm run cycle -- --org YOUR_ORG
```

### Test health is older than workflow presence

`ci-collector` updates only the cheap presence inventory. The three-way test-health report changes after `npm run cycle` or the one-shot runner.

### Google Chat or Gmail does not send

- For Google Chat, use **Send test** to validate the webhook.
- For Gmail, use **Save changes**, then **Send personal sample** to validate the real personal-report path.
- Confirm the schedule is armed and the latest backlog is within the configured freshness window.
- Check `docker compose logs notification-delivery`.
- For Gmail, confirm 2-Step Verification is enabled and use a Google App Password rather than the normal account password.
- Look for an existing same-date delivery claim; scheduled delivery intentionally does not retry the same claimed date automatically.

### The Chat dashboard link opens the wrong machine

Set `BACKLOG_DASHBOARD_URL` to a hostname or host IP reachable from recipients' LAN/VPN, then recreate `app` and `notification-delivery`. `localhost` refers to each recipient's own machine.

### Repository owners or teams are unavailable

Ownership is token-visible GitHub evidence. The token needs sufficient organization and repository permission to enumerate teams and direct admin collaborators. Backlog Atlas reports unavailable evidence instead of guessing an owner.

### MariaDB is unhealthy

```bash
docker compose ps mariadb db-init
docker compose logs mariadb
docker compose logs db-init
```

When `MARIADB_REQUIRED=true`, database failure correctly makes `/api/health` return HTTP 503.

## Design principle

GitHub provides the evidence, deterministic rules score it, and the stored snapshots preserve what the app knew at each collection. Python forecasts from that history without changing it.
