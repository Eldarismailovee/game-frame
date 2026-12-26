#!/bin/sh
set -eu
if [ "${NODE_ENV:-}" = production ]; then
  echo "Local preview disabled in production" >&2
  exit 2
fi
umask 077

mkdir -p .preview

if [ ! -s .preview/auth-secret ]; then
  openssl rand -hex 48 > .preview/auth-secret
fi

if ! openssl x509 -in .preview/localhost.crt -checkend 3600 -noout >/dev/null 2>&1; then
  if command -v mkcert >/dev/null 2>&1; then
    mkcert -cert-file .preview/localhost.crt -key-file .preview/localhost.key localhost 127.0.0.1 ::1 >/dev/null 2>&1
  else
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 30 \
      -keyout .preview/localhost.key -out .preview/localhost.crt -subj '/CN=localhost' \
      -addext 'subjectAltName=DNS:localhost,IP:127.0.0.1' >/dev/null 2>&1
  fi
fi

exec node src/server.ts
