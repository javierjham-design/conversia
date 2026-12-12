/**
 * CRE 1 — FÓRMULA DE CRÉDITOS IA (pura, sin I/O).
 *
 * Unidad de cobro de Conversia: el cliente ve "respuestas de mi bot" y por dentro se
 * calcula con los tokens reales de la respuesta y el modelo que efectivamente la generó
 * (`docs/MODELO_COBRO_CREDITOS_IA.md` §4):
 *
 *     créditos = peso_del_modelo × máx(1, techo(tokens_del_turno / TOKENS_POR_CRÉDITO))
 *
 * `tokens_del_turno` son TODOS los tokens de la vuelta del agente: la llamada principal,
 * las rondas de herramientas y cualquier clasificación. El orquestador ya los acumula en
 * `result.usage`, así que acá llega una sola suma.
 *
 * POR QUÉ ES PURA: la debita el worker, la muestra el super admin (peso por agente) y la
 * usará el estimador del panel. Una sola implementación, un solo lugar donde equivocarse.
 *
 * LOS VALORES NO VIVEN ACÁ. `CREDIT_POLICY_SEED` es la SEMILLA que se escribe en
 * `platform_settings.aiCredits` (ver `packages/database/scripts/seed-ai-credits-policy.mjs`);
 * en caliente la política vigente SIEMPRE se lee de esa fila, así el dueño cambia pesos y
 * umbrales sin tocar código ni desplegar. La semilla queda en el repo solo para que un
 * entorno nuevo (o el sim) arranque con los valores calibrados del §4 en vez de con nada.
 */

/** Nivel de IA que ve el cliente. Es una ETIQUETA; lo que cobra es `credits`. */
export type AiLevel = "standard" | "plus" | "advanced" | "premium";

export interface ModelCreditWeight {
  level: AiLevel;
  /** Créditos por respuesta normal (un bloque de tokens) con este modelo. */
  credits: number;
}

export interface CreditPolicy {
  /** Tamaño del bloque: cada bloque de tokens del turno cuesta un peso completo. */
  tokensPerCredit: number;
  /** Peso por modelo exacto (el que respondió, no el configurado). */
  models: Record<string, ModelCreditWeight>;
  /**
   * HISTÓRICO, ya NO se usa para cobrar (prelanzamiento, 12-dic-2026). Se conserva en el tipo
   * y en la fila de `platform_settings` por compatibilidad. Un modelo fuera de `models` se
   * cobra con el peso del configurado o del `defaultModel` (ver `pesoDeRespaldo`).
   */
  unknownModel: ModelCreditWeight;
  /** Créditos de gracia: el bot sigue respondiendo en negativo hasta acá (§6). */
  graceCredits: number;
  /**
   * Modelo con el que NACE todo bot de cliente (§4, "quién elige el modelo"). Vive acá y
   * no en el código para que el equipo de Conversia pueda cambiarlo sin desplegar; el
   * cliente no lo elige nunca.
   */
  defaultModel: string;
}

/**
 * Semilla calibrada con los costos REALES de producción del 25-jul al 26-oct-2026
 * (§7, medidos por el dueño) para que un crédito nos cueste ~$2 CLP con cualquier modelo:
 *
 *   | nivel     | modelo            | costo real por respuesta | créditos |
 *   | standard  | gpt-4o-mini       | ~$1,9 CLP                |        1 |
 *   | plus      | claude-haiku-4-5  | ~$7,8 CLP                |        4 |
 *   | advanced  | gpt-4o            | ~$24 CLP                 |       12 |
 *   | advanced  | claude-sonnet-4-6 | ~$42 CLP (estimado)      |       20 |
 *   | premium   | claude-opus-*     | ~$100 CLP                |       50 |
 *
 * `claude-fable-5` no estaba en la tabla del dueño: por precio de lista es ~2× Opus, así
 * que entra como premium con el mismo peso (a la mezcla de tokens mediana sale ~$1,9 por
 * crédito, dentro de la meta). Premium NO se ofrece en autoservicio.
 */
export const CREDIT_POLICY_SEED: CreditPolicy = {
  tokensPerCredit: 20_000,
  models: {
    "gpt-4o-mini": { level: "standard", credits: 1 },
    "claude-haiku-4-5": { level: "plus", credits: 4 },
    "gpt-4o": { level: "advanced", credits: 12 },
    "claude-sonnet-4-6": { level: "advanced", credits: 20 },
    "claude-opus-4-6": { level: "premium", credits: 50 },
    "claude-opus-4-7": { level: "premium", credits: 50 },
    "claude-opus-4-8": { level: "premium", credits: 50 },
    "claude-fable-5": { level: "premium", credits: 50 },
  },
  unknownModel: { level: "premium", credits: 50 },
  graceCredits: 100,
  defaultModel: "gpt-4o-mini",
};

