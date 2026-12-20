/**
 * @conversia/config — Carga y validación de variables de entorno.
 * Falla temprano y con mensajes claros si falta configuración crítica.
 */
import { createHmac } from "node:crypto";
import { config as loadDotenv } from "dotenv";
import { z } from "zod";

// Carga .env desde la raíz del monorepo (o cwd) sin sobreescribir el entorno real
loadDotenv();
loadDotenv({ path: "../../.env" });

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),

  DATABASE_URL: z.string().default("postgresql://postgres:postgres@localhost:5432/conversia?schema=public"),
  DIRECT_DATABASE_URL: z.string().optional(),
  REDIS_URL: z.string().default("redis://localhost:6379"),

  // Token de la API de Railway (workspace) para el monitor de infraestructura del
  // Super Admin. Se setea como variable en Railway; si falta, el monitor muestra
  // solo las métricas de Postgres (que salen por SQL).
  RAILWAY_API_TOKEN: z.string().optional(),

  // Interruptor MAESTRO del cobro recurrente de suscripciones. Apagado por defecto:
  // se enciende SOLO tras aplicar la migración 20260818000000 y configurar Flow. Al
  // encenderlo, el tick de suscripciones opera y el dunning legacy de 7 días se apaga.
  RECURRING_BILLING_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === "true" || v === "1"),

  // Interruptor del endpoint de pago SIMULADO (`POST /billing/mock-confirm`, que activa
  // plan/pack sin cobrar). En producción el endpoint está bloqueado SIEMPRE salvo que
  // esto valga "true" (auditoría §9.5). Apagado por defecto: no setear en producción.
  BILLING_MOCK_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === "true" || v === "1"),

  API_PORT: z.coerce.number().default(4000),
  WEB_URL: z.string().default("http://localhost:3000"),
  // URL del panel de la segunda marca Conversia. Opcional: si falta, la marca
  // conversia cae a WEB_URL (así dev/staging no se rompen).
  WEB_URL_CONVERSIA: z.string().optional(),
  API_URL: z.string().default("http://localhost:4000"),
  JWT_SECRET: z.string().default("dev-secret-change-me"),
  JWT_EXPIRES_IN: z.string().default("12h"),
  // Sesión DESLIZANTE (Bloque 3): el access token (JWT_EXPIRES_IN) es corto; el refresh token
  // (opaco, revocable, en Redis) se rota en cada uso. Pensado para el cliente móvil (no
  // re-login cada 12 h). Formato de duración "Nd"/"Nh"/"Nm"/"Ns" o segundos a secas.
  JWT_REFRESH_EXPIRES_IN: z.string().default("24h"),
  // TECHO ABSOLUTO de la sesión: cuándo muere pase lo que pase, contado desde el LOGIN y
  // conservado a través de cada rotación. Sin esto la ventana se renueva ENTERA en cada uso y
  // quien abre el panel seguido no vuelve a escribir su contraseña nunca.
  //
  // 24 h por decisión del dueño (2026-11-03): entraba a conversia.cl días después y el botón
  // "Ir a mi panel" lo metía directo a la plataforma. Bajarlo ACORTA también las sesiones que
  // ya están abiertas (ver `techoDeLaSesion`), así que tocar este valor cierra sesiones vivas.
  // No puede quedar por debajo de JWT_EXPIRES_IN sin dejar al access token sin margen útil.
  JWT_REFRESH_ABSOLUTE_MAX: z.string().default("24h"),
  // SESIÓN DE APARATO (passkeys P3): la sesión que nace de un login por passkey NO tiene techo
  // absoluto (lo sostiene la biometría del aparato en cada refresh), pero sí una ventana
  // DESLIZANTE: muere si no se usa en este plazo. Solo aplica a sesiones con `credentialId`
  // (ver refresh-session.service `create`); las normales siguen rigiéndose por los dos de arriba.
  JWT_DEVICE_REFRESH_EXPIRES_IN: z.string().default("30d"),
  JWT_ISSUER: z.string().default("conversia"),
  JWT_AUDIENCE: z.string().default("conversia-api"),
  CREDENTIALS_ENCRYPTION_KEY: z.string().length(64).default("0".repeat(64)),

  // --- Rate limiting (fuerza bruta / credential stuffing / abuso) ---
  LOGIN_MAX_PER_WINDOW: z.coerce.number().default(20),
  LOGIN_WINDOW_SECONDS: z.coerce.number().default(900),
  API_MAX_PER_MINUTE: z.coerce.number().default(600),

  // --- Controles de IA (LLM Top 10: consumo, kill switch) ---
  AI_GLOBAL_KILL_SWITCH: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  AI_DAILY_TOKEN_BUDGET_PER_ORG: z.coerce.number().default(3_000_000), // 0 = ilimitado

  AI_PROVIDER: z.enum(["anthropic", "openai", "mock"]).default("openai"),
  ANTHROPIC_API_KEY: z.string().optional().default(""),
  AI_DEFAULT_MODEL: z.string().default("gpt-4o-mini"),
  // COP 1 — Modelo del COPILOTO de montaje, separado a propósito del de los bots de los
  // clientes: el copiloto encadena herramientas (lee el estado, crea, prueba, publica) y
  // con un modelo barato se enreda o deja el montaje a medias. Vacío = usa el default del
  // proveedor (ver `resolveAssistantModel`). Su costo lo paga Conversia, no el cliente:
  // NUNCA se debita de los Créditos IA del tenant.
  ASSISTANT_MODEL: z.string().default(""),
  // COP 4 — señales del EMBUDO hacia Meta Ads (cuenta creada, bot activo, plan activado).
  // NACE APAGADO a propósito: mandarle eventos a Meta es irreversible (entrenan el modelo
  // del conjunto de anuncios) y hacerlo con datos de prueba o duplicados ensucia la cuenta
  // publicitaria de forma que no se limpia. El dueño lo enciende cuando la campaña esté lista.
  FUNNEL_CAPI_ENABLED: z
    .string()
    .default("false")
    .transform((v) => v === "true"),
  // Org de TuBot (el proveedor del "montaje asistido"): el cliente autoriza a ESTE
  // org a escribir su configuración durante la implementación. Default = tenant de TuBot.
  ASSISTED_SETUP_PROVIDER_ORG_ID: z.string().default("cms5zmgtz0001od01t30lw4t6"),
  AI_CLASSIFIER_MODEL: z.string().default("gpt-4o-mini"),
  AI_TRANSCRIBE_MODEL: z.string().default("whisper-1"), // notas de voz de WhatsApp (OpenAI)
  // Resiliencia de las llamadas al proveedor de IA (nunca dejar al cliente en silencio).
  AI_MAX_ATTEMPTS: z.coerce.number().default(3), // intentos por modelo antes de pasar al fallback
  AI_CALL_TIMEOUT_MS: z.coerce.number().default(45_000), // timeout por llamada al proveedor
  // Debounce de ráfagas: cuando el contacto manda varios mensajes seguidos, se espera esta
  // ventana para agrupar la ráfaga y responder UNA sola vez (mejor UX + menos costo de IA).
  // 0 = desactivado (responde por cada mensaje, comportamiento anterior).
  AI_INBOUND_DEBOUNCE_MS: z.coerce.number().default(8_000),
  // Modelo de respaldo si el principal falla todos los intentos. claude-haiku-4-5 cubre
  // sobrecarga/429 del principal; poner un gpt-* da resiliencia ante caída total de Anthropic.
  AI_FALLBACK_MODEL: z.string().default("claude-haiku-4-5"),
  // Email transaccional (Resend). Vacío = no se envían correos (fallback manual).
  RESEND_API_KEY: z.string().optional().default(""),
  // Key de Resend específica de la marca Conversia (sus keys están restringidas por
  // dominio: una key de conversia.cl no puede enviar como tubot.cl y viceversa). Vacío
  // = usa RESEND_API_KEY (la de TuBot/por defecto) como respaldo.
  RESEND_API_KEY_CONVERSIA: z.string().optional().default(""),
  RESEND_FROM: z.string().default("TuBot <no-reply@tubot.cl>"),
  // Reply-To de los correos de marca de la plataforma (verificación, reset): el remitente
  // sigue siendo no-reply@<marca>, pero las respuestas del cliente caen en este buzón.
  // Vacío = sin Reply-To (las respuestas al no-reply rebotan, comportamiento clásico).
  MAIL_REPLY_TO: z.string().optional().default(""),
  // Destinatario de los avisos de soporte in-app (vacío = sin correo, solo panel).
  SUPPORT_NOTIFY_EMAIL: z.string().optional().default(""),
  // E4 - numero de soporte para avisar un escalamiento tambien por WhatsApp. Opcional.
  SUPPORT_NOTIFY_WHATSAPP: z.string().optional().default(""),
  // Fusible de mensajería: URL de alerta inmediata (BetterStack incoming webhook,
  // Slack, etc.) que se llama al cortar el fusible. Vacío = solo /health/fuse + log.
  OPS_ALERT_WEBHOOK_URL: z.string().optional().default(""),
  // Correo de esas mismas alertas de operación (fusibles, token de WhatsApp caído, cobro sin
  // credenciales…). Llegan aunque no haya webhook. Vacío = solo el webhook (si hay) y el log.
  OPS_ALERT_EMAIL: z.string().optional().default(""),
  // VIGILANTE V1 (ADR-26): la pantalla /admin/vigilante muestra el último resultado de los
  // workflows de GitHub (humo, auditoría de créditos, e2e del dueño). El repositorio es público:
  // sin token se lee igual (60 pedidos/hora por IP, y la API los guarda 10 min). Con un token
  // de SOLO LECTURA el tope sube. `VIGILANTE_GITHUB=off` lo apaga (el stack de simulación no
  // tiene salida a internet y no debe esperar a GitHub).
  GITHUB_TOKEN: z.string().optional().default(""),
  VIGILANTE_GITHUB_REPO: z.string().optional().default("javierjham-design/conversia"),
  // Texto libre a propósito: un valor raro en Railway no puede tumbar el arranque. Solo "off" apaga.
  VIGILANTE_GITHUB: z.string().optional().default("on"),
  // VIGILANTE V2 (ADR-26) — el juez de calidad. Todo texto a propósito: un valor raro en Railway no
  // puede tumbar el arranque del worker; el código cae al valor por defecto.
  //  - VIGILANTE_IA_TOPE_USD: tope DIARIO de IA del vigilante (juez + canarios + batería), en dólares,
  //    pagado por la plataforma. Al alcanzarlo, el juez para hasta el día siguiente.
  //  - VIGILANTE_JUEZ: "off" lo apaga.
  //  - VIGILANTE_JUEZ_MODO: "registra" (solo guarda juicios) o "excepciones" (además abre
  //    excepciones). Arranca en "registra": no abre nada hasta pasar la calibración y 48 h de prueba.
  //  - VIGILANTE_JUEZ_PROVEEDOR: "" = el modelo real (o el determinista si AI_PROVIDER=mock);
  //    "heuristico" fuerza el determinista.
  //  - VIGILANTE_VENDEDOR: "<org>/<agente>" del bot vendedor, que se juzga entero (tope 60 por hora).
  //  - VIGILANTE_JUEZ_INCLUYE_MOCK: "on" juzga también conversaciones de canales MOCK (solo el stack
  //    de simulación: en producción un canal MOCK es de prueba).
  //  - VIGILANTE_JUEZ_MOCK_COSTO_USD: costo que se le atribuye a cada juicio del determinista, para
  //    probar el tope en la simulación (en producción, 0).
  VIGILANTE_IA_TOPE_USD: z.string().optional().default("3"),
  VIGILANTE_JUEZ: z.string().optional().default("on"),
  VIGILANTE_JUEZ_MODO: z.string().optional().default("registra"),
  VIGILANTE_JUEZ_MODELO: z.string().optional().default("claude-haiku-4-5"),
  VIGILANTE_JUEZ_PROVEEDOR: z.string().optional().default(""),
  VIGILANTE_VENDEDOR: z.string().optional().default("tubot/conversia-ventas"),
  VIGILANTE_JUEZ_INCLUYE_MOCK: z.string().optional().default("off"),
  VIGILANTE_JUEZ_MOCK_COSTO_USD: z.string().optional().default("0"),
  // Topes puente de mensajería de PLANTILLA (defaults; ajustables en platform_settings).
  MSG_CAP_PER_TENANT_DAY: z.coerce.number().default(500),
  /**
   * §4.5 — Tope de RITMO de la cola de envío (mensajes por segundo, toda la cola).
   * El default está por encima del techo real medido del worker (~50 msg/s), así que no
   * cambia el comportamiento actual: existe para no provocar el 130429 de Meta, que
   * además castiga la calidad de la cuenta.
   */
  WA_SEND_MAX_PER_SECOND: z.coerce.number().int().min(1).max(1000).default(60),
  /**
   * §4.2 — ¿se permite ENVIAR con el token GLOBAL de la plataforma cuando el canal no
   * tiene el suyo? `allow` (default) solo deja rastro visible; `block` lo corta. El
   * default NO es `block` porque no se puede saber desde el código si alguna cuenta de
   * TuBot depende hoy del global, y cortarlo a ciegas dejaría su bot sin responder.
   * Conversia nunca se bloquea (su número llave en mano es de la plataforma).
   */
  WA_GLOBAL_TOKEN_FALLBACK: z.enum(["allow", "block"]).default("allow"),
  MSG_CAP_GLOBAL_DAY: z.coerce.number().default(1500),
  // Topes de mensajería de SERVICIO (E3). SEPARADOS de los de plantilla: el volumen
  // de servicio es 10-100x y compartir el contador dispararía el fusible de plantillas.
  MSG_CAP_SVC_PER_TENANT_DAY: z.coerce.number().default(3000),
  MSG_CAP_SVC_GLOBAL_DAY: z.coerce.number().default(20000),
  // Cupo de bolsa por defecto si el plan no define messageQuota (mínimo seguro).
  WALLET_DEFAULT_QUOTA: z.coerce.number().default(100),
  // Web Push (VAPID). Generar una vez con `npx web-push generate-vapid-keys`.
  // Vacío = Web Push desactivado (in_app/email siguen funcionando).
  VAPID_PUBLIC_KEY: z.string().optional().default(""),
  VAPID_PRIVATE_KEY: z.string().optional().default(""),
  VAPID_SUBJECT: z.string().default("mailto:soporte@tubot.cl"),
  EMBEDDINGS_PROVIDER: z.enum(["openai", "mock"]).default("mock"),
  OPENAI_API_KEY: z.string().optional().default(""),
  // Inicio de sesión con Google (ID token verificado server-side; el client id es público)
  GOOGLE_CLIENT_ID: z.string().optional().default(""),
  // La app de Google PROPIA de Conversia para el botón «Continuar con Google» del panel. Sin
  // ella el botón no se muestra en Conversia (la de arriba dice «TuBot»). Ver google-signin.ts.
  GOOGLE_CLIENT_ID_CONVERSIA: z.string().optional().default(""),
  // OAuth por tenant para Google Calendar/Sheets (app de plataforma; ver docs/GUIA_OAUTH_GOOGLE.md)
  GOOGLE_OAUTH_CLIENT_ID: z.string().optional().default(""),
  GOOGLE_OAUTH_CLIENT_SECRET: z.string().optional().default(""),
  // App de Google PROPIA de Conversia: así el cliente de Conversia ve "Conversia" en la
  // pantalla de permisos y no "TuBot". Si faltan, se usan las de arriba (sin paso previo
  // obligatorio para desplegar). Ver packages/config/src/google-oauth.ts.
  GOOGLE_OAUTH_CONVERSIA_CLIENT_ID: z.string().optional().default(""),
  GOOGLE_OAUTH_CONVERSIA_CLIENT_SECRET: z.string().optional().default(""),
  // OAuth por tenant para HubSpot (ver docs/GUIA_OAUTH_HUBSPOT.md)
  HUBSPOT_CLIENT_ID: z.string().optional().default(""),
  HUBSPOT_CLIENT_SECRET: z.string().optional().default(""),

  // Flow (Chile / CLP) — Stripe ya está definido más abajo. Vacías = mock en dev.
  FLOW_API_KEY: z.string().optional().default(""),
  FLOW_SECRET_KEY: z.string().optional().default(""),
  FLOW_BASE_URL: z.string().default("https://sandbox.flow.cl/api"),

  // Lemon Squeezy (Merchant of Record, USD/internacional). El variant por plan se
  // guarda en el plan (features.lsVariantId). Secretos SOLO por entorno.
  LEMONSQUEEZY_API_KEY: z.string().optional().default(""),
  LEMONSQUEEZY_STORE_ID: z.string().optional().default(""),
  LEMONSQUEEZY_WEBHOOK_SECRET: z.string().optional().default(""),

  // Seguridad del Super Admin (Fase A). Vacías = sin restricción extra (defaults seguros).
  SUPER_ADMIN_SESSION_SECRET: z.string().optional().default(""), // separa del JWT_SECRET de tenant
  SUPER_ADMIN_ALLOWED_IPS: z.string().optional().default(""), // CSV; vacío = sin allowlist
  SUPER_ADMIN_MFA_ISSUER: z.string().default("TuBot.cl"),
  // MFA obligatorio para admins de plataforma: sin él, solo se puede llegar a
  // /platform/auth/* (login + enrolar MFA); el resto del panel queda bloqueado.
  SUPER_ADMIN_REQUIRE_MFA: z.enum(["true", "false"]).default("true").transform((v) => v === "true"),
  SUPER_ADMIN_SESSION_HOURS: z.coerce.number().default(4),
  PUBLIC_PRICING_CACHE_TTL: z.coerce.number().default(300),

  WHATSAPP_PROVIDER: z.enum(["meta", "mock"]).default("mock"),
  /** Token requerido para inyectar mensajes por canales mock (simulador). */
  MOCK_INBOUND_TOKEN: z.string().default("dev-mock-inbound-token"),
  /** Opcional: protege /health/status (header x-monitor-token) para el monitor externo. */
  MONITOR_TOKEN: z.string().optional().default(""),
  META_APP_SECRET: z.string().optional().default(""),
  META_VERIFY_TOKEN: z.string().default("conversia-verify-token-dev"),
  META_ACCESS_TOKEN: z.string().optional().default(""),
  META_GRAPH_VERSION: z.string().default("v26.0"), // v26 (oct-2026); v2/v3 del ES deprecados 15-oct-2026
  // Embedded Signup (onboarding self-service tipo Respond): app id + id de configuración
  META_APP_ID: z.string().optional().default(""),
  META_CONFIG_ID: z.string().optional().default(""),
  // Configuración de Embedded Signup de la MARCA Conversia (otra config dentro de la
  // misma app de Meta; el flujo de la segunda marca cotiza su propia config). Si está
  // vacía, se cae a META_CONFIG_ID. La sirve GET /public/meta-config por marca.
  META_ES_CONFIG_ID_CONVERSIA: z.string().optional().default(""),
  // featureType del Embedded Signup: "" = flujo completo (permite CREAR una WABA
  // nueva + número, o usar una existente). Otros: "only_waba_sharing" (solo
  // compartir una WABA existente), "whatsapp_business_app_onboarding".
  META_ES_FEATURE_TYPE: z.string().optional().default(""),
  // COEXISTENCIA (conectar el WhatsApp Business que el cliente YA usa en su teléfono, sin
  // perder la app ni los chats): Embedded Signup con el featureType de onboarding de la app
  // de negocio. Es la MISMA config_id del Embedded Signup normal — Meta lo confirmó el
  // 11-nov-2026 y TuBot siempre funcionó así; lo ÚNICO que cambia entre los dos caminos es
  // este featureType. (Hubo una `META_ES_COEX_CONFIG_ID_CONVERSIA` aparte: se eliminó, ver
  // el comentario en public.controller.ts.) El valor "coexistence" del featureType fue
  // retirado por Meta (may-2025) → el vigente es whatsapp_business_app_onboarding.
  META_ES_COEX_FEATURE_TYPE: z.string().optional().default("whatsapp_business_app_onboarding"),

  // ALMACENAMIENTO DE MEDIOS (D4). Los medios de WhatsApp viven en Meta 30 DÍAS y después
  // desaparecen: sin esto, una conversación de hace dos meses queda con el chat lleno de
  // archivos rotos. Son OPCIONALES: sin bucket ni llaves, todo sigue bajando de Meta como
  // siempre (`crearStorage` devuelve null). Sirve cualquier S3: Cloudflare R2, el bucket de
  // Railway, MinIO.
  S3_ENDPOINT: z.string().optional().default(""),
  S3_BUCKET: z.string().optional().default(""),
  S3_ACCESS_KEY: z.string().optional().default(""),
  S3_SECRET_KEY: z.string().optional().default(""),
  S3_REGION: z.string().optional().default(""),
  // Cuánto se conservan los medios guardados. Pasado el plazo se borran del bucket y el
  // endpoint responde MEDIA_EXPIRED, igual que cuando los borra Meta.
  MEDIA_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).optional().default(365),
  // MIGRACIÓN a v5 del "registro insertado" (Embedded Signup) — PREPARADA pero APAGADA.
  // Cuando Meta confirme GA de v5 para NUESTRA app, se enciende por marca y los extras del
  // FB.login pasan a {version:"v5", sessionInfoVersion:5} SIN featureType (v5 enruta solo por
  // "Phone Number First", el featureType dejó de ser necesario). Mientras esté en false se
  // mantiene el flujo vigente v4 {version:"v4", featureType, sessionInfoVersion:"3"}. La sirve
  // GET /public/meta-config como `esVersion` ("v4" | "v5") para que el front no hardcodee nada.
  META_ES_V5_ENABLED_CONVERSIA: z
    .string()
    .optional()
    .transform((v) => v === "true" || v === "1"),
  // Línea de crédito compartida OBO (On Behalf Of): id de la línea de crédito
  // extendida de TuBot (Business Settings → Pagos, o GET /{business_id}/extendedcredits).
  // Si está seteada, al onboardear la WABA del cliente le adjuntamos NUESTRA línea de
  // crédito → el cliente NO configura su propio pago en Meta. "" = OBO desactivado.
  META_EXTENDED_CREDIT_ID: z.string().optional().default(""),
  META_CREDIT_CURRENCY: z.string().default("USD"), // moneda de la línea de crédito (debe coincidir con la WABA)
  // 2.3 — "número llave en mano": pool de números PREVERIFICADOS por marca. APAGADO por defecto;
  // enciéndelo por marca cuando el pool tenga números cargados (ver runbook §14).
  META_PREVERIFIED_ENABLED_CONVERSIA: z
    .string()
    .optional()
    .transform((v) => v === "true" || v === "1"),
  // App de Meta SEPARADA "TuBot CRM" (Lead Ads + dataset): webhook page/leadgen
  // propio con su secret y verify token. Vacíos = se usa la app principal.
  META_CRM_APP_SECRET: z.string().optional().default(""),
  META_CRM_VERIFY_TOKEN: z.string().optional().default(""),
  // OAuth "Conectar con Meta" (Login for Business de la app TuBot CRM): el
  // tenant autoriza con un clic, sin pegar tokens. config_id = configuración
  // de login creada en la app (opcional; sin ella se piden scopes sueltos).
  META_CRM_APP_ID: z.string().optional().default(""),
  META_CRM_CONFIG_ID: z.string().optional().default(""),
  /** C1 — configuración de Login for Business SOLO con permisos de mensajería (sin leads ni ads). */
  META_CRM_CONFIG_ID_MESSAGING: z.string().optional().default(""),
  /**
   * C0/C1 — ¿Meta ya aprobó la App Review de mensajería?
   *
   * Mientras sea false, Instagram y Messenger solo reciben los DM de cuentas con rol en la
   * app. El producto tiene que comportarse bien en los dos estados, así que la UI lo dice en
   * vez de prometer algo que Meta todavía no entrega.
   */
  META_MESSAGING_REVIEW_APPROVED: z.coerce.boolean().optional().default(false),

  SCHEDULING_PROVIDER: z.enum(["mock", "clariva"]).default("mock"),
  CLARIVA_BASE_URL: z.string().default("http://localhost:4010"),
  CLARIVA_API_KEY: z.string().default("dev-clariva-key"),
  CLARIVA_WEBHOOK_SECRET: z.string().default("dev-clariva-webhook-secret"),

  WORKER_CONCURRENCY: z.coerce.number().default(5),
  SCHEDULER_POLL_MS: z.coerce.number().default(15000),
  // Cada cuánto se buscan respuestas del bot que quedaron SIN cobrar (un reinicio del
  // worker o un timeout de base se lleva el cargo). Y cuántos minutos se le dan a un turno
  // recién respondido antes de tocarlo, para no pisar el cobro en vivo. Configurables para
  // que el simulador pueda VERIFICAR la recuperación sin esperar 10 minutos.
  AI_CREDITS_RECONCILE_MS: z.coerce.number().default(600_000),
  AI_CREDITS_RECONCILE_GRACIA_MIN: z.coerce.number().default(3),
  // Cada cuánto se cierran las RECARGAS a medias: un cobro que entró y cuyo webhook se
  // perdió deja la tarjeta cobrada y al cliente sin créditos. Configurable por lo mismo.
  RECHARGE_RECONCILE_MS: z.coerce.number().default(600_000),
  MOCK_CLARIVA_PORT: z.coerce.number().default(4010),

  // --- Facturación / pasarela de pago (opcional; mock si vacío) ---
  STRIPE_SECRET_KEY: z.string().optional().default(""),
  STRIPE_WEBHOOK_SECRET: z.string().optional().default(""),
});

