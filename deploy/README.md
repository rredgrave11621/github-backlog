# Backlog Atlas Helm chart

The chart installs the dashboard and workers from the published `linux/amd64` GHCR images. It uses an **existing MariaDB server**; it does not install MariaDB or require a `.env` file.

## Install

1. Create the `backlog_atlas` database and a dedicated user with permission to run schema migrations in that database. The MariaDB endpoint must be reachable from the cluster over verified TLS. Its certificate must match the configured hostname or IP.
2. In the release namespace, create a database Secret. These examples assume the namespace does not already exist:

   ```sh
   kubectl create namespace backlog-atlas
   kubectl -n backlog-atlas create secret generic backlog-atlas-db \
     --from-file=external-app-password=/secure/path/mariadb-password
   ```

   If MariaDB uses a private CA, add `--from-file=external-ca.pem=/secure/path/ca.pem` to the Secret command. Keep both files out of Git. Before installing, [create a read-only image pull Secret](https://kubernetes.io/docs/tasks/configure-pod-container/pull-image-private-registry/) named `ghcr-pull` in the release namespace. All published beta images, including the schema-setup Job image, need it. Set `images.pullSecret` if your Secret has a different name, or set it to an empty string for public images.
3. Point a DNS name at your existing NGINX Ingress controller. For HTTPS, create a TLS Secret for that hostname in the namespace. Install or upgrade from the repository root:

   ```sh
   helm upgrade --install backlog-atlas ./deploy -n backlog-atlas --wait \
     --set database.host=db.example.internal \
     --set ingress.host=backlog.example.internal \
     --set ingress.tlsSecretName=backlog-atlas-tls
   ```

   The chart creates a shared 10 GiB `ReadWriteMany` claim by default. Add `--set persistence.storageClass=<rwx-class>` if the cluster's default class does not support RWX, or `--set persistence.existingClaim=<claim>` to reuse a claim. The volume must allow UID/GID `1000` to write. For a nondefault database or Secret, use [values.yaml](values.yaml) to see the available settings.
4. Open `https://backlog.example.internal`. On a fresh install, get the administrator setup key from the dashboard logs. Then add the GitHub organization and token from Home.

## Access through NGINX

The Ingress uses class `nginx` and routes `/` and all subpaths to the internal dashboard Service on port 4173. It does not install a controller. Run `kubectl get ingressclass` to check your controller's class, and set `ingress.className` if it is not `nginx`. The chart derives report and acknowledgement links from the Ingress hostname and TLS setting. Use `dashboard.url` only if a separate proxy gives the dashboard a different public URL.

Check the address with `kubectl -n backlog-atlas get ingress backlog-atlas-dashboard`, then test `curl -fsS https://backlog.example.internal/api/health`. Keep the Ingress on a trusted network and use HTTPS before submitting admin or GitHub credentials. For port-forward-only access, set `ingress.enabled=false` and follow Helm's port-forward instructions.

## Schema setup and storage

- `schemaSetup.enabled` controls the one-shot schema-setup Job. It creates or updates tables **in the configured database** before install or upgrade; it never copies data from another database. Keep it enabled for a fresh database. Use a separate database and data claim for a new independent instance.
- Use `--set schemaSetup.enabled=false` only if the target database already has the schema for the image you are deploying, or your own pipeline applies it. The dashboard and database-backed workers do a read-only schema check before starting. Check failures with `kubectl -n backlog-atlas logs deployment/backlog-atlas-dashboard -c schema-check`.
- The database and Secrets must exist before Helm runs the Job. If the Job starts but fails, check `kubectl -n backlog-atlas logs job/backlog-atlas-schema-setup`; for `ImagePullBackOff`, check the Pod's events and pull Secret. Applied migrations are not run again. Back up MariaDB before upgrades; a Helm rollback does not undo schema updates.

If an earlier values file uses `migration.enabled`, remove the old `migration` block and use `schemaSetup.enabled`.
- The dashboard and workers share the data claim for reports, the organization registry, delivery credentials, and refresh coordination. Keep one replica per component. The chart keeps its data claim on uninstall; back up the claim and MariaDB separately. To reuse the retained claim on reinstall, set `persistence.existingClaim` to its name.
- Backlog and CI collection use separate Deployments built from the same collector image. Set entries under `workers` to `false` to skip individual workers. Trivy keeps its download cache for the life of its pod.
