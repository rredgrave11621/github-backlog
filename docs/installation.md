# Docker operations

## First install

Run `docker compose up --build` from the repository root. Compose creates the volumes, prepares MariaDB credentials, waits for MariaDB, applies schema migrations, and starts the dashboard and workers. No organization is preselected. The dashboard opens at <http://localhost:4173>.

Use **Home → Set up administrator** with the one-time setup key shown in the app container logs. It is not shown to browser visitors and stops being accepted once an administrator exists. If Compose is running in the background, the key is in `docker compose logs app`. This is an administrator setup key, not a GitHub token.

After creating the administrator, enter an organization login and its own GitHub token, then choose **Add & collect**. Repeat for each organization. The app verifies the token and saves it on the private `backlog-data` volume. To replace or disconnect a token, sign in on Home and choose **⋮ → Change credential** beside the organization. **⋮ → Remove organization** removes its saved token, hides it from Home, and stops scheduled work and delivery. It does not delete GitHub data or Backlog Atlas report history. Reconnect it on Home to restore it. GitHub tokens must be configured through this UI; environment tokens and GitHub CLI sign-ins are not used. Organization reports are available to visitors who can reach the dashboard; restrict access to your trusted network and use HTTPS when submitting credentials remotely.

## Existing installations

Keep your current `.env` if it contains custom MariaDB credentials. Compose prepares credential files without rotating passwords on an initialized database. When an existing database still uses the previous bundled defaults, the first upgrade uses those defaults to keep it accessible. New installations use generated passwords unless explicit values are supplied.

For a deployment with exactly one known organization and an existing administrator, the app verifies and migrates its previously UI-saved token once. If there are multiple organizations, the token cannot be verified, or credentials previously came from the environment, connect each organization on Home. Historical reports and admin accounts are kept.

Apply changes with:

```sh
sh scripts/deploy-compose.sh
```

This rebuilds the app and scanner images, applies schema migrations, starts the dashboard first, and recreates the workers. An upgrade does not delete or reinitialize database data.

## Optional configuration

Use [.env.example](../.env.example) for optional non-GitHub settings. `BACKLOG_PORT` changes the published port; set `BACKLOG_DASHBOARD_URL` to the address recipients can reach. For a one-shot audit of an organization already connected on Home, use `docker compose --profile tools run --rm runner npm run cycle -- --org YOUR_ORG`.

Check status with `docker compose ps` and follow a specific component with `docker compose logs -f app` or `docker compose logs -f backlog-collector`. Normal stops and rebuilds preserve the named volumes; do not use `down -v` unless intentionally deleting the installation's data.

When upgrading a deployment that used `backlog-refresh` and `ci-refresh`, run `sh scripts/deploy-compose.sh`. It stops the two old containers before starting `backlog-collector` and `ci-collector`, so both sets of collectors cannot run at once. If upgrading manually, stop the existing `backlog-atlas-backlog-refresh` and `backlog-atlas-ci-refresh` containers before running `docker compose up`; keep the existing volumes.