export type Env = z.infer<typeof envSchema>;

let cached: Env | undefined;

export function getEnv(): Env {
  if (!cached) {
    const parsed = envSchema.safeParse(process.env);
    if (!parsed.success) {
      const issues = parsed.error.issues
        .map((i) => `  - ${i.path.join(".")}: ${i.message}`)
        .join("\n");
      throw new Error(`Configuración de entorno inválida:\n${issues}`);
    }
    cached = parsed.data;
    if (cached.NODE_ENV === "production") {
      if (cached.JWT_SECRET === "dev-secret-change-me") {
        throw new Error("JWT_SECRET debe definirse en producción");
      }
      if (cached.CREDENTIALS_ENCRYPTION_KEY === "0".repeat(64)) {
        throw new Error("CREDENTIALS_ENCRYPTION_KEY debe definirse en producción");
      }
      // M1 — avisos de seguridad en prod (NO crashean el arranque para no tumbar TuBot,
      // pero deben resolverse): envs que en su default dejan agujeros conocidos.
      const warn = (m: string) => console.error(`⚠️  [config/prod] ${m}`);
      if (!cached.META_APP_SECRET) warn("META_APP_SECRET vacío → la firma del webhook de WhatsApp NO se verifica. Configúralo.");
      if (cached.MOCK_INBOUND_TOKEN === "dev-mock-inbound-token") warn("MOCK_INBOUND_TOKEN en su default público → inyección de inbound simulado posible. Cámbialo.");
      // SUPER_ADMIN_SESSION_SECRET ya no se avisa acá: la API NO ARRANCA sin él en producción
      // (`motivoParaNoArrancarSinSecretoDePlataforma`, L5), y el worker no lo usa.
      if (!cached.SUPER_ADMIN_REQUIRE_MFA) warn("SUPER_ADMIN_REQUIRE_MFA=false → MFA deshabilitado para super admin y operador (bloqueante de auditoría).");
    }
  }
  return cached;
}

