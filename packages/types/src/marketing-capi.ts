/**
 * MEDICIÓN DEL EMBUDO DE CONVERSIA HACIA META (M1) — las reglas puras.
 *
 * Separado del CAPI por tenant a propósito, y es la corrección más importante de esta etapa:
 * hasta ahora los eventos del embudo (`funnel:*`) pasaban por el mismo camino que los eventos de
 * un cliente, así que leían el `metaEventMapping` y el token **del cliente recién creado**. El
 * resultado era que el evento se descartaba (lo normal: el cliente nuevo no tiene Meta
 * configurado) o, peor, **se iba al conjunto de datos de ese cliente**: nuestra adquisición
 * entrenando la campaña publicitaria de otra persona.
 *
 * Los eventos del embudo van SIEMPRE al conjunto de datos de la PLATAFORMA, con la identidad del
 * DUEÑO de la cuenta, y nunca tocan una credencial de tenant.
 *
 * ## Dos decisiones que no se ven en el código y cuestan plata
 *
 * **El valor de `Purchase` va SIN IVA.** Meta optimiza por el valor que recibe: mandándole el
 * precio con IVA le enseña que cada cliente vale un 19 % más de lo que deja, y sube la puja hasta
 * que la campaña deja de ser rentable sin que nada se vea roto.
 *
 * **La deduplicación es por `event_id`.** El navegador y el servidor mandan el MISMO evento a
 * propósito (si uno se pierde —un bloqueador, una pestaña cerrada— queda el otro), y Meta los une
 * por ese id. Sin él, cada conversión se cuenta dos veces y el costo por adquisición que se ve en
 * el panel es la mitad del real.
 */

/**
 * `fbclid` → `fbc`, con el formato que Meta exige: `fb.1.<timestamp ms>.<fbclid>`.
 *
 * El `1` es el «subdomain index» y va fijo en 1 para un dominio como `conversia.cl`. Con el
 * formato mal armado Meta descarta el identificador **en silencio**: el evento llega, la calidad
 * de coincidencia baja y no hay ningún error que lo explique.
 *
 * Hay una segunda copia de esta función en `apps/conversia-web/src/lib/atribucion.ts`, porque esa
 * app se despliega aparte y no comparte paquetes. Las dos pruebas fijan el MISMO literal
 * (`fb.1.1764547200000.abc123`), así que si una cambia de formato la otra falla.
 */
export function fbcDesdeFbclid(fbclid: string, ahoraMs: number): string {
  return `fb.1.${ahoraMs}.${fbclid}`;
}

/** Precio sin IVA, redondeado. Es lo que se le informa a Meta como valor. */
export function valorSinIva(precioConIva: number, ivaPct = 19): number {
  return Math.round(precioConIva / (1 + ivaPct / 100));
}

/**
 * Los hitos del embudo y qué evento de Meta corresponde a cada uno.
 *
 * `eventos` es una lista porque activar un plan vale DOS eventos: `Subscribe` (que es lo que
 * ocurrió) y `Purchase` (que es lo que Meta usa para optimizar por valor). Mandar solo uno deja a
 * la campaña optimizando por la señal equivocada.
 *
 * `unaVez` distingue los hitos que ocurren una sola vez en la vida de una cuenta (registrarse,
 * conectar WhatsApp) de los que se repiten (recargar créditos). Un hito repetible sellado como
 * único solo se informaría la primera vez, y el valor de por vida del cliente que ve Meta
 * quedaría congelado en su primera compra.
 */
