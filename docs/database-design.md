# Backlog Atlas database design

This document describes the current MariaDB relationships, write and read paths, history-retention behavior, lossless compaction, and a possible future cold-archive design.

## Design goals

The storage layer is designed to provide all of the following:

- deterministic collection results that can be reproduced and audited;
- fast reads for the newest dashboard and long-range heatmaps;
- exact access to old collection cycles;
- bounded growth from frequently repeated GitHub state;
- referential integrity between organizations, repositories, people, work items, and actions;
- safe, resumable schema migrations and history compaction;
- no LLM involvement in collection, counting, classification, scoring, or persistence.

MariaDB timestamps are stored in UTC. User-selected time zones are applied when the application groups or renders timestamps.

## Relationship overview

`organizations` is the root tenant table. `collection_runs` is the central historical timeline.

```mermaid
erDiagram
    ORGANIZATIONS ||--o{ REPOSITORIES : owns
    ORGANIZATIONS ||--o{ PEOPLE : contains
    ORGANIZATIONS ||--o{ COLLECTION_RUNS : collects

    COLLECTION_RUNS ||--o| BACKLOG_REPORTS : preserves
    COLLECTION_RUNS ||--o| BACKLOG_RUN_SUMMARIES : summarizes
    COLLECTION_RUNS ||--o| TEST_HEALTH_REPORTS : preserves
    COLLECTION_RUNS ||--o| SUMMARY_REPORTS : preserves
    COLLECTION_RUNS ||--o{ BACKLOG_ITEMS : indexes
    COLLECTION_RUNS ||--o{ REPOSITORY_TEST_HEALTH : audits

    REPOSITORIES ||--o{ BACKLOG_ITEMS : contains
    REPOSITORIES ||--o{ REPOSITORY_TEST_HEALTH : receives
    BACKLOG_ITEMS ||--o{ ACCOUNTABILITY_ACTIONS : creates
    PEOPLE ||--o{ ACCOUNTABILITY_ACTIONS : owns

    ORGANIZATIONS ||--o| DELIVERY_SCHEDULES : configures
    ORGANIZATIONS ||--o{ GOOGLE_CHAT_RECIPIENTS : maps
    ORGANIZATIONS ||--o{ GOOGLE_CHAT_DELIVERY_RUNS : delivers
    GOOGLE_CHAT_DELIVERY_RUNS ||--o{ GOOGLE_CHAT_DELIVERY_MESSAGES : contains
    ORGANIZATIONS ||--o{ PRIORITY_REMINDER_EVENTS : records
    ORGANIZATIONS ||--o{ REFRESH_REQUESTS : queues

    ORGANIZATIONS ||--o{ CONTAINER_SCAN_RUNS : scans
    CONTAINER_SCAN_RUNS ||--o{ CONTAINER_IMAGE_SCAN_RESULTS : contains
    CONTAINER_IMAGE_SCAN_RESULTS ||--o{ CONTAINER_VULNERABILITY_FINDINGS : finds
```

The simplified hierarchy is:

```text
organizations
├── repositories
├── people
├── collection_runs
│   ├── backlog_reports
│   ├── backlog_run_summaries
│   ├── test_health_reports
│   ├── summary_reports
│   ├── backlog_items
│   │   └── accountability_actions
│   └── repository_test_health
├── delivery and reminder configuration/history
├── refresh requests
└── container scan runs
    └── image results
        └── vulnerability findings
```

## Organization, repository, and person identity

### `organizations`

One row represents one registered GitHub organization. `login` is unique. Most operational tables contain an `organization_id` foreign key so data from separate organizations cannot be mixed.

### `repositories`

One repository is stored once per organization. The unique key is:

```sql
(organization_id, full_name)
```

The row is updated through an upsert and contains current GitHub metadata, policy JSON, and ownership evidence. `first_seen_at` preserves discovery time and `last_seen_at` tracks the latest collection that observed it.

### `people`

One GitHub identity is stored once per organization. The unique key is:

```sql
(organization_id, github_login)
```

Display name, avatar, and last-seen time are updated without duplicating the person for each report.

## Collection cycle

Every deterministic collector execution creates or updates one `collection_runs` row.

Important fields include:

| Field | Purpose |
|---|---|
| `cycle_id` | Stable, unique idempotency key for a collector cycle |
| `kind` | `backlog`, `test-health`, or `combined` |
| `status` | Normally transitions from `running` to `completed` |
| `generated_at` | Timestamp belonging to the collected report |
| `summary_json` | Small compatibility summary embedded on the run |
| `detail_indexed` | Whether this run owns a normalized daily detail checkpoint |
| `completed_at` | Transaction completion time |

The write happens inside one MariaDB transaction:

1. Upsert the organization.
2. Insert or reuse the unique collection run.
3. Upsert repositories and people.
4. Store the exact compressed report.
5. Store the indexed organization and per-person backlog summaries.
6. Decide whether the run is the daily normalized checkpoint.
7. Store normalized items/actions or test-health evidence when applicable.
8. Mark the run `completed`.
9. Commit everything together.

