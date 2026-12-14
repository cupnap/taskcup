#!/bin/sh
set -eu

operation="$1"
case "${BACKUP_FILE:-}" in
  /*) ;;
  *) echo 'Set BACKUP_FILE to an absolute archive path' >&2; exit 1 ;;
esac

directory="$(dirname -- "$BACKUP_FILE")"
filename="$(basename -- "$BACKUP_FILE")"
case "$directory" in
  *:*) echo 'Archive paths cannot contain a colon' >&2; exit 1 ;;
esac
if [ ! -d "$directory" ]; then
  echo 'The archive directory does not exist' >&2
  exit 1
fi
if [ "$operation" = backup ]; then
  case "${BACKUP_FORMAT:-native}:$filename" in
    native:*.tar.gz|xml:*.xml.gz) ;;
    *) echo 'Use BACKUP_FORMAT=native with .tar.gz or BACKUP_FORMAT=xml with .xml.gz' >&2; exit 1 ;;
  esac
  exec docker compose run --rm -T --no-deps --volume "$directory:/operator" \
    site-backup backup "/operator/$filename" "${BACKUP_FORMAT:-native}"
fi
if [ ! -f "$BACKUP_FILE" ]; then
  echo 'The backup archive does not exist' >&2
  exit 1
fi
if [ "$operation" = verify ]; then
  exec docker compose run --rm -T --no-deps --volume "$directory:/operator:ro" site-backup verify "/operator/$filename"
fi
if [ "${RESTORE_CONFIRM:-}" != 1 ]; then
  echo 'Set RESTORE_CONFIRM=1 for a site restore' >&2
  exit 1
fi
if [ "$operation" = sandbox ]; then
  if [ "${SITE_SANDBOX:-}" != 1 ] || [ -z "${SANDBOX_ADMIN_EMAIL:-}" ] || [ -z "${SANDBOX_ADMIN_PASSWORD:-}" ]; then
    echo 'Set SITE_SANDBOX=1 and provide sandbox administrator email and password in a separate stack' >&2
    exit 1
  fi
fi
docker compose stop api site-backup
exec docker compose run --rm -T --no-deps --volume "$directory:/operator:ro" \
  -e RESTORE_CONFIRM -e SITE_SANDBOX -e SANDBOX_ADMIN_EMAIL -e SANDBOX_ADMIN_PASSWORD \
  site-backup "$operation" "/operator/$filename"
