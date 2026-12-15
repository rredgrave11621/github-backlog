# Docker operations

## First install

Run `docker compose up --build` from the repository root. Compose creates the volumes, prepares MariaDB credentials, waits for MariaDB, applies schema migrations, and starts the dashboard and workers. No organization is preselected. The dashboard opens at <http://localhost:4173>.

Use **Home → Set up administrator** with the setup key shown in the app container logs. It is not shown to browser visitors and stops being accepted once an administrator exists. Treat it as a secret. If you started in background mode with `docker compose up -d --build`, retrieve the key with `docker compose logs app`. A deployment with `GH_TOKEN` already configured can prove ownership with that token instead.

After creating the administrator, enter the organization login and a GitHub token with the read access needed for your organization and repositories. Choose **Add & collect**. The dashboard verifies and saves the token on its private volume; workers pick up the saved credential. Organization reports are available to visitors who can reach the dashboard; restrict access to the host or your trusted network.

## Existing installations

Keep your current `.env` if it contains custom MariaDB credentials. Compose prepares credential files without rotating passwords on an initialized database. When an existing database still uses the previous bundled defaults, the first upgrade uses those defaults to keep it accessible. New installations use generated passwords unless explicit values are supplied.

Apply changes with:

```sh
sh scripts/deploy-compose.sh
```

This rebuilds the shared app image, checks and applies schema migrations, recreates its long-running services, and verifies they use the new image. The first upgrade that adds credential files can recreate the MariaDB container with its existing volume; it does not delete or reinitialize database data. To rebuild the Trivy worker after scanner changes, run `docker compose up -d --build --no-deps trivy-scan`.

## Optional configuration

Use [.env.example](../.env.example) as a reference when setting overrides. `BACKLOG_PORT` changes the published port; set `BACKLOG_DASHBOARD_URL` to the address recipients can actually reach from their network. `GITHUB_ORG` and `GH_TOKEN` are optional startup defaults. For one-shot audits, set the target organization and use `docker compose --profile tools run --rm runner`.

Check status with `docker compose ps` and follow a specific component with `docker compose logs -f app` or `docker compose logs -f backlog-collector`. Normal stops and rebuilds preserve the named volumes; do not use `down -v` unless intentionally deleting the installation's data.

When upgrading a deployment that used `backlog-refresh` and `ci-refresh`, run `sh scripts/deploy-compose.sh`. It stops the two old containers before starting `backlog-collector` and `ci-collector`, so both sets of collectors cannot run at once. If upgrading manually, stop the existing `backlog-atlas-backlog-refresh` and `backlog-atlas-ci-refresh` containers before running `docker compose up`; keep the existing volumes.
