# Stack de simulación (Docker)

Entorno **aislado** para probar la app (PWA + push + bandeja) y correr cargas, **nunca contra producción**. Levanta Postgres + Redis + API + worker + conversia-web con un comando, proveedores en **mock** y datos de demo sembrados.

## Arrancar (un comando)

```bash
bash tools/sim/up.sh        # o: pnpm sim:up
```

La primera vez construye 3 imágenes del monorepo (api, worker, conversia-web) — tarda unos minutos. Después es casi instantáneo. El script espera a que la migración/seed (`db-init`) termine y a que la API (`:4000/health`) y el front (`:3002`) respondan.

Al terminar:

| Servicio | URL / puerto |
|---|---|
| conversia-web | http://localhost:3002 |
| API | http://localhost:4000 (health `/health`) |
| Postgres | localhost:**5433** (db `conversia_sim`) |
| Redis | localhost:6379 |

## Parar

```bash
pnpm sim:down                      # conserva datos
DOWN=v bash tools/sim/up.sh        # borra el volumen (BD fresca)
```

## Cómo está armado

- `docker-compose.sim.yml` — los 6 servicios. `db-init` es **one-shot**: construye la imagen del monorepo (compartida por `api`) y corre `db:deploy` + `db:setup` (rol `conversia_app` + RLS) + `db:seed`; `api`/`worker` esperan con `depends_on: service_completed_successfully`, así que `up` solo deja todo listo y en orden.
- `.env.sim` — env común (mock + secretos de PRUEBA + VAPID de PRUEBA). Las URLs de BD por servicio (admin para `db-init`, `conversia_app` para `api`/`worker`) se fijan en el compose.
- `api` corre como `conversia_app` (RLS real, como producción endurecida); `DIRECT_DATABASE_URL` = admin.

## Cargas

- **Paridad (M6.2)**: `node tools/sim/sim250.mjs w1` … `w7` contra este stack valida los mismos invariantes de `docs/CARGA_MASIVA_RESULTADOS.md` (dinero, dedupe, sin pérdidas).

> ⚠ **El stack tiene DOS modos y la carga necesita el segundo.** `.env.sim` trae
> `WEB_URL` y `WEB_URL_CONVERSIA` con el **mismo** valor (`http://localhost:3002`) para que
> el e2e de Playwright funcione en local. Pero la marca se resuelve comparando el `Origin`
> contra `WEB_URL_CONVERSIA` (`brandFromOrigin`), así que con un solo dominio **todo nace
> "conversia"** y las olas de frontera de marca (W6) emiten una docena de `CRÍTICO` que no
> existen: parecen agujeros de seguridad y son configuración. Para la regresión de marca,
> levanta el stack con `WEB_URL_CONVERSIA=https://app.conversia.cl` (no hace falta que
> resuelva: solo se compara como cabecera) y deja `SIM_ORIGIN_CV` por omisión. `sim250`
> aborta solo si detecta los dos orígenes en el mismo dominio base, y te dice esto mismo.
>
> El script necesita `psql` y `redis-cli` en el PATH. Si la máquina no los tiene (Windows,
> por ejemplo), va dentro de un contenedor en la red del stack:
>
> ```bash
> docker run --rm --network conversia-sim_default -v "$PWD/tools/sim:/app/tools/sim" -w /app \
>   -e SIM_API=http://api:4000 -e SIM_PG_HOST=postgres -e SIM_PG_PORT=5432 \
>   node:22-alpine sh -c 'apk add --no-cache postgresql-client redis >/dev/null &&
>     mv /usr/bin/redis-cli /usr/bin/redis-cli.real &&
>     printf "#!/bin/sh\nexec /usr/bin/redis-cli.real -h redis \"\$@\"\n" > /usr/bin/redis-cli &&
>     chmod +x /usr/bin/redis-cli && node tools/sim/sim250.mjs all'
> ```
>
> Y con base LIMPIA (`DOWN=v bash tools/sim/up.sh`): el usuario sonda del smoke-gate ya
> existe si hubo una corrida previa, y entonces la sonda vuelve vacía y aborta.
- Humo de prod (otro script, read-only contra producción): `node tools/sim/smoke-prod.mjs`.

