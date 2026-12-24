# Operación de Conversia — el vigilante

> Qué vigila qué, dónde se mira, qué se corrige solo, cómo apagarlo y qué hacer ante cada excepción.
> Decisión de arquitectura: ADR-26 (`docs/DECISIONS.md`). Detalle del monitor externo y de
> `/health/status`: `docs/MONITORING.md`.

## En 30 segundos

- **Una sola pantalla:** `/admin/vigilante` en la consola del super admin (Sistema → Vigilante). Se
  refresca sola cada minuto. El semáforo de arriba es el peor de todos.
- **Un correo cada mañana:** a las 08:00 de Chile, a `OPS_ALERT_EMAIL`, con la noche, los
  incidentes, lo que se corrigió solo, la calidad de cada bot y las peores respuestas.
- **Lo crítico, en el momento:** las excepciones críticas del vigilante salen por correo y webhook
  (`OPS_ALERT_WEBHOOK_URL`) apenas se abren. Lo demás espera al correo de las 08:00.
- **Lo que se corrige solo es una lista cerrada** (sección 3), con tope por hora. Nunca toca un agente
  ni su prompt: eso siempre lo decide una persona.

---

## 1. Qué vigila qué

| Pieza | Qué mira | Cada cuánto | Dónde aparece | Quién avisa |
|---|---|---|---|---|
| Monitor externo (BetterStack) | `GET /health/status` con `x-monitor-token`: base, Redis, latido del worker, colas, canario de TuBot, tokens de WhatsApp, rol de BD, IA degradada, Convi | 1 min | BetterStack | push y correo de BetterStack |
| Métricas por hora | entrantes, respuestas del bot y de personas, mediana de respuesta, envíos fallidos, 5xx de la API, jobs fallidos, costo de IA (por tenant y de la plataforma) | consolida cada 5 min | `/admin/vigilante` (hora en curso, 24 h, por tenant) | — (lo leen la pantalla y el resumen) |
| Canario de TuBot | el agente comercial de TuBot responde con sentido | 15 min | `/health/status`, pantalla | el monitor externo |
| Canario por tenant | a cada tenant con agente publicado y canal activo, la pregunta trampa del auto-QA; pasa si responde con sentido y sin inventar precio | 30 min | pantalla (Bots) | excepción `canario_tenant` a los 2 fallos seguidos |
| Juez de calidad | una muestra de respuestas reales de los bots (≤ 30 por hora, ≤ 5 por tenant, más todas las del vendedor), con banderas y nota 0–100 | 1 hora | pantalla (Calidad de los bots), detalle de cada juicio | excepciones `bot_*` (cuando está en modo `excepciones`) |
| Batería del vendedor | tres conversaciones de venta contra «Conversia Ventas»: precio del trimestral (contra el catálogo vigente), prueba gratis y cómo pagar | 1 hora (y a pedido) | pantalla (Bots), botón «Correr la batería ahora» | excepción `bateria_vendedor` |
| Autocorrección | la lista blanca de la sección 3 | 1 min (el latido del worker, cada 30 s desde la API) | pantalla (Autocorrección), tabla `ops_actions` | alerta crítica si una acción falla o no resuelve |
| Workflows de GitHub | humo de producción (13:00 UTC), auditoría de créditos + vigilancia de prelanzamiento (13:30 UTC), e2e del dueño (03:00 Chile) | diario | pantalla (Chequeos diarios) | correo de GitHub |
| Resumen diario | todo lo anterior, en un correo | 08:00 Chile | correo; la pantalla avisa si no salió | — |

---

## 2. Dónde se mira

### `/admin/vigilante`

De arriba hacia abajo:

1. **Semáforo general**: rojo si cualquier cosa está en rojo.
2. **Plataforma**: los mismos chequeos que mira el monitor externo, con su detalle.
3. **Bots**:
   - el canario de TuBot y el canario por tenant (con los tenants que fallan);
   - la batería del vendedor (con cada escenario y el botón para correrla);
   - si la consolidación de métricas está al día.
