#!/bin/sh
set -eu
# All keys are generated for this test stand and kept outside the checkout.
target=${MAIL_TEST_PKI:?Set MAIL_TEST_PKI}
parent=$(dirname "$target")
mkdir -p "$parent"
if [ "${1:-}" != "--in-container" ]; then
  exec docker compose run --rm --no-deps -v "$parent:/mail-test-pki" \
    -e MAIL_TEST_PKI="/mail-test-pki/$(basename "$target")" tools sh /work/docker/mail-test-pki.sh --in-container
fi
exec 9>"$target.lock"
flock 9
if [ -f "$target/greenmail.p12" ] &&
   openssl x509 -in "$target/ca.pem" -noout -checkend 3600 >/dev/null &&
   openssl x509 -in "$target/server.pem" -noout -ext subjectAltName | grep -q DNS:peer-fixture &&
   openssl x509 -in "$target/server.pem" -noout -ext subjectAltName | grep -q DNS:push-fixture; then
  exit 0
fi
staging=$(mktemp -d "$(dirname "$target")/greenmail-pki.XXXXXXXX")
retired=
trap 'rm -rf "$staging" ${retired:+"$retired"}' EXIT
cd "$staging"
umask 077
openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 30 -subj '/CN=Taskcup GreenMail Tests' \
  -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign,cRLSign' -keyout ca.key -out ca.pem
openssl req -new -newkey rsa:2048 -nodes -sha256 -subj '/CN=greenmail' -keyout server.key -out server.csr
cat > server.ext <<'EXTENSIONS'
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature,keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = DNS:greenmail,DNS:oidc-fixture,DNS:directory-fixture,DNS:incidents-fixture,DNS:crm-fixture,DNS:peer-fixture,DNS:push-fixture,IP:127.0.0.1
EXTENSIONS
openssl x509 -req -in server.csr -CA ca.pem -CAkey ca.key -CAcreateserial -days 30 -sha256 \
  -extfile server.ext -out server.pem
openssl pkcs12 -export -inkey server.key -in server.pem -certfile ca.pem -out greenmail.p12 -passout pass:taskcup-test
# Java runs with a different container uid. Only the test service reads this keystore.
chmod 0755 "$staging"
chmod 0644 greenmail.p12
rm ca.key ca.srl server.csr server.ext
# Rename the finished directory so concurrent test starts cannot read a partial set.
if [ -d "$target" ]; then
  retired="$staging.retired"
  mv -T "$target" "$retired"
fi
mv -T "$staging" "$target"
