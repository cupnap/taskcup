{{- define "taskcup.name" -}}
{{- printf "%s-taskcup" .Release.Name | trunc 52 | trimSuffix "-" -}}
{{- end -}}

{{- define "taskcup.backendPort" -}}
{{- ternary "https" "http" (not (empty .Values.ingress.upstreamTLSSecret)) -}}
{{- end -}}

{{- define "taskcup.selector" -}}
app.kubernetes.io/name: taskcup
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/component: server
{{- end -}}

{{- define "taskcup.containerSecurity" -}}
allowPrivilegeEscalation: false
readOnlyRootFilesystem: true
capabilities:
  drop: [ALL]
{{- end -}}

{{- define "taskcup.podSecurity" -}}
runAsNonRoot: true
runAsUser: 1000
runAsGroup: 1000
fsGroup: 1000
fsGroupChangePolicy: OnRootMismatch
seccompProfile:
  type: RuntimeDefault
{{- end -}}

{{- define "taskcup.pullSecrets" -}}
{{- with .Values.images.pullSecrets }}
imagePullSecrets:
  {{- range . }}
  - name: {{ . | quote }}
  {{- end }}
{{- end }}
{{- end -}}

{{- define "taskcup.releaseImage" -}}
{{- with index .images .component -}}
{{- if ne $.images.overrideVersion $.version -}}
{{- fail "Clear images.api and images.web or update the overrides and set images.overrideVersion to releaseVersion" -}}
{{- end -}}
{{- . -}}
{{- else -}}
{{- if or (eq (lower .version) "latest") (not (regexMatch "^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$" .version)) -}}
{{- fail "releaseVersion must be a versioned image tag when using the published images" -}}
{{- end -}}
{{- printf "ghcr.io/cupnap/taskcup-%s:%s" .component .version -}}
{{- end -}}
{{- end -}}

{{- define "taskcup.databaseEnv" -}}
- name: DATABASE_URL
  valueFrom:
    secretKeyRef:
      name: {{ .secret | quote }}
      key: DATABASE_URL
{{- if .ca }}
- name: NODE_EXTRA_CA_CERTS
  value: /etc/taskcup/database/ca.crt
{{- end }}
{{- end -}}

{{- define "taskcup.databaseMount" -}}
- name: database-ca
  mountPath: /etc/taskcup/database
  readOnly: true
{{- end -}}

{{- define "taskcup.databaseVolume" -}}
- name: database-ca
  configMap:
    name: {{ . | quote }}
    items:
      - key: ca.crt
        path: ca.crt
{{- end -}}