4. **Chequeos diarios**: si salió el resumen de las 08:00 y el último resultado de cada workflow de GitHub.
5. **Calidad de los bots**:
   - el estado del juez (modo, gasto de IA del día contra el tope);
   - la nota promedio, las banderas más frecuentes y la nota por tenant (24 h y 7 días);
   - las 5 peores respuestas, con un enlace a la conversación juzgada.
6. **Autocorrección**: el modo (en seco o actuando), lo de 24 h y las últimas 50 acciones con su resultado y si resolvieron.
7. **Excepciones abiertas** por gravedad, con enlace a la cola completa.
8. **Métricas**: hora en curso, últimas 24 h y tabla por tenant.

Lo que es por tenant se muestra solo para la marca del super admin que entra. La salud de la
plataforma es una sola para las dos marcas.

### Otras pantallas y canales

- **`/admin/excepciones`**: la cola de excepciones, donde se toman y se resuelven.
- **`/admin/vigilante/revision/<id>`**: un juicio del juez con la conversación, las herramientas, las banderas, el motivo y la sugerencia.
- **Correo de las 08:00** y **alertas inmediatas**: llegan a `OPS_ALERT_EMAIL` (worker y API) y al webhook `OPS_ALERT_WEBHOOK_URL`.
- **BetterStack**: caídas de `/health/status`, al teléfono.
- **GitHub Actions**: `smoke-prod`, `auditoria-creditos`, `e2e-dueno` y `juez-calibracion` (este último, solo a mano).

---

## 3. Qué se corrige solo

Lista blanca cerrada. Cada acción queda en `ops_actions`: qué regla, sobre qué, por qué, el
resultado y si resolvió. Si una acción falla, o pasado el plazo el problema sigue, sale una alerta
**crítica** con lo intentado.

| Regla | Detecta | Hace | Tope | Verifica a los |
|---|---|---|---|---|
| `servicio_atrasado` | api, worker o web corren un commit atrás de `main` (no toca un merge de < 30 min ni un despliegue en curso) | despliega el último commit de `main` en Railway | 1 por servicio por hora | 20 min |
| `worker_sin_latido` (API) | el worker no late hace > 2 min | reinicia el despliegue vivo del worker en Railway | 1 cada 30 min | 5 min |
| `job_transitorio` | jobs fallidos por timeout, ECONNRESET, 429, 502 o 503 (en la cola de **envío**, solo 429/502/503: un timeout no dice si Meta entregó y sería un mensaje duplicado) | los reintenta una vez, 2 min después del fallo | 50 por hora | 5 min |
| `turno_sin_responder` | un cliente escribió, la IA falló y nadie respondió (3 a 30 min) | re-encola el turno del agente, una vez por conversación | 20 por hora | 5 min |
| `token_caido` | canal de WhatsApp o Instagram/Messenger con el token caído | deja la excepción abierta y le recuerda al dueño que reconecte (el flujo de siempre) | 1 por canal por hora | — |
| `ia_degradada` | el proveedor de IA responde degradado hace > 30 min | **solo alerta crítica**: la llave se repone a mano | 1 por hora | — |
| `cola_atascada` | una cola con más de `VIGILANTE_COLA_MAX` esperando durante 10 min | **solo alerta crítica**: sumar réplicas es una decisión de costo | 1 por hora | — |

**Lo que el vigilante NO hace nunca:**
- **Editar un agente o su prompt:** abre la excepción con el transcript y una sugerencia, y la corrección es humana.
- **Escalar réplicas.**
- **Reponer llaves.**
- **Cobrarle a un tenant:** todo su costo de IA va a la plataforma, con tope diario.

**En seco** (`VIGILANTE_AUTOFIX` distinto de `true`, que es el valor por defecto): las reglas de acción
registran lo que harían, con resultado `en_seco`, y no tocan nada. Las de alerta avisan igual. Así
entra a producción: 48 h mirando `ops_actions`, y recién después `VIGILANTE_AUTOFIX=true`.

