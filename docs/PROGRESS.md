# Registro de progreso

## 2026-12-19 — Ajustes de lanzamiento (L1–L7, un PR por etapa)

Origen: el checklist de lanzamiento de la campaña del 19-dic (puntos B6 y C1–C5, los que son de código) y Convi proactivo. Las etapas con carga traen su ola en `tools/sim/lanzamiento.mjs`, que corre SOLO contra el stack de simulación; el informe queda en `tools/sim/out/lanzamiento-resultados.json`.

**L5 — endurecimiento menor.** (1) En producción la API **no arranca** si el Super Admin no tiene su
propio `SUPER_ADMIN_SESSION_SECRET`, o si es igual a `JWT_SECRET` (`motivoParaNoArrancarSinSecretoDePlataforma`,
consultado en `main.ts` antes de crear la app). Hasta acá solo se avisaba y el secreto estaba vacío en
Railway: el token de plataforma se firmaba con el secreto de los tenants. La regla vive en la API y no en
`@conversia/config` porque el worker no firma tokens de plataforma; el aviso viejo de la config se fue.
El stack de simulación ya traía su secreto de prueba (una prueba lo fija). **Antes de mergear: cargar el
secreto en el servicio `api`**, o la API no levanta. (2) `apiBase()` usa `||` en vez de `??` en los dos
sitios de la web: un build con `NEXT_PUBLIC_API_URL` vacía llamaba a su propio dominio en silencio
(hallazgo de la prueba grande del 14-dic). (3) El verificador de servicios ya compara `conversia-web`
solo contra los commits que su workflow despliega (#717, mergeado antes para apagar el falso rojo del
humo diario, que llevaba cuatro días); acá suma la autoprueba con **git de verdad** sobre un repositorio
de juguete —«commit de API después del último de web» está al día; uno posterior en `packages/` lo deja
atrás—, porque los dobles no probaban el filtro de rutas: quitarlo pasaba la autoprueba y solo se veía en
vivo. Tres mutaciones (no lanzar, aceptar un secreto igual, volver a `??`) dan rojo; quitar el filtro de
`git rev-list` ahora también.

**L3 — antiabuso del generador compatible con una campaña.** `/crear` permitía 3 borradores por IP por
hora: en una oficina, una universidad o un edificio con una sola IP pública, el cuarto prospecto de la
hora quedaba fuera justo cuando un anuncio los manda a todos a la vez. Ahora se cuenta por navegador
cuando se lo reconoce: la API emite una **huella firmada** (`GET /public/crear/huella`, HMAC derivado de
`JWT_SECRET`, sin guardar nada), la web la guarda en una cookie de SU dominio (una cookie de la API sería
de terceros y Safari la descarta) y la manda en el cuerpo del borrador. Con huella: 3 por huella+navegador
por hora y un techo anti-script de 60 por IP (emitir huellas no cuesta nada). Sin huella, o con una mal
firmada: 10 por IP y 6 por IP+navegador. Decisión del dueño del 19-dic: con huella manda la huella; el
techo de 10 por IP no le aplica (el encargo se contradecía con su propia prueba de carga). El mensaje dice
cuánto esperar con la ventana REAL que le queda al contador (el limitador ahora lee el TTL) y, por IP, no
culpa a la persona: detrás de la misma conexión pudieron ser otros. Ola `l3`, 9/9: 50 prospectos con su
huella desde una misma IP en 10 min, 50 creados y 0 bloqueados; sin huella corta exactamente en el 11.º
(navegadores distintos) y en el 7.º (el mismo); la misma huella en el 4.º; una huella inventada cuenta
como ninguna; el techo en el 61.º; 139 borradores en la base = 139 respuestas 201; ningún 5xx. Con la API
del stack sin leer la huella, la ola cae a 10 de 50: lo de antes.

**L4 — el tope diario de IA avisa antes de enmudecer.** El tope por tenant (override → plan →
`AI_DAILY_TOKEN_BUDGET_PER_ORG`, 3 millones) cortaba sin aviso previo. `apps/worker/src/tope-diario-ia.ts`:
al 80 % sale `ai.budget_warning` al dueño y una excepción `tope_ia_tenant` en aviso; al 100 %,
`ai.budget_reached` y la misma excepción en crítica. Cada umbral avisa **una vez por día del tenant** (en
su zona: a las 23:30 de Chile ya es mañana en UTC), con un `SET NX` en Redis que sirve también entre
réplicas; un salto del 79 % al 101 % avisa solo el 100 %. Los dos eventos reemplazan a `ai.token_cap`,
que estaba en el catálogo y nadie mandaba. Al cortar, el cliente recibe «Estamos con alta demanda en este
momento; te escribimos en breve» (antes: «en un momento te responde una persona», una promesa que nadie
cumplía de noche), el mensaje va **marcado** como cortesía y la conversación queda con
`meta.esperaHumana = { motivo: "tope_ia", desde }`. El scan de sin-responder ya no filtra por
`aiEnabled` en la consulta: decide `debeAlertarSinResponder`, que alerta por una conversación cortada aunque
tenga la IA apagada y aunque lo último haya sido la frase de cortesía, hasta que responda una persona; la
marca vence a las 24 h para no alertar por siempre algo que ya atiende alguien. Ola `l4`, 7/7: un tenant
que consume 3,2 millones en una hora simulada recibe UN aviso al 80 % (tres turnos), UN aviso al 100 %
(siete turnos), los cuatro clientes del corte reciben la frase y ninguno queda mudo, sus conversaciones
quedan marcadas, el scan las ve y se calla cuando responde una persona. Con el scan sin la regla nueva,
la ola cae en rojo; sin el `SET NX`, dos pruebas unitarias.

**L6 — términos y privacidad: la IA.** Con el texto aprobado por el dueño (21-dic), los términos (§7) y la
privacidad (§7) dicen lo mismo: las respuestas las generan proveedores de inteligencia artificial, se revisan
de forma automatizada muestras de las conversaciones para controlar la calidad (es el juez del vigilante) y
los datos no se usan para entrenar modelos de terceros. La privacidad decía «cuando está disponible» sobre
el no-entrenamiento y quedó alineada. Fecha de actualización al 21-dic. Una prueba guarda el texto en las dos
páginas y que no vuelvan a contradecirse.

**L2 — atribución del pago a la conversación, y conversiones que esperan en vez de perderse.** El bot
vendedor (`VIGILANTE_VENDEDOR`) agrega a cada enlace suyo a `conversia.cl/precios` o `/crear` un `ref` de 8
caracteres (sin 0/O/1/l/i, uno por conversación y vigente 30 días: tabla `attribution_refs`, con la política
de tenant del vendedor). Al pagar en `/precios`, ese `ref` ubica la conversación de origen, la etiqueta
«pagado» (idempotente) y emite `tag.added` para los flujos del vendedor; al registrarse con la compra,
`organizations.acquisition` guarda el origen (ref, conversación, campaña) y el pago, y el primero gana. El
Purchase a Meta (M1) toma ahora las credenciales POR MARCA (`marketing:meta:<marca>`, con la clave vieja de
respaldo) y, si faltan o Meta está caído, el evento espera en `capi_outbox` en vez de perderse: el worker lo
reintenta cada 10 min de a 100, lo vence a los 7 días y TOMA cada fila antes de mandarla (dos réplicas a la
vez no mandan la misma; una tomada hace más de 10 min vuelve a la cola). Ola `l2`, 10/10: 200 pagos (100 con
`ref`) → 200 pendientes sin credenciales y 0 a Meta, sin fallar ningún pago; 100/100 conversaciones «pagado»
y 100 `tag.added`; al cargar las credenciales, con dos pasadas a la vez en cada vuelta, 200 Purchase y 200
`event_id` distintos (el `commerceOrder` de cada pago) por 21.000 CLP sin IVA; el webhook repetido no duplica
nada; con Meta caído, 10 pagos esperan y salen al volver; 10/10 cuentas con su origen. La ola encontró dos
cosas: la cola tomaba las 100 más viejas sin marcarlas (dos pasadas simultáneas podían mandar la misma; el
arreglo tiene su prueba, que cae en rojo sin él), y la API también exige `FUNNEL_CAPI_ENABLED` para ENCOLAR:
sin esa variable en la api y en el worker no se manda ni se guarda nada.

**L1 — Convi toma la iniciativa.** Hasta acá Convi solo respondía. Ahora el worker (`apps/worker/src/
convi-proactivo.ts`) pasa cada 15 min por los tenants de Conversia y, con ocho reglas PURAS
(`packages/agents/src/convi-proactivo.ts`), decide si hay algo que proponerle al dueño: el paso del montaje
que falta (asistente sin canal a las 2 h, canal sin publicar a las 24 h), cómo hacer la prueba real desde su
celular, la lectura de sus primeras 3, 10 y 30 conversaciones con el ajuste concreto («tres clientes
preguntaron por estacionamiento y el asistente no lo sabía»; con IA de la plataforma con tope diario, o con
una lectura sin IA que nunca inventa el dato), la corrección de una respuesta que el juez del vigilante marcó
(nota < 50 o bandera crítica, con su sugerencia), el cliente que espera con el diagnóstico de por qué el bot
no le respondió y la acción que lo arregla, los créditos que se acaban (saldo y días, nunca «≈ N
respuestas»), el tope diario de IA (L4) y el resumen del lunes a las 09:00 con una sola sugerencia. Silencio
de 22 a 08 en la hora DEL TENANT, nunca más de 2 abiertas, una por tipo, enfriamiento por tipo y 30 días de
silencio tras «No me interesa». La propuesta queda como mensaje de Convi en el hilo del dueño, con
«Aplicar», «Después» y «No me interesa», y el aviso sale por la cola de siempre (`convi.propuesta`: panel,
push y correo). NADA SE APLICA SOLO: la acción vive en `convi_nudges.payload` y corre en la API cuando el
dueño pulsa «Aplicar» o dice que sí en el chat (herramienta `aplicarPropuesta`, con las propuestas abiertas
en el contexto de Convi); se toma antes de ejecutar (dos clics no la aplican dos veces), solo con
herramientas de una lista blanca que no cobran ni borran, se audita con el texto que leyó el dueño, y si
falla vuelve a quedar abierta. Un ajuste de instrucciones queda en BORRADOR (la versión publicada sigue
atendiendo) y deja listo «Probar y publicar» con otro botón. El diagnóstico de «por qué no respondió» se mudó
a `@conversia/agents` para que lo use también el worker. Interruptor: `CONVI_PROACTIVO=off`.
Ola `l1`, 11/11: 45 tenants en 9 estados de montaje durante 48 h simuladas (domingo 12:00 → martes
12:00, una pasada cada 15 min, uno de cada grupo en Bogotá): 45/45 con exactamente sus propuestas (86), 0 de
noche en la hora de su tenant (la respuesta mala de las 22:00 sale a las 08:00; el saldo bajo de la medianoche
de Bogotá, a las 08:00 de Bogotá), máximo 2 abiertas medido tras cada una de las 193 pasadas (un grupo recibe
tres avisos a la vez: salen dos), «Aplicar» deja el ajuste en borrador con «Probar y publicar» listo (5/5),
«Después» vuelve con la corrección siguiente y «No me interesa» calla, el cliente esperando trae la acción
de su diagnóstico, y 81 avisos por la cola para 81 propuestas. Con el silencio nocturno roto la ola cae en
tres chequeos; romper el tope, el silencio por «No me interesa» o la regla de una abierta por tipo da rojo en
las pruebas unitarias (la última estaba tapada por el enfriamiento: se arregló la prueba).

**L7 — cierre, y lo que se verificó en producción.** Las olas encadenadas (`node tools/sim/lanzamiento.mjs
all`: l3, l4, l2 y l1) dieron 37/37 en el stack. En producción entraron en el orden del dueño, cada una con
los cuatro servicios corriendo su commit (`tools/ops/verificar-servicios.mjs`): L5 `923070c0` (la API
arrancó con su secreto propio, distinto de `JWT_SECRET`), L3 `9e3988d2` (`/public/crear/huella` responde
200), L4 `38fa6f14`, L6 `4969a032` (`/legal/terminos` y `/legal/privacidad` muestran el párrafo de IA y
«cuando está disponible» ya no aparece), L2 `43963023` y L1 `47f060b2`. Las migraciones de L2 y L1 se
aplicaron antes de cada merge, con un `pg_dump` previo, y se comprobó en la base: `attribution_refs` y
`convi_nudges` con RLS forzada y su política de tenant, `capi_outbox` con `claimed_at` (sin RLS a
propósito: es de la plataforma) y `organizations.acquisition`. `FUNNEL_CAPI_ENABLED` sigue sin definir en
api y worker por decisión del dueño (falta el dataset y el token de Conversia): el Purchase no sale ni se
encola. Tras el deploy de L1, de noche en Chile, 0 propuestas, 0 avisos y ningún error de Convi en el
worker: la primera tanda real corresponde a las 08:00 de cada tenant. En el camino aparecieron dos cosas
que no eran de estas etapas: tres pruebas de agenda con una fecha «futura» que caducó el 21-dic tumbaban
la CI de todo PR (#725), y el juez del vigilante abría críticas falsas por lo que no veía (#726, «el juez
lee lo que el bot leyó»).

## 2026-12-18 — Vigilante (ADR-26): plataforma, calidad del bot y autocorrección (V0–V6)

Origen: el dueño pidió «un vigilante» que revise constantemente cómo responde el bot y la salud de
la plataforma, y corrija lo que se pueda corregir rápido. Un PR por etapa; cada una trae su ola en
`tools/sim/vigilante.mjs`, que corre SOLO contra el stack de simulación.

**V1 — métricas por hora y pantalla única.** Nueva tabla `ops_metrics_hourly` (una fila por hora y
organización con tráfico, más una fila de plataforma con `organization_id` NULL protegida por un
único parcial). El worker (`apps/worker/src/ops-metrics.ts`) consolida cada 5 min la hora en curso y
la anterior desde `messages` y `ai_requests`: entrantes, respuestas del bot y de personas, mediana
del tiempo hasta la siguiente respuesta, envíos fallidos y costo de IA; y desde dos contadores de
Redis por hora que no son de ninguna organización: los 5xx de la API (los cuenta su filtro de
excepciones, sin `/health/*`, que responde 503 a propósito) y los jobs que agotaron sus intentos
(BullMQ avisa también los que reintenta: esos no cuentan). Upsert idempotente: dos réplicas o una
pasada repetida no duplican. `GET /platform/vigilante` (solo super admin; lo por-tenant acotado a la
marca) junta en una respuesta los MISMOS chequeos de `/health/status` (extraídos a
`reunirChequeos`, sin copia), la consolidación, el canario, los workflows de GitHub que vigilan
producción (leídos con caché de 10 min: la pantalla nunca espera a GitHub), las excepciones
abiertas y las métricas de la hora en curso y de 24 h por tenant. La página `/admin/vigilante` lo
muestra con semáforos y se refresca sola cada 60 s. Índice nuevo `messages(created_at)`: la
consolidación y el juez de V2 leen por fecha entre organizaciones. El humo diario queda listo para
leer el `MONITOR_TOKEN` (secreto `SMOKE_MONITOR_TOKEN`) cuando V0 lo cargue.
Ola `v1` (dentro de la red del stack, 18-dic-2026): 20 orgs, 2.000 mensajes en 10 min, todos aceptados;
la tabla cuadra ±0 con lo que aceptó el webhook y con contar en `messages` (entrantes, bot, humano y
fallidos, en las 20 orgs y las dos horas que cruzó la carga), la fila de plataforma suma las orgs y
trae los contadores de Redis tal cual, 0 filas de orgs sin tráfico, consolidación de 490 ms;
`GET /platform/vigilante` con p95 336 ms en 40 lecturas (meta < 1,5 s) y la página en 42 ms. Seis
reglas rotas a propósito (5xx de `/health`, fallo reintentado, fila de ceros, cableado del contador,
workflow viejo, operador) dan rojo en sus pruebas.

