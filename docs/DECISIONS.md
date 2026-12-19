# Registro de decisiones (ADR)

Formato corto: contexto → decisión → consecuencias. Fecha 2026-07-25 salvo indicación.

## ADR-1 — Multi-tenant por RLS con esquema compartido
**Contexto**: aislamiento no negociable; muchos tenants pequeños esperados.
**Decisión**: una BD, políticas RLS dinámicas sobre toda tabla con `organization_id`, GUC `app.org_id` por transacción (`withTenant`), rol de app sin bypass.
**Consecuencias**: operación simple, aislamiento verificable en la BD; enterprise puede migrar a BD dedicada (mismo schema). Distinto de la decisión BD-por-clínica de Cláriva: productos y perfiles de carga diferentes.

## ADR-2 — Prisma 6 como ORM
**Contexto**: velocidad de desarrollo + migraciones; RLS requiere control transaccional.
**Decisión**: Prisma con `@@map` snake_case; RLS/FKs dinámicas en `sql/setup.sql` (re-ejecutable tras cada migración); `withTenant` como único punto de acceso.
**Consecuencias**: el SQL de endurecimiento vive fuera de las migraciones Prisma (paso `db:setup` documentado y presente en CI/deploy).

## ADR-3 — BullMQ + timers en Postgres (no Temporal en MVP)
**Contexto**: workflows con esperas de horas/días, reintentos, cancelación.
**Decisión**: BullMQ para trabajo inmediato; esperas persistidas en `scheduled_jobs` (fuente de verdad en Postgres, sondeo cada 15s, claim optimista). Estado de runs en `workflow_runs/steps`.
**Consecuencias**: cero infraestructura extra; sobrevive reinicios de Redis. Si la complejidad crece (sagas, señales, child workflows), migrar el motor a Temporal manteniendo la definición JSON — el motor es puro y está aislado en `@conversia/workflows`.

## ADR-4 — Definición de workflow como JSON versionado
**Contexto**: el brief pedía tablas `workflow_nodes/edges/variables`.
**Decisión**: el grafo completo (trigger, nodos, aristas, variables) se serializa en `workflow_versions.definition` (validado con zod). Los runs referencian `nodeId` strings.
**Consecuencias**: publicar = insertar fila inmutable (versionado trivial, el run sigue su versión); el editor visual (React Flow) lee/escribe su formato natural. Se pierde consulta relacional por nodo — irrelevante para los casos de uso.

## ADR-5 — Capa AIProvider multi-proveedor; Anthropic primero
**Decisión**: interfaz `AIProvider` (chat con tools, embed) en `@conversia/types`; `AnthropicProvider` real, `MockAIProvider` para dev/test. Modelos por defecto: `claude-opus-4-8` (conversación), `claude-haiku-4-5` (clasificación). Sin parámetros de sampling (removidos en Opus 4.7+). Precios en `packages/agents/src/pricing.ts` para costo por request.
**Consecuencias**: cambiar de modelo/proveedor es configuración del agente, no código. Embeddings requieren proveedor aparte (OpenAI u otro) — mock incluido.

## ADR-6 — Webhook de WhatsApp dentro de apps/api
**Contexto**: el brief proponía `apps/webhook-gateway` separado.
**Decisión**: endpoint en la API (valida firma y encola en <10ms); separar solo cuando el volumen/aislamiento de fallos lo justifique.

## ADR-7 — Worker sin NestJS
**Decisión**: procesadores BullMQ en TS plano. Nest aporta DI/HTTP que el worker no necesita.

## ADR-8 — Notas internas fusionadas en messages
**Decisión**: `messages.visibility=INTERNAL` + `type=NOTE` en lugar de tabla `internal_notes`. Mismo timeline, menos joins.

## ADR-9 — Auth propia con JWT (jsonwebtoken + bcryptjs)
**Decisión**: sin passport; middleware que corre el request dentro de AsyncLocalStorage con el contexto de tenant. bcryptjs (JS puro) evita problemas de compilación nativa en Windows.
**Consecuencias**: revisar antes de producción: refresh tokens, revocación, 2FA (ROADMAP fase 7).

## ADR-10 — Codename "Conversia"
**Decisión**: nombre provisional del repo/paquetes (`@conversia/*`). El nombre comercial es configurable (white-label); renombrar el scope es un find/replace acotado.