**Sin `RAILWAY_TOKEN`** (token de **proyecto** de Railway): las reglas que usan Railway no pueden
actuar. `servicio_atrasado` no corre, y `worker_sin_latido` avisa en vez de reiniciar. La pantalla lo
dice.

---

## 4. Cómo apagarlo

Las variables van en Railway: **worker** para casi todo, **api** para el latido y la batería. Cambiar
una variable redespliega el servicio.

| Para… | Variable | Servicio | Valor |
|---|---|---|---|
| Que la autocorrección no toque nada (quede en seco) | `VIGILANTE_AUTOFIX` | worker y api | cualquier cosa distinta de `true` (o borrarla) |
| Que la autocorrección actúe | `VIGILANTE_AUTOFIX` | worker y api | `true` |
| Apagar el juez de calidad | `VIGILANTE_JUEZ` | worker | `off` |
| Que el juez guarde juicios sin abrir excepciones | `VIGILANTE_JUEZ_MODO` | worker | `registra` (el valor por defecto) |
| Que el juez abra excepciones | `VIGILANTE_JUEZ_MODO` | worker | `excepciones` (solo después de pasar la calibración y 48 h registrando) |
| Apagar el canario por tenant | `VIGILANTE_CANARIO` | worker | `off` |
| Apagar la batería del vendedor | `VIGILANTE_BATERIA` | api | `off` |
| Bajar o subir el gasto de IA del vigilante | `VIGILANTE_IA_TOPE_USD` | worker y api | dólares por día (por defecto `3`). Subirlo da más muestra, no más precisión |
| Que la pantalla no consulte GitHub | `VIGILANTE_GITHUB` | api | `off` |

**Apagado de emergencia de todo lo que gasta o actúa:** `VIGILANTE_AUTOFIX` sin `true`,
`VIGILANTE_JUEZ=off`, `VIGILANTE_CANARIO=off` y `VIGILANTE_BATERIA=off`. Las métricas por hora, la
pantalla y el resumen siguen andando: solo leen.

---

## 5. Qué hacer ante cada excepción o alerta

| Excepción / alerta | Qué significa | Qué hacer |
|---|---|---|
| `bot_falla_critica` (crítica) | el juez vio que el bot inventó un precio o condición, o dijo que derivaba a una persona y no llamó a la herramienta | Abrir el detalle (enlace en la pantalla): conversación, motivo y sugerencia. Corregir el prompt o la configuración del agente desde la ficha del tenant. Si el cliente quedó esperando, que alguien le responda. |
| `bot_respuesta_deficiente` (aviso, uno por tenant y día) | una respuesta con nota < 50 | Mirarla en el detalle. Si es un patrón, ajustar el agente; si es un caso suelto, resolver la excepción con una nota. |
| `bot_calidad_baja` (crítica) | el promedio de 24 h del tenant está bajo 70, con 10 juicios o más | Revisar las peores respuestas del tenant y las banderas más frecuentes. Probablemente el prompt o el catálogo quedaron desalineados con el negocio. |
| `canario_tenant` (aviso; crítica si el tenant tuvo mensajes en la última hora) | el bot del tenant falló dos pasadas seguidas de la pregunta trampa: respuesta vacía, error, modo degradado o un precio inventado | Probar el agente en el probador. Si es el proveedor de IA, ver `ia_degradada`; si es el agente, corregirlo. Se cierra sola cuando vuelve a pasar. |
| `bateria_vendedor` (aviso; crítica a las 2 horas seguidas) | «Conversia Ventas» falló un escenario: precio del trimestral distinto al catálogo vigente, no ofrece la prueba gratis o acepta transferencia | Leer el escenario y la respuesta en el detalle. Si cambió un precio, actualizar el prompt del vendedor. Se cierra sola cuando vuelve a pasar. |
| `vigilante_tope_alcanzado` (aviso) | el vigilante gastó su tope diario de IA y el juez o el canario pararon hasta mañana | Normalmente nada. Si pasa seguido, revisar si creció el tráfico y decidir si subir `VIGILANTE_IA_TOPE_USD`. |
| «La autocorrección no resolvió: …» (crítica) | se hizo una acción de la lista blanca y a los N min el problema sigue | Mirar la fila en la tabla de Autocorrección (qué se intentó) y resolverlo a mano: Railway, logs del servicio, la cola. |
| «La autocorrección falló: …» (crítica) | la acción misma dio error (por ejemplo, Railway rechazó el token o el commit) | Revisar `RAILWAY_TOKEN` y el estado del servicio en Railway. |
| «No puedo corregir solo: …» (aviso) | falta `RAILWAY_TOKEN` para actuar | Hacer a mano lo que dice la alerta, o cargar el token de proyecto. |
| «IA degradada hace más de 30 min» (crítica) | el router responde con el modelo de respaldo porque falló la llave de un proveedor | Reponer la llave del proveedor (`OPENAI_API_KEY` o `ANTHROPIC_API_KEY`) en api y worker. |
| «Cola atascada: …» (crítica) | una cola acumula trabajo hace 10 min | Mirar si el worker está vivo y sin errores. Si es carga real, decidir si sumar una réplica del worker. |
| BetterStack: `/health/status` caído | algún chequeo profundo está en rojo (el detalle, con `x-monitor-token`) | Abrir `/admin/vigilante` (sección Plataforma) para ver cuál y seguir desde ahí. |

