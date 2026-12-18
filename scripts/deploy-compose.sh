#!/bin/sh
set -eu

project_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$project_root"

workers="backlog-collector ci-collector test-health-audit notification-delivery trivy-scan"
runtime_services="app $workers"

compose() {
  docker compose --env-file /dev/null "$@"
}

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
compose build app trivy-scan

echo "[deploy] Applying migrations to the configured MariaDB..."
compose up -d db-init
compose wait db-init

stop_legacy_collector backlog-refresh
stop_legacy_collector ci-refresh

echo "[deploy] Starting the dashboard before the collectors..."
# Force recreation is intentional: Compose otherwise leaves services attached to
# the previous image ID when backlog-atlas:local is rebuilt under the same tag.
compose up -d --no-deps --force-recreate app
wait_for_container backlog-atlas-dashboard healthy
compose up -d --no-deps --force-recreate $workers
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
  container_id=$(compose ps -q "$service")
  actual_image=$(docker inspect --format '{{.Image}}' "$container_id")
  restart_count=$(docker inspect --format '{{.RestartCount}}' "$container_id")
  if [ "$actual_image" != "$expected_image" ]; then
    echo "[deploy] ${service} is still using ${actual_image}; expected ${expected_image}." >&2
    exit 1
  fi
  echo "[deploy] ${service}: image synchronized · restarts=${restart_count}"
done

compose ps $runtime_services
echo "[deploy] Deployment complete. MariaDB and named-volume data were preserved."