## ADR-11 — Tiempo real v0 por sondeo (SSE/polling 3-4s)
**Decisión**: suficiente para validar producto; upgrade planificado a Redis pub/sub + WebSocket cuando haya usuarios concurrentes reales.

## ADR-12 — Digital Dent y Clínica Demo como seeds JSON
**Decisión**: `packages/database/seeds/*.json` cargados por `seed.ts` genérico. Cualquier cliente nuevo = un JSON más (o el onboarding UI de fase 7). Cero lógica condicionada por tenant en el código (verificable con grep).

## ADR-13 — Google Calendar en dos sentidos: sondeo con `syncToken`, no `events.watch`
**Contexto**: para traer a Conversia los cambios que el dueño hace en su Google Calendar (mover
o borrar una cita) Google ofrece dos caminos: `events.watch` (Google nos avisa por webhook) o
sondeo periódico con `events.list` + `syncToken`.

**Decisión**: **sondeo cada 5 minutos por calendario vinculado**, con `syncToken` guardado en
`integration_connections.config.syncTokens`; si Google responde 410 (token caducado) se reinicia
con una ventana de ayer a +60 días.

**Por qué no watch**: exige verificar el dominio del webhook ante Google y **renovar los canales
antes de que caduquen**. Un canal vencido deja de avisar **en silencio** — nadie se entera hasta
que un cliente reclama por una hora que ya no era. El sondeo se arregla solo si se cae, no
depende de que Google pueda alcanzarnos y su retraso máximo (5 min) es irrelevante para una
agenda. Costo: unas pocas llamadas por calendario cada 5 min, acotadas por `syncToken` (solo
trae lo que cambió).

**Decisión acompañante: borrar el evento en Google NO cancela la cita.** Queda marcada
("eliminada en Google, revisar") con dos acciones explícitas en el panel: *Cancelar cita* y
*Volver a crear en Google*. Un borrado por error —o un dedo torpe en el teléfono— no puede
cancelarle la hora a un cliente sin que una persona lo decida. Mover sí se aplica solo: es una
acción inequívoca y el riesgo de no aplicarla (recordatorio con la hora vieja) es peor.

**Anti-bucle**: al escribir en Google se guarda el `updated` que devuelve la API en
`appointment.meta.googleUpdated`; el sondeo descarta los eventos cuyo `updated` coincide. Sin
eso: escribimos → el sondeo lo ve como cambio → actualiza la cita → el espejo escribe otra vez.

**Alcance**: el sondeo está gateado a la marca **conversia**. Las cuentas de TuBot que hoy
espejan a Google siguen funcionando igual: traerles cambios desde Google sería un comportamiento
nuevo que nadie pidió.

## ADR-14 — El historial de Convi vive en TABLAS propias, no en un JSON

**Contexto**: la conversación con el copiloto vivía en el `useState` del widget. La navegación
del panel usa `<a href>` (carga completa), así que cambiar de sección la borraba, y el contexto
que recibía el modelo lo mandaba el NAVEGADOR en cada turno.

**Decisión**: `assistant_threads` + `assistant_messages`, con RLS por `organization_id`.

**Por qué no un JSON en una fila**, como `support_tickets.thread`: ahí el hilo es corto y se lee
entero. Acá hay que **paginar** (el dueño vuelve a conversaciones de hace semanas), **buscar** y
**resumir lo antiguo**. Un arreglo dentro de una fila obliga a traer el hilo completo en cada
turno y crece sin techo; a los cientos de mensajes, cada turno del copiloto arrastraría la
conversación entera solo para agregarle una línea.

**Consecuencia principal: el servidor es el dueño del contexto.** El historial que recibe el
modelo se lee de la base. El campo `history` del cuerpo se sigue aceptando por compatibilidad y
se **ignora** — antes, lo que Convi "recordaba" era lo que el cliente quisiera decirle.

**Un solo hilo abierto por usuario, garantizado por un índice único PARCIAL** (`WHERE status =
'open'`). Elegir el hilo es un busca-si-no-crea que dos pestañas del mismo dueño pueden ganar a
la vez; sin el índice quedarían dos hilos abiertos y la conversación se partiría en dos sin que
se entienda por qué.