/**
 * `appsecret_proof` = HMAC-SHA256 del access_token con el App Secret de Meta, en
 * hex. Meta lo exige en las llamadas server-side a Graph cuando el ajuste
 * "Require app secret proof for server API calls" está activo. Lo enviamos
 * SIEMPRE (aunque el toggle esté apagado; Meta lo acepta sin problema), así el
 * día que se active en el dashboard no se rompe ninguna llamada en producción.
 * Sin App Secret o sin token configurados devuelve "" (no rompe en desarrollo).
 */
export function metaAppSecretProof(accessToken: string, appSecret: string = getEnv().META_APP_SECRET): string {
  if (!appSecret || !accessToken) return "";
  return createHmac("sha256", appSecret).update(accessToken).digest("hex");
}

const GRAPH_META = "https://graph.facebook.com";

/**
 * A DÓNDE VAN LAS LLAMADAS A GRAPH. Siempre a Meta, salvo en el stack de SIMULACIÓN, donde
 * `META_GRAPH_BASE_URL` apunta a un Graph de juguete (`tools/sim/mock-graph.mjs`) para que las
 * pruebas de carga ejerciten conectar páginas, suscribir, enviar y vencer tokens sin tocar Meta.
 *
 * Solo se acepta un host INTERNO —`localhost`, `127.0.0.1` o un nombre de una sola etiqueta como
 * los de Docker (`mock-graph`)—: una variable mal puesta en producción no puede mandar los tokens de
 * los clientes a un dominio de afuera. Cualquier otro valor se ignora y se va a Meta.
 */
