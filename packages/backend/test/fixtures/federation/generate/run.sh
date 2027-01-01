#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# 使い方: ./run.sh mastodon|misskey|engawa
# 公式イメージの中で要求を生成し、.work/out に置く。fixtureへの変換は convert.mjs が行う。
set -euo pipefail
cd "$(dirname "$0")"
software=${1:?mastodon, misskey or engawa}
trap 'docker compose down -v >/dev/null 2>&1' EXIT
rm -rf .work && mkdir -p .work/tls .work/out .work/keys && chmod 777 .work/out
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=engawa.example -addext subjectAltName=DNS:engawa.example,DNS:peer.example \
	-keyout .work/tls/key.pem -out .work/tls/cert.pem 2>/dev/null
chmod 644 .work/tls/key.pem
node -e '
const { writeFileSync } = require("node:fs");
for (const [name, key] of Object.entries(require("../keys.json").keys)) {
	writeFileSync(`.work/keys/${name}.pem`, key.privateKeyPem);
	writeFileSync(`.work/keys/${name}.pub.pem`, key.publicKeyPem);
}'
sed "s/SOFTWARE/$software/" misskey.yml > .work/misskey.yml
r() { openssl rand -hex 32; }
cat > .work/mastodon.env <<ENV
SECRET_KEY_BASE=$(r)$(r)
ACTIVE_RECORD_ENCRYPTION_DETERMINISTIC_KEY=$(r)
ACTIVE_RECORD_ENCRYPTION_KEY_DERIVATION_SALT=$(r)
ACTIVE_RECORD_ENCRYPTION_PRIMARY_KEY=$(r)
ENV
docker compose run --rm "$software"
node convert.mjs "$software"
