{{- define "backlog-atlas.image" -}}
{{- printf "%s-%s:%s" .root.Values.images.repositoryPrefix .component (default .root.Chart.AppVersion .root.Values.images.tag) -}}
{{- end -}}

{{- define "backlog-atlas.dataClaim" -}}
{{- default (printf "%s-data" .Release.Name) .Values.persistence.existingClaim -}}
{{- end -}}

{{- define "backlog-atlas.dashboardName" -}}
{{- printf "%s-dashboard" .Release.Name -}}
{{- end -}}

{{- define "backlog-atlas.ingressHost" -}}
{{- $host := required "Set ingress.host to your dashboard DNS name, or set ingress.enabled=false" .Values.ingress.host -}}
{{- if not (regexMatch "^[a-z0-9]([a-z0-9-]*[a-z0-9])?([.][a-z0-9]([a-z0-9-]*[a-z0-9])?)*$" $host) -}}
{{- fail "ingress.host must be a DNS hostname without a scheme, port, or path" -}}
{{- end -}}
{{- $host -}}
{{- end -}}

{{- define "backlog-atlas.ingressUrl" -}}
{{- $scheme := ternary "http" "https" (empty .Values.ingress.tlsSecretName) -}}
{{- printf "%s://%s" $scheme (include "backlog-atlas.ingressHost" .) -}}
{{- end -}}

{{- define "backlog-atlas.dashboardUrl" -}}
{{- if .Values.dashboard.url -}}
{{- .Values.dashboard.url -}}
{{- else if .Values.ingress.enabled -}}
{{- include "backlog-atlas.ingressUrl" . -}}
{{- else -}}
http://localhost:4173
{{- end -}}
{{- end -}}

{{- define "backlog-atlas.podSettings" -}}
automountServiceAccountToken: false
nodeSelector:
  kubernetes.io/os: linux
  kubernetes.io/arch: amd64
securityContext:
  runAsNonRoot: true
  runAsUser: 1000
  runAsGroup: 1000
  fsGroup: 1000
  seccompProfile:
    type: RuntimeDefault
{{- with .Values.images.pullSecret }}
imagePullSecrets:
  - name: {{ . | quote }}
{{- end }}
{{- end -}}

{{- define "backlog-atlas.containerSecurity" -}}
allowPrivilegeEscalation: false
capabilities:
  drop: ["ALL"]
{{- end -}}

{{- define "backlog-atlas.databaseEnv" -}}
- name: STORAGE_DRIVER
  value: mariadb
- name: MARIADB_REQUIRED
  value: "true"
- name: MARIADB_BUNDLED_ENABLED
  value: "0"
- name: MARIADB_EXTERNAL_HOST
  value: {{ required "Set database.host to an existing MariaDB server" .Values.database.host | quote }}
- name: MARIADB_EXTERNAL_PORT
  value: {{ .Values.database.port | quote }}
- name: MARIADB_EXTERNAL_DATABASE
  value: {{ .Values.database.name | quote }}
- name: MARIADB_USER
  value: {{ .Values.database.user | quote }}
{{- end -}}

{{- define "backlog-atlas.databaseVolume" -}}
- name: database-credentials
  secret:
    secretName: {{ required "Set database.secretName to an existing Kubernetes Secret" .Values.database.secretName | quote }}
{{- end -}}

{{- define "backlog-atlas.databaseMount" -}}
- name: database-credentials
  mountPath: /run/backlog-atlas-db
  readOnly: true
{{- end -}}
