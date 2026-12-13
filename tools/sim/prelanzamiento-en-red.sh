#!/usr/bin/env bash
# Corre tools/sim/prelanzamiento.mjs DENTRO de la red del stack de simulación.
#
# Por qué: en Windows, el proxy de puertos de Docker Desktop suma cientos de milisegundos bajo
# concurrencia (12-dic-2026: p95 de 501 ms desde el host contra 266 ms desde la red del stack, mismo
# código y misma carga). Las olas que miden latencia tienen que medir la API, no ese proxy.
#
# El socket de Docker va montado: las olas e2 y e5 corren un script DENTRO de los contenedores del
# stack (`docker exec`), así `all` va de una sola pasada. Los scripts de `packages/database/scripts`
# van montados para que la ola e8 copie al stack la versión de ESTE checkout.
#
# Uso:  bash tools/sim/prelanzamiento-en-red.sh e7      (o all, o e1,e7…)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SIM="$ROOT/tools/sim"
SCRIPTS="$ROOT/packages/database/scripts"
if command -v cygpath >/dev/null 2>&1; then SIM="$(cygpath -w "$SIM")"; SCRIPTS="$(cygpath -w "$SCRIPTS")"; fi

MSYS_NO_PATHCONV=1 docker run --rm --network conversia-sim_default \
  -v //var/run/docker.sock:/var/run/docker.sock \
  -v "$SIM:/app/tools/sim" -v "$SCRIPTS:/app/packages/database/scripts:ro" -w /app \
  -e SIM_API=http://api:4000 -e SIM_EN_RED=1 -e SIM_OUT=/app/tools/sim/out \
  -e E1_ORGS -e E1_INBOUNDS -e E7_MIN -e E7_USUARIOS -e E7_CONVERSACIONES \
  -e E3_ORGS -e E3_DMS -e E3_RECONECTAN -e E3_DMS_RECON -e E6_ORGS -e E6_INBOUNDS \
  -e E2_INTENTOS -e E2_DMS -e E4_USUARIOS -e E4_POR_USUARIO -e E4_AJENOS -e E5_CONEXIONES -e E5_CAIDAS -e E5_DMS \
  node:22-alpine sh -c 'apk add --no-cache postgresql-client redis docker-cli >/dev/null && node tools/sim/prelanzamiento.mjs "$@"' -- "$@"
