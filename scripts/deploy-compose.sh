#!/bin/sh
set -eu

project_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$project_root"

workers="backlog-collector ci-collector test-health-audit notification-delivery trivy-scan"
runtime_services="app $workers"

stop_legacy_collector() {
  legacy_service=$1
  legacy_container="backlog-atlas-${legacy_service}"
  if ! metadata=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}:{{index .Config.Labels "com.docker.compose.service"}}:{{.State.Status}}' "$legacy_container" 2>/dev/null); then
    return 0
  fi
  case "$metadata" in
    "${COMPOSE_PROJECT_NAME:-backlog-atlas}:${legacy_service}:running"|"${COMPOSE_PROJECT_NAME:-backlog-atlas}:${legacy_service}:restarting")
      echo "[deploy] Stopping legacy collector ${legacy_container} before starting its replacement..."
      docker stop "$legacy_container"
      ;;
    "${COMPOSE_PROJECT_NAME:-backlog-atlas}:${legacy_service}:exited"|"${COMPOSE_PROJECT_NAME:-backlog-atlas}:${legacy_service}:created") ;;
    *) echo "[deploy] Refusing to stop ${legacy_container}: unexpected project, service, or state (${metadata})." >&2; return 1 ;;
  esac
}

wait_for_container() {
  container_name=$1
  expected_health=${2:-none}
  attempts=0
  while [ "$attempts" -lt 45 ]; do
    status=$(docker inspect --format '{{.State.Status}}' "$container_name" 2>/dev/null || true)
    health=$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$container_name" 2>/dev/null || true)
    if [ "$status" = "running" ] && { [ "$expected_health" = "none" ] || [ "$health" = "$expected_health" ]; }; then
      return 0
    fi
    attempts=$((attempts + 1))
    sleep 2
  done
  echo "[deploy] ${container_name} did not become ready (status=${status:-missing}, health=${health:-missing})." >&2
  return 1
}

echo "[deploy] Building the app and Trivy images..."
docker compose build app trivy-scan

echo "[deploy] Ensuring MariaDB is healthy..."
docker compose up -d mariadb
wait_for_container backlog-atlas-mariadb healthy

echo "[deploy] Applying checksum-protected database migrations..."
docker compose run --rm --no-deps db-init npm run db:migrate

stop_legacy_collector backlog-refresh
stop_legacy_collector ci-refresh

echo "[deploy] Starting the dashboard before the collectors..."
# Force recreation is intentional: Compose otherwise leaves services attached to
# the previous image ID when backlog-atlas:local is rebuilt under the same tag.
docker compose up -d --no-deps --force-recreate app
wait_for_container backlog-atlas-dashboard healthy
docker compose up -d --no-deps --force-recreate $workers
wait_for_container backlog-atlas-backlog-collector
wait_for_container backlog-atlas-ci-collector
wait_for_container backlog-atlas-test-health-audit
wait_for_container backlog-atlas-notification-delivery
wait_for_container backlog-atlas-trivy-scan

app_image=$(docker image inspect backlog-atlas:local --format '{{.Id}}')
trivy_image=$(docker image inspect backlog-atlas-trivy:local --format '{{.Id}}')
for service in $runtime_services; do
  expected_image=$app_image
  if [ "$service" = trivy-scan ]; then expected_image=$trivy_image; fi
  container_id=$(docker compose ps -q "$service")
  actual_image=$(docker inspect --format '{{.Image}}' "$container_id")
  restart_count=$(docker inspect --format '{{.RestartCount}}' "$container_id")
  if [ "$actual_image" != "$expected_image" ]; then
    echo "[deploy] ${service} is still using ${actual_image}; expected ${expected_image}." >&2
    exit 1
  fi
  echo "[deploy] ${service}: image synchronized · restarts=${restart_count}"
done

docker compose ps $runtime_services
echo "[deploy] Deployment complete. MariaDB and named-volume data were preserved."