If any operation fails, the transaction rolls back. A half-written run never becomes a completed report.

`cycle_id` is unique. Retrying the same cycle updates the same run instead of producing duplicate history.

## Three logical history layers

The database uses three logical layers rather than moving data after a fixed age.

| Layer | Tables | Resolution | Purpose |
|---|---|---:|---|
| Hot summary | `backlog_run_summaries`, `person_backlog_run_summaries` | Every backlog collection | Organization and personal heatmaps and trends |
| Normalized checkpoint | `backlog_items`, `accountability_actions` | Once per organization per UTC day | Relational inspection and filtering |
| Exact report | `backlog_reports` | Every collection | Complete point-in-time reconstruction |

These are logical access layers; all three currently remain in MariaDB.

## Exact compressed reports

`backlog_reports` has a one-to-one relationship with `collection_runs`:

```text
backlog_reports.run_id → collection_runs.id
```

The payload columns are:

| Column | Meaning |
|---|---|
| `report_json` | Legacy uncompressed JSON; normally `NULL` for new rows |
| `report_gzip` | Exact gzip-compressed JSON bytes |
| `report_sha256` | SHA-256 of the original uncompressed JSON |
| `report_bytes` | Original uncompressed byte count |

The writer serializes deterministic JSON, compresses it with gzip, calculates SHA-256, and writes the compressed bytes plus hash. The reader:

1. decompresses `report_gzip`;
2. recalculates SHA-256;
3. compares it with `report_sha256` using a timing-safe comparison;
4. rejects corrupted data;
5. parses the verified JSON.

During migration, the reader supports both formats:

```text
report_gzip exists  → verify, decompress, and parse it
otherwise           → parse legacy report_json
```

`test_health_reports` and `summary_reports` use the same lossless payload format.

## Fast summary history

`backlog_run_summaries` stores the small deterministic `backlog.summary` object for every run. It has this history index:

```sql
(organization_id, generated_at, run_id)
```

The monthly heatmap executes a bounded organization/date range scan over this table. It does not open or decompress full reports.

A summary contains metrics such as:

```json
{
  "totalActions": 190,
  "neglectScore": 6185,
  "newActions": 39,
  "criticalActions": 69,
  "nukeActions": 45,
  "ghostActions": 63
}
```

For a selected time zone, the application takes the newest observation that falls within each local calendar day. Time-zone grouping belongs to the application; stored timestamps stay in UTC.

## Normalized backlog relationships

`backlog_items` stores a relational representation of a GitHub issue or pull request at one checkpoint. Within a run, the unique key is:

```sql
(run_id, item_key)
```

An example item key is:

```text
pull_request:svtechnmaa/charts#133
```

Each row carries deterministic fields such as severity, age, GHOST status, bot/human counters, and evidence JSON.

A work item may create multiple responsibilities. `accountability_actions` therefore stores the relation between the work item and responsible person separately:

```text
backlog_items 1 ── many accountability_actions
people        1 ── many accountability_actions
```

For example:

```text
PR #133
├── author action → developer A → 60 points
└── review action → developer B → 30 points
```

The work item is stored once in that checkpoint, while each responsibility receives its own action kind and score.

## Daily detail checkpoint rule

Frequent collectors may run approximately 96 times per day. Open work usually changes much more slowly, so normalizing every report repeats the same titles, evidence, and accountability actions many times.

The current rule is:

```text
first eligible run for an organization/UTC day
└── exact report + summary + normalized detail checkpoint

other runs on the same UTC day
└── exact report + summary only
```

`collection_runs.detail_indexed` records which run owns the normalized checkpoint. The exact 15-minute report is still available for every non-checkpoint run, so collection resolution is not lost.

The normalized tables are a derived index. `backlog_reports` is the complete source of truth.

## Current retention behavior

There is no automatic 30-day or 90-day move, deletion, or expiration.

| Data | Current retention |
|---|---|
| Exact compressed backlog report | Kept indefinitely for every run |
| Organization and per-person backlog summaries | No automatic expiration; retained for every backlog run |
| Normalized backlog details | One checkpoint per UTC day, kept indefinitely |
| Test-health report/evidence | Kept indefinitely |
| Delivery and reminder history | Kept indefinitely |
| Trivy scan history | Kept indefinitely |

After 30 days, a run remains related in exactly the same way:

```text
collection_runs.id
├── backlog_run_summaries.run_id
├── person_backlog_run_summaries.run_id
└── backlog_reports.run_id
```

Opening an old heatmap reads the small summary. Opening an exact old snapshot reads, verifies, and decompresses its report payload.

## Read paths

### Latest dashboard

The latest backlog API finds the newest completed run for an organization, loads one or two exact reports, verifies them, and returns the newest snapshot plus trend information. Only the requested reports are decompressed.

### Monthly heatmap

The heatmap queries `backlog_run_summaries` by organization and timestamp range. The composite index avoids scanning or sorting the complete run history.

### Exact old report

An exact historical read follows:

```text
collection_runs
→ backlog_reports
→ gunzip
→ verify SHA-256 of the uncompressed payload
→ JSON parse
```