export const HITOS_DEL_EMBUDO = {
  /**
   * Armó su bot en `/crear` y quedó el borrador: es el primer paso con intención real.
   *
   * Todavía no hay cuenta ni correo, así que la coincidencia la hacen el `fbp`, la IP y el user
   * agent. Vale la pena igual: el `Lead` del navegador se pierde con cualquier bloqueador, y el
   * del servidor no — van los dos con el mismo `event_id` y Meta los une.
   */
  lead: { eventos: ["Lead"], conValor: false, unaVez: false },
  /** Cuenta creada (registro completado). */
  registro: { eventos: ["CompleteRegistration"], conValor: false, unaVez: true },
  /** El bot respondió su primer mensaje real: el momento en que el producto sirve. */
  bot_activo: { eventos: ["ConversiaBotActivo"], conValor: false, unaVez: true },
  /** Conectó su WhatsApp: el paso que separa «probó» de «lo está usando». */
  whatsapp_conectado: { eventos: ["ConversiaWhatsAppConectado"], conValor: false, unaVez: true },
  /** Plan activado: `Subscribe` es el hecho y `Purchase` es con lo que Meta optimiza. */
  plan_activado: { eventos: ["Subscribe", "Purchase"], conValor: true, unaVez: true },
  /** Recarga de créditos. Se informa CADA VEZ, con idempotencia por la referencia del pago. */
  recarga: { eventos: ["Purchase"], conValor: true, unaVez: false },
  /**
   * Compra pagada en `/precios` ANTES de que exista la cuenta (v3 §6.1).
   *
   * Es el mismo par de eventos que `plan_activado`, pero en ese momento todavía no hay
   * organización: la plata entró y la persona recién va a registrarse. Tiene que ser su propio
   * hito porque el sello de los demás es por organización, y acá no hay ninguna a la que
   * sellar; la idempotencia la da la referencia del pago (su `commerceOrder`).
   *
   * Y tiene que existir: si el evento esperara al registro, una compra pagada que no se reclama
   * —que es justo la que hay que recuperar— no le enseñaría nada a la campaña.
   */
  compra_sin_cuenta: { eventos: ["Subscribe", "Purchase"], conValor: true, unaVez: false },
} as const;

/**
 * Los hitos que ocurren SIN organización, con la identidad en los extras del job.
 *
 * Importa en el transporte: para estos no se busca el dueño de la cuenta (no hay cuenta) ni se
 * consulta el sello en `integration_events`, que está indexado por organización.
 */
export const HITOS_SIN_CUENTA: readonly HitoDelEmbudo[] = ["lead", "compra_sin_cuenta"];

export function esHitoSinCuenta(hito: HitoDelEmbudo): boolean {
  return HITOS_SIN_CUENTA.includes(hito);
}

/**
 * La llave con que se sella un hito en `integration_events`.
 *
 * Un hito de una sola vez se sella con su nombre: una cuenta se registra una vez y basta. Uno
 * repetible se sella con la **referencia del hecho** —la orden de compra en un pago, el id del
 * borrador en un lead—, porque lo que no puede repetirse no es el hito sino *ese* hecho: sellado
 * solo por nombre, la segunda recarga del mismo cliente nunca llegaría a Meta y el valor de por
 * vida que ve la campaña quedaría congelado en la primera compra.
 */
export function llaveDeIdempotencia(hito: HitoDelEmbudo, referencia?: string | null): string {
  if (HITOS_DEL_EMBUDO[hito].unaVez) return hito;
  return hito + ":" + (referencia ?? "").trim();
}

export type HitoDelEmbudo = keyof typeof HITOS_DEL_EMBUDO;

/** Qué contenido se compró, para `custom_data.content_type`. */
export type TipoDeCompra = "plan" | "recarga";

export type MotivoNoEnviar =
  /** El cortafuegos global (`FUNNEL_CAPI_ENABLED`) está apagado. */
  | "apagado"
  /** El interruptor de la pantalla del super admin está apagado. */
  | "interruptor_off"
  /** TuBot no tiene campaña: sus datos no entrenan la de Conversia. */
  | "otra_marca"
  /** Cuenta interna (nuestra, o de un dominio de la lista): no es un cliente. */
  | "cuenta_interna"
  /** Hito único ya informado. */
  | "ya_enviado"
  /** `Purchase` sin valor: enseñaría a Meta que ese público no vale nada. */
  | "sin_valor"
  /** Falta el conjunto de datos de la plataforma. */
  | "sin_dataset"
  /** Hito repetible sin referencia del hecho: no habría con qué deduplicarlo. */
  | "sin_referencia";

export type Veredicto = { enviar: boolean; motivo: "ok" | MotivoNoEnviar };

/**
 * ¿Hay valor cuando el evento lo exige? Compartido por los dos extremos.
 *
 * Un `Purchase` con valor 0 le enseña a Meta que ese público no vale nada, que es peor que no
 * mandar nada.
 */