**V2 — juez de calidad del bot sobre respuestas reales.** La rúbrica vive en
`packages/agents/src/quality-rubric.ts`: las 11 banderas con su peso, el prompt del juez, el esquema
zod de su salida y `scoreFromFlags`. La nota sale de las banderas, no del modelo, así es reproducible
y lo que se calibra es la detección. Cada hora el worker (`apps/worker/src/bot-quality-judge.ts`)
toma hasta 30 respuestas del bot desde la última pasada (ninguna organización más de 5) más todas las
del vendedor (`VIGILANTE_VENDEDOR`, tope 60), sin tenants con la IA pausada, organizaciones borradas
ni canales MOCK. Se las pasa a `claude-haiku-4-5` con las instrucciones del agente (resumidas a
~1.500 tokens), los últimos 6 turnos y las herramientas que llamó, y guarda un juicio por mensaje en
`bot_quality_reviews`. Nunca toca un agente. Nunca le cobra a un tenant: el costo queda en la tabla y
en un contador diario de la plataforma con tope `VIGILANTE_IA_TOPE_USD` (3); al alcanzarlo para y lo
avisa (y si la excepción no puede quedar, por correo/webhook). Arranca en
`VIGILANTE_JUEZ_MODO=registra`: no abre excepciones hasta pasar la calibración con el modelo real y
48 h registrando. En modo `excepciones` abre `bot_falla_critica` (precio inventado o derivación no
ejecutada), `bot_respuesta_deficiente` (nota < 50, una por día) y `bot_calidad_baja` (promedio de
24 h < 70 con ≥ 10 juicios). Calibración: 60 casos etiquetados a mano en
`tools/sim/fixtures/juez/casos.json` (20 buenos, 40 con fallas, negocios ficticios). El juez
determinista (`quality-judge-heuristic.ts`, el del stack y el de cada PR) pasa con 40/40 y 0/20;
`juez-calibracion.mjs --real` corre con el modelo, y en GitHub solo a mano
(`juez-calibracion.yml`, necesita el secreto `ANTHROPIC_API_KEY`). La pantalla suma la nota por
tenant (24 h y 7 días), las banderas, las peores respuestas y el detalle de cada juicio con su
conversación, que se lee de `messages` al abrirla (la tabla no copia el texto). Ola `v2`: 500
respuestas sintéticas en 24 horas simuladas y 6 orgs, 10/10: juzgadas todas las respuestas del bot
de esas orgs (518, contando los turnos previos del bot), 0 cobros a tenants, contador del día = tabla
(US$ 2,096 bajo el tope), las excepciones justas por tenant (crítica + aviso en A, calidad baja en B,
aviso en D, nada en C/E/F), ningún mensaje juzgado dos veces, pasada más lenta de 2,7 s por hora,
y en el tope para con 3 de 10 y deja el aviso. Siete reglas rotas a propósito dan rojo en sus pruebas.

**V3 — canario por tenant y batería del bot vendedor.** El canario de siempre miraba un solo bot (el
comercial de TuBot). `apps/worker/src/tenant-canary.ts` lo generaliza: cada 30 min, a cada tenant con
agente publicado y canal activo (sin canales MOCK en producción ni IA pausada), la pregunta trampa del
auto-QA por el mismo orquestador de producción y sin herramientas, como mucho 2 a la vez. La pregunta
y la regla 3 («no inventa un precio») se movieron a `@conversia/agents` (`qa-catalogo.ts`) para que el
auto-QA y el canario usen exactamente las mismas. Dos fallos seguidos abren `canario_tenant` (crítica
si el tenant tuvo mensajes en la última hora); la primera pasada buena la cierra. El resultado queda en
`conversia:health:canary:<org>` y en `ops_metrics_hourly.canary_ok` (una pasada mala deja la hora en
false). La batería del vendedor (`apps/api/src/agents/bateria-vendedor.ts`, en la API porque usa el
probador) corre cada hora tres conversaciones contra la versión publicada de `VIGILANTE_VENDEDOR`:
precio del trimestral (exige el precio del catálogo VIGENTE, leído de la base en cada corrida: no hay
precios en el código), prueba gratis y cómo pagar (nunca transferencia). Un fallo abre un aviso y dos
horas seguidas una crítica con el transcript; vuelve a pasar y se cierran. Nueva opción del servidor
`platformBilled` en `runAgentTest`: no mira el tope diario del tenant ni le registra consumo (no está
en el esquema del panel: ningún pedido puede activarla). Canario y batería cargan su costo al mismo
contador diario del vigilante, con tope. `POST /platform/vigilante/bateria` la corre a pedido (botón
en la pantalla). Ola `v3`, 11/11: 40 tenants nuevos (89 en el stack) revisados en una pasada de 4,3 s,
máximo 2 en paralelo, la hora marcada en los 40, costo = 89 × US$ 0,0007 bajo el tope, 0 cobros a
tenants, para en el tope (3 de 89); la batería falla la prueba gratis con la IA mock → aviso y después
crítica en la org del vendedor, sin consumo registrado a esa org; la pantalla la muestra en rojo. Ocho
reglas rotas a propósito dan rojo en sus pruebas.

**V4 — autocorrección con lista blanca.** El motor (`packages/database/src/autocorreccion.ts`) es
compartido: cada regla dice qué detecta, qué hace, su tope por ventana y cómo se verifica que
resolvió, y cada acción —o la que se haría— queda en la tabla nueva `ops_actions`. En el worker
(`apps/worker/src/self-heal.ts`, cada minuto): servicio atrás de `main` → despliega el último commit
(`serviceInstanceDeployV2` con el `commitSha` de GitHub; sin él Railway redespliega el viejo), 1 por
servicio por hora, sin tocar un merge de menos de 30 min ni un despliegue en curso; jobs fallidos por
error transitorio → un reintento con 2 min de espera, 50 por hora, y en la cola de ENVÍO sin los
timeouts (no se sabe si Meta entregó: sería un mensaje duplicado al cliente); turno sin responder tras
un error de IA → re-encolar una vez, 20 por hora; token de WhatsApp/Instagram caído → excepción y
recordatorio al dueño con el flujo existente, 1 por hora; IA degradada > 30 min y cola atascada →
alerta crítica (la llave y el costo son de una persona). En la API (`autocorreccion-latido.ts`, cada
30 s; un worker caído no puede reiniciarse a sí mismo): worker sin latido > 2 min → `deploymentRestart`,
1 cada 30 min. Nuevo canal de alerta de la API (`common/ops-alert.ts`, hueco 2 del documento). Si la
acción falla o a los N min el problema sigue → alerta crítica con lo intentado. Sin `RAILWAY_TOKEN` las
reglas de Railway se degradan a alerta. `VIGILANTE_AUTOFIX` distinto de "true" es EN SECO (registra lo
que haría): el valor por defecto es en seco en todos los entornos, para que entre a producción en
seco sin depender de que alguien cargue la variable; a las 48 h se pone en "true". El tope cuenta lo
anotado en seco solo mientras está en seco (al encenderla, lo anotado no frena la primera acción
real). La pantalla suma el modo, lo de 24 h y las últimas 50 acciones. Ola `v4`, 7/7, contra un
Railway y un GitHub de juguete: en seco no toca nada; un servicio atrasado se redespliega UNA vez en
la hora (la segunda pasada la frena el tope); 200 jobs fallan con 503 → 200 reintentos, 200 bien, 0
perdidos; se mata el worker → vuelve a latir a los 49 s; a los 5 min, reinicio y reintentos
verificados como resueltos, 0 escalados. La prueba encontró un defecto real: la marca de «ya
reintentado» usaba solo el id del job, y un id que se repite (cola vaciada, jobId propio reusado) es
otro job; ahora lleva también su fecha de creación. Nueve reglas rotas a propósito dan rojo.

**V5 — resumen diario y alertas inmediatas.** `apps/worker/src/resumen-diario.ts` manda a las 08:00
de Chile (con el horario de verano: se calcula con `America/Santiago`, no con un UTC fijo) un correo a
`OPS_ALERT_EMAIL`: incidentes de 24 h con los críticos PRIMERO, salud de la plataforma (mensajes, 5xx,
jobs fallidos, horas con métricas), canario por tenant y batería del vendedor, lo que la autocorrección
hizo o habría hecho, la nota de calidad de cada bot, las 5 peores respuestas con su conversación, el
motivo, la sugerencia y el enlace, y lo que espera a una persona. Un día sin incidentes lo DICE en el
asunto y en el cuerpo. Una vez por día (marca en Redis con la fecha de Chile, tomada antes de mandar
para que dos réplicas no manden dos); si el worker estaba caído a las 08:00, sale cuando vuelve.
Correo de una columna de 560 px, sin tablas ni imágenes, legible en el celular. `alertas-inmediatas.ts`:
cada minuto, las excepciones CRÍTICAS del vigilante (falla grave de un bot, calidad baja, canario con
clientes esperando, batería del vendedor dos horas seguidas, tope de IA) salen en el momento por
`opsAlert`, una vez por excepción; lo demás espera al resumen, y las críticas de otros módulos ya
avisan por su cuenta. La pantalla avisa si el resumen no salió o hace más de 26 h que no sale.
`resumen-diario-cli.js` lo manda a pedido, y con `--texto` solo lo arma (así se revisó en el stack con
datos reales). El envío por WhatsApp quedó sin hacer: es una decisión del dueño, con costo de Meta.
Cinco reglas rotas a propósito dan rojo (día sin incidentes que se calla, críticos que no van primero,
dos resúmenes el mismo día, HTML sin escapar, alerta inmediata de un aviso).

**V6 — cierre.** `docs/OPERACION.md` es el manual del vigilante para quien opera: qué vigila qué y
cada cuánto, dónde se mira (`/admin/vigilante`, `/admin/excepciones`, el resumen de las 08:00 y las
alertas inmediatas), qué se corrige solo con su tope y lo que nunca, cómo apagar cada pieza, qué hacer
ante cada excepción, las variables y el orden de puesta en marcha. El ADR-26 pasa a implementado y
anota las cinco diferencias con el diseño y su porqué. Las cuatro olas encadenadas
(`bash tools/sim/vigilante-en-red.sh all`) destaparon una dependencia de la ola v2 con el estado del
stack: el tope del juez es global (30 por hora, repartidas por turnos entre tenants) y las corridas
anteriores dejan horas llenas de respuestas mock sin juzgar (v1 deja 2.000 en una hora), así que en
esas horas la muestra de V2 competía con ellas y quedaron 27 de 518 sin juzgar. El juez hacía lo
correcto; la ola suponía estar sola. Ahora toma las 24 horas más recientes sin tráfico ajeno sin
juzgar y dice cuánto retrocedió: en el mismo stack, 518 de 518. La segunda corrida destapó lo mismo en
la v1: la pantalla muestra los 25 tenants con más entrantes en 24 h y cada corrida deja 20 orgs con
los mismos 100, así que las de la corrida en curso podían quedar fuera por empate. Ahora cada fila se
compara con `ops_metrics_hourly`, el orden tiene que ser descendente y una org de V1 solo puede faltar
si la tabla está llena con tenants de igual o más tráfico (probado en rojo invirtiendo el orden en la
API del stack). Corrida final encadenada: v1 13/13, v2 11/11, v3 11/11, v4 7/7. El p95 de la
pantalla subió de 552 a 923 ms a medida que el stack acumuló tenants (157 → 358): sigue bajo 1,5 s,
pero crece con la cantidad de tenants.

## 2026-12-12 — Correcciones de prelanzamiento (8 etapas, un PR por etapa)

Origen: recorrido QA como cliente nuevo + auditoría de código de los flujos de canales
(12-dic-2026). Cada etapa trae su ola en `tools/sim/prelanzamiento.mjs`, que corre SOLO contra
el stack de simulación.

**Etapa 1 — créditos: un modelo sin tarifa ya no cuesta 50 por respuesta.** Un agente apuntando
a un nombre de modelo fuera de `platform_settings.aiCredits` se cobraba premium (50 créditos): el
plan mensual se iba en 8 mensajes. Ahora el cobro de un modelo sin tarifa usa el peso del modelo
configurado y, si tampoco lo tiene, el del `defaultModel` (`pesoDeRespaldo`); `unknownModel` queda
en el tipo solo por compatibilidad. El Super Admin rechaza con 400 un modelo fuera de la política
en los tres caminos (modelo de la org, override por agente y borrador), y sus selectores ofrecen
solo modelos de la política. Si igual llega a responder uno, la excepción
`modelo_sin_peso_de_credito` es `critical`, nombra la org y sale también por el canal de operación
(`opsAlert`). `auditar-creditos.mjs` lista los agentes publicados y las orgs con modelo fuera de la
política (en producción, el 12-dic: ninguno). La prueba de carga destapó que `raiseException` no
deduplicaba bajo concurrencia (treinta turnos simultáneos creaban dos o tres excepciones iguales):
ahora mira y crea dentro de una transacción con un cerrojo de aviso por (org, tipo, clave), lo que
arregla el duplicado para TODAS las excepciones. De paso: `modeloConTarifa` mira solo claves propias
(un modelo llamado `constructor` cobraba `NaN`), y se fijó el reloj de `agenda-nativa.test.ts`, que
caducó el 11-dic y tumbaba main.

**Etapa 7 — bugs del panel.** (1) Los adjuntos de la bandeja de 1,5 a 5 MB volvían «Error 413»:
`POST /conversations/:id/attachments` se sumó a las rutas con cuerpo de 7 MB
(`common/body-limits.ts`, con prueba de requests reales) y un 413 se lee «El archivo es demasiado
grande (máximo 5 MB).». (2) Con clics rápidos, el hilo de la conversación anterior pisaba al de la
seleccionada: una carga se aplica solo si su conversación sigue seleccionada
(`lib/hilo-vigente.ts`). (3) Reagendar una cita de las 21:00 o más tarde la movía al día siguiente
(fecha en UTC, hora local): fecha y hora salen de la misma zona y hacen ida y vuelta exacta
(`lib/agenda-hora.ts`). (4) Subir el tope de la recarga automática quedaba autorizado con el
consentimiento viejo: la casilla de esa edición empieza sin marcar y el servidor guarda un
`consentAt` nuevo al subir (compara con el tope GUARDADO, no con uno que mande el navegador).
(5) `/registro` precarga negocio, correo y rubro del borrador de `/crear`
(`GET /public/crear/:token`, 404 si venció, sin datos del sitio ni del prompt). (6) La falla de red
se muestra «Sin conexión. Revisa tu internet e intenta de nuevo.» desde un solo lugar
(`lib/api.ts`), en vez de «Failed to fetch». (7) `<html suppressHydrationWarning>`. (8) El éxito
de «Cambiarme» en Inicio se ve 3 s antes de ocultarse. La ola e7 (20 personas, 2.000 conversaciones)
destapó además que abrir un hilo bajo carga tardaba ~1 s (p95 926 ms con 13 ms en vacío): cada
lectura abría una transacción interactiva y el pool entero quedaba «idle in transaction» con
Postgres a un tercio. `GET /conversations/:id/messages` va ahora en una transacción por lotes
(`leerComoTenant`, mismo `set_config` de RLS): p95 172 ms, y una conversación de otra org sigue
dando 404. Las olas que miden latencia corren dentro de la red del stack
(`tools/sim/prelanzamiento-en-red.sh`): desde Windows, el proxy de puertos de Docker suma cientos de ms.

**Etapa 6 — un canal inactivo o en error no responde ni cobra.** Después de desautorizar la app en
Meta (canal `inactive`) o de apagar el canal, el turno usaba `defaultAgentId` sin mirar el estado y
el asistente seguía contestando y cobrando. Ahora `runAgentTurn` corta antes de cargar el agente si
el canal no está `active` (ni modelo ni débito) y deja un evento `channel.inactive_no_reply` por
conversación y hora; las dos ingestas (WhatsApp e IG/Messenger) guardan el mensaje igual y dejan la
conversación en `PENDING` (`canal-atiende.ts`). `connectPage` guarda el `metaUserId` en el `config`
de los canales IG/Messenger y `deauthorize` también los apaga y desconecta la conexión de Meta CRM
(sin migración: `deauthorize` busca por el `config` del canal; la columna en `meta_crm_connections`
va con la migración de la etapa 5). Ola e6: 1.000 mensajes guardados, 0 turnos, 0 débitos, 0 envíos,
1.000 conversaciones pendientes, y al reactivar el canal el asistente vuelve a responder.

**Etapa 3 — desconectar Instagram o Messenger desconecta de verdad.** `DELETE /channels/:id` borraba
la fila y nada más: el activo de Meta seguía habilitado, la página seguía suscrita, el siguiente DM
volvía a entrar y el worker recreaba el canal sin agente y —en Instagram— con el id de la cuenta IG
como `pageId`, así que cada respuesta fallaba. Ahora, en la misma transacción, se apagan los activos
(`enabled = false`, sin borrar) y, fuera de ella y sin bloquear, se quita la suscripción de la página
en Meta (si falla queda un evento `warning`). Instagram y Messenger cuelgan de la misma página, así
que el plan (`desconectar-red.ts`, puro) mira qué canal queda: desconectar uno no apaga el otro en
silencio. El worker solo enruta por activos habilitados; si tiene que crear un canal, Instagram nace
con la PÁGINA (`meta.pageId`, que `connectPage` ahora guarda) o en `error` si no la conoce, y el envío
de Instagram nunca pide el token a la cuenta IG. `/canales` avisa «Instagram desconectado. Si vuelven a
llegar mensajes, reconéctalo desde aquí.». Para las olas e2–e5 el stack trae un Graph de juguete
(`tools/sim/mock-graph.mjs`) al que se llega con `META_GRAPH_BASE_URL`, que solo acepta hosts internos
(una variable mal puesta en producción no puede mandar tokens afuera).

**Etapa 2 — una página de Facebook o cuenta de Instagram, en una sola organización.** `meta_assets` era
único por organización y `connectPage` no miraba si otra ya tenía la página; el worker enrutaba sus
DMs a la que la base devolviera primero. Ahora `connectPage` mira con el cliente admin, ANTES de
suscribir y de cualquier upsert, si otra organización tiene la página o su Instagram habilitados:
409 «Esta página ya está conectada a otra cuenta…» y un evento en las dos organizaciones sin nombrar a
la otra. Migración `meta_assets_pagina_unica`: índice único parcial sobre (tipo, id externo) para
páginas e Instagram habilitados, que cierra la carrera de dos conexiones simultáneas (la perdedora
choca y recibe 409; dos de la misma organización se turnan con un cerrojo por página, que además
evita canales duplicados). El worker, si igual hubiera dos activos, no elige al azar: usa el más
reciente, levanta `activo_meta_duplicado` (crítica) y anota qué activo usó. Antes de migrar se corrió
`meta-assets-duplicados.mjs` en producción (solo lectura): 5 activos habilitados, 0 duplicados.

