#!/bin/sh
# Each checkout gets its own project, volumes and published ports on the Docker host.
set -eu
umask 077

write_defaults() {
  while IFS= read -r line; do
    case "$line" in
      TASKCUP_SECRET_KEYS=)
        printf 'TASKCUP_SECRET_KEYS=v1:'
        head -c 32 /dev/urandom | base64 ;;
      POSTGRES_PASSWORD=)
        printf 'POSTGRES_PASSWORD='
        od -An -N24 -tx1 /dev/urandom | tr -d ' \n'
        printf '\n' ;;
      TASKCUP_SETUP_CODE=)
        printf 'TASKCUP_SETUP_CODE='
        od -An -N32 -tx1 /dev/urandom | tr -d ' \n'
        printf '\n' ;;
      *) printf '%s\n' "$line" ;;
    esac
  done
}

read_env() {
  awk -v mode="$1" '
    function trim(text) {
      sub(/^[[:space:]]+/, "", text)
      sub(/[[:space:]]+$/, "", text)
      return text
    }
    function ends_quote(text, quote,    i, char) {
      for (i = 1; i <= length(text); i++) {
        char = substr(text, i, 1)
        if (char == quote) return 1
        if (char == "\\" && (quote == "\"" || substr(text, i+1, 1) == quote)) i++
      }
      return 0
    }
    FILENAME == ARGV[1] {
      if (quote != "") {
        if (ends_quote($0, quote)) quote = ""
        next
      }
      line = trim($0)
      sub(/^export[[:space:]]+/, "", line)
      if (!match(line, /^[A-Za-z_][A-Za-z_0-9]*[[:space:]]*[=:]/)) next
      key = trim(substr(line, 1, RLENGTH-1))
      value = trim(substr(line, RLENGTH+1))
      first = substr(value, 1, 1)
      if (first == "\"" || first == "\047") {
        if (!ends_quote(substr(value, 2), first)) quote = first
        if (substr(value, 2, 1) == first) value = ""
      } else if (first == "#") {
        value = ""
      }
      present[key] = 1
      values[key] = value
      next
    }
    mode == "upgrade" && /^[A-Za-z_][A-Za-z_0-9]*=/ {
      key = substr($0, 1, index($0, "=")-1)
      if (!(key in present)) print
    }
    END {
      if (mode != "check") exit
      count = split("COMPOSE_PROJECT_NAME WEB_PORT API_PORT POSTGRES_PORT APP_ORIGIN POSTGRES_USER POSTGRES_DB POSTGRES_PASSWORD TASKCUP_SECRET_ACTIVE_KEY TASKCUP_SECRET_KEYS", required)
      for (i = 1; i <= count; i++) {
        key = required[i]
        if ((key in ENVIRON ? ENVIRON[key] : values[key]) == "") print key
      }
    }
  ' .env .env.example
}

case "${1:-}" in
  upgrade)
    exec 9<.
    flock 9
    missing=$(read_env upgrade)
    if [ -n "$missing" ]; then
      env_file=$(realpath .env)
      temp=$(mktemp "${env_file}.upgrade.XXXXXX")
      trap 'rm -f "$temp"' EXIT
      cat .env > "$temp"
      if [ -s "$temp" ]; then printf '\n' >> "$temp"; fi
      printf '%s\n' "$missing" | write_defaults >> "$temp"
      mv -f "$temp" "$env_file"
    fi
    chmod 600 .env
    exit ;;
  check)
    missing=$(read_env check)
    if [ -n "$missing" ]; then
      printf 'Required settings are missing:\n%s\nRun make env-upgrade to update .env. Fill in the settings that are present but empty by hand.\n' "$missing" >&2
      exit 1
    fi
    exit ;;
esac

id=$(pwd -P | cksum | cut -d' ' -f1)
port=$((20000 + (id % 12000) * 3))
# TASKCUP_PUBLIC_HOST opens the plain HTTP development server on WEB_BIND for a trusted network.
address=${TASKCUP_PUBLIC_HOST:-localhost}
bind=127.0.0.1
if [ "$address" != localhost ]; then
  bind=0.0.0.0
  printf '%s\n' 'TASKCUP_PUBLIC_HOST exposes the development web server over HTTP. Use a trusted network only. For HTTPS, see docker/production/OPERATIONS.txt.' >&2
fi
sed -e "s/^COMPOSE_PROJECT_NAME=.*/COMPOSE_PROJECT_NAME=taskcup-$id/" \
    -e "s/^WEB_PORT=.*/WEB_PORT=$port/" \
    -e "s/^WEB_BIND=.*/WEB_BIND=$bind/" \
    -e "s/^API_PORT=.*/API_PORT=$((port + 1))/" \
    -e "s/^POSTGRES_PORT=.*/POSTGRES_PORT=$((port + 2))/" \
    -e "s|^APP_ORIGIN=.*|APP_ORIGIN=http://$address:$port|" .env.example | write_defaults > .env.tmp.$$
# Preserve any .env another make invocation completed first.
ln .env.tmp.$$ .env 2>/dev/null || test -f .env
rm .env.tmp.$$
