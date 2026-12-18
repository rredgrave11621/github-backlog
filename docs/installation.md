# Docker operations

## First install

Run `docker compose up --build` from the repository root. Compose creates the volumes, prepares MariaDB credentials, waits for MariaDB, applies schema migrations, and starts the dashboard and workers. No organization is preselected. The dashboard opens at <http://localhost:4173>.

Use **Home → Set up administrator** with the one-time setup key shown in the app container logs. It is not shown to browser visitors and stops being accepted once an administrator exists. If Compose is running in the background, the key is in `docker compose logs app`. This is an administrator setup key, not a GitHub token.

After creating the administrator, enter an organization login and its own GitHub token, then choose **Add & collect**. Repeat for each organization. The app verifies the token and saves it on the private `backlog-data` volume. To replace or disconnect a token, sign in on Home and choose **⋮ → Change credential** beside the organization. **⋮ → Remove organization** removes its saved token, hides it from Home, and stops scheduled work and delivery. It does not delete GitHub data or Backlog Atlas report history. Reconnect it on Home to restore it. GitHub tokens must be configured through this UI; environment tokens and GitHub CLI sign-ins are not used. Organization reports are available to visitors who can reach the dashboard; restrict access to your trusted network and use HTTPS when submitting credentials remotely.

## Existing installations

Current releases do not read deployment settings from `.env`. Move any non-secret overrides you still need (for example the dashboard URL, port, or database name) to the `x-deploy` section of [compose.yaml](../compose.yaml), or use a local `compose.override.yaml` for site-specific values. Keep the existing volumes: bundled database passwords already stored in the `db-secrets` volume are not changed. If you are upgrading a legacy installation that still supplies custom passwords only in `.env`, use the previous release to prepare its `db-secrets` volume with those passwords before upgrading. Do not copy passwords into Compose.

For a deployment with exactly one known organization and an existing administrator, the app verifies and migrates its previously UI-saved token once. If there are multiple organizations, the token cannot be verified, or credentials previously came from the environment, connect each organization on Home. Historical reports and admin accounts are kept.

Apply changes with:

```sh
sh scripts/deploy-compose.sh
```

This rebuilds the component images, applies schema migrations, starts the dashboard first, and recreates the workers. An upgrade does not delete or reinitialize database data.

## Component images

Compose builds one image per component. The beta registry images use the `beta-v0.0.1` tag.

| Component | GHCR image | Runs |
|---|---|---|
| Dashboard | `ghcr.io/rredgrave11621/github-backlog-dashboard:beta-v0.0.1` | Web app and one-shot database jobs |
| Collector | `ghcr.io/rredgrave11621/github-backlog-collector:beta-v0.0.1` | Backlog collector, CI inventory collector, and optional full-report job |
| Test-health auditor | `ghcr.io/rredgrave11621/github-backlog-test-health-auditor:beta-v0.0.1` | Scheduled and manual test-health audits |
| Notifications | `ghcr.io/rredgrave11621/github-backlog-notification:beta-v0.0.1` | Google Chat and Gmail delivery |
| Trivy | `ghcr.io/rredgrave11621/github-backlog-trivy:beta-v0.0.1` | GHCR package discovery and image scanning |

The backlog and CI collectors run as separate services from the same collector image using different commands. MariaDB uses its upstream image.

Schema setup is a **job**, not a long-running service. In Compose, `db-init` runs `npm run db:migrate` from the dashboard image and exits. The application and database-backed workers wait for it to succeed. In Helm, `schemaSetup.enabled` controls the Job that uses this same image and command.

## Optional configuration

The `x-deploy` section of [compose.yaml](../compose.yaml) groups the dashboard, database, and worker settings. Change `dashboard.ports` to publish a different host port (keep the container port at `4173`), and set `BACKLOG_DASHBOARD_URL` to the address report recipients can reach. If you use a local `compose.override.yaml`, set that URL for both `app` and `notification-delivery`. The override file is ignored by Git.

For a one-shot audit of an organization already connected on Home, use `docker compose --profile tools run --rm runner npm run cycle -- --org YOUR_ORG`.

Check status with `docker compose ps` and follow a specific component with `docker compose logs -f app` or `docker compose logs -f backlog-collector`. Normal stops and rebuilds preserve the named volumes; do not use `down -v` unless intentionally deleting the installation's data.

When upgrading a deployment that used `backlog-refresh` and `ci-refresh`, run `sh scripts/deploy-compose.sh`. It stops the two old containers before starting `backlog-collector` and `ci-collector`, so both sets of collectors cannot run at once. If upgrading manually, stop the existing `backlog-atlas-backlog-refresh` and `backlog-atlas-ci-refresh` containers before running `docker compose up`; keep the existing volumes.

## External MariaDB

Edit `x-deploy.database` at the top of [compose.yaml](../compose.yaml). No `.env` or override file is required.

| Setting | Value |
|---|---|
| `bundledEnabled` | `1` keeps the built-in server (default); `0` disables it and uses the external server. |
| `MARIADB_EXTERNAL_HOST` | IP address or DNS name reachable from the Docker containers. It must match the database server's TLS certificate. |
| `MARIADB_EXTERNAL_PORT` | Database TCP port, normally `3306`. |
| `MARIADB_EXTERNAL_DATABASE` | Existing database name, normally `backlog_atlas`. |

Create the external database and give the dedicated `backlog_atlas` user access to read, write, and run schema migrations within it. If you use a different username, set `MARIADB_USER` in the database section. Restrict network access to the app hosts. External connections require verified TLS; use a DNS name if the certificate does not include the IP address.

Store the password separately in the private Compose volume, not in Compose or Git. On first setup, or after changing the password, run:

```sh
docker compose build app
docker compose run --rm --no-deps -T db-secrets \
  node scripts/prepare-database-secrets.js --external-password < /secure/path/mariadb-password
```

If the database uses a private CA, store its PEM certificate the same way:

```sh
docker compose run --rm --no-deps -T db-secrets \
  node scripts/prepare-database-secrets.js --external-ca < /secure/path/database-ca.pem
```

Then run the usual deploy command:

```sh
docker compose up -d --build
curl -f http://localhost:4173/api/health
```

The migration job applies the schema to the configured server before starting the app and workers. If the probe fails, check `docker compose logs db-init app`.

**Switching endpoints does not copy data.** For an existing install, back up MariaDB and the `backlog-data` volume, pause the app and writers, and restore a full database dump to the external server before deploying with the switch set to `0`. Verify history, admin access, and delivery settings afterward. Keep the old volume for rollback; do not run `docker compose down -v`.
