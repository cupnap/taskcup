#!/bin/sh
set -eu

fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
cp Makefile .env.example "$fixture"
mkdir "$fixture/docker"
cp docker/init-env.sh "$fixture/docker"
cd "$fixture"

cat > .env <<'EOF'
COMPOSE_PROJECT_NAME=taskcup-office
WEB_PORT=48312
API_PORT=48313
POSTGRES_PORT=48314
APP_ORIGIN=https://taskcup.example.test
POSTGRES_USER=taskcup
POSTGRES_DB=taskcup
POSTGRES_PASSWORD='Старый пароль #123'
export TOKEN_RATE_LIMIT = 300
OUTBOUND_ALLOWLIST=
CUSTOM_MULTILINE='Офис Taskcup
TOKEN_RATE_WINDOW_MS=123456
'
CUSTOM_SETTING='Офис Taskcup'
EOF
# Match an existing file without a final newline.
truncate -s -1 .env
cp .env original
chmod 644 .env

mkdir bin
printf '#!/bin/sh\necho "Docker should never run for an incomplete .env" >&2\nexit 1\n' > bin/docker
chmod +x bin/docker
export PATH="$fixture/bin:$PATH"

echo 'env-upgrade preserves a legacy .env and adds every missing key once'
make env-upgrade
head -c "$(wc -c < original)" .env | cmp original -
# The similarly named line in CUSTOM_MULTILINE is part of that value.
sed "/^CUSTOM_MULTILINE=/,/^'$/d" .env > settings
awk -F= '/^[A-Z][A-Z_0-9]*=/ {print $1}' .env.example | while IFS= read -r key; do
  test "$(awk -v key="$key" '$0 ~ "^(export[[:space:]]+)?" key "[[:space:]]*=" {n++} END {print n+0}' settings)" -eq 1
done
test "$(sed -n '/^TOKEN_RATE_WINDOW_MS=/p' settings)" = "$(sed -n '/^TOKEN_RATE_WINDOW_MS=/p' .env.example)"
secret=$(sed -n 's/^TASKCUP_SECRET_KEYS=v1://p' .env)
printf '%s' "$secret" | base64 -d > decoded
test "$(wc -c < decoded)" -eq 32
setup_code=$(sed -n 's/^TASKCUP_SETUP_CODE=//p' .env)
printf '%s\n' "$setup_code" | grep -Eq '^[0-9a-f]{64}$'
test "$(stat -c %a .env)" = 600
cp .env upgraded
make env-upgrade
cmp upgraded .env
make check-env
echo 'ok - env-upgrade preserves a legacy .env and adds every missing key once'

rm .env
make .env
fresh_code=$(sed -n 's/^TASKCUP_SETUP_CODE=//p' .env)
printf '%s\n' "$fresh_code" | grep -Eq '^[0-9a-f]{64}$'
test "$fresh_code" != "$setup_code"
echo 'ok - a fresh .env receives an independent setup code'

cp original .env
unset TASKCUP_SECRET_ACTIVE_KEY TASKCUP_SECRET_KEYS
for target in up migrate; do
  if make "$target" > output 2>&1; then
    exit 1
  fi
  grep -F 'Run make env-upgrade' output
  if grep -Fq 'Docker should never run' output; then
    exit 1
  fi
done
echo 'ok - up and migrate report the upgrade command before invoking Docker'