function faltaElValor(hito: HitoDelEmbudo, valorClp?: number | null): boolean {
  return HITOS_DEL_EMBUDO[hito].conValor && !(valorClp && valorClp > 0);
}

/**
 * EXTREMO 1 — EL EMISOR: ¿corresponde encolar y sellar esta señal?
 *
 * Lo decide quien presencia el hecho (el registro, el cobro, el primer turno del bot) y es quien
 * escribe el sello de idempotencia. Pregunta solo lo que puede contestar sin salir a buscar nada:
 * la bandera de entorno, la marca, el sello y el valor.
 *
 * El orden importa: primero las que son «no, y punto» y después las de estado, para que el motivo
 * que queda registrado sea el más informativo.
 */
export function decidirSenalDelEmbudo(input: {
  /** `FUNNEL_CAPI_ENABLED`: el cortafuegos global. */
  habilitadoPorEnv: boolean;
  brand: string;
  hito: HitoDelEmbudo;
  /** ¿Ya hay sello para la llave de idempotencia de este hito? */
  yaEnviado: boolean;
  valorClp?: number | null;
  /**
   * Referencia única del hecho: la orden de compra en un pago, el id del borrador en un lead.
   * OBLIGATORIA en los hitos repetibles.
   */
  referencia?: string | null;
}): Veredicto {
  if (!input.habilitadoPorEnv) return { enviar: false, motivo: "apagado" };
  if (input.brand !== "conversia") return { enviar: false, motivo: "otra_marca" };
  // Un hito repetible SIN referencia no tiene con qué deduplicarse, y el daño es doble: el mismo
  // `Purchase` se contaría dos veces en cuanto la pasarela reenvíe el aviso —y un valor contado
  // doble le enseña a Meta que ese público paga el doble de lo que paga—, y el `event_id` de
  // respaldo saldría igual para TODOS, así que Meta uniría leads de distintas personas en uno.
  if (!HITOS_DEL_EMBUDO[input.hito].unaVez && !(input.referencia ?? "").trim()) {
    return { enviar: false, motivo: "sin_referencia" };
  }
  if (input.yaEnviado) return { enviar: false, motivo: "ya_enviado" };
  if (faltaElValor(input.hito, input.valorClp)) return { enviar: false, motivo: "sin_valor" };
  return { enviar: true, motivo: "ok" };
}

/**
 * EXTREMO 2 — EL TRANSPORTE: ¿corresponde entregarle esta señal a Meta?
 *
 * Es el worker, al sacar el job de la cola. Pregunta lo que **pudo cambiar** desde que se encoló
 * (el interruptor del panel, la configuración del conjunto de datos) y lo único que el emisor no
 * sabe: si la cuenta es interna, que se decide por el dominio del correo del dueño y obliga a
 * cargarlo.
 *
 * **No vuelve a preguntar el sello.** El emisor lo escribe ANTES de encolar, así que cuando el
 * job llega el sello ya está puesto: consultarlo acá daría «ya enviado» para todo y no saldría ni
 * un evento del embudo — un apagón total y silencioso. La protección contra el doble envío es el
 * sello del emisor más el `event_id`, que Meta deduplica.
 */
export function decidirEntregaDelEmbudo(input: {
  /** `FUNNEL_CAPI_ENABLED`: el cortafuegos global, que pudo apagarse después de encolar. */
  habilitadoPorEnv: boolean;
  /** El interruptor de `platform_settings.marketing.meta.enabled`. */
  habilitadoPorPanel: boolean;
  /** ¿Hay conjunto de datos de plataforma configurado, con token? */
  tieneDataset: boolean;
  brand: string;
  hito: HitoDelEmbudo;
  esCuentaInterna: boolean;
  valorClp?: number | null;
}): Veredicto {
  // Las DOS banderas tienen que estar en ON. La de entorno protege el despliegue entero y la del
  // panel le da al dueño un interruptor que no necesita un deploy — y mandar eventos a Meta es
  // irreversible: entrenan el modelo del conjunto de anuncios y no se pueden borrar.
  if (!input.habilitadoPorEnv) return { enviar: false, motivo: "apagado" };
  if (!input.habilitadoPorPanel) return { enviar: false, motivo: "interruptor_off" };
  if (input.brand !== "conversia") return { enviar: false, motivo: "otra_marca" };
  // Las cuentas internas van ANTES del dataset: no es un problema de configuración, es que esa
  // cuenta no es un cliente y sus eventos le enseñarían a Meta a buscar gente como nosotros.
  if (input.esCuentaInterna) return { enviar: false, motivo: "cuenta_interna" };
  if (!input.tieneDataset) return { enviar: false, motivo: "sin_dataset" };
  if (faltaElValor(input.hito, input.valorClp)) return { enviar: false, motivo: "sin_valor" };
  return { enviar: true, motivo: "ok" };
}