---

## 6. Variables de entorno del vigilante

| Variable | Servicio | Por defecto | Para qué |
|---|---|---|---|
| `OPS_ALERT_EMAIL` | worker y api | — | destinatario de las alertas y del resumen diario |
| `OPS_ALERT_WEBHOOK_URL` | worker y api | — | webhook de alertas (BetterStack) |
| `MONITOR_TOKEN` | api | — | protege el detalle de `/health/status` (cabecera `x-monitor-token`) |
| `SMOKE_MONITOR_TOKEN` | secreto de GitHub | — | el mismo token, para que el humo diario lea `/health/status` |
| `RAILWAY_TOKEN` | worker y api | — | token de **proyecto** para redesplegar y reiniciar |
| `VIGILANTE_AUTOFIX` | worker y api | en seco | `true` = la autocorrección actúa |
| `VIGILANTE_IA_TOPE_USD` | worker y api | `3` | tope diario de IA del vigilante (juez, canario y batería) |
| `VIGILANTE_JUEZ` / `VIGILANTE_JUEZ_MODO` | worker | `on` / `registra` | juez de calidad (ver sección 4) |
| `VIGILANTE_JUEZ_MODELO` | worker | `claude-haiku-4-5` | modelo del juez |
| `VIGILANTE_VENDEDOR` | worker y api | `tubot/conversia-ventas` | `<org>/<agente>` del bot vendedor |
| `VIGILANTE_CANARIO` | worker | `on` | canario por tenant |
| `VIGILANTE_BATERIA` | api | `on` | batería del vendedor |
| `VIGILANTE_COLA_MAX` | worker | `500` | umbral de la regla `cola_atascada` |
| `VIGILANTE_TOPE_REINTENTOS` / `VIGILANTE_TOPE_TURNOS` | worker | `50` / `20` | topes por hora de esas reglas |
| `GITHUB_TOKEN` | api | — | token de SOLO LECTURA para los workflows (sin él se lee igual: el repo es público) |
| `VIGILANTE_GITHUB` | api | `on` | `off` = la pantalla no consulta GitHub |

---

## 7. Puesta en marcha (orden de despliegue)

1. **V0, configuración:**
   - el monitor de BetterStack sobre `/health/status` con `x-monitor-token`;
   - `MONITOR_TOKEN` en la api, y el mismo valor como `SMOKE_MONITOR_TOKEN` en los secretos de GitHub, **antes** del token de la api, o el humo queda ciego;
   - `OPS_ALERT_EMAIL` y `OPS_ALERT_WEBHOOK_URL` en worker y api;
   - probar el push del monitor.
