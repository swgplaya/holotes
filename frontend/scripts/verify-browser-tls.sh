#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only
# SPDX-FileCopyrightText: 2026 swgplaya
set -eu

export HOME="$(mktemp -d)"
root="$HOME/root.crt"
cat > "$root"
chrome="$(find /ms-playwright -type f -path '*/chrome-linux64/chrome' -print -quit)"
test -x "$chrome"

probe() {
    timeout 25 "$chrome" --headless --no-sandbox --disable-gpu \
        --disable-background-networking --no-first-run \
        --user-data-dir="$HOME/$1" --dump-dom https://localhost/health/live 2>&1
}

# Chromium may exit successfully after rendering a certificate error page.
unknown="$(probe before-trust || true)"
if printf '%s' "$unknown" | grep -Fq '{"status":"live"}' ||
   ! printf '%s' "$unknown" | grep -Eq 'ERR_CERT_AUTHORITY_INVALID|net_error -202'; then
    echo 'Chromium did not reject the unknown test CA' >&2
    exit 1
fi

db="$HOME/.pki/nssdb"
mkdir -p "$db"
certutil -N -d "sql:$db" --empty-password
certutil -A -d "sql:$db" -n Holotes-E2E -t 'C,,' -i "$root"

trusted="$(probe after-trust)"
if ! printf '%s' "$trusted" | grep -Fq '{"status":"live"}'; then
    echo 'Chromium did not accept the HTTPS endpoint with the test CA' >&2
    exit 1
fi

echo 'Chromium rejected the unknown CA and accepted the Caddy endpoint with scoped trust'
