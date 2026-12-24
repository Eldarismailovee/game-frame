#!/bin/sh
set -eu
umask 077
if [ ! -s .preview/auth-secret ]; then
  openssl rand -hex 48 > .preview/auth-secret
fi
if ! openssl x509 -in .preview/localhost.crt -checkend 3600 -noout >/dev/null 2>&1; then
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 30 \
    -keyout .preview/localhost.key -out .preview/localhost.crt -subj '/CN=localhost' \
    -addext 'subjectAltName=DNS:localhost,IP:127.0.0.1'
fi
exec node src/server.ts
