#!/bin/sh
# Real documents from LibreOffice, qpdf and 7z: a review found what our own XML samples did not.
# Rebuild (only missing files are written): docker run --rm -v "$PWD":/gen -v "$PWD":/out debian:trixie-slim sh /gen/make.sh
# *.render.txt is what a reader sees: the PDF export of the same document, through pdftotext.
set -eu
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq >/dev/null
apt-get install -y -qq --no-install-recommends libreoffice-writer-nogui libreoffice-calc-nogui libreoffice-impress-nogui \
  python3-uno qpdf p7zip-full poppler-utils fonts-dejavu-core zip >/dev/null
cd /out
python3 /gen/make.py
P='Parol2026'
missing() { [ ! -f "$1" ]; }
missing enc-rc4-40.pdf && qpdf --allow-weak-crypto --encrypt "$P" owner 40 -- plain.pdf enc-rc4-40.pdf
missing enc-rc4-128.pdf && qpdf --allow-weak-crypto --encrypt "$P" owner 128 --use-aes=n -- plain.pdf enc-rc4-128.pdf
missing enc-aes128-objstm.pdf && qpdf --object-streams=generate --encrypt "$P" owner 128 --use-aes=y -- plain.pdf enc-aes128-objstm.pdf
missing enc-aes256.pdf && qpdf --encrypt "$P" owner 256 -- plain.pdf enc-aes256.pdf
missing enc-aes256-owneronly.pdf && qpdf --encrypt "" owner 256 --extract=n --print=none -- plain.pdf enc-aes256-owneronly.pdf
missing secret.txt && printf 'GITHUB_TOKEN=ghp_%s\n' RRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRR > secret.txt
missing enc-aes.zip && 7z a -tzip -mem=AES256 -p"$P" enc-aes.zip secret.txt >/dev/null
for f in *.render.pdf; do if [ -f "$f" ]; then pdftotext -layout "$f" "${f%.pdf}.txt"; rm "$f"; fi; done
chown -R "$(stat -c %u:%g /gen/make.py)" /out
ls -la /out