/**
 * ¿Es una cuenta nuestra? PURA.
 *
 * Dos señales: la marca explícita `isInternal` de la organización, y el dominio del correo contra
 * una lista que el dueño mantiene en `platform_settings`. La segunda hace falta porque las cuentas
 * de prueba se crean con correos del equipo y nadie se acuerda de marcarlas.
 */
export function esCuentaInterna(input: {
  isInternal?: boolean | null;
  email?: string | null;
  dominiosInternos: readonly string[];
}): boolean {
  if (input.isInternal === true) return true;
  const email = (input.email ?? "").trim().toLowerCase();
  const arroba = email.lastIndexOf("@");
  if (arroba < 0) return false;
  const dominio = email.slice(arroba + 1);
  return input.dominiosInternos.some((d) => {
    const limpio = d.trim().toLowerCase().replace(/^@/, "");
    return limpio.length > 0 && (dominio === limpio || dominio.endsWith(`.${limpio}`));
  });
}

/** Identidad y atribución de un evento del embudo. Todo opcional: se manda lo que haya. */
export interface IdentidadDelEmbudo {
  /** Correo del DUEÑO de la cuenta (no de un cliente final suyo). */
  email?: string | null;
  /** Teléfono del registro. */
  phone?: string | null;
  /** `external_id` = sha256 del userId. Es lo que une al mismo dueño entre eventos. */
  externalId?: string | null;
  /** Cookie `_fbc` (o derivada de `fbclid`). */
  fbc?: string | null;
  /** Cookie `_fbp`. */
  fbp?: string | null;
  /** IP del request. NUNCA la que manda el cliente. */
  clientIp?: string | null;
  clientUserAgent?: string | null;
  /** País de la cuenta, en minúsculas ("cl"). */
  country?: string | null;
}

/** Datos propios del evento. */
export interface ContextoDelEmbudo {
  /** Rubro, para `content_category`: es lo que permite leer el costo por rubro en Meta. */
  vertical?: string | null;
  valorClp?: number | null;
  tipo?: TipoDeCompra | null;
  /** URL donde ocurrió. Meta la exige con `action_source: "website"`. */
  eventSourceUrl?: string | null;
}

/** El cuerpo de UN evento, listo para `POST /{dataset}/events`. Puro. */
export function construirEventoDelEmbudo(input: {
  eventName: string;
  eventId: string;
  occurredAt: Date;
  identidad: IdentidadDelEmbudo;
  contexto: ContextoDelEmbudo;
  /** Hasheador SHA-256 inyectado: este paquete no depende de `node:crypto`. */
  sha256: (v: string) => string;
}): Record<string, unknown> {
  const { identidad: id, contexto: ctx, sha256 } = input;
  const userData: Record<string, unknown> = {
    ...(id.email ? { em: [sha256(id.email.trim().toLowerCase())] } : {}),
    ...(id.phone ? { ph: [sha256(id.phone.replace(/[^\d]/g, ""))] } : {}),
    ...(id.externalId ? { external_id: [id.externalId] } : {}),
    ...(id.fbc ? { fbc: id.fbc } : {}),
    ...(id.fbp ? { fbp: id.fbp } : {}),
    // IP y user agent van EN CLARO: Meta los pide así y son los que más suben la calidad de
    // coincidencia. Hashearlos los vuelve inútiles.
    ...(id.clientIp ? { client_ip_address: id.clientIp } : {}),
    ...(id.clientUserAgent ? { client_user_agent: id.clientUserAgent } : {}),
    ...(id.country ? { country: [sha256(id.country.trim().toLowerCase())] } : {}),
  };
  const customData: Record<string, unknown> = {
    ...(ctx.vertical ? { content_category: ctx.vertical } : {}),
    ...(ctx.valorClp && ctx.valorClp > 0 ? { value: valorSinIva(ctx.valorClp), currency: "CLP" } : {}),
    ...(ctx.tipo ? { content_type: ctx.tipo } : {}),
    // El nombre de la MARCA, no "TuBot CRM": es lo que Meta muestra como origen del lead.
    lead_event_source: "Conversia",
  };
  return {
    event_name: input.eventName,
    event_time: Math.floor(input.occurredAt.getTime() / 1000),
    // Siempre `website`: el embudo ocurre en conversia.cl. El `system_generated` del CAPI por
    // tenant es para los leads de formulario, que es otra cosa.
    action_source: "website",
    event_id: input.eventId,
    ...(ctx.eventSourceUrl ? { event_source_url: ctx.eventSourceUrl } : {}),
    user_data: userData,
    custom_data: customData,
  };
}

