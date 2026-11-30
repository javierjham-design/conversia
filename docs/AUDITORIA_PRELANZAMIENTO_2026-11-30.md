# Auditoría de prelanzamiento — 30-nov-2026

**Encargo:** «revisa todo, prueba absolutamente todo, carga y seguridad, que no se pase nada»,
con el lanzamiento comercial previsto antes del miércoles 2 de diciembre.

**Cómo se probó.** Nada se dio por bueno porque un documento lo dijera. Las lecturas contra
producción son de SOLO LECTURA (`railway run -s Postgres`, con `DATABASE_PUBLIC_URL`, sin
imprimirla nunca); las pruebas de interfaz y carga, contra el stack Docker (`pnpm sim:up`).
Cada guardián nuevo se rompió a propósito antes de darlo por válido — y una de esas
roturas **se escapó**, lo que obligó a reescribir la prueba (queda contado abajo).

---

## Veredicto: 🔴 NO-GO hoy · 🟢 GO en cuanto se cierren tres cosas

El **código está en buen estado**: 1.350+ pruebas en verde, builds reales de las dos webs,
las 64 migraciones aplicadas en producción sin una fallida, y el aislamiento entre clientes
verificado en la propia base de producción (`dbRole: rol restringido`, o sea que el usuario
de la aplicación **no** puede saltarse la RLS).

Lo que impide vender esta semana no es el producto: es infraestructura, configuración y un
dato. Las tres son de hoy, no de semanas.

| # | Bloqueante | De quién | Estado |
|---|---|---|---|
| **B1** | **Railway rechaza todo despliegue** (`Your trial has expired`). Producción sirve el build del 27-nov 03:15; nada de lo mergeado después está arriba. | **Dueño** (es un pago) | Abierto |
| **B2** | **No existe ningún respaldo de la base fuera de Railway.** Faltan los 5 secrets del repo. | **Dueño** (crear los secrets) | Workflow arreglado; secrets pendientes |
| **B3** | **Credenciales de cuentas de demostración que pasaron por el historial del repositorio** y no se han rotado. | Una escritura en la BD de prod (autorización del dueño) | Abierto |

---

## B1 — Nada se puede desplegar

Comprobado tres veces el 30-nov (02:17 y 02:18 UTC, con reintento): el job muere en
segundos con `Your trial has expired. Please select a plan to continue using Railway.`

- Último despliegue que entró: `34c726be`, 27-nov 03:15 UTC.
- `conversia.cl`, `app.conversia.cl` y `www.conversia.cl` sirven ese mismo build (se
  verificó en los tres dominios: no es un problema de uno solo).
- El canario diario ya lo está diciendo: el único WARN de `smoke-prod` es
  *«Lo que sirve producción es lo que hay en main»*.

**No es del código:** CI verde en `305e0cff`, y en esta pasada los builds reales de
`apps/web` y `apps/conversia-web` compilan 13/13.