## Campaña completa de prelanzamiento (dic-2026)

Cada corrida necesita el stack en un modo distinto, y en el modo equivocado da rojos que no
existen o, peor, verdes vacíos. El orden que funciona, cada bloque con base limpia
(`docker compose -f tools/sim/docker-compose.sim.yml down -v` y `up -d --no-build`):

1. **`sim250` (regresión de dinero, dedupe y marca, modelo por conversación).** Base de seed puro
   y Conversia en otro dominio base (un override de compose con
   `WEB_URL_CONVERSIA: "https://app.conversia.cl"` en `api` y `worker`: el shell no pisa el
   `env_file`). `node tools/sim/sim250.mjs all` corre W1–W7; **W8 va aparte**
   (`node tools/sim/sim250.mjs w8`, ~42 min de carga + lo que tarde en vaciarse la cola: a 50 msg/s
   el worker de una réplica queda atrás, y W8 espera la cola antes de conciliar).
2. **Créditos IA, como producción.** Modo normal (`localhost:3002`): `node tools/sim/ensayo-golive.mjs`
   (termina con un rollback al modelo por conversación) y después `node tools/sim/carga-creditos.mjs`,
   que enciende Créditos IA y los deja encendidos.
3. **`bash tools/sim/prelanzamiento-en-red.sh all`**: las ocho olas, dentro de la red del stack.
   Aborta si el stack no cobra por Créditos IA.
4. **Jornadas de Playwright** (necesitan el modo normal): por ejemplo
   `cd apps/conversia-web && RUN_DUENO=1 npx playwright test e2e/como-el-dueno/jornada-j-cliente-nuevo-canales.spec.ts --project=desktop`.

Nunca `docker compose start worker` para revivir el worker: compose arranca también `db-init`, que
vuelve a sembrar la base a mitad de la prueba. `docker start conversia-sim-worker`.

## Vigilante (ADR-26, dic-2026)

`tools/sim/vigilante.mjs` trae una ola por etapa del vigilante (ADR-26 en `docs/DECISIONS.md`; la
operación, en `docs/OPERACION.md`):

- **v1** — métricas por hora y pantalla `/admin/vigilante`: 2.000 mensajes en 10 min sobre 20 orgs;
  la tabla `ops_metrics_hourly` tiene que cuadrar ±0 con lo que aceptó el webhook y con la base, y la
  pantalla responder en menos de 1,5 s. Espera la consolidación del worker (cada 5 min).
- **v2** — juez de calidad: 500 respuestas sintéticas con fallas conocidas en 24 horas simuladas y 6
  orgs; el juez (el determinista, porque la IA del stack es un mock) corre hora por hora dentro del
  worker. Ningún tenant cobrado, costo de la plataforma bajo el tope, las excepciones justas por
  tenant, < 3 min por hora, y en el tope para y avisa.
- **v3** — canario por tenant (40 tenants nuevos, ≤ 2 a la vez, dentro de la ventana de 30 min, bajo
  el tope) y batería del vendedor (crea una org `tubot` con su agente `conversia-ventas`; con la IA
  mock falla la prueba gratis: aviso y después crítica, sin consumo a esa org).
- **v4** — autocorrección contra un Railway y un GitHub de JUGUETE que levanta la propia ola (por eso
  tiene que correr con `vigilante-en-red.sh`, que le da el alias `mock-railway`): en seco no toca
  nada; un servicio atrasado se redespliega una vez en la hora; 200 jobs con 503 → 200 reintentos y 0
  pérdidas; se mata el worker y vuelve a latir en < 3 min; a los 5 min, todo verificado.

`bash tools/sim/vigilante-en-red.sh all` corre las cuatro (≈ 40 min; v1 manda durante 10 y espera la
consolidación). Para una pasada corta de v1: `V1_MENSAJES=200 V1_MINUTOS=1`. El informe queda en
`tools/sim/out/vigilante-resultados.json` (acumula las olas). `.env.sim` trae `VIGILANTE_GITHUB=off`:
la pantalla no consulta GitHub desde la simulación.

