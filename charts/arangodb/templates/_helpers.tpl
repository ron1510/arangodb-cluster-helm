{{- define "arangodb.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 40 | trimSuffix "-" -}}
{{- end -}}

{{- define "arangodb.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 40 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name (include "arangodb.name" .) | trunc 40 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "arangodb.selectorLabels" -}}
app.kubernetes.io/name: {{ include "arangodb.name" . }}
app.kubernetes.io/instance: {{ .Release.Name | quote }}
{{- end -}}

{{- define "arangodb.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | quote }}
{{ include "arangodb.selectorLabels" . }}
app.kubernetes.io/version: {{ .Values.image.tag | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service | quote }}
{{- end -}}

{{- define "arangodb.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}
{{- default (include "arangodb.fullname" .) .Values.serviceAccount.name -}}
{{- else -}}
{{- default "default" .Values.serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{- define "arangodb.image" -}}
{{- printf "%s:%s@%s" .Values.image.repository .Values.image.tag .Values.image.digest -}}
{{- end -}}

{{/*
Pure comparison helper, also usable from an offline Helm test fixture.
Input: dict currentImage(string), desiredImage(string), workload(optional string).
Output: empty string on matching SHA-256 content; fail on changed/unpinned input.
Repository and tag differences are permitted when the content digest is identical.
*/}}
{{- define "arangodb.assertSameImageDigest" -}}
{{- $current := required "image guard requires currentImage" .currentImage -}}
{{- $desired := required "image guard requires desiredImage" .desiredImage -}}
{{- $workload := default "existing ArangoDB workload" .workload -}}
{{- if not (and (kindIs "string" $current) (kindIs "string" $desired)) -}}
{{- fail "image guard currentImage and desiredImage must be strings" -}}
{{- end -}}
{{- $pattern := "@sha256:[a-fA-F0-9]{64}$" -}}
{{- if not (regexMatch $pattern $current) -}}
{{- fail (printf "%s has an unpinned or unsupported image; v1 cannot verify a safe binary change. Use a separate reviewed maintenance upgrade workflow" $workload) -}}
{{- end -}}
{{- if not (regexMatch $pattern $desired) -}}
{{- fail "image guard desiredImage must end with @sha256:<64 hexadecimal characters>" -}}
{{- end -}}
{{- if ne (lower (regexFind $pattern $current)) (lower (regexFind $pattern $desired)) -}}
{{- fail (printf "%s image digest would change. V1 supports configuration changes and Coordinator scaling, not binary upgrades; use a separate reviewed maintenance upgrade workflow" $workload) -}}
{{- end -}}
{{- end -}}

{{- define "arangodb.validateExistingImages" -}}
{{- $root := . -}}
{{- $desired := include "arangodb.image" . -}}
{{- range $target := list (dict "kind" "StatefulSet" "suffix" "agents") (dict "kind" "StatefulSet" "suffix" "dbservers") (dict "kind" "Deployment" "suffix" "coordinators") -}}
{{- $name := printf "%s-%s" (include "arangodb.fullname" $root) $target.suffix -}}
{{- $existing := lookup "apps/v1" $target.kind $root.Release.Namespace $name -}}
{{- if $existing -}}
{{- $server := dict "image" "" -}}
{{- range $container := $existing.spec.template.spec.containers -}}
{{- if eq $container.name "arangodb" -}}
{{- $_ := set $server "image" $container.image -}}
{{- end -}}
{{- end -}}
{{- if empty $server.image -}}
{{- fail (printf "Cannot verify the ArangoDB container image in existing %s/%s" $target.kind $name) -}}
{{- end -}}
{{- include "arangodb.assertSameImageDigest" (dict "currentImage" $server.image "desiredImage" $desired "workload" (printf "%s/%s" $target.kind $name)) -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "arangodb.validate" -}}
{{- if empty .Values.image.digest -}}{{- fail "image.digest must be the approved image's sha256:<64 hex> digest" -}}{{- end -}}
{{- if not (regexMatch "^sha256:[a-fA-F0-9]{64}$" .Values.image.digest) -}}
{{- fail "image.digest must match sha256:<64 hexadecimal characters>" -}}
{{- end -}}
{{- if not (regexMatch "^3[.]11[.][0-9]+([.][0-9]+|-[A-Za-z0-9.-]+)?$" .Values.image.tag) -}}
{{- fail "image.tag must pin a 3.11 patch release" -}}
{{- end -}}
{{- range $name, $value := dict "auth.jwt.existingSecret" .Values.auth.jwt.existingSecret "auth.admin.existingSecret" .Values.auth.admin.existingSecret "persistence.storageClass" .Values.persistence.storageClass -}}
{{- if empty $value -}}{{- fail (printf "%s is required" $name) -}}{{- end -}}
{{- end -}}
{{- if or (ne (int .Values.agents.replicas) 3) (ne (int .Values.dbServers.replicas) 3) -}}
{{- fail "v1 fixes agents.replicas and dbServers.replicas at 3; storage-role resizing needs a recovery plan" -}}
{{- end -}}
{{- if lt (int .Values.coordinators.replicas) 2 -}}
{{- fail "coordinators.replicas must be at least 2" -}}
{{- end -}}
{{- if le (int .Values.coordinators.terminationGracePeriodSeconds) (add (int .Values.coordinators.drain.timeoutSeconds) (int .Values.coordinators.drain.endpointPropagationSeconds) 10) -}}
{{- fail "coordinators.terminationGracePeriodSeconds must exceed drain timeout + endpoint propagation + 10 seconds" -}}
{{- end -}}
{{- include "arangodb.validateExistingImages" . -}}
{{- end -}}

{{- define "arangodb.podSecurityContext" -}}
runAsNonRoot: true
seccompProfile:
  type: RuntimeDefault
{{- end -}}

{{- define "arangodb.containerSecurityContext" -}}
allowPrivilegeEscalation: false
readOnlyRootFilesystem: true
capabilities:
  drop: [ALL]
{{- end -}}

{{- define "arangodb.resourceEnvironment" -}}
- name: ARANGODB_OVERRIDE_DETECTED_TOTAL_MEMORY
  valueFrom:
    resourceFieldRef:
      resource: limits.memory
      divisor: "1"
- name: ARANGODB_OVERRIDE_DETECTED_NUMBER_OF_CORES
  valueFrom:
    resourceFieldRef:
      resource: limits.cpu
      divisor: "1"
- name: HOME
  value: /tmp
{{- end -}}

{{- define "arangodb.affinity" -}}
podAntiAffinity:
  {{- if and .root.Values.scheduling.requiredAntiAffinity (ne .role "coordinators") }}
  requiredDuringSchedulingIgnoredDuringExecution:
    - labelSelector:
        matchLabels:
          {{- include "arangodb.selectorLabels" .root | nindent 10 }}
          app.kubernetes.io/component: {{ .role }}
      topologyKey: {{ .root.Values.scheduling.topologyKey | quote }}
  {{- else }}
  preferredDuringSchedulingIgnoredDuringExecution:
    - weight: 100
      podAffinityTerm:
        labelSelector:
          matchLabels:
            {{- include "arangodb.selectorLabels" .root | nindent 12 }}
            app.kubernetes.io/component: {{ .role }}
        topologyKey: {{ .root.Values.scheduling.topologyKey | quote }}
  {{- end }}
{{- end -}}

{{- define "arangodb.bootstrapHash" -}}
{{- printf "%s%s%s%s%s" (toJson .Values) .Chart.Version (.Files.Get "files/common.js") (.Files.Get "files/bootstrap.js") (.Files.Get "files/run-bootstrap.sh") | sha256sum | trunc 10 -}}
{{- end -}}