/**
 * El `event_id` de un hito. Es la llave de la deduplicación con el navegador.
 *
 * - `registro` y los hitos del navegador traen el id que generó la página (un uuid), y el API lo
 *   reenvía tal cual: es la única forma de que Meta una los dos.
 * - Los pagos los confirma el webhook, donde no hay navegador: el id sale de la referencia del
 *   hecho (el `commerceOrder`), que ya es única. Cuando un hito manda DOS eventos se les pone un
 *   sufijo, porque Meta deduplica por `event_id` y con el mismo id descartaría el segundo como
 *   repetido.
 */
export function idDeEvento(input: {
  eventName: string;
  /** El que generó el navegador, si lo hay. */
  eventIdDelNavegador?: string | null;
  /** Referencia del hecho: el `commerceOrder` de un pago, el id del borrador de un lead. */
  referencia?: string | null;
  organizationId: string;
  hito: HitoDelEmbudo;
  occurredAt: Date;
}): string {
  if (input.eventIdDelNavegador) return input.eventIdDelNavegador;
  if (input.referencia) {
    const sufijo = input.eventName === "Subscribe" ? "sub" : input.eventName === "Purchase" ? "pur" : input.eventName.toLowerCase();
    return `${input.referencia}:${sufijo}`;
  }
  // Último recurso: sin navegador y sin referencia, el id se arma con la organización y el hito.
  // Solo vale para los hitos de UNA VEZ por cuenta: en un hito repetible este id saldría igual
  // siempre, y Meta uniría hechos distintos en uno. Por eso `decidirSenalDelEmbudo` no deja
  // emitir un hito repetible sin referencia.
  //
  // No lleva la hora exacta para que un reintento del job no genere un id nuevo.
  return `${input.organizationId}:${input.hito}:${input.eventName}`;
}

/**
 * Lo que el API adjunta al job del embudo: atribución y contexto del evento.
 *
 * Vive en los contratos porque lo **escribe** el API y lo **lee** el worker. La IP y el user
 * agent salen del request en el API; el navegador no los manda y no se le creen si lo hiciera.
 */
export interface ExtrasDelEmbudo {
  /** `event_id` que generó el navegador, para que Meta una su evento con el nuestro. */
  eventId?: string | null;
  /** URL donde ocurrió. Meta la exige junto con `action_source: "website"`. */
  eventSourceUrl?: string | null;
  vertical?: string | null;
  /**
   * Referencia única del hecho: el `commerceOrder` de un pago, el id del borrador de un lead. Es
   * el `event_id` de respaldo y la llave de idempotencia de los hitos repetibles.
   *
   * Nunca un valor que sirva como credencial: esto se le manda a Meta. El token del borrador
   * materializa una cuenta, así que va el **id** del borrador, no su token.
   */
  referencia?: string | null;
  tipo?: TipoDeCompra | null;
  fbc?: string | null;
  fbp?: string | null;
  clientIp?: string | null;
  clientUserAgent?: string | null;
  /**
   * Identidad para los hitos SIN cuenta, donde no hay dueño que cargar. Solo se usa en esos: en
   * los demás la identidad es el dueño de la organización y nunca lo que venga en el job.
   */
  email?: string | null;
  phone?: string | null;
}

/** Clave de `platform_settings` donde vive la configuración de medición. */
export const CLAVE_MARKETING_META = "marketing:meta";