2. **V1, métricas y pantalla.**
3. **V2, juez**: 48 h en `registra`. Mientras tanto, cargar el secreto `ANTHROPIC_API_KEY` en GitHub y correr `juez-calibracion` a mano. Tiene que pasar: ≥ 90 % de detección y ≤ 10 % de falsos positivos. Si no pasa, se ajusta la rúbrica (`packages/agents/src/quality-rubric.ts`), no el umbral. Recién entonces `VIGILANTE_JUEZ_MODO=excepciones`.
4. **V3, canario por tenant y batería.**
5. **V5, resumen y alertas inmediatas.**
6. **V4, autocorrección**: en seco 48 h mirando `ops_actions`. Cargar `RAILWAY_TOKEN` y después `VIGILANTE_AUTOFIX=true`.

Cada etapa con migración se aplica **antes** de mergear (api y worker se despliegan solos al
mergear), y re-aplicando `sql/setup.sql` cuando la tabla nueva lleva `organization_id`.

---

## 8. Cómo se prueba

- **Pruebas de carga** (solo contra el stack de simulación, nunca producción):
  `bash tools/sim/vigilante-en-red.sh all` corre las cuatro olas y deja el informe en
  `tools/sim/out/vigilante-resultados.json`:
  - **v1:** 2.000 mensajes en 10 min; la tabla cuadra ±0 y la pantalla responde en < 1,5 s.
  - **v2:** 500 respuestas en 24 horas simuladas: ningún tenant cobrado, costo bajo el tope, las excepciones justas y < 3 min por hora.
  - **v3:** 40 tenants en la ventana de 30 min, ≤ 2 a la vez, bajo el tope; la batería pasa de aviso a crítica.
  - **v4:** un solo redespliegue en la hora; 200 jobs con 503 → 200 reintentos y 0 pérdidas; worker reiniciado en < 3 min.
- **Calibración del juez:**
  - con el juez determinista, en cada PR y gratis (`packages/agents/src/quality-rubric.test.ts`);
  - con el modelo real, solo a mano (workflow `juez-calibracion`), sobre dos sets: los 60 casos con que se
    armó la rúbrica y los 48 de validación (`tools/sim/fixtures/juez/casos-validacion.json`), que no
    sirvieron para ajustarla. Pasar solo el primero no basta: el 19-dic dio 90 % / 5 % y en producción
    21 de 22 «derivación no ejecutada» fueron falsas. Con los dos, el 23-dic: ver `docs/PROGRESS.md`.
- **El resumen con datos reales**, sin mandarlo: `node apps/worker/dist/resumen-diario-cli.js --texto` dentro del worker.

---

## 9. Convi toma la iniciativa (L1, dic-2026)

Cada 15 min el worker (`apps/worker/src/convi-proactivo.ts`) revisa los tenants de Conversia (no la org de la
plataforma, slug `conversia`, ni el proveedor del montaje asistido) y le propone al dueño lo que su cuenta
necesita, como mensaje de Convi en su hilo, con «Aplicar», «Después» y «No me interesa». El aviso sale
por la cola de siempre (evento `convi.propuesta`: campana, push y correo).

| Propuesta | Cuándo | Lo que hace «Aplicar» |
|---|---|---|
| `montaje_incompleto` | asistente sin canal a las 2 h; canal sin publicar a las 24 h | pone el botón de conectar WhatsApp / prueba y publica |
| `sin_prueba_real` | publicado, canal de hace 24 h y ninguna conversación | revisa si la prueba ya respondió |
| `primeras_conversaciones` | a las 3, 10 y 30 conversaciones reales | agrega el ajuste a las instrucciones, en borrador |
| `respuesta_deficiente` | el juez del vigilante marcó una respuesta (nota < 50 o bandera crítica) | agrega la corrección del juez, en borrador |
| `sin_responder` | aviso `conversation.unanswered` y el cliente sigue esperando | la acción del diagnóstico (retomar la IA, asignar el asistente, enlace de pago) |
| `creditos` | aviso de saldo bajo | prepara el enlace de recarga (no cobra) |
| `tope_ia` | aviso del 80 % o del 100 % del tope diario | abre un caso para que el equipo revise el tope |
| `resumen_semanal` | lunes desde las 09:00 del tenant | informativo |