/** El nivel premium no se puede elegir en planes de autoservicio (§4). */
export const SELF_SERVE_LEVELS: AiLevel[] = ["standard", "plus", "advanced"];

/**
 * Defaults de la RECARGA AUTOMÁTICA en Créditos IA (§6), editables por el cliente.
 *
 * Viven acá, en un solo lugar, porque los necesitan el api (para mostrar y guardar la
 * configuración) y el worker (para decidir el cobro). Estaban escritos a mano en los dos y
 * repetirlos una tercera vez es cómo aparecen las contradicciones: el 28-oct hubo que
 * arreglar una pantalla que prometía 238 conversaciones mientras el medidor decía 111,
 * exactamente por tener el mismo número en dos sitios.
 *
 * El tope son **10 recargas** al mes (28-oct-2026). Antes eran 3, y con el consumo real de
 * Digital-Dent en septiembre —que necesita 7— el tope viejo habría cortado el servicio a
 * mitad de mes justo al cliente que más paga. Si cambia el precio de la recarga en
 * `seeds/creditos-catalogo.json`, este número tiene que seguirlo; hay un test que lo exige.
 */
/**
 * Prefijo del `commerceOrder` de un cobro de RECARGA automática.
 *
 * Separa los cobros de recarga de los de la mensualidad, que viven en la misma tabla y van
 * a la misma tarjeta: el motor de suscripciones los excluye por este prefijo (si los viera,
 * al confirmarse una recarga le renovaría el mes GRATIS al cliente) y el webhook de la
 * pasarela los cierra por este prefijo (y solo esos: pisar un intento de suscripción le
 * robaría al motor la renovación del período).
 *
 * Vive acá porque lo necesitan el worker —que emite el cobro— y el api —que recibe la
 * confirmación—. Mientras estuvo escrito solo en el worker, el api no podía reconocerlos y
 * por eso ningún intento de recarga se cerraba nunca.
 */
export const PREFIJO_ORDEN_RECARGA = "rec-";

export const AUTO_RECARGA_DEFAULTS = {
  /** Dispara cuando quedan menos de estos créditos. */
  umbralCreditos: 50,
  /** Para las cuentas que todavía cobran por conversación (unidad vieja). */
  conversaciones: { umbral: 20, topeMensualClp: 40_000 },
} as const;

/**
 * RECARGAS AL MES QUE AUTORIZA EL TOPE POR DEFECTO.
 *
 * Bajó de 10 a 2 el 30-nov-2026, con el catálogo v3. El 10 venía de que el consumo real de
 * Digital-Dent en septiembre necesitaba 7 recargas, y dejar el tope ahí evitaba cortarle el
 * servicio a mitad de mes. Pero el tope por defecto no es para el cliente excepcional: son
 * hasta $349.900 al mes cobrados a una tarjeta sin que nadie los mire, de fábrica, al cliente
 * que no sabe que existe la pantalla. El que de verdad necesita siete las sube a mano —y
 * ahora, además, el aviso de tope alcanzado se lo pide— y el techo sigue siendo
 * `MAX_RECARGAS_MES`.
 */
export const RECARGAS_POR_DEFECTO = 2;

/** M3.2 — dias de prueba cuando el plan no los declara. El plan manda; esto es el piso. */
export const DIAS_DE_PRUEBA_POR_DEFECTO = 7;

/**
 * M3.2 — LOS DIAS QUE LE QUEDAN DE PRUEBA. PURA.
 *
 * La necesitan las DOS puntas: el worker, para vencerla, y el API, para que el panel y Convi
 * digan «te quedan X dias». Con una copia en cada lado, uno vence a los 7 y el otro muestra 8 —
 * y el cliente ve un numero que no se cumple.
 *
 * `null` cuando no hay plazo (la prueba todavia no se estampo). Se redondea HACIA ARRIBA: a
 * quien le faltan 6 horas se le dice «1 dia», no «0 dias», porque cero suena a vencida y
 * todavia puede usarla.
 */