Old data remains directly accessible even when its redundant normalized copy was removed.

## Test-health relationships

`repository_test_health` has a composite primary key:

```sql
(run_id, repository_id)
```

It represents one repository's deterministic classification and evidence in one audit run. The normalized columns support the exact three-way classification and CI/test counters. `test_health_reports` retains the complete original audit as a compressed payload.

## Container-security relationships

Container security uses a separate evidence hierarchy:

```text
container_scan_runs
└── container_image_scan_results
    └── container_vulnerability_findings
```

`container_package_inventories` stores the last successful GHCR package listing and its collection time, independently of scans. The dashboard and cooldown scheduler join it to the latest organization-wide run and `container_image_current`, which keeps the latest scan result or no-tag check per organization/package. This includes newly visible packages before they are scanned and excludes stale packages from the current view. Historical scan results and individual CRITICAL/HIGH findings remain connected to their scan run.

## Delivery, reminders, and refresh queues

Organization-level configuration and history are stored separately from report payloads:

- `delivery_schedules` stores the current cadence and enablement flags;
- `google_chat_recipients` maps GitHub identities to delivery identities and roles;
- `google_chat_delivery_runs` and messages record idempotent delivery history;
- `priority_reminder_events` prevents duplicate reminder sends and supports interval decisions;
- `reminder_acknowledgements` stores action-specific snooze state;
- backlog refresh currently uses request and status JSON files on the shared volume; the `refresh_requests` table is reserved for queue migration;
- audit and scan schedule tables store their own time-zone-aware configuration.

These tables reference `organization_id`, but they do not duplicate large backlog reports.

## Foreign-key behavior

Important referential actions include:

```text
delete collection run
├── delete its exact report payloads
├── delete its summaries
├── delete its normalized backlog items/actions
└── delete its repository test-health rows
```

```text
delete backlog item
└── delete its accountability actions
```

```text
delete repository
├── delete its repository test-health rows
└── set historical backlog_items.repository_id to NULL
```

```text
delete organization
└── cascade through organization-owned data and configuration
```

The application does not perform automatic organization or historical-run deletion. These constraints prevent orphaned records when an intentional administrative operation occurs.

## Lossless history compaction

Migration `018_lossless_history_compaction.sql` adds compressed payload columns, the summary timeline, the `detail_indexed` marker, and history indexes.

The maintenance command is:

```bash
docker compose --profile maintenance run --rm db-compact
```

The compactor is resumable and works in small transactions:

1. Read a bounded batch of legacy JSON reports.
2. Gzip each exact payload.
3. Calculate SHA-256.
4. Decompress and verify it in memory.
5. Store gzip, hash, and original byte count.
6. Clear only that row's redundant uncompressed JSON.
7. After payload conversion, retain the newest normalized checkpoint for each UTC day.
8. Remove only redundant derived item/action rows whose exact report is verified.

An interrupted run can safely be executed again. Already converted rows are skipped.

InnoDB reuses freed pages, but it may not immediately return them to the host filesystem. Returning space requires a planned table rebuild, for example `OPTIMIZE TABLE`, with sufficient temporary disk capacity and a brief write-maintenance window.

## Observed compaction result

On the initial production dataset on 2026-11-25:

| Measurement | Before | After |
|---|---:|---:|
| MariaDB data directory | 4.2 GB | 660 MB |
| Exact backlog payload content | 2,071.77 MB | 190.44 MB |
| Backlog items | approximately 888,000 | 10,109 |
| Accountability actions | approximately 1,270,000 | 14,459 |

The compressed exact payloads saved 90.8% of their logical report size. All 9,375 reports retained a SHA-256 hash, and the oldest report from 2026-07-31 was successfully read after compaction.

These values document one deployment, not guaranteed ratios. Compression depends on report contents and collection frequency.

## Possible future cold archive

Cold archival is a design option, not currently implemented. A reasonable future policy would be:

```text
0–30 days
├── summary in MariaDB
├── exact compressed report in MariaDB
└── daily normalized checkpoint in MariaDB

31–90 days
├── summary in MariaDB
└── exact compressed report in MariaDB

over 90 days
├── run metadata and summary in MariaDB
└── exact compressed payload in S3, MinIO, or managed object storage
```

MariaDB would retain the run relationship and integrity metadata:

```text
run_id
generated_at
archive_location
report_sha256
report_bytes
```

An old-report request would fetch the object, verify SHA-256, decompress it, and return the same report shape. A safe implementation would require two-phase movement:

1. Upload the compressed object.
2. Verify its checksum from object storage.
3. Save the immutable object location in MariaDB.
4. Confirm the application can read it.
5. Only then clear the local blob.

Until storage growth justifies that operational complexity, keeping compressed exact reports in MariaDB provides simpler and faster historical access.

## Operational checks

Useful commands include:

```bash
# Apply checksum-protected migrations
docker compose run --rm db-init

# Resume lossless compaction
docker compose --profile maintenance run --rm db-compact

# Check service and database health
curl http://localhost:4173/api/health
```

Never edit an already-applied migration. Add a new numbered migration so checksum validation and deployment ordering remain trustworthy.