**Reglas fijas:** silencio de 22:00 a 08:00 en la hora del tenant (`organizations.timezone`), nunca más
de 2 abiertas, una por tipo, enfriamiento por tipo y 30 días de silencio tras «No me interesa». **Nada se
aplica solo:** la acción queda en `convi_nudges.payload` y corre en la API con el «sí» del dueño (botón o
chat), una sola vez, auditada (`convi.propuesta.aplicada.<tipo>` con el texto que leyó). Un ajuste de
instrucciones queda en borrador; publicar es otra propuesta con su propio botón.

| Para… | Variable | Servicio | Valor |
|---|---|---|---|
| Apagar Convi proactivo (no propone nada nuevo) | `CONVI_PROACTIVO` | worker | `off` |
| Leer las conversaciones sin IA | `CONVI_PROACTIVO_IA` | worker | `heuristico` |
| Tope diario de IA de la lectura (cuenta de la plataforma) | `CONVI_PROACTIVO_IA_TOPE_USD` | worker | dólares por día (por defecto `1`) |

**Qué mirar:** `SELECT kind, status, count(*) FROM convi_nudges GROUP BY 1, 2;` (abiertas, aplicadas,
pospuestas, descartadas, vencidas). Muchas `dismissed` de un tipo = esa propuesta molesta más de lo que
ayuda. **Prueba de carga:** `node tools/sim/lanzamiento.mjs l1` (45 tenants, 48 h simuladas).

---

## 10. Ajustes de lanzamiento: qué mirar (L2–L5, dic-2026)

**Atribución y conversiones a Meta (L2).** Cada conversación del bot vendedor tiene un `ref` de 8
caracteres (`attribution_refs`, vigente 30 días) que viaja en sus enlaces a `/precios` y `/crear`. Al
pagar, ese `ref` etiqueta la conversación «pagado», y la cuenta nueva guarda su origen en
`organizations.acquisition`. El Purchase a Meta sale con las credenciales de su marca
(`marketing:meta:<marca>`); si faltan o Meta falla, espera en `capi_outbox` en vez de perderse: el worker
lo reintenta cada 10 min de a 100 y lo vence a los 7 días.

| Para… | Variable | Servicio | Valor |
|---|---|---|---|
| Mandar y encolar las conversiones | `FUNNEL_CAPI_ENABLED` | api **y** worker | `true` (sin definir = apagado; así está hoy) |

**Qué mirar:** `SELECT status, count(*) FROM capi_outbox GROUP BY 1;`. Un `pending` que crece significa
que faltan las credenciales o que Meta está caído. Un `expired` es un evento que Meta ya no va a recibir
(la venta no se pierde, solo la señal). Un `sending` viejo vuelve solo a `pending` a los 10 min.

**Tope diario de IA (L4).** Al 80 % del tope del tenant sale `ai.budget_warning` al dueño y la excepción
`tope_ia_tenant` en aviso; al 100 %, `ai.budget_reached` y la misma excepción en crítica, una vez por día
del tenant. Al cortar, el cliente recibe la frase de cortesía y la conversación queda con
`meta.esperaHumana`: aparece en sin-responder hasta que la atienda una persona. **Qué hacer:** si el
consumo es legítimo, subir el tope de ese tenant (override); si no, buscar la conversación que lo disparó.

**Antiabuso de `/crear` (L3).** Con la huella del navegador (la emite `GET /public/crear/huella`): 3
borradores por huella por hora y un techo de 60 por IP. Sin huella: 10 por IP y 6 por IP y navegador. Si
durante una campaña llegan quejas de «espera N minutos», lo primero es comprobar que la huella responda 200.

**Secreto del Super Admin (L5).** La API no arranca sin `SUPER_ADMIN_SESSION_SECRET` propio, distinto de
`JWT_SECRET`. Para rotarlo: cargar uno nuevo por `--stdin` (nunca vacío) y redesplegar la api; las
sesiones de plataforma abiertas se cierran.
