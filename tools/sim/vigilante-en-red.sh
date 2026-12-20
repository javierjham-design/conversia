#!/usr/bin/env bash
# Corre tools/sim/vigilante.mjs DENTRO de la red del stack de simulación.
#
# Por qué: en Windows, el proxy de puertos de Docker Desktop suma cientos de milisegundos bajo
# concurrencia (ver prelanzamiento-en-red.sh). La ola v1 mide cuánto tarda la pantalla del
# vigilante: tiene que medir la API, no ese proxy.
#
# Uso:  bash tools/sim/vigilante-en-red.sh v1      (o all, o v1,v2…)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SIM="$ROOT/tools/sim"
if command -v cygpath >/dev/null 2>&1; then SIM="$(cygpath -w "$SIM")"; fi

# `mock-railway`: la ola v4 levanta adentro un Railway y un GitHub de juguete, y el worker y la API los
# alcanzan por ese nombre.
MSYS_NO_PATHCONV=1 docker run --rm --network conversia-sim_default --network-alias mock-railway \
  -v //var/run/docker.sock:/var/run/docker.sock \
  -v "$SIM:/app/tools/sim" -w /app \
  -e SIM_API=http://api:4000 -e SIM_EN_RED=1 -e SIM_OUT=/app/tools/sim/out \
  -e V1_ORGS -e V1_MENSAJES -e V1_MINUTOS -e V1_CONTACTOS -e V2_RESPUESTAS -e V3_ORGS \
  node:22-alpine sh -c 'apk add --no-cache postgresql-client redis docker-cli >/dev/null && node tools/sim/vigilante.mjs "$@"' -- "$@"