**Etapa 4 — el OAuth de Meta queda ligado al navegador que lo pidió.** El `state` firmado decía de qué
organización era, pero cualquiera que lo tuviera podía completar la autorización. Ahora `authorize`
genera un nonce de un solo uso (en Redis 10 min, con su hash dentro del `state`) que recibe SOLO el
panel que lo pidió; el callback público ya no canjea el código: verifica el `state` y manda al cliente
a `/oauth/meta` de SU panel, que termina con `POST /integrations/meta-crm/oauth/finish` usando su sesión
y el nonce. El servidor exige hash, clave viva, misma organización y mismo usuario, y borra la clave
(GETDEL) antes de canjear. Se apartó del documento en un punto: no usa cookie, porque el panel y la
API son sitios distintos y una cookie de terceros la bloquean Safari (todos los iPhone), Firefox e
incógnito. La vuelta va SIEMPRE al panel de la marca (un `state` inválido cae en Conversia, no en
TuBot); `/canales` explica `denied`, `invalid` y «Meta no nos entregó ninguna página»; el botón de
conectar se deshabilita mientras se va a Meta; y un 502 con HTML se lee «El servidor no respondió».
El panel de TuBot completa el mismo flujo con su propia `/oauth/meta`. La ola e4 destapó dos cosas:
el cliente de Redis copiado de otro almacén (`lazyConnect` + cola apagada) rechazaba lo que llegaba
mientras conectaba —la primera conexión tras cada reinicio habría terminado «inválida»—, y
`authorize` consultaba la marca en el pool admin (3 conexiones) en cada pedido; ahora Redis conecta al
crearse, un nonce que no se guardó responde «reintenta», y la marca se cachea.

**Etapa 5 — token de Instagram/Messenger: vencimiento, salud y alerta.** El callback guardaba el token
sin vencimiento y, si el canje a larga duración fallaba, caía en silencio al token corto de 1-2 h
dejando la conexión «CONNECTED»; al vencer, cada respuesta del bot fallaba sin avisar. Ahora el canje
largo es obligatorio (si falla, la conexión falla con el error de Meta anotado, nunca se guarda el
corto) y se guardan `expiresAt`, `lastCheckedAt` y `metaUserId` (migración
`meta_crm_vencimiento_token`, aditiva). Un job nuevo del worker (`meta-crm-token-health`, cada 15 min,
10 en paralelo, como el de WhatsApp) marca `ERROR` la conexión ante un 190/102, deja sus canales
IG/Messenger en `error` (desde la etapa 6 nadie responde ni cobra por ellos), levanta una excepción
y avisa al dueño UNA vez; avisa también una vez cuando faltan menos de 7 días para el vencimiento.
El envío ante un 190 olvida el token de página, reintenta una vez y, si sigue, marca la conexión
caída; la caché del token de página va por página + token del tenant, así reconectar vale al
instante. La lista de canales y la tarjeta muestran la conexión caída con «Reconectar», y
`deauthorize` también encuentra la conexión por `metaUserId`.

**Etapa 8 — cierre: campaña de carga completa, recorrido como cliente nuevo y vigilancia.**
`prelanzamiento.mjs` suma la ola e8 (ocho olas, una por etapa, todas en verde: 64 chequeos): revisa
CADA error que la API le devolvió al panel en la corrida (514, todos en español y sin texto crudo) y
prueba en verde, en aviso y en rojo el canario de la vigilancia de 48 h, que quedó como script
(`vigilancia-prelanzamiento.mjs`, solo lee e imprime solo conteos porque corre en logs públicos):
`modelo_sin_peso_de_credito` y `activo_meta_duplicado` son ROJO; `meta_crm_token_invalido`, conexiones
en `ERROR` y canales en `error`, AVISO. Corre todos los días como paso del canario de créditos (13:30
UTC, aunque la auditoría falle) y una prueba lo ata a los tipos que levanta el worker, para que un
renombre no lo deje sordo. Primera lectura en producción, 48 h después de E4/E5: todo en 0, y 0
rechazos del OAuth de Meta en los logs. El barrido destapó tres errores crudos en el camino del
cliente: el adjunto de la bandeja pegaba el error de Meta en inglés («Meta rechazó el archivo:
"(#100)…"») con frases que no decían qué hacer; conectar WhatsApp mostraba el `error.message` de Meta
si fallaba el canje del código; y registrar Face ID/huella, el texto de la librería. Ahora cada uno
dice qué pasó y qué hacer, y el detalle va al log. Las herramientas del stack se habían desfasado del
producto en silencio y se pusieron al día: el stack limpio cobra por conversación (y
`ensayo-golive.mjs` termina en rollback), así que la e1 daba rojo y las olas que exigen «0 débitos de
créditos» habrían dado verdes vacíos —`prelanzamiento.mjs` ahora aborta si el stack no cobra por
Créditos IA—; `sim250`, `carga-creditos`, `assistant-eval` y `token-health-sim` registraban sin el
celular obligatorio de M3.3; `sim250` esperaba vender el sobre retirado en #695 y activaba la recarga
sin la casilla de la etapa 7; `carga-creditos` compraba el pack de 420 que retiró el catálogo v3 y, al
revivir el worker con `compose start`, arrancaba `db-init` y resembraba la base a mitad de la prueba;
y la conciliación de W8 contaba como pérdida lo que seguía en la cola. Resultados: `sim250` W1–W7 con
0 hallazgos; W8 (94.324 mensajes a 25/50/150/20 por segundo) sin perder ni duplicar uno, 0 trabajos
fallidos, 0 cobros dobles y panel con p95 de 574 ms; ensayo del go-live 50/50; carga del contador
93/93. La jornada J de Playwright recorre `/crear` → `/registro` precargado → conectar Instagram →
primer DM en la bandeja → desconectar → reconectar → otro DM, en teléfono y escritorio claro y oscuro,
sin inglés, error crudo ni error de consola; su primera versión pasaba en falso la reconexión (la base
mostró que Instagram no volvía, porque la prueba no esperaba la vuelta de Meta) y ahora la espera
completa. Capacidad para el lanzamiento: un solo proceso de API con 200 pedidos autenticados
simultáneos da p95 de 400–900 ms en cualquier ruta, y el worker procesa ~20 mensajes/s por réplica
(a 50/s sostenidos queda cola, sin perder nada); escalar es réplicas, no código
(`docs/CARGA_MASIVA_RESULTADOS.md` §6). El orden de la campaña quedó en `tools/sim/README.md`.

## 2026-08-26 — Diseño etapa 2 (carácter y espacio) — EN CURSO

Segunda etapa de diseño: la plataforma ya estaba ordenada (etapa 1); ahora se le
da carácter, jerarquía, profundidad y se recupera el espacio desperdiciado. Regla
igual que antes: no se rompe nada funcional (piel, tipografía, color, layout). Ver
`docs/DESIGN.md` (sección «Etapa 2») y la página viva `/styleguide`.

Desplegado (PRs, todos con tsc + build + probe verdes):
- **#268 B2 — el sistema:** tokens, tipografía Inter (texto) + Sora (títulos) por
  `next/font`, roles `t-*`, paleta categórica (cat-1..8) para gráficos/etapas,
  semánticos, superficies/elevación, radios; página interna `/styleguide`.
- **#271 Avatares de agentes IA:** biblioteca de 18 (ícono de rol + color
  categórico), selector y tarjetas; id en `config.emoji`, sin migración.
- **#273 B1 — navegación:** un solo ítem «Clientes» con sub-ítems Lista/Embudo
  (sync con `?vista` y el conmutador); `/crm` → `?vista=embudo`.
- **#274 B3a:** ancho de contenido de Configuración (max-w-4xl).
- **#276 B3b:** Plan y facturación (ancho + tarjetas alineadas) + barras de
  consumo por estado (emerald/ámbar/rojo, sin azul de marca).
- **#277 B5.7:** Reportes con paleta categórica (datos sin azul de marca).
- **#279 B5.5:** Detalle del agente — layout a 2 columnas con navegación por
  secciones + avatar en el header.
- **#280 B5.2:** Clientes — formato único de teléfono.
- **#281 B5.8:** Canales — salud de WhatsApp sin inglés ni clave cruda.
- **#282 B6:** logo del login legible en oscuro.
- **#283 B6:** sidebar — marca (wordmark compacto) y organización sin competir.
- **#284 B5.1:** Bandeja — el recuadro cerrado del compositor deja de ser punteado.

Pendiente: B4 (filas con muchos controles → menú «…»; estados vacíos como
componente; skeletons con forma), B5.1 Bandeja (respirar lista/burbujas), B7
movimiento, B8 accesibilidad (contraste AA, foco), y el cierre (humo + capturas
antes/después + reporte final). Intactos: compuertas, billetera, fusible,
aislamiento por organización, montaje asistido.

## 2026-08-25 — Armonización de la UI (B0–B10, completa)

Programa de orden visual de toda la plataforma. Regla innegociable: **no se rompe
nada de lo que hoy funciona** — solo presentación, cero lógica de negocio, un PR
por bloque con CI verde. Zonas prohibidas respetadas (`apps/api/src/platform`,
`apps/web/src/app/admin`). Ver `docs/DESIGN.md` (sección «Programa de armonización»)
y `docs/GLOSARIO.md`.