**Conversaciones largas**: pasados los 40 mensajes se resume lo viejo en `thread.summary` con el
modelo barato del proveedor configurado, y el prompt pasa a ser `resumen + últimos 20`. El
resumen va en el prompt del SISTEMA, no como un mensaje más: es memoria, no una instrucción que
el dueño acabe de dar.

**Quién lo ve** (decisión del dueño): el propio usuario y los administradores de su
organización. Sin borrado automático por ahora.

**Costo aceptado**: dos tablas más bajo RLS y una llamada barata de resumen cada ~20 turnos de
una conversación larga.

## ADR-15 — `META_MESSAGING_REVIEW_APPROVED`: el producto se comporta bien en los DOS estados

**Contexto**: hasta que Meta apruebe la App Review de mensajería, Instagram y Messenger solo
entregan los DM de cuentas **con rol en la app**. Eso no se arregla con código y puede tardar
semanas.

**Decisión**: una bandera de plataforma (default `false`) que se expone en
`/public/meta-config` como `messagingReviewApproved`, y el producto entero se comporta bien en
los dos estados:

- **Se puede conectar igual.** El cliente conecta su Instagram y el canal queda operativo; lo
  que no llega todavía son los mensajes del público.
- **La tarjeta lo dice con calma**: «Meta está revisando nuestra app. Por ahora tu asistente
  solo recibe los mensajes de cuentas de prueba». Con un botón para que le avisen, no una
  fecha inventada.
- **La portada NO lo promete** mientras sea `false`. Decidir eso en el cliente no sirve: la
  portada se prerenderiza, así que el HTML que ve Google —y el revisor de anuncios de Meta—
  saldría prometiéndolo siempre. Se lee en el servidor.
- **Convi lo explica** igual: no es un error, no se puede apurar, y cuando Meta apruebe
  empieza a llegar todo sin que el cliente haga nada.

**Por qué no esperar a la aprobación para construirlo**: el trabajo de conexión, runtime y
cobro es el mismo, y dejarlo listo detrás de una bandera convierte el trámite de Meta en un
interruptor en vez de en un proyecto.

## ADR-16 — El OAuth de mensajería vuelve a la marca del cliente, con `return` firmado

**Contexto**: `GET integrations/meta-crm/oauth/authorize` servía a Lead Ads y su callback
redirigía SIEMPRE a `WEB_URL` (el panel de TuBot). Un cliente de Conversia que conectara
Instagram desde su pantalla de Canales terminaba en el panel de otra marca.

**Decisión**: el `state` del OAuth —que ya viajaba firmado con el `orgId`— ahora lleva también
el **propósito** (`leads` | `messaging`) y la **ruta de retorno**. El callback redirige a
`brandOf(org).webUrl + retorno` con `?meta=ok|permisos|error`.

