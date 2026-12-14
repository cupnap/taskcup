#!/bin/sh
set -eu
umask 077

cd /run/taskcup
# Keep the PostgreSQL credentials, TLS key and application key ring together.
# Publish a complete directory so a failed init never leaves half a key ring.
exec 9>.lock
flock -x 9
if [ ! -s /run/taskcup-backup/password ]; then
  openssl rand -hex 32 > /run/taskcup-backup/.password-new
  chgrp 1000 /run/taskcup-backup/.password-new
  chmod 0640 /run/taskcup-backup/.password-new
  mv -T -- /run/taskcup-backup/.password-new /run/taskcup-backup/password
  sync -f /run/taskcup-backup
fi
if [ -d config ]; then exit 0; fi
rm -rf -- .staged.*
staged=$(mktemp -d .staged.XXXXXXXX)
trap 'rm -rf -- "$staged"' EXIT

mkdir "$staged/api" "$staged/db"
openssl rand -hex 32 > "$staged/db/postgres.password"
openssl rand -hex 32 > "$staged/db/api.password"
openssl rand -hex 32 > "$staged/api/setup.code"

openssl req -x509 -nodes -newkey rsa:3072 -days 3650 -subj /CN=postgres \
  -addext subjectAltName=DNS:postgres -keyout "$staged/db/server.key" \
  -out "$staged/server.crt" >/dev/null 2>&1
chmod 0644 "$staged/server.crt"
{
  printf "DATABASE_URL='postgresql://taskcup:%s@postgres:5432/taskcup?sslmode=verify-full&sslrootcert=/run/taskcup/config/server.crt'\n" \
    "$(cat "$staged/db/api.password")"
  printf 'TASKCUP_SECRET_ACTIVE_KEY=v1\nTASKCUP_SECRET_KEYS=v1:%s\nTASKCUP_SETUP_CODE=%s\n' \
    "$(openssl rand -base64 32)" "$(cat "$staged/api/setup.code")"
} > "$staged/api/settings"
cat > "$staged/api/setup-link" <<'SETUP'
#!/bin/sh
exec node -e '
const { readFileSync } = require("node:fs");
async function main() {
  const response = await fetch("http://127.0.0.1:3000/api/auth/setup", { signal: AbortSignal.timeout(3000) });
  if (!response.ok) throw new Error();
  const state = await response.json();
  if (!state.webSetupEnabled) return console.log("The first administrator has already been created.");
  const code = readFileSync("/run/taskcup/config/api/setup.code", "utf8").trim();
  console.log(new URL(process.env.APP_ORIGIN).origin + "/setup#code=" + code);
}
main().catch(() => {
  console.error("Taskcup is still starting. Try this command again in a moment.");
  process.exitCode = 1;
});
'
SETUP
chmod 0750 "$staged/api"
chmod 0640 "$staged/api/settings" "$staged/api/setup.code"
chmod 0550 "$staged/api/setup-link"
chmod 0711 "$staged"
chgrp -R 1000 "$staged/api"
sync -f "$staged"
mv -T -- "$staged" config
sync -f .
