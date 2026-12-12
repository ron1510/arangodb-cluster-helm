{{- define "migration.name" -}}
{{- printf "%s-migration" .Release.Name | trunc 40 | trimSuffix "-" -}}
{{- end -}}
{{- define "migration.labels" -}}
app.kubernetes.io/name: arangodb-migration
app.kubernetes.io/instance: {{ .Release.Name | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service | quote }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | quote }}
{{- end -}}
{{- define "migration.serviceAccount" -}}
{{- default (include "migration.name" .) .Values.serviceAccount.name -}}
{{- end -}}
{{- define "migration.validate" -}}
{{- if not (regexMatch "^3\\.11\\.[0-9]+$" .Values.expectedVersion) -}}{{ fail "expectedVersion must be an exact 3.11.x patch" }}{{- end -}}
{{- if ne .Values.image.tag .Values.expectedVersion -}}{{ fail "image.tag must equal expectedVersion" }}{{- end -}}
{{- if not (regexMatch "^sha256:[0-9a-f]{64}$" .Values.image.digest) -}}{{ fail "image.digest must pin a sha256 digest" }}{{- end -}}
{{- $_ := required "runId is required" .Values.runId -}}
{{- $_ := required "dump.existingClaim is required" .Values.dump.existingClaim -}}
{{- if not .Values.databases -}}{{ fail "databases must be an explicit nonempty allowlist" }}{{- end -}}
{{- range $side := list "source" "target" -}}
{{- $endpoint := index $.Values $side -}}
{{- if not (regexMatch "^(tcp|http)://[A-Za-z0-9][A-Za-z0-9.:-]*:[0-9]+$" $endpoint.endpoint) -}}{{ fail (printf "%s.endpoint must be a private tcp/http endpoint with an explicit port (TLS migration is not implemented in v1)" $side) }}{{- end -}}
{{- $_ := required (printf "%s.auth.existingSecret is required" $side) $endpoint.auth.existingSecret -}}
{{- end -}}
{{- if and (ne .Values.phase "preflight") (not .Values.writesPaused) -}}{{ fail "writesPaused=true is required for dump, restore, and verify" }}{{- end -}}
{{- end -}}