**La parte delicada es el `retorno`**: es un dato que viene de la URL y termina en un
`Location:`. Sin cuidado, es un **redirect abierto** — el truco clásico de usar un dominio de
confianza para mandar a alguien a otro lado. Por eso: solo rutas relativas (nada de `//`, `:`,
`\` ni `..`), validadas con zod, **firmadas** dentro del `state`, y **vuelto a validar al
abrir**. Quitar esa validación pone 11 tests en rojo.

**Compatibilidad**: sin `retorno` todo sigue igual —TuBot vuelve a `/integrations/meta-crm`
con sus parámetros `oauth=` de siempre— y el formato viejo del `state` se sigue aceptando,
para que un viaje a Meta que empezó antes del cambio no quede colgado a mitad de camino.

**Los permisos exigidos dependen del propósito**: pedirle `leads_retrieval` a quien solo
quiere contestar sus DM lo dejaba afuera por un permiso que no necesita.

## ADR-17 — Los medios de un mensaje se DERIVAN en la API, no se guardan

**Contexto.** El `payload` de un mensaje es el JSON crudo del webhook. Saber dónde está la foto
exige conocer que una imagen entrante vive en `payload.image.id`, una saliente en
`payload.mediaId`, un sticker en `payload.sticker.id` y una nota de voz en `audio.id` **o** en
`voice.id`. Esa lógica estaba copiada dentro de los tres endpoints de media y faltaba entera en
la bandeja de Conversia, que por eso mostraba «[imagen]».

**Decisión.** `GET /conversations/:id/messages` agrega a cada mensaje un objeto `media`
**calculado** a partir de `type` + `payload`, con esquema zod `MessageMedia` en
`@conversia/types`. El `payload` crudo se sigue devolviendo intacto.

**Por qué derivado y no una columna.** Una columna exigiría migración, backfill de todo el
histórico y un camino nuevo que mantener sincronizado con el crudo; el día que se
desincronicen, la columna miente y el crudo tiene razón. Derivarlo es gratis: el crudo sigue
siendo la única fuente de verdad y el cálculo se arregla con un deploy, sin tocar datos.

**Costo.** Se recalcula en cada lectura del hilo. Es aritmética sobre un JSON que ya está en
memoria: irrelevante al lado de la consulta que lo trajo.

**Consecuencia.** Los dos paneles tipan contra el mismo esquema. Como ninguna de las dos apps
Next depende de paquetes del monorepo, cada una lleva un **espejo** del tipo, con un test en la
suite de la API que compara los campos y falla si alguien agrega uno de un solo lado.

## ADR-18 — Los medios se guardan AL PRIMER USO, no al ingresar

**Contexto.** Meta conserva los medios **30 días**. Pasado ese plazo, cada vista que los baja
en el momento queda con archivos rotos: el dueño abre la foto que le mandó un paciente hace dos
meses y no hay nada.

**Decisión.** Cuando un endpoint de media baja un archivo de Meta y hay bucket configurado, lo
sube y lo registra (`File` + `MessageAttachment`). Las siguientes peticiones se sirven del
bucket. **Excepción:** el worker guarda al ingreso los audios que transcribe, porque esos bytes
ya están en memoria para Whisper.

**Por qué no guardar todo al ingresar.** En una cuenta con tráfico la mayoría de las fotos no
las abre nadie. Guardarlas todas es pagar almacenamiento por archivos que nadie va a ver. Al
primer uso, se paga exactamente por lo que alguien miró.

**Por qué la excepción.** Si el worker ya descargó el audio para transcribirlo, esperar al
primer uso significa pedirle el archivo a Meta **otra vez entero**. La regla no es «al primer
uso» por sí misma: es «no bajar dos veces lo mismo».

**Sin bucket configurado nada de esto ocurre** y el comportamiento es idéntico al anterior. Es
una mejora, no un requisito para operar.

## ADR-19 — Retención de medios: se borra el objeto y se MARCA la fila

**Contexto.** Guardar los medios resuelve que Meta los borre, pero crea el problema opuesto:
guardarlos para siempre es una cuenta que sube sola y nunca baja.

**Decisión.** Un barrido diario borra del bucket los medios de mensajes con más de
`MEDIA_RETENTION_DAYS` (365 por defecto) y marca `File.deletedAt`. **La fila se conserva.**

**Por qué conservar la fila.** El mensaje sigue existiendo en el chat. Si la fila desapareciera,
el panel no tendría forma de distinguir «este archivo venció» de «este mensaje nunca tuvo
archivo», y mostraría un hueco sin explicación. Con la marca puede decir «este archivo ya no
está disponible», que es el mismo texto que cuando lo borra Meta — para el dueño es la misma
situación.

**Orden obligatorio: primero el bucket, después la marca.** Si el borrado del objeto falla, la
fila queda sin marcar y la próxima pasada reintenta. Al revés quedaría un objeto pagándose para
siempre sin ninguna fila que lo recuerde.

## ADR-20 — Lo que cuesta dinero se confirma en el chat, y el `input` vive en el SERVIDOR

**Contexto.** Convi pasa a poder cobrar: generar un enlace de pago, activar la recarga
automática, reactivar una suscripción. Son acciones que mueven plata del cliente.

**Decisión.** Cada una devuelve una acción `confirm` con un **texto exacto** que el dueño lee
y confirma en la conversación. **Los argumentos de la acción no viajan al navegador**: quedan
guardados del lado del servidor desde que se muestra el texto, y al confirmar viaja solo un
`id`.

**Por qué.** Si el `input` viajara, entre que se lee «1.000 créditos, tope $30.000» y se pulsa
«Confirmar» cualquiera con la consola abierta podría cambiarlo. Con el input en el servidor,
**lo que se ejecuta es exactamente lo que se leyó**.

**Tres condiciones más, y las tres por una razón concreta:** se usa una sola vez (pulsar dos
veces cobraría dos veces, que es el error que nadie perdona), caduca a los 10 minutos (una
confirmación abierta ayer no puede ejecutarse hoy) y solo vale para el usuario y la
organización que la pidieron (que alguien adivine un id no puede disparar un cobro ajeno).

**La confirmación en el chat vale como consentimiento**: se guarda el texto exacto y la hora, y
eso viaja al servicio de cobro, no un booleano suelto.

**Consecuencia operativa:** la confirmación se guarda en Redis *y* en memoria. Con Redis
configurado pero caído, el `set` falla en silencio y el dueño pulsaría «Confirmar» sin que
pasara nada.

## ADR-21 — El hilo de Convi recuerda lo que CONSULTÓ, no solo lo que se dijo

**Contexto.** El historial guardaba `role` + `content`. Lo que Convi miró para decir lo que
dijo se perdía, así que al retomar una conversación rediagnosticaba desde cero o repetía una
pregunta que ya había respondido dos mensajes antes.

**Decisión.** Cada turno del asistente guarda un `tool_digest`: qué herramienta se llamó y en
qué quedó, recortado a 300 caracteres. Vuelve al prompt como `(consulté …)` y entra al
resumen del hilo, que se pide **estructurado** en CONTEXTO / DECISIONES / PENDIENTES.

**Por qué recortado y no el resultado entero.** Es una **pista** para que el modelo sepa qué ya
miró, no una fuente de verdad. Guardar el resultado completo llenaría el prompt de ruido y, lo
peor, invitaría a responder desde la memoria en vez de volver a consultar. La regla que
acompaña: **la memoria es pista; antes de afirmar algo, se revalida con la herramienta.**

## ADR-22 — Lista CERRADA de escalamiento

**Contexto.** El prompt tenía, en tres lugares distintos, un comodín: «si no puedes resolver,
escala». Con esa instrucción y sin herramientas para actuar, el modelo escalaba todo. Y
`escalarAHumano` **no avisaba a nadie**: «He informado tu caso al equipo» era una frase.

**Decisión.** Cinco motivos y nada más: verificación de Meta, restricción de WhatsApp, disputa
de un cobro, inconsistencia interna nuestra, y que pidan una persona. Fuera de esa lista,
Convi resuelve. Además hay que **haber ejecutado al menos una herramienta de diagnóstico**
antes de escalar — salvo que pidan una persona, donde no hay nada que diagnosticar.

**Por qué una lista cerrada y no un criterio.** Un criterio («escala si es complejo») lo
interpreta el modelo, y lo interpreta distinto cada vez. Una lista se puede probar.

**Y ahora avisa de verdad:** correo por el mismo `sendEmail` del formulario de soporte, con lo
que Convi ya revisó — eso ahorra la primera media hora de ida y vuelta.

## ADR-23 — Convi actúa con los permisos del usuario que le habla

**Contexto.** A un usuario que no era dueño ni administrador, el prompt le decía «NO configures
nada. Solo informa y, si hace falta, escala».

**Decisión.** Convi hace **todo lo que el rol de quien le habla permita**, usando las mismas
funciones de servicio y los mismos `requirePermission` que el panel. Para lo que no alcance,
no dice «no puedo»: ofrece pedirle la autorización al dueño.

**Por qué las mismas funciones y no una copia.** Una copia se desincroniza: el día que alguien
agregue una validación al endpoint y no a la copia, Convi se convierte en el camino para
saltarse esa validación. Llamar al mismo método hace que eso sea imposible por construcción.

## ADR-24 — Catálogo v3: tres planes PREPAGADOS de 30/60/90 días, con una recarga por plan
**Fecha**: 2026-11-30.

**Contexto**: la pauta de Meta cuesta ~$45.000 por cliente. Con el plan Base de $24.990 el primer
pago dejaba ~$15.900 de ganancia, así que la publicidad se recuperaba al tercer mes — si el
cliente llegaba hasta ahí. Subir el mensual no resolvía nada: la caída de conversión se come el
aumento. Lo que sí funciona es **separar el primer pago del precio mensual**.

**Decisión**: el catálogo queda CERRADO en tres planes prepagados, cada uno con su propia recarga
de 400 créditos:

| Plan | Precio | Créditos | Período | Su recarga |
|---|---|---|---|---|
| Mensual (`conversia_creditos_base`, conserva el código) | $34.990 | 400 | 30 días | $34.990 |
| Bimestral | $69.990 | 800 | 60 días | $34.990 |
| **Trimestral** (destacado, por defecto) | $74.990 | 1.200 | 90 días | **$24.990** |

Se eliminan los cuatro packs de volumen. El plan de $24.990 desaparece: esa cifra sobrevive solo
como precio de la recarga del trimestral. Los créditos se entregan de una vez y vencen con el
período. Y se puede **pagar antes de tener cuenta**: el registro ocurre después, con un token.

**Consecuencias, y las que no se ven venir:**

- **El costo fijo es por MES de servicio**, así que un trimestral carga tres. Contándolo una vez,
  el margen del trimestral parece 610% cuando es 297% — y es el plan destacado. Queda bajo el piso
  de 300% con una excepción DECLARADA en el catálogo (`excepcionPiso`, 290% + motivo), que el test
  acepta solo si trae el motivo escrito.
- **El colchón del trimestral es ~11%**: si el costo del crédito sube más que eso, rompe incluso su
  piso rebajado. Los otros dos aguantan ~200%. Está medido en el test, así que un cambio de precio
  mueve el número y se ve.
- **El bimestral cuesta $10 MÁS que dos mensuales.** Es el señuelo, a propósito; está fijado en un
  test para que nadie lo «corrija» y la web no puede anunciarlo como ahorro.
- **«El precio de la recarga» dejó de ser un dato del catálogo** y pasó a ser una pregunta sobre el
  cliente. La respuesta vive PURA en `@conversia/agents` (`elegirRecarga`) porque la necesitan
  cinco caminos: compra, webhook, dos pantallas y el worker. Si uno contesta distinto, un cliente
  del Mensual compra la recarga del Trimestral y se lleva los mismos 400 créditos por $10.000
  menos.
- **La regla de «orden roto»** (un pack más caro no puede rendir menos por peso) **solo vale entre
  opciones que el mismo comprador puede elegir**. Con una recarga por plan solo puede comprar la
  suya, y la más barata rinde más por peso a propósito: aplicada entre planes, la regla rechazaba
  el catálogo aprobado.
- **El tope por defecto de la recarga automática baja de 10 recargas a 2.** Diez de fábrica son
  hasta $349.900 al mes cobrados a una tarjeta sin que nadie los mire. El techo sigue en 10 y el
  cliente lo sube si lo necesita.
- **La casilla de recarga automática va pre-marcada**, pero el servidor NO infiere el
  consentimiento: sin `enabled === true` explícito no se activa nada, y se guarda el TEXTO que se
  mostró con su versión.
- **No se agregó una bandera para publicar los precios.** Activar los planes con
  `creditos-golive.mjs` YA es publicarlos: la web muestra solo lo `active && isPublic`. Un segundo
  interruptor se desincroniza del primero.

**Lo que NO se toca**: TuBot y su unidad por conversación, y la vigencia de 12 meses de lo
comprado.

**Dónde está**: catálogo en `packages/database/seeds/creditos-catalogo.json`; período en
`plans.period_days`; reglas puras en `packages/agents/src/{creditos-vigencia,recarga-del-plan,cohortes}.ts`;
compra sin cuenta en `pending_purchases` + `apps/api/src/public/compra-previa.ts`; migración de los
clientes actuales en `packages/database/scripts/planes-v3-migrar.mjs`.
## ADR-25 — La medición del embudo es un camino APARTE del CAPI de cada cliente

**Fecha**: 2026-12-01 · **Estado**: aceptada (M1)

**Contexto**: los eventos del embudo de Conversia (`funnel:*`) se encolaban en la MISMA cola que
los eventos de Meta de cada tenant y los procesaba la misma función. Esa función resuelve el
conjunto de datos y el token **de la organización del job** — y en un evento del embudo esa
organización es el cliente que acaba de registrarse. Pasaba una de dos:

- lo normal, que el cliente nuevo no tenga Meta configurado → el evento se **descartaba**, con un
  «Meta no está configurado» en SU actividad, y nuestra campaña nunca recibía la conversión;
- o, si el cliente sí tenía su propio CAPI, **el evento se iba a su conjunto de datos**: nuestra
  adquisición entrenando la campaña publicitaria de otra persona.

**Decisión**:

- Los `funnel:*` van SIEMPRE al conjunto de datos de la PLATAFORMA, por una función propia
  (`processFunnelCapiJob`) que no lee ninguna credencial de tenant. Hay una prueba de regresión
  que lo exige a nivel de código fuente, y otra que exige que el ruteo de la cola siga mandando
  los `funnel:*` por ahí: sin ella, el aislamiento no sirve de nada.
- La configuración (Pixel, conjunto de datos, token cifrado, código de prueba, interruptor y
  dominios internos) vive en `platform_settings` bajo `marketing:meta`, con pantalla propia en el
  super admin. El token **nunca** se devuelve: la pantalla recibe una máscara.
- La identidad de un evento del embudo es la del **dueño de la cuenta** (correo, teléfono del
  registro y `external_id` = sha256 del userId). Antes `bot_activo` adjuntaba el `contactId` de la
  conversación, que es el cliente final de nuestro cliente: le mandábamos a Meta el teléfono de un
  tercero que nunca aceptó nada nuestro, y encima como si fuera el lead de nuestra campaña.

**Consecuencias que no se ven en el código**:

- **La decisión está partida en dos extremos.** El EMISOR (`decidirSenalDelEmbudo`) pregunta lo
  que puede contestar sin salir a buscar nada —bandera de entorno, marca, sello, valor— y es quien
  sella. El TRANSPORTE (`decidirEntregaDelEmbudo`) pregunta lo que pudo cambiar mientras el job
  esperaba y lo único que el emisor no sabe: si la cuenta es interna. **El transporte no vuelve a
  preguntar el sello**: el emisor lo escribe ANTES de encolar, así que cuando el job llega ya está
  puesto, y consultarlo ahí daría «ya enviado» para todo — un apagón total de la medición, con los
  dos interruptores en ON y sin un solo error en los registros. Hay un guardián por eso.
- **El sello de un hito repetible lleva la referencia del hecho**, no solo su nombre
  (`recarga:<commerceOrder>`). Sellado por nombre, la SEGUNDA recarga de un cliente nunca llegaría
  y el valor de por vida que ve la campaña quedaría congelado en su primera compra. Y un hito
  repetible SIN referencia no se emite: el `event_id` de respaldo saldría igual para todos y Meta
  uniría hechos de personas distintas en uno.
- **El valor de `Purchase` va SIN IVA.** Meta optimiza por el valor que recibe: con IVA aprende que
  cada cliente vale 19 % más de lo que deja y sube la puja hasta que la campaña deja de ser
  rentable, sin que nada se vea roto.
- **Dos hitos ocurren SIN organización**: el borrador de `/crear` (`lead`) y la compra pagada antes
  de registrarse (`compra_sin_cuenta`). Para esos la identidad viaja en el job y la marca va fija
  en `conversia`. El `external_id` NO se arma con el correo: sería un identificador distinto del
  sha del userId que llevarán sus eventos al registrarse, o sea dos personas para Meta donde hay
  una.
- **La referencia que se le manda a Meta nunca es una credencial.** En el lead va el **id** del
  borrador, no su token: el token materializa una cuenta.
- **El Pixel ID sale del API** (`GET /public/marketing-config`), no de un `NEXT_PUBLIC_`: el dueño
  tiene que poder cambiar de conjunto de datos o apagar la medición sin un despliegue. El token de
  CAPI no sale nunca del servidor.
- **Hacen falta DOS interruptores en ON**: `FUNNEL_CAPI_ENABLED` (protege el despliegue) y el del
  panel (le da al dueño un corte que no necesita un deploy). Mandar eventos a Meta es irreversible.
- **El primer toque de atribución se guarda en memoria antes del consentimiento** y baja a la
  cookie al aceptar. La atribución se pierde para siempre en el primer clic —el `fbclid` está en la
  URL de aterrizaje y en ninguna otra—, y una variable del módulo no es almacenamiento.
- **La IP y el user agent salen del request, nunca del cuerpo.** Son los dos datos que más suben la
  calidad de coincidencia; aceptarlos del cliente sería dejar que cada quien elija con qué IP se
  mide su propia conversión.
- **`signup_attributions` SÍ lleva `organization_id` y SÍ entra en RLS** (a diferencia de
  `pending_purchases`): la fila nace junto con la organización y le pertenece. Se escribe UNA vez;
  esa regla vive en el código, no en los permisos, porque `sql/setup.sql` concede los cuatro verbos
  a toda tabla de tenant y un candado que algo deshace es peor que no tenerlo.

**Dónde está**: reglas puras en `packages/types/src/marketing-capi.ts`; emisores en
`apps/api/src/common/funnel-capi.ts` y `apps/worker/src/funnel-capi.ts`; transporte en
`apps/worker/src/capi-funnel.ts`; pantalla en `apps/conversia-web/src/app/admin/marketing/`;
Pixel y atribución en `apps/conversia-web/src/{lib/pixel.ts,lib/atribucion.ts,components/MarketingPixel.tsx}`.

## ADR-26 — Vigilante en tres capas: la calidad del bot se juzga sobre respuestas reales, y la autocorrección es una lista blanca con tope

**Fecha:** 16-dic-2026. **Estado:** implementado en seis etapas (V1–V6, dic-2026), un PR por etapa; la operación —qué vigila qué, dónde se mira, qué se corrige solo, cómo apagarlo y qué hacer ante cada excepción— está en `docs/OPERACION.md`.

**Contexto.** El dueño pidió «un vigilante» que revise constantemente cómo responde el bot y la salud de la plataforma, y corrija lo que se pueda corregir rápido. Ya existían el canario (un solo agente, cada 15 min), el scan de sin-responder, la salud de tokens, el humo diario y las excepciones; pero nada evaluaba CÓMO responden los bots de los clientes, nadie externo consultaba `/health/status`, la API no tenía canal de alerta y ninguna pieza actuaba por sí sola.

**Decisión.**
1. La calidad se mide con un **juez** (`claude-haiku-4-5`) sobre una muestra horaria de respuestas reales de todos los tenants, con una rúbrica fija de flags ponderados y calibración obligatoria (≥ 90 % de detección, ≤ 10 % de falsos positivos) antes de abrir excepciones. El costo va a la plataforma con tope diario, nunca al tenant.
2. El vigilante **no edita prompts publicados**: abre la excepción con transcript y sugerencia; la autocorrección de prompts sigue existiendo solo en borrador (auto-QA).
3. La **autocorrección de plataforma** es una lista blanca cerrada (redeploy de servicio atrás, reinicio de worker sin latido, reintento de jobs transitorios, re-encolar turnos sin responder), cada regla con tope horario, registro en `ops_actions`, kill-switch `VIGILANTE_AUTOFIX` y escalado a critical si no resuelve. Entra a producción en seco 48 h.
4. Una sola pantalla (`/admin/vigilante`) y un resumen diario a las 08:00 CLT; alertas inmediatas solo para `critical`.

**Consecuencias.** Más costo fijo de IA (~US$1–3/día). El juez lee mensajes de clientes de los tenants (mismos proveedores que ya los procesan; decirlo en los términos). Railway necesita un token de proyecto en el worker para las acciones automáticas; sin él, las reglas se degradan a alerta.

**Ajustes al implementar.**
- La nota del juez sale de las banderas (`scoreFromFlags`, pesos fijos), no del número que diga el modelo: así es reproducible y lo que se calibra es la detección.
- `VIGILANTE_AUTOFIX` es EN SECO por defecto en todos los entornos (el diseño decía «`true` solo en producción»): con `true` por defecto, la autocorrección habría empezado a actuar en el mismo merge salvo que alguien cargara antes la variable, y el plan exige 48 h en seco. Al encenderla, lo anotado en seco no cuenta para el tope de las acciones reales.
- «Worker sin latido» corre en la API, no en el worker: un worker caído no puede reiniciarse a sí mismo. La API ganó su propio canal de alerta para eso.
- La cola de envío no reintenta timeouts: un timeout no dice si Meta entregó, y reintentarlo podría duplicarle un mensaje a un cliente. Sí reintenta 429/502/503, que son rechazos explícitos.
- La batería del vendedor compara el precio contra el catálogo VIGENTE leído de la base en cada corrida: no hay precios escritos en el código.