export function graphBaseUrl(): string {
  const o = (process.env.META_GRAPH_BASE_URL ?? "").trim().replace(/\/+$/, "");
  if (!o) return GRAPH_META;
  try {
    const host = new URL(o).hostname;
    if (host === "localhost" || host === "127.0.0.1" || /^[a-z0-9-]+$/i.test(host)) return o;
  } catch {
    /* URL inválida: a Meta */
  }
  return GRAPH_META;
}

/** La misma URL de Graph, apuntada a `graphBaseUrl()` (en producción, idéntica). */
export function graphUrl(url: string): string {
  return url.startsWith(GRAPH_META) ? graphBaseUrl() + url.slice(GRAPH_META.length) : url;
}

/**
 * Añade `appsecret_proof` a una URL de Graph (respeta si ya tiene query y es
 * idempotente). Úsalo para llamadas que pasan el token por query string.
 */
export function withAppSecretProof(rawUrl: string, accessToken: string, appSecret?: string): string {
  const url = graphUrl(rawUrl);
  const proof = metaAppSecretProof(accessToken, appSecret);
  if (!proof || url.includes("appsecret_proof=")) return url;
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}appsecret_proof=${proof}`;
}

// El proof debe calcularse con el secret de la APP DUEÑA del token. Con dos
// apps (TuBot principal + TuBot CRM) no sabemos de cuál viene el token de cada
// tenant, así que: probamos con la principal y, si Graph acusa proof inválido,
// reintentamos con la de CRM. El secret ganador se cachea por token.
const proofSecretByToken = new Map<string, string>();

/**
 * fetch a Graph con `appsecret_proof` y fallback entre los secrets de las apps
 * configuradas (principal y TuBot CRM). Reintenta SOLO ante error de proof;
 * cualquier otro error se devuelve tal cual.
 */
export async function fetchGraphWithProof(urlDeMeta: string, accessToken: string, init?: RequestInit): Promise<Response> {
  const rawUrl = graphUrl(urlDeMeta);
  const env = getEnv();
  const secrets = [env.META_APP_SECRET, env.META_CRM_APP_SECRET].filter(Boolean);
  if (secrets.length === 0) return fetch(rawUrl, init);
  const cachedSecret = proofSecretByToken.get(accessToken);
  const order = cachedSecret ? [cachedSecret, ...secrets.filter((s) => s !== cachedSecret)] : secrets;
  let last: Response | undefined;
  for (const secret of order) {
    const res = await fetch(withAppSecretProof(rawUrl, accessToken, secret), init);
    if (res.ok) {
      proofSecretByToken.set(accessToken, secret);
      return res;
    }
    const body = await res
      .clone()
      .json()
      .catch(() => ({}) as any);
    if (!/appsecret_proof/i.test(String((body as any)?.error?.message ?? ""))) return res;
    last = res;
  }
  return last!;
}

// Mapa de marcas (F1): brandOf(org) resuelve textos/links/remitentes por marca.
export * from "./brands.js";
// Rubros + vocabulario del tenant (lo usan la api y el worker; ver industries.ts).
export * from "./industries.js";
// OAuth de Google: permisos por función y app por marca (puro; api + worker).
export * from "./google-oauth.js";
// Un calendario por profesional: forma de la config y a qué calendario va cada cita.
export * from "./google-calendars.js";
// «Continuar con Google»: la app de Google según la marca y la pantalla (puro; ver el archivo).
export * from "./google-signin.js";
