#!/usr/bin/env bash
# Corre tools/sim/prelanzamiento.mjs DENTRO de la red del stack de simulación.
#
# Por qué: en Windows, el proxy de puertos de Docker Desktop suma cientos de milisegundos bajo
# concurrencia (12-dic-2026: p95 de 501 ms desde el host contra 266 ms desde la red del stack, mismo
# código y misma carga). Las olas que miden latencia tienen que medir la API, no ese proxy.
#
# Uso:  bash tools/sim/prelanzamiento-en-red.sh e7      (o all, o e1,e7…)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SIM="$ROOT/tools/sim"
if command -v cygpath >/dev/null 2>&1; then SIM="$(cygpath -w "$SIM")"; fi

MSYS_NO_PATHCONV=1 docker run --rm --network conversia-sim_default \
  -v "$SIM:/app/tools/sim" -w /app \
  -e SIM_API=http://api:4000 -e SIM_EN_RED=1 -e SIM_OUT=/app/tools/sim/out \
  -e E1_ORGS -e E1_INBOUNDS -e E7_MIN -e E7_USUARIOS -e E7_CONVERSACIONES \
  -e E3_ORGS -e E3_DMS -e E3_RECONECTAN -e E3_DMS_RECON -e E6_ORGS -e E6_INBOUNDS \
  node:22-alpine sh -c 'apk add --no-cache postgresql-client redis >/dev/null && node tools/sim/prelanzamiento.mjs "$@"' -- "$@"