/** Configuración de medición de la PLATAFORMA (no de un tenant). */
export interface ConfigMarketingMeta {
  /** Pixel del navegador. Es público: va en el HTML. */
  pixelId: string | null;
  /** Conjunto de datos de la plataforma, para CAPI. */
  datasetId: string | null;
  /** Código de prueba de Events Manager. Solo para los envíos marcados como prueba. */
  testEventCode: string | null;
  /** El interruptor del panel. Tiene que estar en ON **además** de `FUNNEL_CAPI_ENABLED`. */
  enabled: boolean;
  /** Token CAPI CIFRADO (AES-256-GCM, el mismo cifrado de las credenciales). Nunca en claro. */
  tokenCipher: string | null;
  /** Dominios de correo que cuentan como cuenta interna y no se miden. */
  dominiosInternos: string[];
}

/**
 * Lee la configuración de medición de lo que haya guardado, sin confiar en nada. PURA.
 *
 * Todo tolera basura y cae a un valor seguro: `enabled: false` y sin dataset. Un parser estricto
 * que lanza dejaría al worker cayéndose en cada evento si alguien guarda un JSON a medias desde
 * la pantalla — y lo que hay que proteger es el envío, no la lectura.
 */
export function parseConfigMarketingMeta(raw: unknown): ConfigMarketingMeta {
  let o: Record<string, unknown> = {};
  if (typeof raw === "string") {
    try {
      o = (JSON.parse(raw) ?? {}) as Record<string, unknown>;
    } catch {
      o = {};
    }
  } else if (raw && typeof raw === "object") {
    o = raw as Record<string, unknown>;
  }
  const texto = (v: unknown): string | null => {
    const s = typeof v === "string" ? v.trim() : "";
    return s.length > 0 ? s : null;
  };
  const lista = Array.isArray(o.dominiosInternos)
    ? o.dominiosInternos.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim())
    : [];
  return {
    pixelId: texto(o.pixelId),
    datasetId: texto(o.datasetId),
    testEventCode: texto(o.testEventCode),
    // `enabled` solo si es exactamente `true`: un "true" de texto o un 1 no alcanzan para
    // empezar a mandarle eventos irreversibles a Meta.
    enabled: o.enabled === true,
    tokenCipher: texto(o.tokenCipher),
    dominiosInternos: lista,
  };
}

/** ¿Está lista para enviar por CAPI? Dataset, token e interruptor. */
export function puedeEnviarCapi(c: ConfigMarketingMeta): boolean {
  return c.enabled && !!c.datasetId && !!c.tokenCipher;
}

/**
 * L2 (19-dic-2026) — las credenciales de medición son POR MARCA, como las de Flow:
 * `marketing:meta:<marca>`. La clave sin marca (`marketing:meta`) es la de antes y queda de respaldo
 * al leer, para no perder lo que ya estuviera cargado.
 */
export function claveMarketingMetaDeMarca(brand: string): string {
  return `${CLAVE_MARKETING_META}:${(brand || "conversia").trim().toLowerCase()}`;
}

/** De las filas guardadas, la de la marca; si no está, la de antes (sin marca). PURA. */
export function configMarketingMetaDeMarca(filas: ReadonlyArray<{ key: string; value: unknown }>, brand: string): ConfigMarketingMeta {
  const propia = filas.find((f) => f.key === claveMarketingMetaDeMarca(brand));
  const vieja = filas.find((f) => f.key === CLAVE_MARKETING_META);
  return parseConfigMarketingMeta((propia ?? vieja)?.value);
}

/** ¿Faltan las credenciales (conjunto de datos o token)? Entonces el evento espera en la cola. PURA. */
export function faltanCredencialesCapi(c: ConfigMarketingMeta): boolean {
  return !c.datasetId || !c.tokenCipher;
}

/** Meta deja de aceptar eventos de más de 7 días: lo que espera más que eso en la cola, vence. */
export const DIAS_MAXIMOS_EN_LA_COLA_CAPI = 7;

/** La llave de un evento en la cola: el mismo pago nunca se encola ni se manda dos veces. PURA. */
export function llaveDeLaColaCapi(hito: string, referencia: string | null | undefined, organizationId: string | null | undefined): string {
  return `${hito}:${referencia || organizationId || "sin-referencia"}`;
}