**Consecuencia práctica:** ninguno de los arreglos de esta auditoría llega a producción
hasta que esto se resuelva. Tampoco la tarjeta de TikTok ni los logos de las redes (#666,
#667), que llevan desde el 27 esperando.

---

## B2 — Los respaldos: un tic verde sobre nada

`DB backup (off-Railway)` corre dos veces al día y sale **success**. De sus pasos reales,
**seis llevaban meses en `skipped`**: instalar el cliente de Postgres, el dump, la subida al
bucket, la verificación de restore, la retención y el resumen.

La causa: el preflight comprobaba los secrets y, al faltar, emitía un `::notice::`, ponía
`ready=false` y todo lo que importaba quedaba condicionado a esa bandera. El job terminaba
en verde. El único secret configurado en el repo es `RAILWAY_TOKEN`.

Es **la misma lección que este repo ya se escribió** en `deploy-conversia-web.yml` el
28-oct-2026 («un workflow llamado deploy que informa éxito sin desplegar nada»), repetida
en el respaldo. Un deploy que no ocurre se nota al día siguiente; un respaldo que no existe
se nota el día que hace falta.

**Arreglado aquí:** el preflight ahora **falla en rojo** y nombra los cinco secrets que
faltan. Guardián nuevo: `apps/api/test/workflows-no-mienten.spec.ts`.

**Pendiente del dueño** — crear en *Settings → Secrets and variables → Actions*:
`DATABASE_PUBLIC_URL`, `BACKUP_S3_ENDPOINT`, `BACKUP_S3_BUCKET`,
`BACKUP_S3_ACCESS_KEY_ID`, `BACKUP_S3_SECRET_ACCESS_KEY`. El formato está en la cabecera del
workflow (R2 recomendado). El job ya verifica el restore **desde el bucket**, así que en
cuanto estén puestos hay prueba real de recuperación, no solo de copia.

> Nota: `docs/SECURITY_STATUS.md` dice «Prueba de restauración ✅ Probada 2026-08-05». Esa
> prueba fue manual y real; lo que nunca funcionó es el respaldo **automático** posterior.

---

## B3 — Credenciales de demostración que pasaron por el historial

> **Este documento vive en un repositorio PÚBLICO.** El detalle de qué cuenta sigue siendo
> alcanzable y con qué se verificó **no se escribe aquí**: se entregó al dueño por el canal
> privado el 30-nov-2026. Lo que queda escrito es el problema y cómo se cierra, que es lo
> que sirve dentro de seis meses. Cuando esté cerrado, se puede ampliar.

`docs/HANDOFF_PLANNER_BLOQUE_B.md` llevó escritas credenciales del sandbox en los commits
`f70b8cef`/`cd47e658` (4-oct-2026). El 28-oct se quitaron del archivo (#566) — y el propio
archivo ya avisa de lo que importa: **quitarlas no las recupera, el historial de git es
permanente**, así que esas cuentas **hay que borrarlas o rotarlas**, no limpiarlas del texto.

Se auditó cuenta por cuenta contra producción (comparando las cadenas de aquella versión del
documento y las contraseñas de desarrollo del seed contra los hashes vivos). Resultado:

| Cuenta | Resultado |
|---|---|
| `sandbox.admin@conversia.cl` (el super admin con MFA de secreto conocido) | ✅ **ya no existe** — esa puerta está cerrada |
| Los 3 super admins de plataforma | ✅ **MFA activo** · ninguno abre con las contraseñas del seed |
| Las 6 cuentas de semilla/prueba vs `conversia-dev` / `conversia-platform-dev` | ✅ **ninguna abre** |
| Cuentas de demostración de tenant | 🔴 **queda una por rotar** (detalle con el dueño) |

**Alcance, sin dramatizar:** sería el panel de un tenant de demostración. El aislamiento
entre clientes está verificado (RLS activa y el rol de la aplicación no puede saltársela),
así que **no** da acceso a los datos de otros clientes. Lo que da es una sesión válida dentro
de la plataforma, en la misma base que los clientes reales, desde la que sondear, y consumo
de créditos de IA.

**Cómo se cierra:** rotar la contraseña o desactivar la cuenta. Es una escritura contra la BD
de producción, así que espera autorización.
`packages/database/scripts/sandbox-cerrar.mjs` cubre el super admin (ya cerrado) y es el
patrón a seguir: acotado a un correo exacto, idempotente y con asiento en `audit_logs`.

**Regla para el futuro:** este repositorio es público. Una credencial que entra en un commit
está quemada para siempre; el remedio es rotarla, nunca editar el archivo. `seed-sandbox.mjs`
ya lo aplica (exige `SANDBOX_ADMIN_PASSWORD` y `ALLOW_SANDBOX_BACKDOOR`, y nunca imprime la
contraseña), y `gitleaks` bloquea en CI los commits nuevos.

---

## Lo que se arregló en esta pasada

### 1. `/health/status` estaba abierto y contaba de más

Comprobado contra producción: respondía **200 sin credencial alguna** con el estado de la
base y de Redis, la antigüedad del latido del worker, cuántos trabajos van fallidos (`fallidas
21`), cuántos canales de WhatsApp hay conectados (`7 canal(es) OK`) y, cuando algo se cae, el
**mensaje de error del motor**.

La causa es de manual: la protección era *condicional*.

```ts
const monitorToken = getEnv().MONITOR_TOKEN;          // por defecto ""
if (monitorToken && token !== monitorToken) throw …   // con "" no exige nada
```

Una defensa que no hace nada mientras nadie la configure no es una defensa. Ahora **falla
cerrada**: el agregado (`ok` + los booleanos por área) sigue público —es lo que leen el
monitor externo y `smoke-prod`, y no cuenta nada de dentro— y el **detalle solo con
credencial**, también en el 503, que es justo donde más se filtraba.

La decisión y la construcción del cuerpo viven ahora en `apps/api/src/health-estado.ts`:
funciones puras, para que su guardián no tenga que importar Nest, Prisma y las colas (ese
grafo tarda minutos en recolectarse y es lo que vuelve frágiles a las pruebas).

Guardián: `apps/api/test/health-estado.spec.ts` (7 pruebas). La que vale es la que
serializa el cuerpo público y comprueba que **ninguna** cadena del detalle se escapa.
Roto a propósito 5 veces: defensa que vuelve a fallar abierta, detalle que viaja siempre,
booleano del humo que desaparece, agregado que miente en verde, y controlador que vuelve a
armar el cuerpo a mano.

> Complemento recomendado (no bloqueante): poner `MONITOR_TOKEN` en Railway y pasárselo al
> monitor y a `smoke-prod` (`SMOKE_MONITOR_TOKEN`), para recuperar el detalle en el canario.

### 2. El aviso de «se agotó tu bolsa de mensajes» nunca se ha emitido

Evidencia de producción: el **22-nov entre las 15:00 y las 21:00** la bolsa de plantillas de
`digital-dent-6ww8` llegó a cero y **46 envíos quedaron bloqueados**. En toda la historia de
esa cuenta no existe **ni un** aviso `wallet.*`. Alertas de sistema en 7 días: 0. Se recargó
el 26-nov, cuatro días después.

El camino que debía avisar existe y está cableado (`messaging-guard.ts:241` →
`notifyWalletThresholds(org, 0)`), el evento está en el catálogo con `in_app` bloqueado («el
aviso de bolsa vacía no se apaga»), y la cola `notifications` no tiene ni un trabajo fallido
(1.000 completados, 0 fallidos) — o sea que **no se encoló nunca**.

Defecto encontrado y corregido: la marca anti-repetición se guarda **40 días** y su clave
lleva el `periodStart` de la bolsa, que **no cambia cuando el cliente compra un paquete a
mitad de período**. Las claves `wallet:alerted:*` solo se escribían, nunca se borraban: ni
`topUpWallet` ni el refill anual las limpian. Resultado: la supresión sobrevive a su motivo
y el **segundo** apagón del período es mudo — justo el que duele, porque el cliente ya pagó
para que no pasara.

Ahora, en cuanto la bolsa vuelve a estar sana (>20 %), se olvidan las marcas. El umbral sano
y no «saldo > 0» a propósito: con el saldo raspando el cero, un refund de un peso volvería a
avisar en bucle.

Guardián: `apps/worker/src/wallet-avisos.test.ts` (6 pruebas), con la clave siendo
«tras recargar, el siguiente apagón del MISMO período vuelve a avisar». Roto a propósito
4 veces.

> Queda **fuera** de este arreglo por qué el primer aviso tampoco salió. Lo que se sabe:
> no está en la cola, no falló ningún trabajo de notificaciones, y la función se invoca como
> `void` con un `catch {}` ciego, así que cualquier fallo interno es invisible. Con el
> guardián puesto, la lógica queda cubierta; si tras desplegar vuelve a quedarse muda, el
> siguiente paso es quitarle la ceguera a ese `catch`.

### 3. Dependencias: dos RCE críticos de Next.js sin autenticar

`pnpm audit` daba **91 vulnerabilidades (8 críticas, 27 altas)**. Entre ellas, `next@15.5.21`
con dos **RCE sin autenticar** (uno en la optimización de imágenes), que afectan a las tres
webs desplegadas.

| paquete | de | a | por qué |
|---|---|---|---|
| **next** | 15.5.21 | **15.5.29** | 2 RCE críticos sin autenticar + DoS en Server Actions |
| nodemailer | 9.0.3 | 10.0.6 | ReDoS en `addressparser` (2 avisos) |
| multer | 2.2.0 | 2.5.0 | 3 DoS en multipart |
| sharp | 0.34.5 | 0.35.6 | libvips / libheif / librsvg |
| proxy-addr | 2.0.7 | 2.0.8 | suplantación de IP vía IPv4-mapped IPv6 |
| fast-xml-parser | 4.4.1 | 4.5.7 | bypass de codificación de entidades |
| body-parser | 1.20.6 / 2.3.0 | 1.20.9 / 2.4.0 | DoS |
| nanoid | 3.3.16 | 3.3.20 | bucle infinito |
| vitest (`packages/storage`) | 2.1.9 | ^3.2.7 | crítica + alinea el monorepo |
| effect | 3.21.0 | ^3.22.1 | ReDoS |

Las transitivas van por `pnpm.overrides` en el `package.json` raíz, acotadas por rango
(`"multer@<2.5.0": "^2.5.0"`) para no congelar versiones futuras. Todas son parche o menor
dentro del mismo mayor, salvo `nodemailer`, que exigía el salto a 10.x y se validó con
typecheck y suite completa.

**Resultado: 91 → 35 vulnerabilidades · críticas 8 → 2 · altas 27 → 10.** En el código que
atiende peticiones de producción **no queda ninguna crítica ni alta**.

#### No arreglado a propósito

| qué | por qué se deja | mitigación hoy |
|---|---|---|
| `zod@3.25.76` (alta) — agotamiento de memoria con cadenas restringidas enormes | solo se parchea en **zod 4**, un mayor en 8 paquetes. No se hace eso a tres días de vender. | límite de cuerpo de 512 kb en `main.ts` |
| `tinypool` (crítica) | vive dentro de vitest; **no viaja a producción**. Exige vitest 4. | — |
| `deepmerge-ts` (alta) | transitiva del CLI de Prisma; parcheada solo en un mayor | no está en el camino de petición |
| `postcss`, `vite`, `source-map-js`, `brace-expansion` (altas) | herramientas de **construcción**; forzarlas arriesga el build de Next/Tailwind | el build corre sobre código propio |

### 4. La prueba que fallaba todos los días

`jornada-f-sesion.spec.ts:38` («token vencido → aviso → login → vuelve a la ruta») venía
roja en la ronda programada del **27, 29 y 30 de noviembre**, también en el reintento, con
`net::ERR_ABORTED; maybe frame was detached?`.

No era el producto: `waitForURL` se engancha al **evento** de navegación, así que si el panel
hace su propio redirect mientras la espera está puesta, la navegación se aborta y la espera
revienta aunque el destino sea correcto. Cambiado a `toHaveURL`, que **sondea** la URL, o sea
afirma el estado final, que es lo único que la prueba quiere decir. Se corrigió también el
mismo patrón sobre la misma URL en la prueba del plazo de 24 h; los otros dos `waitForURL`
del archivo van tras un clic explícito y no se tocan.

Un suite que parpadea es un suite en el que nadie confía, y así es como un fallo de verdad
se cuela por «ah, es el flaky de siempre».

### 5. `apps/api` corría sin configuración de vitest

Plazo por defecto de 5 s, con dos pruebas de dobles puros que tardan 8,5 s y **4,4 s** en
esta máquina porque la primera prueba de cada archivo paga la recolección del grafo (Nest +
Prisma + agents: 814 s solo recolectando en la pasada completa). Una de ellas quedaba a
600 ms del límite. Puesto a 30 s con el motivo escrito en `apps/api/vitest.config.ts`.

### 6. Un guardián existente cazó este refactor (y está bien que lo hiciera)

`convi-alarma.spec.ts` vigila que `checks.convi` se asigne **antes** de calcular el
agregado, para que una caída del copiloto tumbe el `ok` en vez de salir solo en el detalle
(«una alarma que se publica y no suena»). Al mover el agregado a `health-estado.ts`, el
guardián dejó de encontrarlo y se puso rojo. La garantía es la misma, así que se actualizó a
la forma nueva **y se reforzó**: además del orden, ahora comprueba que el agregado siga
mirando *todos* los chequeos y no una lista escrita a mano.

---

## Lo que se comprobó y está bien

- **Migraciones:** 64 en el repo, **64 aplicadas** en producción, 0 fallidas, 0 revertidas.
  Desplegar `main` no va a reventar por una columna que falte.
- **Aislamiento multi-tenant:** `dbRole: rol restringido` en la propia producción — el
  usuario de `DATABASE_URL` no puede saltarse la RLS. (Además el CI corre `verify:rls` y
  `verify:isolation` contra Postgres real.)
- **Cabeceras de producción** (portada y panel): CSP, HSTS con `preload`,
  `frame-ancestors 'none'`, `X-Frame-Options: DENY`, `nosniff`, `referrer-policy: no-referrer`,
  `permissions-policy` acotada. Única pega menor: `x-powered-by: Next.js`.
- **Autenticación de la API:** todo lo probado sin token responde 401 (`/metrics`,
  `/organizations`, `/conversations`, `/admin`, `/version.json`).
- **La lista pública del middleware es por PREFIJO** (`path.startsWith`), así que
  `/auth/mfa` deja debajo a `mfa/setup`, `mfa/enable`, `mfa/disable` y `mfa/org-require`.
  **Se comprobó y no es explotable:** cada handler exige su propio token
  (`claimsFromBearer`) o lanza «No autenticado» (`actor()`), y `mfa/disable` pide además un
  código vigente. Queda como nota de diseño: toda ruta futura bajo esos prefijos nace
  pública, y eso depende de la disciplina de quien la añada.
- **`smoke-prod` sí corre de verdad** (no es un verde falso): 9 PASS · 0 FAIL · 1 WARN · 2 SKIP.
  El WARN es el despliegue congelado. Los SKIP son la consola del navegador y la
  verificación del asistente, que necesita credenciales de QA (`SMOKE_QA_EMAIL`).
- **Entrega de mensajes (14 días):** 1.834 DELIVERED · 1.601 READ · 87 SENT · 66 FAILED
  (1,8 %). De los 66: **46 por la bolsa agotada** (el incidente del 22-nov), 18 `Meta #131026
  Message Undeliverable` (del lado del destinatario) y 2 `#131047` (pasadas las 24 h, tocaba
  plantilla). No hay bloqueo de facturación de Meta activo: los 7 canales dan token OK.
- **Páginas públicas:** portada, `/crear`, `/registro` y los dos textos legales responden 200,
  con razón social y RUT reales. El plan de anuncios apunta a `conversia.cl/crear`, que está
  vivo.

---

## Pendientes operativos (no bloquean, pero cuestan)

| qué | detalle |
|---|---|
| **68 MB de basura en Redis** | 2.767 trabajos terminados viejos; 59 MB solo en `message-imports`. Dry-run hecho. Lo corre el dueño **de noche**: `REDIS_URL=… node tools/ops/clean-queues.mjs --confirm` (el script bloquea Redis mientras borra). |
| **27 orgs en producción, 20 de prueba** | `zz-verificacion-golive-*`, `qa-prueba-real-*`, `prueba-correo-borrar`, `barberia-tester`, `abogados-test`… Ensucian métricas y listados del super admin. |
| **6 cuentas de semilla/prueba vivas** | Dos `*.local` del seed, tres `qa+…` y una de sandbox. **Ninguna** abre con una contraseña del seed, pero **ninguna tiene MFA** y no hacen falta: borrarlas quita superficie y limpia los listados. Una de ellas, además, en B3. |
| **`/precios`, `/barberias`, `/dental`, `/estetica`, `/kinesiologia`** | Declaradas en `RUTAS_DE_MARKETING` (`consentimiento.ts`) y recorridas por un test, pero **no existen** y dan 404 en producción. Hoy no rompen nada porque la campaña apunta a `/crear`; serán enlaces muertos el día que se anuncie por rubro. |
| **`MONITOR_TOKEN` y `SMOKE_QA_EMAIL`** | Sin ellos, el canario pierde el detalle del estado y se salta la verificación del asistente. |

---

## El techo de carga, dicho sin maquillaje

`docs/CARGA_MASIVA_RESULTADOS.md` lo midió y sigue vigente: **cero pérdida y cero doble
cobro** bajo carga, dinero exacto, panel fluido (p95 279–572 ms) — pero la latencia del bot
no cumple a 50 msg/s con una réplica (p95 297 s, cola de 6.934, **100/100 conexiones de
Postgres**). El techo por réplica es ~12–20 msg/s. Es límite de escala, no de corrección, y
`docs/CARGA_MASIVA_RESULTADOS.md §6` tiene el dimensionamiento (3–4 réplicas de worker con
`WORKER_CONCURRENCY` 12–16, 2+ de api, subir `max_connections` o PgBouncer).

**Eso ya mordió en producción, no es teórico.** En las colas hay 6 trabajos fallidos con
`Transaction API error: Transaction already closed` / `Unable to start a transaction in the
given time`, repartidos en `agent-turn`, `contact-imports`, `message-imports` y
`platform-events` (sep–oct 2026). Son transacciones de Prisma agotando su plazo: el mismo
cuello de conexiones.

Hoy no es un problema —la cola de producción está a 0 esperando y hay 7 orgs activas—, pero
es lo primero que se rompe cuando la campaña funcione. El dimensionamiento de §6 debe
aplicarse **antes** de meter volumen, no después.

---

## Resultados de esta pasada

Todo corrido **después** del cambio de dependencias, para que el bump quede validado.

| qué | resultado |
|---|---|
| `turbo run typecheck` (sin caché) | **21/21 paquetes** |
| `turbo run test` (sin caché) | **17/17 tareas · 250 archivos · 0 fallos** — api **107** archivos (105 + los 2 nuevos), worker **74** (73 + 1) |
| `turbo run build` (builds REALES de las dos webs, Next 15.5.29) | **13/13** |
| e2e «como el dueño» (195 pruebas × 5 perfiles, stack Docker) | **120 pasadas · 0 fallos · 75 omitidas** (las mismas que en CI) en 3,5 min · **cero `ERR_ABORTED`**, que era la firma del parpadeo |
| `sim250 all` (carga, modo marca, base limpia) | **0 CRÍTICO · 0 ALTO · 2 MEDIO** |
| `pnpm audit --audit-level high` | 91 → **35** · críticas 8 → **2** · altas 27 → **10** |

**Carga — cifras:** 250 orgs · **8.096 mensajes** · 3.620 conversaciones · 3.510 débitos ·
3.612 `service_send` (24 con costo). Invariantes en verde: dedupe de `wamid` **10 replays →
1 mensaje**, fusible de servicio cortando **en 12 (techo 12)**, free tier **por número** con
224 contadores independientes, y las 6 excepciones `saldo_gracia_sin_recarga` esperadas.
Prácticamente idéntico a la pasada F1 del 18-oct (8.118 mensajes, 3.620 conversaciones): **el
cambio de dependencias no movió nada**.

Los 2 MEDIO son del **arnés, no del producto**: `sim250` activa la recarga automática con un
`PUT` que ya no basta, porque el producto exige desde entonces el consentimiento explícito
de cobro a la tarjeta (`auto-recharge-consent`). El script no manda esa marca y recibe el 400
correcto. Queda anotado para actualizar el arnés.

### Dos tropiezos del arnés que costaron tres corridas (y cómo no repetirlos)

Se cuentan porque son trampas de la herramienta, no del producto, y la próxima persona va a
caer en las mismas:

1. **Origen cruzado en el e2e.** `NEXT_PUBLIC_API_URL` se **inlinea en el build** del
   contenedor como `http://localhost:4000`. Correr Playwright con
   `BASE=http://127.0.0.1:3002` deja todas las llamadas del panel cruzadas de origen, la API
   las rechaza y salen **~52 fallos que no son del producto**. El `BASE` por omisión es el
   correcto; no tocarlo.

2. **Las dos marcas en el mismo dominio.** `.env.sim` trae `WEB_URL` y `WEB_URL_CONVERSIA`
   con el mismo valor para que el e2e funcione en local, pero la marca se resuelve comparando
   el `Origin` contra `WEB_URL_CONVERSIA`. Con un solo dominio **todo nace «conversia»** y las
   olas de frontera de marca emitieron **12 CRÍTICOS falsos** —«spoof de marca», «compra
   cruzada entre marcas», «TuBot debitado»— que parecían agujeros de seguridad graves. Al
   repetir con `WEB_URL_CONVERSIA=https://app.conversia.cl`: **0 críticos**.

   Arreglado para que no vuelva a pasar: `sim250` ahora **aborta antes de empezar** si los dos
   orígenes comparten dominio base, diciendo el comando exacto, y `tools/sim/README.md`
   documenta los dos modos del stack y cómo correr la carga en contenedor cuando la máquina
   no tiene `psql`/`redis-cli`.

## Cómo reproducir

```bash
# Suite completa sin caché de turbo (el turbo-caché da falsos verdes)
pnpm exec turbo run typecheck test --force

# Builds REALES de las dos webs
pnpm exec turbo run build --force

# Stack Docker + recorrido completo "como el dueño" (195 pruebas, 5 perfiles)
bash tools/sim/up.sh
RUN_DUENO=1 pnpm --filter @conversia/conversia-web exec playwright test como-el-dueno

# Carga y invariantes de dinero
node tools/sim/sim250.mjs all

# Dependencias
pnpm audit --audit-level high
```

> **Trampa del e2e en local:** el `BASE` tiene que ser `http://localhost:3002`, el valor por
> defecto. `NEXT_PUBLIC_API_URL` se **inlinea en el build** del contenedor como
> `http://localhost:4000`, así que servir la web desde `127.0.0.1:3002` deja todas las
> llamadas del panel cruzadas de origen y la API las rechaza: salen ~52 fallos que no son del
> producto. Pasó en esta auditoría y costó una pasada entera.