export function diasDePruebaRestantes(input: { trialStartedAt?: string | null; trialDays?: number | null; ahora: Date }): number | null {
  if (!input.trialStartedAt) return null;
  const inicio = new Date(input.trialStartedAt).getTime();
  if (!Number.isFinite(inicio)) return null;
  const dias = input.trialDays && input.trialDays > 0 ? input.trialDays : DIAS_DE_PRUEBA_POR_DEFECTO;
  return Math.max(0, Math.ceil((inicio + dias * 86_400_000 - input.ahora.getTime()) / 86_400_000));
}

/**
 * M3.1 — EL REGALO DE BIENVENIDA SALE DEL CATALOGO. PURA.
 *
 * `features.signupGiftCredits` del plan de prueba. Si falta, devuelve `null` en vez de inventar
 * un numero: la pantalla de creditos mostraba `|| 30` escrito a mano, asi que una cuenta de
 * creditos (que regala 200) veia **«200 de 30»** — una barra pasada de largo, con el total
 * equivocado, y nadie habria sabido de donde salia el 30.
 *
 * `null` obliga a quien llama a decidir: la pantalla no dibuja la barra y el aviso no promete una
 * cifra. Un total equivocado es peor que ningun total, porque el cliente lo cree.
 */
export function regaloDeBienvenida(features: unknown): number | null {
  const n = Number(((features ?? {}) as Record<string, unknown>).signupGiftCredits);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

/**
 * Tope mensual POR DEFECTO, en pesos: `RECARGAS_POR_DEFECTO` recargas del plan del cliente.
 *
 * Dejó de ser un número fijo porque con el catálogo v3 cada plan tiene SU recarga a SU precio
 * ($34.990 el mensual y el bimestral, $24.990 el trimestral). Un tope fijo de $249.900
 * significaba nueve recargas para uno y diez para otro: el mismo número en pesos autoriza una
 * cantidad distinta de cobros según el plan, que no es lo que el cliente entiende cuando
 * acepta «dos recargas al mes».
 */
export function topeMensualPorDefecto(precioRecargaClp: number): number {
  return RECARGAS_POR_DEFECTO * Math.max(0, Math.round(precioRecargaClp));
}

/**
 * TECHO del tope mensual: como máximo estas recargas del pack elegido, al mes.
 *
 * El tope lo pone el cliente, y hasta ahora lo único que lo limitaba del lado del servidor
 * era un `max(100000000)` del validador: un error de la pantalla, un decimal de más escrito a
 * mano o una llamada directa a la API dejaban autorizados **cien millones de pesos** de
 * cobros automáticos a su tarjeta. El tope es una protección del cliente, así que no puede
 * depender de que el cliente escriba bien.
 *
 * Es el 10 de la decisión del 28-oct (el consumo real de Digital-Dent en septiembre necesita
 * 7 recargas; con el tope viejo de 3 se le cortaba el servicio a mitad de mes). Desde el
 * catálogo v3 ya NO coincide con el default, que son `RECARGAS_POR_DEFECTO` (2): este es el
 * máximo que el cliente puede autorizar, aquel es con cuánto empieza. Expresado en recargas y
 * no en pesos para que siga valiendo con recargas de otro precio.
 */
export const MAX_RECARGAS_MES = 10;

export interface ModelWeightLookup extends ModelCreditWeight {
  /** false = el modelo no está en la política: se cobra con el peso de respaldo y hay que alertar. */
  known: boolean;
}

/**
 * ¿El modelo tiene tarifa (peso en créditos) en la política?
 *
 * Solo cuentan las claves PROPIAS de `models`: con un `policy.models[clave]` a secas, un
 * modelo llamado `constructor` o `toString` «existía» —devolvía la función heredada de
 * Object— y el turno se cobraba `NaN` créditos.
 */
export function modeloConTarifa(model: string | null | undefined, policy: CreditPolicy = CREDIT_POLICY_SEED): boolean {
  const key = (model ?? "").trim();
  return key !== "" && Object.prototype.hasOwnProperty.call(policy.models, key);
}

/**
 * Peso con el que se cobra un modelo SIN TARIFA: el del `defaultModel` de la política (hoy
 * gpt-4o-mini, 1 crédito). Si la fila trae un `defaultModel` que tampoco está en `models`,
 * el estándar de la semilla: nunca un número inventado ni el premium.
 *
 * Antes era `unknownModel` = premium, 50 créditos: un nombre mal escrito en el Super Admin o
 * un modelo nuevo del proveedor le vaciaba los 400 créditos del plan mensual a un cliente en
 * 8 respuestas, y la única señal era una excepción que llegaba después del cobro.
 */
export function pesoDeRespaldo(policy: CreditPolicy = CREDIT_POLICY_SEED): ModelCreditWeight {
  const def = (policy.defaultModel ?? "").trim();
  if (modeloConTarifa(def, policy)) return { ...policy.models[def]! };
  return { ...CREDIT_POLICY_SEED.models[CREDIT_POLICY_SEED.defaultModel]! };
}

/** Peso de un modelo. Sin tarifa → el peso de respaldo con `known: false`, y el caller alerta. */
export function weightOfModel(model: string, policy: CreditPolicy = CREDIT_POLICY_SEED): ModelWeightLookup {
  const key = (model ?? "").trim();
  if (modeloConTarifa(key, policy)) return { ...policy.models[key]!, known: true };
  return { ...pesoDeRespaldo(policy), known: false };
}

export interface TurnCredits {
  /** Créditos a debitar por este turno. 0 = no hubo llamada a la IA (no se cobra). */
  credits: number;
  /** Bloques de tokens cobrados (1 en una respuesta normal). */
  blocks: number;
  level: AiLevel;
  /** Peso del modelo (créditos por bloque). */
  weight: number;
  /** false → alerta al super admin: el modelo que respondió no tiene peso en la política. */
  modelKnown: boolean;
}

/**
 * Créditos de UN turno del agente.
 *
 * CERO TOKENS = CERO CRÉDITOS: un turno que no llegó a llamar al modelo (proveedor caído,
 * modo degradado, respuesta escrita por una persona) no se cobra. El `máx(1, …)` de la
 * fórmula es el piso de una respuesta REAL, no un cargo mínimo por intentarlo; sin esta
 * guarda, cada caída del proveedor le cobraría créditos al cliente por respuestas que
 * nunca existieron.
 */
export function creditsForTurn(input: {
  model: string;
  tokens: number;
  policy?: CreditPolicy;
}): TurnCredits {
  const policy = input.policy ?? CREDIT_POLICY_SEED;
  const w = weightOfModel(input.model, policy);
  const tokens = Math.max(0, Math.floor(Number(input.tokens) || 0));
  if (tokens <= 0) {
    return { credits: 0, blocks: 0, level: w.level, weight: w.credits, modelKnown: w.known };
  }
  const per = Math.max(1, Math.floor(policy.tokensPerCredit) || CREDIT_POLICY_SEED.tokensPerCredit);
  const blocks = Math.max(1, Math.ceil(tokens / per));
  return { credits: w.credits * blocks, blocks, level: w.level, weight: w.credits, modelKnown: w.known };
}

export interface TurnCreditsConRespaldo extends TurnCredits {
  /**
   * true = respondió un modelo MÁS CARO que el configurado porque nuestro respaldo entró.
   * El sobrecosto lo absorbemos nosotros: se cobra con el peso del configurado.
   */
  respaldo: boolean;
  /**
   * ¿El modelo CONFIGURADO tiene tarifa? `null` = no vino configurado. `false` también es
   * alerta: un agente apuntando a un modelo sin tarifa es justo lo que hay que corregir, aunque
   * el router haya terminado respondiendo con otro.
   */
  configuredKnown: boolean | null;
}

/**
 * Créditos de un turno cuando el modelo que RESPONDIÓ no es el que estaba CONFIGURADO.
 *
 * Pasa cuando el router cae al modelo de respaldo porque el proveedor configurado no está
 * —entre el 24 y el 29 de octubre estuvimos cinco días con la clave de OpenAI revocada y los
 * bots respondiendo con Haiku—. Cobrar con el peso del modelo que respondió significa
 * cobrarle al cliente CUATRO veces más por una caída nuestra: él configuró gpt-4o-mini (peso
 * 1) y recibió Haiku (peso 4) sin pedirlo y sin enterarse.
 *
 * La regla es el peso MENOR de los dos. Nunca cobra más que lo configurado (el respaldo lo
 * pagamos nosotros) ni más que lo que respondió (si al cliente le toca un modelo más barato
 * que el que tiene configurado, paga el barato). Los tokens y el costo en dólares se
 * registran REALES: lo que se ajusta es el precio al cliente, no la contabilidad.
 *
 * MODELO SIN TARIFA (prelanzamiento, 12-dic-2026). Hasta acá, si el que respondió no estaba
 * en la política se cobraba PREMIUM (50 créditos) y se alertaba: «entre regalar y cobrar de
 * más con una alerta encima, la alerta». Pero la alerta llegaba DESPUÉS del cobro, y el cobro
 * de más lo paga un cliente que no eligió el modelo —lo fija la plataforma—: con un nombre mal
 * escrito en el Super Admin, el plan mensual se le iba en 8 respuestas. Ahora:
 *
 *   - Respondió un modelo sin tarifa → se cobra con el peso del CONFIGURADO si lo tiene; si
 *     tampoco, con el del `defaultModel` de la política (`pesoDeRespaldo`).
 *   - El configurado no tiene tarifa → para la regla del menor vale como el `defaultModel`.
 *   - `modelKnown` / `configuredKnown` siguen en `false` para que la excepción salga igual: lo
 *     que se corrige es el modelo del agente, no el cobro.
 *
 * El nombre fuera de la política además se rechaza al configurarlo (Super Admin), así que
 * esto es la red de abajo, no la primera defensa.
 */
export function creditsForTurnConRespaldo(input: {
  /** Modelo que el agente tiene configurado. Vacío o ausente = no se sabe (no se ajusta). */
  configuredModel?: string | null;
  /** Modelo que efectivamente respondió. */
  respondedModel: string;
  tokens: number;
  policy?: CreditPolicy;
}): TurnCreditsConRespaldo {
  const policy = input.policy ?? CREDIT_POLICY_SEED;
  // Sin tarifa, `weightOfModel` ya devuelve el peso de respaldo (el del defaultModel).
  const respondio = weightOfModel(input.respondedModel, policy);
  const configurado = input.configuredModel?.trim() ? weightOfModel(input.configuredModel, policy) : null;
  const base = creditsForTurn({ model: input.respondedModel, tokens: input.tokens, policy });
  const configuredKnown = configurado ? configurado.known : null;
  const conPeso = (w: ModelCreditWeight, respaldo: boolean): TurnCreditsConRespaldo => ({
    ...base,
    credits: w.credits * base.blocks,
    level: w.level,
    weight: w.credits,
    respaldo,
    configuredKnown,
  });
  if (base.credits <= 0 || !configurado) return { ...base, respaldo: false, configuredKnown };
  // Lo que respondió no se sabe tasar: manda el configurado (o el respaldo, si tampoco tiene).
  if (!respondio.known) return conPeso(configurado, false);
  // El peso MENOR de los dos: el respaldo del router no lo paga el cliente.
  if (configurado.credits < respondio.credits) return conPeso(configurado, true);
  return { ...base, respaldo: false, configuredKnown };
}

function positiveInt(v: unknown, fallback: number): number {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function parseWeight(v: unknown, fallback: ModelCreditWeight): ModelCreditWeight {
  const o = (v ?? {}) as Record<string, unknown>;
  const level = typeof o.level === "string" && isLevel(o.level) ? o.level : fallback.level;
  return { level, credits: positiveInt(o.credits, fallback.credits) };
}

function isLevel(v: string): v is AiLevel {
  return v === "standard" || v === "plus" || v === "advanced" || v === "premium";
}

/**
 * Lee la política desde el JSON de `platform_settings.aiCredits`, campo por campo y
 * tolerante: cualquier valor ausente o corrupto cae a la semilla. Una fila mal editada a
 * mano no puede dejar el cobro en 0 (regalaríamos el servicio) ni en NaN (bloquearía a
 * todos los clientes); lo peor que pasa es que se cobre con los valores calibrados.
 */
export function parseCreditPolicy(raw: unknown): CreditPolicy {
  const o = (raw ?? {}) as Record<string, unknown>;
  const models: Record<string, ModelCreditWeight> = { ...CREDIT_POLICY_SEED.models };
  const rawModels = (o.models ?? {}) as Record<string, unknown>;
  if (rawModels && typeof rawModels === "object") {
    for (const [model, v] of Object.entries(rawModels)) {
      if (!model.trim()) continue;
      models[model] = parseWeight(v, models[model] ?? CREDIT_POLICY_SEED.unknownModel);
    }
  }
  const defaultModel = typeof o.defaultModel === "string" && o.defaultModel.trim() ? o.defaultModel.trim() : CREDIT_POLICY_SEED.defaultModel;
  return {
    tokensPerCredit: positiveInt(o.tokensPerCredit, CREDIT_POLICY_SEED.tokensPerCredit),
    models,
    unknownModel: parseWeight(o.unknownModel, CREDIT_POLICY_SEED.unknownModel),
    graceCredits: positiveInt(o.graceCredits, CREDIT_POLICY_SEED.graceCredits),
    defaultModel,
  };
}