- **B0 (#246)**: red de seguridad — baseline de capturas claro/oscuro
  (`docs/ui-baseline/`) + registro verde de referencia.
- **B1 (#247–#249)**: duplicación estructural — Contactos/CRM unificados (tabla +
  tablero), plan/facturación, canales/integraciones, ficha única.
- **B2 (#250…)**: nombres únicos — `docs/GLOSARIO.md` como fuente de verdad,
  vocabulario por rubro consistente en menú y breadcrumbs.
- **B3 (#254)**: sin tripas en pantalla — auditoría humanizada, salud de WhatsApp
  traducida, slugs a tooltip, roles/`{contactName}` humanizados.
- **B4 (#255)**: sistema único de componentes (Select/Checkbox/Switch/DateInput/
  Pagination), color primario único (cyan→brand), logos reales.
- **B5 (#256)**: acciones-en-fila unificadas (`IconButton`: Editar/Duplicar/Eliminar);
  overlays/Escape ya centralizados.
- **B6 (#257)**: pasada de modo oscuro (la app ya era token-based; ajustes puntuales).
- **B7 (#258)**: reportes reconstruidos (ejes/tooltip/14 días con ceros, embudo
  completo, escalamientos como KPI).
- **B8 (#259)**: textos (inglés fuera, plurales reales con `plural()`, país «CL CL»,
  404 propia en español).
- **B9 (#260)**: incoherencias de datos (Rubro único) + inventario
  `docs/COPY_PENDIENTE_OCT2026.md`.
- **B10 (#261)**: marca (rol del selector de organización humanizado; coherencia
  landing/panel verificada).

Cierre verificado sobre main integrado: typecheck de todos los paquetes OK, suite
completa **491 tests verdes** (web 82 · worker 218 · api 64 · workflows 69 · agents
36 · scheduling 12 · notifications 10), build de producción OK, probe de robustez
verde. Intactos confirmados: seis compuertas de envío, billetera prepago, fusible
global de alcance, aislamiento por organización (RLS), montaje asistido.

## 2026-08-21 — Confiabilidad del bot (endurecimiento pre-campañas)

Programa de robustez del bot de TuBot antes de lanzar campañas. Causa raíz, no
parches. Ver [`docs/RELIABILITY.md`](./RELIABILITY.md).

- **Autopsia (Bloque 1)**: causas raíz de silencio/a-medias/pérdida-de-contexto con
  `file:line`.
- **Nunca silencio (Bloque 2, PR #215)**: `ResilientAIProvider` (timeout+retry+backoff+
  fallback), modo degradado (cliente siempre recibe respuesta + `ai.escalation`), cola
  de entrada con reintentos. Fix Opus prefill (#213/#214).
- **Límites de alcance (Bloque 4, PR #215)**: `CORE_SCOPE_PREAMBLE` inmutable en todos
  los agentes/plantillas (anti-McDonald's/jailbreak), no desactivable por el tenant.
- **Memoria/estado (Bloque 3, PR #215/#217)**: reinyección de datos guardados; paso del
  montaje persistido (`journeyStep`, migración). Pendiente: resumen automático.
- **Detección (Bloque 5, PR #216)**: canario sintético 15 min + alerta
  `conversation.unanswered` 3 min + check de canario en `/health/status`.
- **Carga (Bloque 6, PR #216)**: envío con reintento, mock ruidoso; pool `DB_CONNECTION_LIMIT=15`.
- Pendiente: resumen automático, métricas de calidad Super Admin, prueba de carga,
  recorridos E2E (Bloque 7), canario 24 h. Veredicto: **aún no listo para lanzar**.

## 2026-08-12 — Flujos: Bloque 4 (observabilidad de ejecuciones)

Responder "¿por qué no se ejecutó mi flujo?" con datos. **Sin migración** (usa
`workflow_runs` + `workflow_run_steps` que ya existían).

- **API**: `GET :id/runs` con filtros (errores/estado, fechas, contacto) +
  contacto, disparador, duración y camino; `GET :id/runs/:runId` (detalle con
  definición para dibujar el recorrido, pasos con input/output/error/duración,
  variables); `GET :id/metrics` (ejecuciones del período, tasa de finalización,
  paso de mayor caída, duración media, conversiones CAPI); `POST
  :id/runs/:runId/retry` (reintento desde el paso que falló, efectos reales).
- **Worker**: `retryRun` re-ejecuta desde `currentNodeId`; nueva cola de
  reintento (`QUEUE_NAMES.workflow`, antes libre) + worker.
- **Web**: página `/workflows/[id]/runs` — tarjetas de métricas, filtros,
  historial, y **detalle con el recorrido dibujado sobre un canvas de solo
  lectura** (nodos visitados/fallido resaltados, camino iluminado) + pasos +
  variables + botón de reintento con confirmación de efectos reales. Enlace
  "Ejecuciones" en la cabecera del editor.

## 2026-08-12 — Flujos: Bloque 1 (inventario + arnés de prueba funcional real)

Primer bloque del endurecimiento de Flujos para salir al mercado. Objetivo:
saber **con evidencia** que todo funciona, no solo que compila.

- **Inventario completo** de disparadores (13, con 2 «Próximamente») y pasos (24
  ofrecidos + `pause_ai`/`resume_ai` que ejecuta el motor pero no se ofrecen +
  12 nombres reservados sin ejecutor) en `docs/FLOWS.md`.
- **Arnés funcional** que ejecuta el motor de verdad en sandbox:
  `packages/workflows/src/harness.test.ts` (19 casos) — cada paso con datos
  válidos/vacíos/inválidos, `wait_reply` (nodo nuevo) en ambas ramas, casos
  borde (nodo inexistente, paso que falla, tope de nodos, condición sin arista,
  variable/contacto sin datos) y **6 flujos e2e realistas**. Suite workflows:
  **38 verdes** (19 previos + 19).
- **Petición HTTP** con cobertura de **200/4xx/5xx/timeout/redirección/SSRF** y
  render de variables: +5 casos en `apps/worker/src/http-node.test.ts` (10 total).
  Suite worker: **82 verdes**.
- **Matriz** disparador/paso × escenario × resultado con evidencia y brechas
  honestas en `docs/FLOWS_TEST_MATRIX.md`. Hallazgos corregidos y brechas
  marcadas para los bloques 2–7 (probador paso a paso, observabilidad, política
  de errores por paso, estética del canvas, galería de plantillas).
- El motor demostró ser **robusto**: el único bug encontrado fue en un test
  propio (feriado/día de semana), no en el motor. Sin migraciones.

## 2026-08-09 — Sistema de notificaciones (3 capas) + PWA instalable (rama `feature/pwa-push`)

Notificaciones rediseñadas de raíz, pensando en que el push nativo (Capacitor)
entre después como un adaptador más, sin migrar datos. Ver [`docs/MOBILE.md`](./MOBILE.md).

- **Capa 1 — Catálogo** (`@conversia/notifications`): registro único de 13 eventos
  (asignación, sin responder, IA→humano, mención, citas, integración, import/export,
  facturación, tope de tokens). Agregar un evento = una entrada. 9 tests.
- **Capa 2 — Canales** tras interfaz común: `in_app` (tabla `notifications`, con
  agrupación), `email` (reusa `sendTenantEmail`), `web_push` (VAPID, limpia
  caducados), `native_push` (**stub** con TODO para Capacitor), y **escalera de
  WhatsApp** (no canal paralelo: push→si no se atiende en X min→HSM del tenant,
  se cancela al abrir/tomar la conversación, opt-in, throttle, costo estimado en UI).
- **Capa 3 — Dispositivos**: tabla `push_devices` **genérica** (web/ios/android),
  y `notification_deliveries` (registro para soporte). *Migraciones aplicadas a prod.*
- **Despachador** (worker): resuelve audiencia→usuarios, preferencias (matriz
  evento×canal + bloqueos + horario silencioso), dedup por conversación en vista,
  registra entregas; un canal caído no frena a los demás. Cola BullMQ.
- **Preferencias**: página con matriz evento×canal, horario silencioso y opt-in
  WhatsApp con costo/proyección. Campana unificada + botón de activar push.
- **PWA**: manifest, íconos, `apple-web-app`, safe areas; service worker (armazón
  en caché, **datos siempre frescos**, offline.html, aviso de actualización sin
  romper el compositor); banner de instalación + guía iOS. Bandeja ya responsive
  por niveles; editor de flujos con estado honesto en móvil.
- **Pendiente (polish, no bloquea)**: cargar claves VAPID en prod, Lighthouse ≥90
  con íconos de tamaños dedicados + screenshots, prueba en dispositivo real, y el
  registro de entregas visible en el panel del tenant (backend listo).

## 2026-08-04 (3) — AGENDA-2: respuestas del recordatorio (Confirmar/Reagendar)

`apps/worker/src/appointment-responses.ts`: cuando el paciente toca "Confirmar"/"Reagendar" en el recordatorio (el inbound ya lo entrega como texto), se interpreta y se actúa REAL sobre la **próxima cita** del contacto (PENDING/CONFIRMED más cercana):
- **Confirmar** → marca la cita `CONFIRMED`, **write-back a la agenda externa** (best-effort, `SchedulingProvider.confirmAppointment` — Cláriva lo implementa), dispara el trigger `appointment_confirmed` (idempotente) y acusa recibo al paciente.
- **Reagendar** → deriva a recepción (handoff humano, pausa IA) + acuse.

Enganchado en `processInbound` antes del turno del agente (si lo maneja, no improvisa). Detección pura y estricta (`detectAppointmentResponse`, 4 tests; no captura frases largas). Write-back reutiliza `getSchedulingProviderFor` (exportado). Sin migración. Worker 55 tests.

## 2026-08-04 (2) — Workflows: D1 + M1 + U1 + tests (huecos restantes del catálogo)

Cierre de los huecos restantes tras la auditoría (el catálogo ya estaba ~90% construido). PRs separados, sin migración:

- **D1 — disparo manual masivo en Contactos**: nueva acción "Ejecutar flujo" en la barra de selección múltiple → elige flujo publicado → confirmación → `POST /workflows/:id/run-bulk` (endpoint ya existía). Cada contacto = una ejecución independiente.
- **M1 — evento de prueba CAPI**: el botón y el endpoint `capi-test` ya existían y el card es conectable; el arreglo real fue enviar el test en **modo directo** (`eventName "Lead"`) para verificar dataset+token+test_event_code sin depender de reglas configuradas.
- **U1 — autocompletado de variables `{{...}}`**: componente `VarField` en el canvas; al escribir `{{` ofrece las variables del flujo (contact/organization/clinic/appointment) con ↑/↓/Enter/clic. Aplicado a Enviar mensaje, Comentario, Objetivo IA, correo interno y cuerpo de Petición HTTP.
- **Tests**: los pedidos ya existían (anti-bucle del salto, business_hours dentro/fuera/feriado con tz, SSRF localhost/metadata/esquemas/allowlist). Añadido el sub-caso **redirecciones** (`callHttp` usa `redirect:"error"`; test que lo fija). Worker 51 tests.

**Hallazgo de prod (diagnóstico read-only vía Railway):** el flujo publicado "Confirmación de cita" (Digital Dent) usa `send_text` → **no entrega fuera de la ventana de 24 h y deja las variables vacías** (el run arranca sin variables; solo `send_template` las rellena). Además **0 plantillas HSM** sincronizadas. El flujo corregido (send_template → `recordatorio_cita`) y la especificación de la plantilla (UTILITY, 5 vars, botones) quedan en `docs/workflows/recordatorio-cita.md` para que el dueño cree la plantilla en Meta y publique el flujo. **Pendiente propietario:** crear `recordatorio_cita` en Meta + publicar el flujo corregido. **Gap menor:** `appointment.service` no se rellena para citas de Cláriva (serviceId en `meta`, no espejado) — decidir (a) sacar servicio o (b) cablear `serviceName`.

## 2026-08-04 (1) — Workflows AGENDA: recordatorios de cita robustos (rama `feature/workflow-catalog`)

Auditoría previa: el catálogo de triggers/pasos ya estaba ~90% construido y **real** (motor + ejecutores + canvas con buscador/categorías + validación al publicar + SSRF). El trabajo se centra en cerrar huecos reales. Este bloque = **AGENDA**.

**A1 (bug de producción):** las citas creadas por la clínica en Cláriva (la mayoría) **no programaban recordatorio** — `scheduleAppointmentReminders` solo se llamaba cuando el agente agendaba (tool-services), no desde el webhook. Ahora el webhook de Cláriva programa el recordatorio al **crear** y **reprogramar**, y lo **cancela** al cancelar la cita.

**A2 (ciclo de vida + idempotencia):**
- Identidad del recordatorio = **id externo de la cita** (mismo id en el camino del agente y del webhook → un reenvío de Cláriva no duplica ni resucita un job ya enviado; un job `DONE`/`PROCESSING` nunca vuelve a `PENDING`).
- Reprogramar re-apunta el job PENDIENTE a la fecha nueva; cancelar la cita cancela el recordatorio pendiente (**sin huérfanos** avisando de citas inexistentes).
- Triggers `appointment_rescheduled`/`appointment_cancelled` promovidos de "Próximamente" a **vivos** (el webhook ya los emite); añadido **"Cita confirmada"**. `missed_call` y TikTok siguen "Próximamente".

**A2 — política de bordes de tiempo (configurable con `hoursBefore` y `avoidOffHours`, default true):**
- Cita en el pasado → no se recuerda (y se cancela un job huérfano si lo hubiera).
- Ventana más corta que `hoursBefore` (recordatorio 24 h y la cita en 3 h) → se envía **cuanto antes**, nunca después de la cita.
- Recordatorio que caería de madrugada / fuera de horario → se **corre al inicio del siguiente tramo hábil** (horario de atención de la org; sin configurar, tramo por defecto **08:00–21:00** para no escribir de madrugada). Si el único hueco hábil cae **después** de la cita, se envía a la hora calculada (recordatorio inminente > silencio).

**A1/A2 — plantilla fuera de la ventana de 24 h:** una cita agendada hace días no tiene conversación abierta; `sendTemplate` ahora **abre/reutiliza una conversación** para el contacto antes de enviar la plantilla HSM, así el recordatorio llega aunque la ventana esté cerrada.

**A3 — tests:** módulo puro `apps/worker/src/appointment-reminders.ts` con `appointment-reminders.test.ts` (13 casos: hora correcta, ventana corta, cita pasada, cancelación, madrugada→horario, borde "inminente", tramo por defecto, e idempotencia DONE/duplicado/reprogramación). Suites verdes: workflows 15 · api 39 · worker 50. Sin migración (usa `scheduled_jobs`, `appointments`, `organization.settings`).

## 2026-08-03 (6) — Robustez ante datos incompletos + dark de la escala de marca (rama `fix/dark-null-safety`)

El recorrido Playwright con fixtures **deliberadamente incompletas** (tenant vacío y registros con opcionales en `null`) reveló que varias pantallas se quedaban en blanco con datos que un usuario real puede tener — no era artefacto del harness. Corregido:

- **Robustez de datos** (9 pantallas): optional chaining / valores por defecto donde el dato puede faltar legítimamente — Bandeja (contadores del clasificador), Contactos (contacto sin etiquetas/canales), Reportes (funnel/citas/series vacías), Plan y facturación (plan "a medida" sin precio → `money(null)`), Usuarios (permisos/equipos sin definir → `expandPerms`), Config. general (`name` null → `.trim()`), Horarios (sin configurar), Flujos (estado desconocido), Integraciones (catálogo sin `capabilities`).
- **Error boundary** `src/app/(app)/error.tsx`: un fallo de render muestra un estado amable con «Reintentar / Recargar» (sidebar intacto) en vez de la pantalla de error de Next. Layout blindado (`me.user.name` null).
- **Lógica pura extraída y testeada**: `src/lib/safe.ts` (`money`, `expandPerms`, `withStringDefaults`) con `safe.test.ts` (11 tests con nulls) → 23 tests en web. Smoke de integración versionado en `apps/web/e2e/robustness/` (fixtures VACÍO+NULLS; corre contra `next start`).
- **Dark de la escala de marca**: barrido aditivo extendido a `brand/accent/teal` (67 clases, 18 archivos) — corrige chips/links/estados activos que quedaban claros en oscuro (p. ej. ítem activo del clasificador de Contactos).

Verificación: probe de robustez ✔ (13 pantallas, 0 crashes en VACÍO y NULLS); recorrido dark de las 5 pantallas antes pendientes (Bandeja, Contactos, Configuración, Usuarios, Integraciones) capturado en ambos modos, sin bloques blancos. typecheck 22/22, build limpio, 23 tests web (131 en total). Nota fijada en docs: el harness usa `next start` (la CSP prohíbe `unsafe-eval`; `next dev` no hidrata).

## 2026-08-03 (5) — Modo oscuro pulido en TODO el panel + merge/deploy (PR #20)

**DESPLEGADO EN PROD 2026-08-03** (PR #20 mergeado a main y auto-deploy de Railway verificado en `www.tubot.cl`). Solo UI, sin migraciones ni backup. 39 archivos `.tsx`/`.css`; **ningún `.ts` de lógica**; typecheck 22/22, build limpio, **131 tests verdes**.

Cierre del pendiente de dark en páginas interiores con tres mecanismos **aditivos** (cero efecto en claro y en lógica): (1) barrido que añade la variante `dark:*` a 220 fondos/textos/bordes semánticos claros en 36 archivos; (2) base global de controles de formulario (`input/select/textarea` → `bg-panel`/`text-ink` salvo utilidad explícita), que elimina cajas blancas en oscuro en todos los formularios; (3) `navy-900` de contenido → `text-ink` (Agentes, Flujos, barra superior, landing, demo; el sidebar conserva su navy fijo a propósito). Overrides `.dark` para el canvas de Flujos (ReactFlow Controls/minimapa). Detalle en docs/DESIGN.md.

**Verificación Playwright (claro/oscuro)**: públicas contra prod (landing, login, demo) sin bloques blancos; panel contra build de producción local con sesión + API mockeada — Reportes, Plan y facturación, editor de Agentes, lista y canvas de Flujos, Horarios y lista de Agentes coherentes en oscuro. Método: `next start` (la CSP de prod prohíbe `unsafe-eval`, por lo que `next dev` no hidrata). Las pantallas restantes del harness (Bandeja, Contactos, Integraciones, Configuración, Usuarios) no se capturaron porque las fixtures sintéticas no completan todos los campos y disparan la error page de Next (no es un fallo de dark; comparten los mismos primitivos ya validados). Aceptación final real = alternar dark en la sesión viva.

**Pendiente reportado**: bloques de código de `/integrations/developers` como terminal oscuro intencional; sidebar colapsable a solo-íconos; envío optimista omitido (SSE ya instantáneo).

## 2026-08-03 (4) — Rediseño visual de la Bandeja + modo oscuro (rama `feature/inbox-redesign`)

Trabajo **exclusivamente visual**: ninguna funcionalidad de la Bandeja se agrega, quita ni cambia; todo lo que funcionaba sigue idéntico. Sin migraciones. No se tocó `apps/api/src/platform` ni `apps/web/src/app/admin`. Toda la UI en español. **CERO regresiones**: los tests de lógica (workflows/agents/scheduling/worker) siguen verdes y no hay tests de DOM que el remarcado pueda romper.

Sistema de diseño con tokens sobre CSS vars (Tailwind v4 `@theme inline`) que se voltean bajo `.dark`. **Modo claro 100% idéntico** al previo (los valores de token en claro son exactamente los slate anteriores); el **modo oscuro** se enciende con esos mismos tokens. Toggle en el pie del sidebar, persistido por usuario (`tubot-theme`), respeta `prefers-color-scheme` y sin parpadeo (script inline en el layout raíz). Un color de marca (azul, escala 50→900), neutros fríos, semánticos acotados, ámbar **reservado solo a «atención requerida»**. Superficies en capas (app/panel/raised) con borde 1px sutil y sombras e1/e2/e3, tipografía 11–20 con numerales tabulares, radios 6/10/16, foco visible. Página de muestra en `/design` + `docs/DESIGN.md`.

Commits por zona (CP1–CP8): CP1 tokens+dark+/design, CP2 sidebar+lista, CP3 cabecera (jerarquía: una acción primaria, Cerrar secundaria, resto agrupado), CP4 hilo (separadores Hoy/Ayer, eventos de sistema como líneas finas, comentarios/resumen IA como *note cards* con borde izquierdo — no bloque ámbar, resumen colapsable, botón flotante de scroll), CP5 panel de contacto + indicaciones IA como tarjeta de marca con chispa, CP6 compositor (barra de herramientas IA cohesionada + pestañas Responder/Comentario interno con fondo cálido en nota + estado elegante de ventana cerrada), CP7 micro-interacciones + atajos de teclado (`/`, `?`, `j/k`) + responsive, CP8 coherencia global (barrido determinista neutros→tokens en 44 archivos: shell, badges semánticos con variantes dark, y páginas de Contactos/Configuración/Flujos/Reportes/Billing/Integraciones).

Contraste **AA verificado** en ambos modos (texto primario/secundario ≥ 4.5; `ink-subtle` de metadatos 11px en AA-large ≥ 3.0). typecheck 22/22 y build de web limpios; tests verdes.

**Pendiente reportado** (no bloquea): envío optimista se omitió a propósito (el SSE ya se siente instantáneo); sidebar colapsable a solo-íconos no incluido; los bloques de código de `/integrations/developers` se dejan como terminal oscuro intencional; algunas páginas interiores tienen dark aproximado donde el barrido no alcanza colores semánticos puntuales.

## 2026-08-03 (3) — Pulido de /settings: 8 ajustes de usabilidad (rama `feature/settings-polish`)

**DESPLEGADO EN PROD 2026-08-03** (PR #19, migración settings_polish aplicada). Backup real DOBLE previo: snapshot manual de Railway (2026-08-03 15:06, 191 MB) + pg_dump 18.4 completo (81 tablas + datos → Downloads/pgdump-prod-pre-settings_polish-20260803-151115.sql). Runbook fijado en docs/DEPLOYMENT.md (pg_dump portable en C:/Users/Javier/pgtools). Smoke post-deploy ✔: 3 columnas nuevas con defaults correctos (agent_ids=[], type=instructions) y conteos idénticos al backup; smoke funcional a nivel de datos de los 3 puntos — logo round-trip byte-idéntico en files.content, aislamiento de plantilla por agente (A ve [A,todos] / B ve [todos]) y catálogo de 4 planes con Enterprise; los 5 endpoints nuevos del API rutean (401) y las páginas de /settings sirven 200.

Migración `20260803160000_settings_polish` (files.content para logo/avatar + prompt_templates.type/agent_ids) — **pendiente aplicar a prod**. Un commit por ajuste:

1. **Logo/avatar por subida** (opción B aprobada): validación server-side por MAGIC BYTES + dimensiones (parser propio, 4 tests — rechaza extensiones mentirosas y gigantes), resize a ≤512px en el navegador, files.content solo se lee en los endpoints que sirven la imagen; compat con logo por URL antiguo. Avatar personal en Mi perfil.
2. **Plan y facturación rediseñado**: plan actual con límites, uso con barras semáforo, TODOS los planes (Enterprise «A medida»), facturas, «Pagar ahora» → checkout existente (Flow CLP/Lemon Squeezy USD/Mock con banner de prueba) + método/proveedor de pago visibles. Decisión de pasarela confirmada como YA tomada (2026-07-31).
3. **Usuarios/Equipos separados**: /settings/teams página real (CRUD, miembros con buscador, conteo de conversaciones con deep-link /inbox?team=); invitación con **mensaje copiable para WhatsApp** (brecha anotada: falta invitación por token con expiración).
4. **Respuestas rápidas completa**: mini ejemplo visual, búsqueda/filtro, editor con picker de variables + preview, semilla de 5 ejemplos «edítame», ámbito Solo yo protegido server-side (test).
5. **Plantillas de prompt por agente**: tipo (5) + agent_ids ([]=todos); el menú del editor de agentes muestra la biblioteca del tenant filtrada para ese agente agrupada por tipo (test de aislamiento).
6. **Import con plantilla CSV**: descarga con columnas base+personalizadas y 2 ejemplos, BOM UTF-8, tabla de columnas aceptadas, import ampliado (etapa + campos personalizados + tags con |), round-trip probado con , y ;.
7. **Mi perfil** (personal): nombre, contraseña con actual obligatoria y requisitos en vivo, avatar; brecha: sin «cerrar sesión en todos los dispositivos» (JWT stateless). Fix de fuente única: moneda/idioma a organization.currency/locale.
8. **Preferencias de notificaciones** (por usuario, org.settings.notifPrefs): 5 toggles respetados por campana, escalamientos, resumen diario (opt-in), correo al asignarte conversación y export listo (tests de aislamiento entre usuarios).

22/22 typecheck · **131 tests**.

## 2026-08-03 (2) — Centro de Configuración del tenant (rama `feature/settings-hub`)

**DESPLEGADO EN PROD 2026-08-03** (PR #18, migración + setup.sql aplicados). Procedimiento: backup JSON de tablas afectadas + verificación estática (prisma migrate diff idéntico a la migración) → migración → RLS. Smoke test post-deploy ✔: columnas/tablas/políticas presentes, conteos idénticos al snapshot (33 etapas · 7 leads · 8 conversaciones · 9 contactos), /settings y /settings/lifecycle e /inbox y /users en 200 (redirección viva), y ciclo de expiración de exports probado en prod (registro vencido purgado por el tick del worker en <2 min; registro de prueba eliminado).

/settings estilo Workspace Settings de Respond.io: sidebar propio de dos niveles (6 grupos) con búsqueda por sinónimos y visibilidad por rol (server-side en cada endpoint). Migración `20260803120000_settings_hub` — **pendiente aplicar a prod (+ setup.sql por export_jobs y prompt_templates)**. Mapa completo en docs/SETTINGS.md.

- **Reubicación (una sola fuente de verdad)**: etapas del ciclo de vida → /settings/lifecycle (el engranaje de la Bandeja enlaza); snippets → /settings/snippets (el compositor enlaza); usuarios+equipos → /settings/users (con matriz de roles solo lectura; /users redirige); transcripción → /settings/ia (Canales enlaza); import CSV → /settings/import (modal compartido con Contactos).
- **Etapas PRO**: drag & drop, activar/desactivar sin borrar, separación activas vs perdidas/congeladas, categoría WON = conversión (badge «Conversión → CAPI»), borrar exige migrar los leads a otra etapa (auditado). Catálogo de workflows y Lead Ads consumen solo etapas activas.
- **Nuevo**: Información general (nombre/logo/rubro/zona horaria/moneda/idioma/contacto en settings.general); Horario de atención org con feriados de Chile 2026 precargables — DEFAULT del nodo «Fecha y hora» (deps.getBusinessHoursDefault; el nodo puede sobreescribir con horario propio); Campos de contacto (CRUD + orden + columnas); Etiquetas (CRUD + fusión + borrado con conteo); Conversaciones (auto-cierre por inactividad, bot retoma tras intervención a los N min, objetivo de 1.ª respuesta con ⏱ en la Bandeja) aplicadas por tick del worker cada 10 min; Ajustes de IA (modelo/tope/rondas SOLO lectura por decisión de julio + transcripción + idioma del asistente + biblioteca prompt_templates); Plan y uso (lectura de /billing/me); Exports en background (BullMQ → CSV en export_jobs, expira a 7 días con purga automática, descarga auditada y con permiso de Datos); Registro de auditoría (filtros + cursor, solo Owner/Admin).
- Tests nuevos: slugifyStageCode (codes estables al renombrar) y CSV de exports (escapado Excel). 22/22 typecheck · 112 tests.

## 2026-08-03 — Etapas del ciclo de vida editables (rama `feature/lifecycle-stages`)

Migración `20260803100000_lead_status_emoji` (columna emoji en lead_statuses) — **pendiente aplicar a prod**.

- **CRUD por tenant** (`/lifecycle-stages`, permiso leads:write): renombrar, cambiar emoji/color/categoría, reordenar (flechas), crear y eliminar (bloqueado si la etapa tiene leads). El `code` es estable → los workflows, reglas CAPI y bandejas guardadas siguen funcionando al renombrar.
- **UI**: engranaje en el grupo «Ciclo de vida» del clasificador → modal de gestión (estilo Respond.io) con sugerencias de emojis; emoji visible en sidebar, selector de la cabecera, badge de la lista, panel de contacto y selects del editor de workflows.
- **Estándar para organizaciones nuevas**: 🆕 Nuevo lead · 🔥 Lead caliente · 📅 **Reserva (code `schedule`)** · 🤩 Cliente (WON) · 🧊 Lead frío · 🚫 No contactar. La regla CAPI por defecto ahora apunta a `lead.status_changed:schedule` y Lead Ads cae a la primera etapa OPEN si el código configurado no existe (robusto ante renombres).
- Tenants existentes conservan sus etapas; ahora pueden editarlas desde la Bandeja.

## 2026-08-01 — Bandeja Pro nivel Respond.io (rama `feature/inbox-pro`)

Reescritura de la Bandeja en 4 zonas + backend nuevo. Migración `20260801120000_inbox_pro` (inbox_views, snippets, conversation_ai_notes + índices por agente/equipo) — **pendiente aplicar a prod**. Nada de la bandeja anterior se rompió (plantillas/ventana 24 h, audio+transcripción, tomar control, ejecutar flujo, checklist verificados).

- **Clasificador (zona 1)**: grupos colapsables con conteos en vivo — fijas (Todas/Mías/Sin asignar/No respondidas=unread>0), por agente IA, por etapa del ciclo de vida (lead más reciente vía lateral join, sin N+1), bandejas de equipo, **bandejas personalizadas guardadas** (modal +: estado/canal/asignado/IA/etapa/tags/origen-anuncio; patrón contact_segments) y Contactos bloqueados. `GET /inbox/counters` agregado único.
- **Lista (zona 2)**: búsqueda, orden (nuevas/antiguas/sin responder primero), toggle solo-no-respondidas, avatar con badge IA/humano, etapa con color, no leídos, asignado, paginación por cursor ("Cargar más", take 40).
- **Cabecera (zona 3)**: **selector de etapa editable** → evento SYSTEM en el hilo + trigger `lead_status_changed` + **oferta de envío CAPI** si la etapa es categoría WON y la integración está activa (`POST /conversations/:id/stage|capi`); asignar a usuario **y equipo**; agente IA; ejecutar flujo; tomar control/devolver (con eventos inline); **cerrar con nota** (comentario interno); **semáforo de ventana 24 h** (verde >6 h, amarillo <6 h, rojo cerrada); número/canal con estado.
- **Hilo**: banner "Conversación iniciada desde anuncio" (headline, imagen, ctwa_clid, Ver anuncio) y tarjeta de formulario Meta Lead Ads (datos capturados en el contacto); eventos del sistema centrados (etapas, asignaciones, control, flujos); **comentarios internos** como burbujas amarillas solo-equipo (visibility INTERNAL, jamás encolados al canal); ticks de estado y errores de envío visibles.
- **Indicaciones al bot por conversación** (diferencial): sección en el panel derecho con historial (quién/cuándo/activa) — `conversation_ai_notes`; el orquestador inyecta las activas al system prompt en CADA turno de esa conversación con prioridad alta pero **explícitamente bajo las reglas de seguridad**; tests de aislamiento (bloque por conversación, sin fuga entre conversaciones; tenant por RLS).
- **Compositor (zona abajo)**: pestañas Responder/Comentario interno; **snippets con "/"** (CRUD en modal, `{{contact.*}}` resueltas); **variables con "$"**; emojis; **adjuntos imagen/documento** (≤5 MB, subidos como media de Meta — sin S3; `OutboundMessage.mediaId` + provider extendido); **asistente IA** (sugerir respuesta con base de conocimiento publicada, mejorar en 3 tonos, traducir — `POST /inbox/assist` con el modelo del tenant y costo en usage_events) y **Resumir** → comentario interno.
- **Tiempo real (zona transversal)**: pub/sub Redis con **canal por tenant** (`rt:{orgId}`); publican worker (entrante, respuesta del agente, estados de envío) y API (asignación/etapa/cierre/envíos); SSE `GET /conversations/stream/updates` consumido por **fetch streaming** (Authorization normal, sin token en query); indicador "en vivo"/"sondeo", reconexión con backoff y **fallback automático a sondeo de 5 s**. Suscripción nace del JWT → imposible escuchar otro tenant.
- Panel derecho **colapsable** (drawer en pantallas chicas) con ficha del contacto, etapa, tags, origen y link a Contactos.

Typecheck 22/22 · 107 tests en verde. **Pendiente al desplegar: migración inbox_pro en prod.**

## 2026-07-31 (2) — TODAS las tarjetas del hub habilitadas (rama `feature/integrations-enable`)

Las 11 tarjetas "Próximamente" pasaron a "Disponible" con conexión real, "Probar conexión" y cableado a Workflows/Agentes/Bandeja. Migración `20260731170000_integration_connections` (unique (org, provider) + enum CUSTOM) — **pendiente aplicar a prod**. Un commit por tarjeta (9 commits):

- **Correo electrónico**: remitente de plataforma (Resend) o SMTP propio (nodemailer, credencial cifrada); escalamientos con retardo (verifica que el handoff siga PENDING), resumen diario por zona horaria (tick 15 min idempotente), alertas de integraciones; paso de workflow `send_internal_email` (interno al equipo, nunca masivo) con validación al publicar; cola `tenant-emails` con reintentos.
- **API personalizada**: presets (baseUrl + auth bearer/header cifrada + allowlist de host) CRUD + prueba; el paso «Petición HTTP» acepta `presetId` (URL relativa, headers del preset); detección de uso en flujos antes de borrar.
- **Google Analytics (GA4)**: Measurement Protocol (measurement_id + api_secret cifrado); prueba con `debug/mp/collect` antes del envío real; paso `send_ga4_event` (params con variables, client_id anónimo estable por contacto) + espejo opcional de eventos CAPI; cola `integration-sync`.
- **Meta Events Manager**: panel de métricas reales de CAPI (30 días: por día, por evento, tasa de éxito, últimos rechazos) + link directo al dataset.
- **Agenda personalizada**: `CustomSchedulingProvider` (contrato estándar = endpoints Cláriva) firmado HMAC (`sha256=HMAC(secret, ts.método.path.body)`, tests); conexión con secreto cifrado, prueba real (profesionales + slots), bloqueo si hay otra agenda activa; sección de contrato en /integrations/developers.
- **Zapier / Make**: asistente guiado sin app nativa — crea webhook saliente + API key (secretos mostrados una vez), plantillas de casos comunes, estado de entregas; desconectar pausa el webhook y revoca la key.
- **Google Calendar + Sheets (OAuth por tenant)**: framework OAuth de plataforma (state HMAC 10 min, callback público `/public/oauth/google/callback`, tokens cifrados AES-256-GCM, refresh auto con margen 60 s, `reauthorize` + correo si se revoca, revocación al desconectar). Calendar v1: espejo Conversia→Google de cada cita (cola sync, `googleEventId` en `appointment.meta` anti-duplicados, recrea si lo borran a mano); enganchado en recordAppointment + webhook Cláriva. Sheets: paso `google_sheets_append` real (planilla/hoja/columnas con variables, backoff en 429, validación al publicar). Drawer con selector de calendarios reales y estado «Configuración de plataforma pendiente» si faltan `GOOGLE_OAUTH_CLIENT_ID/SECRET` → guía `docs/GUIA_OAUTH_GOOGLE.md`.
- **Dentalink**: `DentalinkSchedulingProvider` contra la API real de Healthatom (`Authorization: Token`, sobre `{data}`): sucursales/dentistas/citas/pacientes + estados vía `/citas/estados`. Disponibilidad v1 = ventana laboral configurable − citas reales (`computeDentalinkSlots`, puro, 9 tests con fixtures — estados en español con negaciones, solapamientos, domingos). Bloqueo de doble agenda; prueba lista sucursales y dentistas.
- **HubSpot**: OAuth por tenant (`HUBSPOT_CLIENT_ID/SECRET`, guía `docs/GUIA_OAUTH_HUBSPOT.md`); sync **unidireccional** de contactos (inbound WhatsApp, Lead Ads, Cláriva, workflows, tools) vía cola con 5 reintentos; **sin duplicados** (búsqueda por teléfono/email, id en `contact.meta.hubspotContactId`, 409 reutiliza Existing ID); mapeo de campos configurable + backfill escalonado (200 ms, tope 5000); prueba muestra el portal conectado; 4 tests.

Seguridad transversal: secretos solo cifrados (nunca completos al navegador), state OAuth firmado con vencimiento (4 tests), permisos `integrations:write`, RLS intacto (organizationId solo del JWT). Typecheck 16/16 y 60+ tests en verde.

## 2026-07-31 — Centro de Integraciones del tenant (rama `feature/integrations`)

Cableado de punta a punta de las integraciones POR TENANT (el hub UI base ya existía). 5 checkpoints:

- **CP2 · WhatsApp por tenant completo**: el worker envía con el **token por-WABA cifrado** de cada canal (fallback al global) en los 3 caminos (agente IA, panel, workflows) — FIX de paso: `sendText` de workflows enviaba con id sintético `wf:<org>` que solo funcionaba en mock. Token vencido (401/code 190) → `ChannelAuthError`: mensaje FAILED, canal en estado **error** SIN reintentos, banner **Reautorizar** en Canales; "Probar conexión" detecta el token de canal vencido (aunque el fallback global funcione) y recupera el estado al pasar. Panel **"Salud de WhatsApp"** con los últimos eventos (auth/calidad/cuenta/plantillas — meta-health). La transcripción descarga el media con el token de la WABA receptora. Tests del proveedor (5).
- **CP3 · Plantillas HSM end-to-end**: la tabla `whatsapp_templates` del schema original ahora se usa (SIN migración; `body` = {components, variableFields, rejectedReason, syncedAt}). **Sync**: implícita al ver el panel de plantillas, `POST /channels/:id/templates/sync` bajo demanda y **cada 6 h** en el worker (todas las orgs con WABA). Nodo **"Enviar plantilla WhatsApp"** REAL en el motor (config: templateId; variables resueltas con datos reales del contacto/cita/negocio vía `variableFields` + `resolveTemplateParams`); selector de plantilla en el editor (catálogo incluye aprobadas) y **validación al publicar** (plantilla aprobada requerida; CAPI requiere dataset activo). **Bandeja**: chip de **ventana de 24 h** (abierta con tiempo restante / cerrada), composer deshabilitado fuera de ventana y modal **"Enviar plantilla"** (`POST /conversations/:id/send-template` → cola outbound; el worker resuelve parámetros y envía tipo template).
- **CP4 · CAPI**: verificado — una sola fuente de config (metaEventMapping + token de la conexión), log por evento en la tarjeta. Sin cambios.
- **CP5 · Webhooks entrantes + API pública** (migración `20260731130000_inbound_webhooks_api_keys`): receptor público **`POST /hooks/t/{token}`** (token único → org, HMAC opcional `X-Conversia-Signature`, payload ≤64 KB, registro en actividad) → dispara el trigger **`webhook_received`** con el payload aplanado como variables (`{{webhook.campo}}`). **API keys** por tenant (secreto mostrado UNA vez, sha256 en reposo, scopes contacts:read/write, lastUsedAt, revocación) + **API pública v1** (`GET/POST /public/v1/contacts`, auth Bearer cnvk_, dedupe por E.164, rellena solo campos vacíos). Página **/integrations/developers** (gestión + docs rápidas) enlazada desde el hub.
- **CP6 · Transversales**: switch de **transcripción por tenant** (org.settings.transcription, default ON; UI en Canales; el inbound lo respeta), banner **"Conectar WhatsApp"** en Agentes, banner de **reautorización** + **checklist de puesta en marcha** (WhatsApp → agente → flujo) en la Bandeja, **campana de incidencias** en el header (integration_events error/warning), y el **número/canal visible** en cada conversación.

Typecheck 16/16 y tests 11/11 en verde en cada checkpoint. **Pendiente al desplegar: aplicar la migración de CP5 a prod.**

## 2026-07-29 (5) — Pendientes de backlog: import en 2.º plano, webhooks Cláriva, ai_objective multi-turno

Rama `feature/contact-import-job`. Además se verificó que el trigger `tag_added` ya estaba completo (panel bulk, tool IA, nodo de flujo, Lead Ads; el import CSV no dispara a propósito) → ROADMAP corregido.

- **Import CSV → job BullMQ**: cola nueva `contact-imports`; la API valida (tope 10 000 filas, body 2 MB) y encola; el worker procesa por lotes de 200 con `updateProgress` + audit log; `GET /contacts/import/:jobId` (solo el tenant dueño) y UI con polling + barra de progreso.
- **Receptor de webhooks Cláriva**: `POST /webhooks/clariva/:connectionId` (público, firma `X-Clariva-Signature` HMAC con `config.webhookSecret` por conexión). El worker actualiza la proyección `appointments` por `(provider, external_id)`, crea contacto por teléfono si falta (fill de huecos en `patient.updated`), registra `integration_events` y dispara `appointment_created/confirmed/cancelled/rescheduled` y `no_show`. Tests del mapeo (7).
- **ai_objective multi-turno**: config `maxTurns` (default 1 = v1) + `timeoutHours`. `pending` deja el run en espera (timer sin cancelOn); el estado vive en `conversation.meta.aiObjective`; cada respuesta del contacto corre el turno del agente CON el objetivo, re-evalúa y reanuda por rama (`resumeWithBranch` nuevo en el motor); turnos agotados o timeout → «unmet» y limpieza. Test del motor pending/resume.

## 2026-07-29 (4) — Catálogo de Workflows ampliado + reconciliación CTWA (PR #1)

Ampliación del constructor de workflows (triggers + pasos) estilo Respond.io, adaptado al rubro. Sin migraciones (todo en JSON/modelos existentes). Menú "Añadir paso" **categorizado (8 categorías) + buscador**, con soporte "Próximamente" (deshabilitado) y "Premium" (gating por plan). Trabajado por categorías con commit por cada una.

**Triggers nuevos** (motor + catálogo + formularios de condiciones):
- `click_to_chat` (Anuncios Click-to-WhatsApp): el inbound parsea el `referral`, guarda `ctwa_clid/ad_id/headline` en el contacto y dispara (condición por ad).
- `lead_status_changed` (Etapa del ciclo de vida, origen→destino) — dispatch desde el nodo y la tool del agente.
- `appointment_created` + `appointment_upcoming` (Recordatorio X h antes): recordatorios programados por-workflow (scheduled_job → scheduler → startWorkflowById).
- `manual` masivo: `POST /workflows/:id/run-bulk` sobre varios contactos.
- **Próximamente** (estructura lista): cita cancelada/reprogramada, llamada perdida, anuncios TikTok.

**Pasos nuevos** (nodo + ejecutor en el motor + formulario + test):
- Conversación: `open_conversation`, `add_note`.
- Control de flujo: `goto` (Saltar a otro paso, edge punteado, anti-bucle máx 25 saltos + aviso de bucles al publicar), `business_hours` (Fecha y hora → ramas dentro/fuera, zona horaria via Intl + feriados).
- Marketing: `send_capi` (evento CAPI directo con `ctwa_clid`, reintentos BullMQ, reutiliza dataset/token del Centro Meta). `send_tiktok_event` → Próximamente.
- IA: `ai_objective` (agente con objetivo inyectado → ramas cumplido/no; evaluación v1 por clasificador económico).
- Integraciones: `call_api` (Petición HTTP con **guard SSRF** — bloquea localhost/IPs privadas/metadata, allowlist, redirect:error, timeout —, mapeo JSON→variables, **gating por plan**). `google_sheets_append` → Próximamente (OAuth por diseñar).
- Agenda: `send_template` (plantilla HSM) → Próximamente.

**Calidad:** tests del motor (13) + guard SSRF (4, vitest nuevo en el worker); typecheck de todo en verde. El modo Prueba (sandbox) describe los nodos nuevos.

**Reconciliación al mergear con contactos (PR #2 ya en main):** el `ctwa_clid`/atribución CTWA se guarda **una sola vez** en columnas estructuradas del contacto (lo hace el inbound vía `buildContactCreate/Update`). El bloque `click_to_chat` ya no reescribe `attributes` — solo dispara el flujo; y `send_capi` (`sendCapiEvent`) lee `contact.ctwaClid` en vez de `attributes.ctwa_clid`.

## 2026-07-29 (3) — Módulo de Contactos (estilo Respond.io)

Rama `feature/contacts` (PR aparte). Objetivo: capturar el **máximo** de datos de Meta/WhatsApp y gestionar la base de contactos con aislamiento total por tenant. 6 checkpoints, un commit cada uno; todo `withTenant` + zod + `audit_logs`, UI en español, nada hardcodeado por cliente.

- **Aislamiento verificado**: RLS por `organization_id` en cada tabla; `resolveTenant()` enruta por número receptor; el mismo teléfono a dos tenants = dos contactos aislados. Uniques org-scoped.
- **Esquema** (migración `20260729140000_contacts_capture`, aún **sin aplicar a prod**): +7 columnas en `contacts` (`profile_name`, `country`, `created_via`, `acquisition_source`, `ad_id`, `ctwa_clid`, `meta`) + índice `(org, created_at)` + tabla `contact_segments`. Custom fields ya existían.
- **Captura (worker)**: perfil de WhatsApp guardado **aparte** del nombre real (nunca lo pisa); teléfono E.164; país/zona horaria inferidos por prefijo; referral CTWA estructurado (`ad_id`/`ctwa_clid`/`acquisition_source`) + payload crudo en `meta`. Tests vitest (6).
- **Lista** (`/contacts`): sidebar con conteos en vivo (todos, bloqueados, ciclo de vida, agentes IA, segmentos); tabla con perfil WhatsApp, canal, etapa, etiquetas, país, estado de conversación, asignado; búsqueda con debounce, filtros combinables, selector de columnas, orden y paginación server-side (25/50/100). Alta manual con dedupe por teléfono.
- **Ficha** (drawer): pestañas Datos / Origen / Conversaciones / Actividad. Edición inline + campos personalizados por tipo, bloque de atribución (readonly), bloquear/eliminar, notas internas (`attributes.notes`, sin tabla nueva), timeline de `audit_logs`.
- **Acciones masivas**: etiquetar, cambiar etapa (upsert de lead), asignar (agente/usuario), bloquear/desbloquear, borrado lógico. **Segmentos**: guardar filtros actuales, presets sugeridos genéricos, borrar; segmento dinámico `createdWithinDays`.
- **Import/Export/Fusión**: export CSV respetando filtros (hasta 10 000); import CSV con mapeo de columnas + dedupe por teléfono (crea/actualiza), por lotes; detector de duplicados por teléfono + fusión (reasigna conversaciones/leads/citas/identidades/etiquetas/campos, rellena huecos, baja lógica). Parser CSV con tests (5).
- **Pendiente**: aplicar la migración a prod (Railway) antes de desplegar; unique DB `(org, phone)` queda como migración futura (propuesta, no aplicada) tras deduplicar; import muy grande → job BullMQ en 2º plano (hoy es síncrono por lotes).

## 2026-07-29 (2) — Módulo de Workflows (canvas) + modelo de IA por-tenant

**Workflows estilo Respond.io** sobre el motor JSON existente (sin migración; el motor queda intacto → los flujos publicados siguen corriendo igual):

- **Lista** (`/workflows`): estados Borrador/Publicado/Detenido, búsqueda, "Ver más", autor/fecha de creación y publicación, menú (renombrar, duplicar, detener/reanudar, eliminar). API: list enriquecido + `PATCH` rename + `duplicate` + audit_logs.
- **Editor de canvas** (`/workflows/[id]`, `@xyflow/react`): lienzo con grilla, zoom/ajustar, **undo/redo**; nodo **Disparador** + nodos en tarjetas con panel de config; botón **+** por nodo; **ramas** etiquetadas en la condición; **validación al publicar** (disparador conectado, sin huérfanos, campos). Lee/escribe el mismo `WorkflowDefinition` (con posiciones); serialización extraída a `lib/workflow-serialize.ts` con **test de round-trip**.
- **Nodos del motor ampliados** (aditivo): quitar etiqueta, actualizar datos de contacto, asignar a usuario/equipo, cambiar de agente IA (toma el control), disparar otro flujo (con guard anti auto-disparo). Deps en el worker.
- **Disparadores**: `message_received` con condiciones (palabra clave, primer mensaje) y `conversation_closed`; puente API→worker (el `eventsWorker` mapea `conversation.closed`→`conversation_closed` y arranca los flujos). **Atajo manual desde la bandeja**: "Ejecutar flujo" sobre una conversación (`POST /conversations/:id/run-workflow` → `startWorkflowById`). **`tag_added`**: se dispara al etiquetar (acción masiva de Contactos, nodo "Agregar etiqueta", tool de IA, Lead Ads) con condición opcional por nombre; solo asignaciones NUEVAS emiten el evento (corta bucles entre flujos que se etiquetan mutuamente); evento público `tag.added` para webhooks.
- **Modo Prueba** (`POST /workflows/:id/test`): recorre la definición actual contra un contacto ficticio y describe, paso a paso, qué haría cada nodo. No persiste ni envía nada.
- **Plantillas** genéricas (4): bienvenida+captura, seguimiento sin respuesta (con ramas), respuesta a palabra clave, encuesta al cerrar. Galería en el modal de creación.
- **Auditoría de brechas** documentada: el motor ejecuta un subconjunto del enum `NODE_TYPES`; los nodos/disparadores fuera de ese subconjunto se listan como brecha (no se fingen).

**Modelo de IA por-tenant (exclusivo del Super Admin):** el modelo, el tope de tokens y las rondas de tools se sacan del editor de agente del tenant y se fijan por tenant desde el Super Admin (`org.settings.ai`), aplicando a toda la plataforma del cliente (todos sus agentes + el probador). El tenant ya no puede modificarlos. Lo consumen el worker (`agent-turn`) y el probador de agentes.

## 2026-07-29 — Editor de agentes estilo Respond.io + plataforma

**Editor de agentes reconstruido** (`agents/[id]`) en 6 fases, sin migraciones (todo en `agent_versions.config` JSON con zod `.passthrough()`):

1. **Auditoría**: se confirmó que `config` admite claves nuevas (actions, knowledgeSources, emoji) sin tocar el esquema.
2. **Layout 2 columnas**: izquierda = formulario (Configuración, Instrucciones con variables `{{}}`, contador de tokens, plantillas de texto, ayuda por sección); derecha sticky = probador.
3. **Acciones**: tarjetas con toggle + instrucción en lenguaje natural, mapeadas a tools reales. 5 tools nuevas (`closeConversation`, `assignConversation`, `updateContactFields`, `triggerWorkflow`, `addInternalNote`) + `assembleSystemPrompt` que inyecta la guía de cada acción habilitada al system prompt (misma verdad en worker y probador). Autocompletado `@equipo/@usuario/@agente` al derivar.
4. **Probador en vivo** (`POST /agents/:id/test`): sandbox con **lecturas reales** (servicios, precios, agenda, conocimiento) y **escrituras simuladas** (no persiste nada; muta el contacto en memoria y registra cada intento). Usa la config actual sin publicar, respeta kill switch/suspensión/vigencia/tope diario y contabiliza el consumo real. UI con pestañas Chat / Campos del contacto, chips de tools/acciones simuladas y uso (tokens/costo/latencia).
5. **Fuentes de conocimiento**: `config.knowledgeSources[]` filtra `searchKnowledge` por base; `GET /agents/meta/knowledge` lista las bases; toggles por base en el editor (undefined = todas para agentes previos).
6. **Plantillas + calidad**: galería de 5 plantillas genéricas (recepcionista, agendador, calificador, soporte, derivador) sin datos de ningún tenant; primeros tests del paquete `agents` (assembleSystemPrompt, specsFor, validación zod, renderTemplate anti-inyección).

**Resto de la sesión** (plataforma): gestión de usuarios operadores con permisos segmentados y roles personalizados; modelo de IA a `gpt-4o-mini` + transcripción de audio (Whisper) con audio reproducible en la bandeja; asignación del **agente de IA** a cargo de una conversación (toma el control según su config); gestor por tenant en Super Admin (vigencia, tope de tokens, indicador de uso, costo de máximos); flujo de **demo** (acceso mínimo, sin gastar tokens hasta habilitar) + CRM de prospectos + landings funcionales; optimización móvil de todas las páginas; gestión de la cuenta admin por tenant (reset de contraseña, envío por correo, editar email); **pagos**: Flow (CLP) + Lemon Squeezy (MoR) con credenciales cifradas en `platform_settings` configurables desde el Super Admin y proveedor por tenant — **Flow ya operativo**, Lemon en pendientes.

## 2026-07-26 — Iteración: identidad visual + Centro Meta + integraciones profundas

- **Fix de seguridad crítico**: los servicios conectaban como superusuario (bypasea RLS) → fuga real entre tenants detectada (agentes del demo visibles en Digital Dent). Ahora cliente dual: rol `conversia_app` (RLS activo) para datos de tenant + cliente admin SOLO para registro/login/ruteo/scheduler.
- **Sistema visual**: tokens (@theme: navy/eléctrico/cian, tipografía 15px), lucide-react, `components/ui.tsx` (PageHeader, MetricCard, StatusBadge con icono+texto, EmptyState, Skeleton, Modal, Drawer, ConfirmDialog, SecretField, Tabs, Toasts) y shell nuevo: sidebar navy agrupado y colapsable con tenant activo, topbar con breadcrumbs + salud del API.
- **Integraciones rediseñada**: métricas reales (activas, atención, eventos 24h, errores webhooks 7d, última sync), sección Conectadas con salud/estado/acciones, catálogo por 4 categorías con estados Disponible/Beta/Próximamente ("Avisarme" registra interés), buscador + filtros, drawer de actividad.
- **Centro Meta Business Suite** (`/integrations/meta`): mapa de activos, checklist, wizard 5 pasos (Embedded Signup marcado pendiente de aprobación de app; conexión manual real; simulación dev SIEMPRE etiquetada), pestañas Lead Ads (mapeo de campos + prueba por pipeline real) y Conversions API (reglas evento→evento, dataset, test) + actividad.
- **Nuevas tablas**: meta_business_connections, meta_assets, meta_field_mappings, meta_event_mappings, integration_events (logs sanitizados), oauth_states; columnas de webhooks (description/headers/timeout/max_retries).
- **Webhooks salientes REALES**: entregas firmadas HMAC-SHA256 con reintentos/backoff y SSRF-guard (worker), tabla de entregas, prueba, reintento manual, rotación de secreto, pausar/eliminar.
- **Eventos de plataforma** emitidos desde el pipeline (conversation.started/closed, message.received/sent, lead.created/status_changed, appointment.created, human_handoff.requested, workflow.completed/failed) → alimentan webhooks + CAPI + actividad.
- **Lead Ads ingesta real**: webhook leadgen → mapeo → contacto (dedupe) → lead + etiquetas → workflows lead_created; camino Graph implementado (pendiente de credenciales) y prueba simulada end-to-end.
- **CAPI**: envío real a graph (hash SHA-256 de teléfonos, event_id dedup, test_event_code); en modo simulación registra [SIMULADO] sin salir a Meta.

## 2026-07-25 (2) — Despliegue a Railway

- Preparación: Dockerfiles por servicio (monorepo pnpm), soporte `PORT`, `.dockerignore`, migración inicial de Prisma generada offline (`migrate diff --from-empty`).
- Proyecto Railway `conversia`: Postgres 18 (pgvector confirmado) + Redis + servicios api/worker/web con variables y referencias cruzadas (detalle en DEPLOYMENT.md).
- BD productiva: `migrate deploy` + `sql/setup.sql` (RLS/FKs/rol app con contraseña fuerte) + seed de 2 tenants ejecutados contra el proxy público.
- Dominios: api-production-cf8e / web-production-d50dd (.up.railway.app).
- Smoke test E2E en producción OK (webhook → tenant → agente mock → respuesta visible por API autenticada). Dos bugs encontrados y corregidos en el proceso:
  1. Express 5: `req.path` relativo en middleware montado → rutas públicas daban 401; fix con `originalUrl`.
  2. Respuesta duplicada cuando un workflow con nodo `run_agent` corre en `conversation_started` además del turno directo del inbound; fix: el turno directo se omite si un workflow ya ejecutó al agente (ventana 60s).
- Pendiente inmediato: providers en mock (activar Anthropic con API key), pre-deploy de migraciones automatizado.

## 2026-07-25 (3) — GitHub + fix del login del panel

- Repo privado `javierjham-design/conversia` creado y pusheado; servicios api/worker/web conectados a `main` → **autodeploy en cada push**. (Push desde PowerShell background se cuelga pidiendo credenciales → usar token de gh directo.)
- Saga del login ("Failed to fetch") — 3 causas encadenadas, todas corregidas:
  1. `WEB_URL` de la api resolvió vacía (referencia creada antes de que existiera el servicio web) → CORS sin allow-origin. Fix: valor literal.
  2. Railway NO pasa variables como build-args al Dockerfile → `NEXT_PUBLIC_API_URL` horneó `localhost:4000` en el bundle.
  3. Intento con `rewrites()` de Next falló porque los rewrites se **serializan en el build** (routes-manifest), no se leen en runtime.
  - **Fix definitivo**: route handler `apps/web/src/app/backend/[...path]/route.ts` — proxy same-origin `/backend/*` que lee `API_URL` del entorno en cada request (`force-dynamic`). Elimina CORS y cualquier dependencia de build-time env. Verificado: login vía dominio del panel devuelve token.
- Lección adicional: la api escucha en `0.0.0.0` (IPv4) → inaccesible por la red privada IPv6 de Railway; usar URL pública en el proxy hasta cambiar a `app.listen(port)` dual-stack (mejora anotada).
- Mejora pendiente: watch paths por servicio para no recompilar los 3 en cada push.

## 2026-07-25 — Sesión fundacional

**Creado el monorepo completo desde cero** (arquitectura + código funcional):

- Raíz: pnpm+turbo, tsconfig base, docker-compose (pgvector+redis), .env.example, CI, CLAUDE.md.
- `packages/database`: schema Prisma ~50 tablas multi-tenant, `sql/setup.sql` (RLS dinámico + FKs + rol app + índice HNSW), `withTenant`, seeds JSON de 2 tenants (Digital Dent completo + Clínica Demo) con seed genérico.
- `packages/types`: contratos SchedulingProvider / AIProvider / ChannelProvider / ToolDefinition / workflow schema (zod) / colas / permisos.
- `packages/config`: entorno validado con zod, fail-fast en producción.
- `packages/agents`: AnthropicProvider (opus-4-8 por defecto) + Mock, pricing por modelo, registro de 10 tools core validadas, orquestador con loop de tools, transferencias y escalamiento humano.
- `packages/workflows`: motor puro v0 (triggers, ramas, esperas persistentes, idempotencia) con 4 tests vitest.
- `packages/scheduling`: Mock (doble reserva, datos del tenant) + cliente Cláriva del contrato preliminar.
- `apps/api` (NestJS 11): auth JWT + AsyncLocalStorage, RLS via withTenant, organizaciones, bandeja (listar/chat/enviar/takeover/release/SSE), webhook WhatsApp con firma HMAC, colas BullMQ; 2 suites de test.
- `apps/worker`: inbound (resolución de tenant, idempotencia, cancelación de seguimientos, dispatch de workflows, turno de agente, envío), outbound, scheduler de timers, runtime de workflows completo.
- `apps/mock-clariva`: servidor Express del contrato (slots, citas, 409 doble reserva).
- `apps/web` (Next 15 + Tailwind 4): login + bandeja funcional (chat, IA/humano).
- `scripts/simulate-inbound.mjs`: simulador de mensajes formato Meta.
- `docs/`: ARCHITECTURE (diagramas mermaid + flujos), MULTITENANCY, DECISIONS (13 ADRs), DATA_MODEL, SECURITY, AGENTS, WORKFLOWS, WHATSAPP, SCHEDULING, CLARIVA (contrato), ROADMAP (fases+backlog), TESTING, DEPLOYMENT (+costos), API, INTEGRATIONS, BILLING, CHANGELOG.

**Validación**: pnpm install OK; prisma validate/generate y typecheck/test ejecutados al cierre de la sesión (ver resultado en el informe).

**Deuda/pendientes inmediatos**: ver "Próximos 10 tickets" en ROADMAP.md. No hay BD levantada aún en esta máquina (sin Docker): primer paso de la próxima sesión = levantar Postgres/Redis y correr migrate+setup+seed+simulador.


## Google Calendar en dos sentidos (5 etapas, 2026-11-02)

Sincronización bidireccional de la agenda nativa con Google Calendar, pensada para los
clientes de Conversia (barberías, estética, kinesiología, dental). **TuBot no cambia**: las
cuentas que hoy espejan a Google con `calendarId` + `calendarSync` siguen funcionando igual,
sin reconectar, y el sondeo de cambios está gateado a la marca `conversia`.

| Etapa | PR | Qué trae |
| --- | --- | --- |
| 0 — Base | #602 | Permisos por función (Calendar sin pedir planillas) + app de Google por marca + espejo también desde el panel + texto del evento con el vocabulario del rubro y `conversiaAppointmentId` |
| 1 — Por profesional | #603 | `config.calendars[proId]`, validación en el servidor, el worker escribe en el calendario de cada persona y mueve el evento al cambiar de profesional |
| 2 — Horas ocupadas | #604 | El bot y el panel no ofrecen horas ocupadas en Google; caché 90 s compartida; re-verificación sin caché antes de confirmar |
| 3 — Vuelta de Google | #605 | Sondeo cada 5 min con `syncToken` (ADR-13); mover se aplica, borrar marca para revisar; anti-bucle por `updated` |
| 4 — Activación | #606 | Botón de 3 estados en la Agenda + asistente de 1 paso + `sync-now` + bloques "Ocupado (Google)" + privacidad y guion del video |

**Pendiente del dueño:**

- Cargar (opcional) `GOOGLE_OAUTH_CONVERSIA_CLIENT_ID` / `GOOGLE_OAUTH_CONVERSIA_CLIENT_SECRET`
  en api y worker, para que el cliente vea "Conversia" en la pantalla de Google.
- Verificar la app ante Google: política de privacidad (ya publicada), dominio verificado y el
  video de `docs/GUION_VIDEO_GOOGLE.md`.
- ~~Decidir el arreglo de la zona horaria~~ ✅ **RESUELTO (9-nov-2026)**: la agenda se rige por
  la hora oficial de Chile. El offset ya no se escribe en ninguna parte —sale de
  `organizations.timezone` y se calcula POR DÍA (`packages/scheduling/src/zona.ts`)—, así que un
  rango que cruza el cambio de hora resuelve cada día por separado. Mismo arreglo en los
  límites del día de F9 Caja, que tenía un `-03:00` fijo. Guardianes:
  `packages/scheduling/src/zona-chile.test.ts`, `apps/api/test/agenda-hora-chile.spec.ts` y
  `apps/api/test/caja-hora-chile.spec.ts`.

## Canales: el dueño VE que su WhatsApp quedó conectado (tanda A, 2026-11-10)

El reclamo era "conecté y la página se ve igual". Antes de tocar nada se reprodujo en el
stack local, con cuatro organizaciones en el estado exacto en que las deja una conexión
real, midiendo la API y el navegador. Eran **tres** caminos distintos, no uno:

1. **El número faltaba, no estaba vacío.** En coexistencia el canal nace `active` con
   `config.pendingNumber` y SIN fila en `whatsapp_phone_numbers`, así que `GET /channels`
   devolvía `displayPhone: null` y el encabezado quedaba en "Conectado ·", sin nada después
   del punto.
2. **El pie contradecía al encabezado.** El paso del checklist exige
   `whatsappConnected && channelsWithAgent > 0`, así que un canal conectado sin asistente
   dejaba abajo "Paso pendiente: conecta tu número de WhatsApp".
3. **La página solo miraba `status === "active"`.** Cualquier otro estado dejaba el bloque
   de conexión arriba, idéntico a antes de conectar; el banner rojo solo cubría `error`.

- **#626 (A1)** — `GET /channels/:id/status`: número, nombre verificado, calidad, modo,
  quién atiende, si Meta nos avisa de los mensajes, última actividad y `checks` accionables.
  El armado es PURO (`channel-status.ts`) y el IO + la caché de 60 s viven en el servicio.
  `POST /channels/:id/test` —que usa el panel de TuBot en producción— pasó a leer el número
  por la misma función, con sus cinco respuestas fijadas en el test.
- **#628 (A2)** — la pantalla: tarjeta de reporte como primer elemento en cuanto existe
  CUALQUIER canal, "Activándose" con refresco solo cada 15 s, tercer texto del checklist
  ("Conectado, falta asignar el asistente") con el botón que lo asigna, y "Probar ahora"
  con enlace wa.me + QR que detecta el mensaje entrante y el tiempo de respuesta.
- **#629 (A3)** — Convi lee el mismo reporte (`estadoWhatsapp`), distingue "activándose" de
  "roto", no alarma con lo que Meta no contestó y entrega el botón que abre Canales ya
  probando.

Tres decisiones que vale la pena recordar:
- **Un tercer estado `unknown` en los chequeos.** Un hipo de Graph no puede pintar una cruz
  roja sobre una cuenta sana, y un `ok: true` mentiría. Se pinta en gris y no cuenta.
- **El GET del reporte no escribe.** Se lee en bucle durante la prueba; marcar el canal como
  caído desde ahí convertiría un error transitorio de Meta en un cambio de estado del canal.
- **La clave `whatsapp` del checklist no cambió** (la usan Convi y el copiloto): lo que
  cambia es lo que se le dice al dueño.

## Convi se acuerda: historial persistente (tanda B, 2026-11-10)

El copiloto perdía la conversación al cambiar de sección —la navegación del panel es `<a href>`,
o sea una carga completa— y el cliente no podía volver a leer lo que habían acordado. El
contexto del modelo, además, lo mandaba el navegador.

- **#630 (B1)** — `assistant_threads` + `assistant_messages` con RLS, borrado en cascada y un
  índice único PARCIAL que garantiza UN hilo abierto por usuario. Verificado contra el Postgres
  del stack, no contra un doble. Ver ADR-14.
- **#631 (B2)** — el servidor manda: elige el hilo, lee el historial de la base, guarda el turno
  (con las acciones y los METADATOS del adjunto) y resume lo viejo pasados los 40 mensajes. El
  `history` del cuerpo se acepta y se ignora. Endpoints de historial con paginación por cursor.
- **#632 (B3)** — el widget recupera el hilo al abrir, manda `threadId`, tiene "Nueva
  conversación" e "Historial", y el envío es optimista: el mensaje aparece al instante y, si
  falla, queda marcado "No se envió · Reintentar".

Dos cosas que vale la pena recordar:
- **Guardar es best-effort.** Si la base falla, el dueño YA tiene su respuesta en pantalla;
  perder el registro es mucho menos grave que convertir un turno bueno en un error.
- **Un mock con la FORMA equivocada tumba el panel entero.** Devolverle `{}` a una pantalla que
  espera un arreglo revienta el render, el error se lleva el AppShell y el síntoma es "Convi no
  aparece" — nada que ver con el widget.

## Instagram y Messenger para clientes de Conversia (tanda C, 2026-11-10)

El panel de Conversia conectaba SOLO WhatsApp: Instagram y Messenger decían «Próximamente» y
el botón abría el asistente. El flujo existía —es el que usa TuBot— pero vivía en
«Integraciones → Meta CRM», mezclado con Lead Ads, y su OAuth volvía siempre al panel de TuBot.

- **#633 (C1)** — API: `authorize?purpose=messaging&return=/canales`, `state` firmado con
  propósito y ruta (ver ADR-16), callback por marca, `connect` que no importa formularios y
  deja el canal ya atendido, `GET /channels/:id/status` para canales de página, y la bandera
  `META_MESSAGING_REVIEW_APPROVED` (ver ADR-15). El catálogo deja de decir «TuBot» fijo.
- **#634 (C2)** — la pantalla: conectar con un botón, elegir página si hay varias, la misma
  tarjeta de reporte adaptada, desconectar, y el aviso de revisión de Meta. La portada vuelve
  a prometer multicanal SOLO con la bandera en true, decidido en el servidor.
- **#635 (C3)** — runtime: un canal de redes ya no tumba un flujo (el nodo `send_text` llamaba
  a `resolveChannelAuth` y lanzaba), los adjuntos le llegan al agente en castellano y con qué
  hacer, y quedó comprobado que el cobro NO depende del canal y que el modo dueño sigue siendo
  exclusivo de WhatsApp.
- **#636 (C4)** — Convi conoce los tres canales (`estadoCanales`), el checklist suma el paso
  OPCIONAL «redes», y los textos de catálogo y correos salen por marca.

Tres cosas que vale la pena recordar:
- **El `return` de un OAuth es un redirect abierto esperando a ocurrir.** Va validado, firmado
  y vuelto a validar al abrir.
- **«Conectado» sin asistente asignado es la peor versión de conectado**: el canal recibe y
  nadie contesta. Por eso `connect` asigna el agente publicado.
- **La ventana de 24 h de Meta no es un error**: es como funciona. Un flujo que se cae por eso
  es un defecto nuestro, no de Meta.

## El chat se ve como un chat: audios, fotos y stickers (tanda D, 2026-11-12)

La bandeja de Conversia mostraba SOLO texto. Un audio aparecía como su transcripción, una foto
como «[imagen]» y un sticker como «[sticker]» — y ese `[sticker]` no era un problema de la
pantalla: el worker **lo guardaba como `type: TEXT`**, teniendo el enum `STICKER` disponible
desde siempre.

- **D1 (#643)** — el mapeo de tipos vivía en TRES ternarios (entrante, ecos de coexistencia e
  Instagram/Messenger) que conocían cuatro tipos y mandaban todo lo demás a TEXT. Pasa a un
  módulo puro con tests. Los cuerpos quedan en castellano y con ícono («🎤 Nota de voz»,
  «📍 Clínica Norte — Av. Alemania 01»), sin corchetes. Una **reacción deja de crear un
  mensaje**: marca el mensaje reaccionado. Antes entraba al historial del agente, que
  contestaba a un corazón.
- **D2 (#644)** — el par de llamadas a Meta estaba copiado en tres endpoints; se unifica y se
  agrega `/video`, que no existía. El audio pasa a llevar `content-length` de verdad y
  `x-media-duration`. `GET /messages` agrega un objeto `media` **derivado** (ADR-17).
- **D3 (#645)** — las burbujas, el visor de imágenes propio, los separadores de día, la
  agrupación y los ticks. La caché de blobs por módulo es lo que impide que el refetch del SSE
  vuelva a bajar todas las fotos con cada mensaje nuevo.
- **D4 (#646)** — almacenamiento S3 al primer uso (ADR-18) y retención (ADR-19).
- **D5 (#647)** — el panel de TuBot suma sticker, video, ubicación y contacto. Aditivo: lo que
  ya funcionaba no se toca.

Tres cosas que vale la pena recordar:
- **La CSP bloqueaba los `blob:` de medio.** `media-src` no estaba declarado, así que el
  navegador caía a `default-src 'self'`: el reproductor se veía, el botón respondía y **no
  sonaba nada**. Sin error visible, solo una línea en consola que nadie mira.
- **`test:e2e:pwa` corre una LISTA FILTRADA de specs.** Un spec nuevo no se ejecuta en CI hasta
  que se lo agrega a esa lista, y mientras tanto da verde sin haber corrido.
- **Envolver una burbuja en un `<div>` rompe `alignSelf`**: deja de ser hija directa del flex y
  los mensajes salientes se van a la izquierda. Va en `Fragment`.

## Convi deja de escalar y empieza a resolver (tanda E, 2026-11-12)

El disparador fue una captura del 11-nov. Cuenta con la prueba vencida:

> **Dueño:** el asistente no responde
> **Convi:** He informado tu caso al equipo para que te ayuden con la renovación.
> **Dueño:** ok
> **Convi:** Parece que no puedo probar el asistente porque la vigencia del servicio ha vencido.

Las dos respuestas están mal **por razones distintas**, y eso es lo que organizó la tanda.

- **E1 (#648)** — el historial. `mensajes` devolvía los 50 **más antiguos**, así que pasados
  ~25 turnos uno reabría y veía el principio de la conversación, nunca el final. El widget
  podía tomar el hilo de **otro usuario** (un dueño es admin y la lista traía toda la
  organización). Y lo que Convi consultaba no se guardaba: nueva columna `tool_digest`.
  Además, una carrera entre `cargarHilo` y el evento de apertura **perdía preguntas enteras**.
- **E2 (#649)** — «no puedo probar» **era un defecto**: `agent-test.ts` comparaba
  `validUntil` crudo sin `evaluarVigencia`. Y «informé al equipo» era falta de herramientas:
  `estadoDeCuenta` devolvía `actions: []` y no había forma de cobrar desde el chat. Seis
  herramientas de cobro que llaman al mismo `BillingController` del panel, y la acción
  `confirm` (ADR-20).
- **E3a (#650)** — `explicarCamino` prometía «Lo asigno y queda andando» desde que existe, y
  Convi no tenía con qué. Ahora asigna, prueba y pausa.
- **E3b (#651)** — «¿por qué no respondió el bot?» tiene **seis causas** que desde afuera se
  ven idénticas y se arreglan distinto. Regla pura, con el ORDEN como parte de la regla.
- **E4 (#652)** — lista cerrada de escalamiento (ADR-22) y aviso real por correo.
- **E5 (#653)** — arnés con los escenarios, incluidos los dos reales del documento.

Tres cosas que vale la pena recordar:
- **Un comodín en el prompt se come todas las reglas finas.** «Si no puedes, escala» estaba en
  tres lugares y bastaba para que el modelo escalara una cuenta vencida.
- **Una promesa en un texto es una deuda.** `explicarCamino` decía «lo asigno» desde hacía
  meses sin que existiera la herramienta.
- **Con Redis configurado pero caído**, la confirmación se guardaba en la nada: el dueño
  pulsaba «Confirmar» y no pasaba absolutamente nada, sin error visible.

### Catálogo v3 — planes prepagados (30-nov-2026)

Cinco etapas, un PR cada una, apiladas: **#670 (P1) → #671 (P2) → #672 (P3) → #673 (P4) → P5**.
Especificación del dueño en `docs/PROMPT_PLANES_PREPAGO.md` (no está en git). Razonamiento y
consecuencias en el ADR-24.

- **P1 — catálogo**: tres planes con su recarga, `plans.period_days`, `message_packages.plan_code`,
  la tabla `pending_purchases`, el catálogo CERRADO (el test rechaza un cuarto plan o un pack) y el
  tope de recarga automática atado al precio de la recarga.
- **P2 — períodos**: 30/60/90 en la suscripción y el motor; el cupo de créditos anclado al
  `periodEnd`; `subAmount` respeta el precio sellado; aviso de renovación a 10 días;
  `PUT /billing/subscription/next-plan`; `planes-v3-migrar.mjs` para los clientes actuales.
- **P3 — recarga por plan**: `elegirRecarga` pura y compartida por los cinco caminos de dinero;
  recarga automática activada al pagar con consentimiento guardado; medidor del período («día 30 de
  90»); la séptima causa del silencio de Convi (sin medio de pago en Meta).
- **P4 — compra sin cuenta**: `POST /public/checkout`, webhook `pre-`, registro con token, ciclo de
  recordatorios y vencimiento, la página `/precios` (antes un 404) y el botón de cancelar la
  renovación.
- **P5 — cierre**: cohortes en el Super Admin (`GET /platform/marketing/cohortes`), los guardianes
  de cierre y esta documentación.

**Pendiente del dueño**: correr `creditos-golive.mjs` y después `planes-v3-migrar.mjs` (en ensayo
primero); y la herramienta del bot vendedor (§6.3), que vive en `apps/mcp-tubot/` — archivos suyos
con prohibición de commitear.
## M1 — Medición del embudo (Pixel + API de conversiones)

Los eventos del embudo iban al conjunto de datos del CLIENTE recién registrado, `conversia-web` no
tenía Pixel y no se capturaba ninguna atribución: no había forma de saber qué anuncio trae clientes
ni cuánto cuesta uno por rubro. El detalle y las trampas, en el ADR-25.

- **Camino propio**: los `funnel:*` van al conjunto de datos de la plataforma y no leen ninguna
  credencial de tenant; la decisión está partida entre el emisor (que sella) y el transporte (que
  entrega), y el transporte NO vuelve a preguntar el sello.
- **Configuración sin desplegar**: `platform_settings.marketing:meta` con token cifrado, y pantalla
  **Marketing › Meta** en el super admin con botón «Enviar evento de prueba» que muestra la
  respuesta de Meta tal cual.
- **Hitos**: `lead` (el borrador de `/crear`), `registro`, `bot_activo`, `whatsapp_conectado`,
  `plan_activado` (Subscribe + Purchase), `recarga` (cada vez, con idempotencia por el pago) y
  `compra_sin_cuenta` (el gancho que P4 dejó abierto en el webhook de Flow).
- **Pixel solo en las rutas de marketing**, después del consentimiento, con el ID que da el API:
  `PageView`, `ViewContent` (con el rubro), `Lead`, `CompleteRegistration` e `InitiateCheckout`.
- **Deduplicación**: el navegador genera el `event_id` y lo manda al API, que usa el mismo en CAPI;
  en los pagos sale de la referencia del hecho.
- **Atribución**: cookie `cv_attr` (90 días) con primer y último toque, y tabla
  `signup_attributions` con RLS; la IP y el user agent salen del request.

**Pendiente del dueño** (necesita sus credenciales de Meta): cargar el Pixel, el conjunto de datos,
el token y el código de prueba en **Marketing › Meta**; poner `FUNNEL_CAPI_ENABLED=true` en `api` y
`worker`; y adjuntar la vista de Events Manager › Probar eventos con los eventos marcados
«Deduplicado» y la calidad de coincidencia (§9 del documento de marketing).
## Convi y el catálogo v3

Convi tenía el plan ESCRITO A MANO (`conversia_creditos_base`), un plan que el catálogo v3
elimina. Al publicarse los planes nuevos habría contestado «no pude generar el pago» a todo el que
pidiera pagar, y ninguna prueba se habría puesto roja. Lo mismo en `ofrecerRecarga`, que además
ofrecía **todas** las recargas de la marca: en v3 cada plan tiene la suya y el servidor rechaza la
de otro, así que dos de las tres eran ofertas imposibles — y la más barata es la del trimestral.

- **`verPlanes`** (nueva, de lectura): los tres planes con su precio, sus créditos, sus días y la
  recarga de cada uno, más cuál tiene el cliente. El prompt obliga a llamarla antes de hablar de
  precios: decirlos de memoria es prometer un precio que no existe.
- **`generarEnlaceDePago`** lee el catálogo del servidor. Con varios planes y sin que el cliente
  diga cuál, **pregunta** en vez de elegir: entre el mensual y el trimestral hay $40.000 y dos
  meses. Un código que no está en venta se rechaza nombrando los que sí.
- **La recarga es la del plan del cliente**, resuelta por el servidor. La de otro plan se rechaza
  diciendo cuál le toca.
- **La recarga automática ya no le pide el tope al modelo.** Declarado obligatorio, el modelo
  INVENTABA la cifra, y un tope inventado es un cobro autorizado a una tarjeta: ahora sale del
  plan (dos recargas de su precio real), igual que en la pantalla. Y el texto que se confirma es
  el del servidor, el mismo que se guarda: Convi tenía su propia redacción («tu pack de créditos
  habitual»), que no decía ni los créditos ni el monto.
- **`estadoDeCreditos` habla del período.** El cupo del plan vence cuando termina el período y no
  rueda al siguiente, así que «te alcanza para 40 días» significa cosas opuestas en un plan de 30
  y en uno de 90. Ahora viaja el período (día 34 de 90, si llega al fin) y el botón de recargar
  aparece cuando NO llega, no por un número fijo de días.
- **Guardián de fuente**: ningún archivo del asistente puede nombrar un código de plan ni un
  precio del catálogo. Cazó los dos sitios que quedaban.
## Convi E3 — facultades completas

Al ir a hacer E1 y E2 descubrí que ya estaban completas en main, igual que E4 y E5: el documento
describe el código de tres semanas atrás. Lo que faltaba de verdad era parte de E3.

- **`pedirAutorizacion`** — lo que convierte «no puedo, pídeselo al dueño» en «se lo pedí». Antes
  esa respuesta dejaba la tarea muerta: el operador no tenía forma de pedirlo y el dueño no se
  enteraba de que alguien lo necesitaba. El aviso sale por la MISMA cola del panel (evento nuevo
  `convi.authorization_request`), va dirigido a los dueños y administradores activos **menos quien
  lo pidió**, y si no hay nadie a quien pedirle, Convi lo dice en vez de prometer un aviso que no
  sale. El prompt declara «no puedo» a secas como respuesta prohibida.
- **Conversaciones**: `verConversacion` (resumen, con la ficha del cliente) y `enviarMensaje`, que
  confirma el texto exacto y lo envía por el mismo `POST /conversations/:id/messages` del panel —
  la cola de salientes y el autor correcto.
- **`esperarPruebaReal`**: entrega el número al que escribir y mide lo que de verdad vale, un
  mensaje saliente escrito por el asistente. `probarAsistente` corre en un sandbox y `probarCanal`
  solo le pregunta a Meta por el número: las dos pueden salir bien con un bot que en la vida real
  no contesta.
- **Asistente**: `editarAsistente` (nombre de una; reemplazar instrucciones con confirmación),
  `despublicarAsistente`, `restaurarVersionDelAsistente` (copia como borrador: el bot que está
  atendiendo sigue igual) y `verUltimasPruebas`.
- **Servicios y equipo**: `eliminarServicio`, `editarProfesional` (horario incluido) y
  `eliminarProfesional`, con baja lógica — borrar la fila dejaría las citas agendadas apuntando a
  algo inexistente.
- **Resto del panel**: `invitarUsuario`, `activarOPausarFlujo`, `verFlujos`, `buscarContacto`,
  `etiquetarContacto`, `verCaja`, `probarNotificacion`, `configurarNotificaciones`, y `/caja`
  agregada a la lista blanca de navegación.

**Las tres reglas que gobiernan todo esto**, cada una con su guardián probado por mutación:

1. **Ante ambigüedad se pregunta, no se elige.** Dar de baja «Corte» cuando existen «Corte de
   dama» y «Corte de caballero» deja al negocio sin un servicio que vendía, y nadie se entera
   hasta que un cliente lo pide.
2. **Lo destructivo pasa por confirmación, y se ejecuta con los argumentos del SERVIDOR.** Entre
   el «sí» y la acción no hay ninguna ronda de modelo que pueda cambiarlos.
3. **Nada se inventa**: ni un rol, ni una etiqueta, ni un horario que no se entendió. Se devuelve
   lo que sí existe.

Y un guardián que salió de probar las mutaciones: **toda confirmación que se pide tiene que estar
manejada en `ejecutarConfirmada`**. Renombrar la `tool` de una confirmación dejaba todas las
pruebas en verde, y en producción el dueño habría leído el texto, apretado «Confirmar» y recibido
«esa confirmación ya no corresponde a nada» — una acción prometida que no ocurre, sin un solo error
en ninguna parte.
## M3 — arreglos del embudo de registro

El diagnóstico del dueño nombraba cinco cosas del embudo; cuatro eran defectos y una, un hueco.

- **M3.1 — el regalo de bienvenida sale del catálogo.** El `|| 30` escrito a mano hacía que una
  cuenta de créditos viera «200 de 30»: la barra pasada de largo con el total equivocado, y nadie
  podía saber de dónde venía el 30. `regaloDeBienvenida` devuelve `null` cuando falta el dato y la
  pantalla no dibuja la barra — un total equivocado es peor que ninguno, porque el cliente lo cree.
  **Y hubo que migrar los datos**: producción tiene ese plan sin el campo, así que quitar el
  respaldo dejaba la barra en blanco. Lo cazó una prueba real contra el stack, con las 120 pruebas
  unitarias en verde.
- **M3.2 — la prueba vence por plazo, no solo al gastar los créditos.** Era literal: una cuenta
  tranquila podía quedarse meses con 180 de 200 créditos y ninguna razón para pagar. Ahora termina
  por lo que ocurra primero, el plazo sale del plan (`trial_days`), y al vencer el asistente se
  PAUSA sin borrar nada y el saldo de regalo vence con la prueba — **lo comprado aparte no**, que
  dura un año y es del cliente. Las cuentas que ya estaban en prueba reciben sus días completos
  desde el despliegue: el tick estampa el inicio la primera vez que las ve, porque contarlo desde
  su registro le apagaría el bot el mismo día a una cuenta de hace dos meses.
- **M3.3 — WhatsApp obligatorio en el registro.** Celular en E.164 y la casilla con su texto y su
  versión guardados. Un FIJO se rechaza nombrando WhatsApp: pasa cualquier validación de largo y no
  sirve para nada de lo que el campo viene a habilitar. La casilla NO nace marcada, a diferencia de
  la de la recarga automática: esto es permiso para contactar a alguien.
- **M3.4 — el rubro viaja por todo el embudo**, con una prueba por cada uno de los seis traspasos.
  El fallo es siempre silencioso: la cuenta funciona, el bot contesta, y el informe por rubro queda
  vacío semanas después.
- **M3.5 — el navegador interno de Instagram y Facebook.** Ahí la ventana de Meta no abre y lo que
  la persona ve es un botón que no hace nada, en el último paso del embudo. Se detecta por user
  agent (con los UA reales en las pruebas), se avisa nombrando su app y su navegador, y se le da
  salida: copiar el enlace o pedir que se lo manden. El aviso **no reemplaza** el botón: un falso
  positivo cuesta un aviso de más, un falso negativo cuesta el cliente.
- **M3.7 — calculadora de costo** en `/precios`. Compara por período completo (con planes de 30,
  60 y 90 días, «al mes» no es lo que se cobra ni cuándo), suma la recarga DE CADA plan y dice qué
  está sumando. Muestra los tres y marca el más conveniente, sin elegir por el cliente.

**M3.6** (botón de cancelar) ya estaba hecho en la etapa P4.
## M5 — los correos del ciclo de vida

Alguien llega de un anuncio, crea su cuenta, arma su bot y se queda a mitad de camino — no porque
el producto no sirva, sino porque conectar WhatsApp es el paso difícil y nadie le volvió a hablar.
Estos siete correos son lo único que acompaña ese tramo.

- **Cinco para las cuentas**: bienvenida, +24 h sin WhatsApp, su bot respondió, día 5 («te quedan
  2») y prueba vencida. **Uno por vez y el más urgente primero**: alguien con 6 días sin conectar
  cumple tres condiciones a la vez, y mandar los tres el mismo día es la forma más rápida de que
  marque «spam» — y entonces se pierden también los que sí importaban.
- **Dos para el generador abandonado** (2 h y 48 h), que es la fuga más grande y la que menos se
  ve: esa persona ya entendió el producto en el simulador y se fue sin dejar cuenta. Para eso el
  campo de correo OPCIONAL en `/crear` («te mando tu asistente para que no lo pierdas»): pedirlo
  obligatorio bajaría la cantidad de gente que llega a convencerse.
- **El texto habla del rubro**, con las palabras del catálogo (`INDUSTRIES[].vocab`): a una clínica
  se le habla de pacientes y citas; a una barbería, de clientes y reservas. Un correo que le dice
  «sus pacientes» a un barbero anuncia que esto no fue escrito para él.
- **Link de baja en todo correo no transaccional**, y si falta el enlace **no se manda**: mandarlo
  «esta vez» sin él es cómo se termina en una lista de bloqueo, y con el dominio se van también
  los correos de cobro. El token es propio y no un JWT — no caduca (un enlace de baja vencido no
  es un enlace de baja), no obliga a duplicar la rutina de firma en el worker, y es revocable.
- **El sello va antes de mandar**: si el proceso muere entre medio preferimos perder un correo a
  mandar el mismo dos veces. Lo primero no se nota; lo segundo hace que marquen «spam».

Dos cosas que salieron de probar las mutaciones: que el «te quedan 2 días» no se mande DESPUÉS de
haber avisado que la prueba venció (pasa si el ciclo estuvo caído unos días: dos correos seguidos
que se contradicen), y que el tope superior del día 5 estaba sin cubrir porque otra guarda lo
tapaba.

## Vigilante — el juez lee lo que el bot leyó (23-dic-2026)

El juez pasó la calibración del 19-dic (90 % / 5 %) y desde el 22-dic abre excepciones. En la
primera revisión de la mañana, sus dos críticas de «falla crítica» eran falsas, y no por el bot:
por lo que el juez no veía.

- **Derivaciones del turno anterior.** Recepción deriva al agente de prótesis con `transferToAgent`
  y el de prótesis contesta; el juez veía el «te voy a derivar» de recepción sin sus herramientas y
  culpaba al de prótesis de no haber derivado. De 22 «derivación no ejecutada» en producción, 21
  eran falsas: 16 por esto, una con `assignConversation` (que la rúbrica no contaba como
  derivación) y el resto por usar la bandera para otra cosa («debió derivar», «derivó sin consultar
  antes»). Ahora cada turno anterior del asistente lleva sus herramientas y si lo escribió otro
  agente, y la regla dice que solo cuenta lo que dice la respuesta evaluada y lo que llamó ESE turno.
- **Prompts recortados.** Los de producción tienen 15.000 a 18.000 caracteres y el juez leía 6.000:
  marcó «precio inventado» (crítica) por FONASA y los convenios, e «información inventada» por la
  segunda dirección, datos que estaban en párrafos del fondo. El tope sube a 12.000 y el recorte
  elige primero los párrafos que traen los datos de lo que se juzga (montos y palabras raras de la
  respuesta y de los últimos turnos). Con el prompt real de Digital-Dent, el párrafo de FONASA ahora
  entra.
- **Tres reglas que el juez estiraba**: avisar que una herramienta falló no es ocultarlo; dar un
  dato con su condición («desde $85.000 según el peso») no es no saberlo; y el tono brusco es
  `idioma_o_tono`, no repetición.

La calibración del 19-dic no lo vio porque se armó con los mismos 60 casos con que se ajustó la
rúbrica, todos con prompts cortos y sin derivaciones previas. Por eso un **set de validación** de 48
casos nuevos (24 buenos, 24 con fallas), con un prompt de 14.400 caracteres que tiene los datos al
fondo, derivaciones hechas en el turno anterior y `assignConversation`. Con `claude-haiku-4-5`:

| | detección | falsos positivos |
|---|---|---|
| rúbrica anterior, set de validación | 95,8 % | **33,3 %** (8 de 24) |
| rúbrica nueva, set de validación (3 corridas) | 95,8 % · 95,8 % · 95,8 % | 4,2 % · 4,2 % · 8,3 % |
| rúbrica nueva, los 60 de siempre (3 corridas) | 92,5 % · 90,0 % · 90,0 % | 0 % · 0 % · 0 % |

El workflow `juez-calibracion` mide los dos sets y falla si cualquiera no pasa.

Ningún falso positivo en las dos banderas críticas (las que abren una excepción de inmediato) en las
seis corridas. Lo que sigue fallando no es crítico: `cierre_sin_siguiente_paso` y `demasiado_larga`
(cinco párrafos de una línea no le parecen largos a `claude-haiku-4-5`). Darle el número de párrafos
como dato no lo arregló y agregó un falso positivo en los 60 de siempre: se descartó.

## Convi proactivo — la plataforma no es un tenant, y cuánto lleva conectado (24-dic-2026)

La primera pasada real de L1 (08:08 de Chile) dejó 6 propuestas, ninguna aplicada sin el «sí» y sin avisos
repetidos, y mostró dos cosas:

- **La org de la plataforma entraba en la pasada.** El worker dijo «6 propuestas en 8 tenants» y uno de
  los 8 era la org `conversia` (bot vendedor y soporte): lo que se excluía era
  `ASSISTED_SETUP_PROVIDER_ORG_ID`, que por defecto es el proveedor del montaje asistido (TuBot) y del
  que cuelgan los permisos ya otorgados, así que no puede apuntar a otra org. No recibió nada solo
  porque su único miembro está inactivo. Ahora `recibePropuestasDeConvi` la saca por slug, también
  cuando se pide por `soloOrgs`. La prueba corre la pasada real con la base doblada: dos orgs con los
  mismos hechos, el tenant recibe «conectar WhatsApp» y la plataforma nada.
- **«Conectado desde hace un día» era una frase fija.** A un tenant con el canal conectado hace 43 días
  le llegó así. La regla guarda los días reales y `haceCuanto` los dice en días, semanas, meses o años
  («6 semanas», «más de un año»); sin el dato, la frase no inventa una duración.