La calibración del juez es aparte: `node tools/sim/juez-calibracion.mjs` (determinista, gratis) o
`--real` con `ANTHROPIC_API_KEY` (60 llamadas a `claude-haiku-4-5`; en GitHub, solo a mano con el
workflow `juez-calibracion`). `--casos tools/sim/fixtures/juez/casos-validacion.json` mide el set de
validación (48 casos nuevos, con un prompt largo como los de producción y derivaciones hechas en el turno
anterior); el determinista no tiene que pasarlo, el modelo real sí.

## Lanzamiento (L1–L7, dic-2026)

`tools/sim/lanzamiento.mjs` trae una ola por etapa de los ajustes de lanzamiento (`node tools/sim/lanzamiento.mjs
l3`, o `all` encadenadas). El informe queda en `tools/sim/out/lanzamiento-resultados.json`.

- **l3** — antiabuso de `/crear`: una oficina con una sola IP, scripts sin cookie, huella falsificada.
- **l4** — tope diario de IA: un aviso al 80 % y uno al 100 %, la frase de cortesía y el scan de sin-responder.
- **l2** — atribución y conversiones: 100 conversaciones del bot vendedor con `ref`, 200 pagos con y sin él,
  la cola de Meta sin credenciales, el webhook repetido y Meta caído. **Necesita el worker con
  `FUNNEL_CAPI_ENABLED=true`**: `docker compose -f tools/sim/docker-compose.sim.yml -f
  tools/sim/docker-compose.lanzamiento.yml up -d --no-deps api worker` (recrear el contenedor borra un dist
  copiado a mano: copiarlo después).
- **l1** — Convi proactivo: 45 tenants en 9 estados de montaje durante 48 h SIMULADAS (el reloj se le pasa a
  `convi-proactivo-cli.js --ahora … --hasta …`), uno de cada grupo en Bogotá. Cada tenant recibe exactamente
  sus propuestas, ninguna de noche en su hora, nunca más de 2 abiertas, y «Aplicar» deja el ajuste en
  borrador. Necesita el worker con `CONVI_PROACTIVO=off` (el mismo override): su intervalo usaría el reloj real.

## Carga de PUSH (M6.3)

Verifica el despacho de notificaciones push bajo carga con un **mock del servicio push**.
`web-push` exige TLS → el mock sirve **HTTPS self-signed**, y el worker lo acepta con
`NODE_TLS_REJECT_UNAUTHORIZED=0` (ya está en `.env.sim`, **solo sim**). Pasos:

```bash
# 1) Cert self-signed del mock (una vez)
openssl req -x509 -newkey rsa:2048 -nodes -keyout mock-key.pem -out mock-cert.pem \
  -days 365 -subj "/CN=push-mock" -addext "subjectAltName=DNS:push-mock,DNS:localhost"

# 2) Mock DENTRO de la red del sim (para que el worker lo alcance por nombre, sin el NAT del host)
docker run -d --name push-mock --network conversia-sim_default -p 8099:8099 \
  -e MOCK_CERT=/app/cert.pem -e MOCK_KEY=/app/key.pem \
  -v "$PWD/tools/sim/push-mock-server.mjs:/app/mock.mjs:ro" \
  -v "$PWD/mock-cert.pem:/app/cert.pem:ro" -v "$PWD/mock-key.pem:/app/key.pem:ro" \
  -w /app node:22-alpine node mock.mjs

# 3) La ola: 250 orgs × 2 subs = 500 suscripciones; ai.escalation + credits.low por org
NODE_TLS_REJECT_UNAUTHORIZED=0 \
DATABASE_URL=postgresql://postgres:postgres@localhost:5433/conversia_sim \
REDIS_URL=redis://localhost:6379 MOCK_HOST=push-mock MOCK_SCHEME=https CLEANUP=1 \
  node tools/sim/push-load.mjs
```

Verifica: todas las entregas llegan al mock, el ~10% que responde 410 queda **revocado**
(`active=false`), el flujo origen no se rompe (se crean las filas `in_app`), y api/worker
siguen sanos. Resultados en `docs/APP_MOVIL_RESULTADOS.md`.

> Las claves VAPID de `.env.sim` son de **prueba**. Las de producción van en Railway (ver `docs/RUNBOOK_GOLIVE_V2.md`).
