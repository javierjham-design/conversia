/**
 * CRE 2 — QUÉ PLAN DE PREPAGO ESTÁ EN VENTA, en un solo lugar.
 *
 * Conversia tiene dos modelos de prepago conviviendo: el viejo por CONVERSACIÓN
 * (`conversia_v2_base`) y el nuevo de CRÉDITOS IA (`conversia_creditos_base`). El go-live
 * apaga uno y enciende el otro, así que "cuál es el plan de prepago" es una pregunta con
 * respuesta cambiante — y por eso tiene que preguntarse una sola vez.
 *
 * Antes no era así: `v2-migrate` ya elegía el plan ACTIVO (créditos si estaba encendido),
 * pero `v2-simulator` leía `conversia_v2_base` escrito a mano. El día del go-live eso dejó
 * al cliente V1 mirando un estimado de "$18.900 + $219 por conversación extra" al lado de
 * un botón que lo iba a dejar en "$24.990 con 300 créditos". El precio prometido no era el
 * que se iba a cobrar, que es exactamente lo que no se puede hacer.
 *
 * Lo ata `apps/api/test/simulador-grandfathering.spec.ts`.
 */

/** Lo mínimo que se necesita de un plan para cotizarlo. */
export type PlanPrepago = {
  code: string;
  active: boolean;
  priceClp: unknown;
  priceUsd: unknown;
  features: unknown;
  /** v3 — días que dura el período (30/60/90). Ausente en los planes legados: valen 30. */
  periodDays?: unknown;
};

/** Días del período de un plan. 30 si no lo declara, que es lo que valía todo hasta v3. */
export function diasDelPeriodo(plan: PlanPrepago): number {
  const n = Number(plan.periodDays);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 30;
}

/**
 * CUÁNDO TERMINA EL PERÍODO que se acaba de pagar.
 *
 * Vive acá, pura, y no dentro de `activate()`, por dos razones: es la cuenta de la que dependen
 * el próximo cobro, el `validUntil` de la cuenta y el vencimiento del cupo de créditos —las tres
 * cosas que dejan al bot mudo si se calculan distinto— y es lo único de `activate()` que se
 * puede probar sin levantar media aplicación.
 *
 * La cadencia ANUAL legada se mide en meses de calendario: ahí «un año» quiere decir la misma
 * fecha del año siguiente. Todo lo demás se mide en DÍAS, que es como el catálogo v3 define los
 * períodos (30/60/90). Medir «dos meses» en meses significa entregar 59, 60, 61 o 62 días de
 * servicio por la misma plata según en qué mes caiga.
 */
export function finDelPeriodo(periodStart: Date, plan: PlanPrepago, interval: string): Date {
  if (interval === "yearly") {
    const x = new Date(periodStart);
    x.setMonth(x.getMonth() + 12);
    return x;
  }
  return new Date(periodStart.getTime() + diasDelPeriodo(plan) * 86_400_000);
}

/** Unidad en la que cobra el plan de prepago que está en venta. */
export type UnidadPrepago = "conversation" | "credit";

/**
 * Los TRES planes de Créditos IA del catálogo v3, EN ORDEN DE PERÍODO (30/60/90 días).
 *
 * El orden importa: es el que decide cuál se cotiza cuando hay que mostrar UN precio y el
 * mensual está apagado. El catálogo quedó cerrado en estos tres (decisión del dueño del
 * 30-nov-2026): no hay packs de volumen ni se agregan planes, y el test del catálogo lo exige.
 */
export const PLANES_CREDITOS = [
  "conversia_creditos_base", // Mensual, 30 días — el plan de ENTRADA
  "conversia_creditos_bimestral", // 60 días
  "conversia_creditos_trimestral", // 90 días
] as const;

/**
 * El plan de ENTRADA de Créditos IA: el mensual. Conserva el código `..._base` a propósito —
 * hay suscripciones vivas apuntando a él y renombrarlo las dejaría sin plan.
 */
export const PLAN_CREDITOS = PLANES_CREDITOS[0];
export const PLAN_CONVERSACIONES = "conversia_v2_base";

type LectorDePlanes = {
  plan: { findUnique: (args: { where: { code: string } }) => Promise<PlanPrepago | null> };
};

/**
 * El plan de prepago que HOY se puede contratar, con su unidad. `null` si ninguno de los
 * dos está activo (el dueño todavía no encendió nada): en ese caso no hay nada que cotizar
 * ni a dónde migrar, y quien pregunte tiene que decirlo en vez de inventar un precio.
 *
 * Prioridad: Créditos IA primero. Es el mismo orden que `TRIAL_PLAN_CODES` de
 * `auth.service.ts`, para que "a qué plan entra una cuenta nueva" y "a qué plan migra una
 * cuenta vieja" no puedan apuntar a modelos distintos.
 */
export async function planDePrepagoEnVenta(
  db: LectorDePlanes,
): Promise<{ plan: PlanPrepago; unit: UnidadPrepago } | null> {
  // v3 — se recorren los TRES planes de créditos en orden de período, no solo el mensual.
  // Si el dueño enciende el trimestral y todavía no el mensual, «el plan en venta» es el
  // trimestral: mirar un único código devolvía null y el simulador le decía al cliente que no
  // había nada que contratar habiendo un plan a la venta.
  for (const code of PLANES_CREDITOS) {
    const p = await db.plan.findUnique({ where: { code } }).catch(() => null);
    if (p?.active === true) return { plan: p, unit: "credit" };
  }
  const conversaciones = await db.plan.findUnique({ where: { code: PLAN_CONVERSACIONES } }).catch(() => null);
  if (conversaciones?.active === true) return { plan: conversaciones, unit: "conversation" };
  return null;
}

/**
 * TODOS los planes de prepago en venta, ordenados por período.
 *
 * Es lo que necesita una página de precios o el bot vendedor: los tres planes para elegir, no
 * «el» plan. `planDePrepagoEnVenta` sigue existiendo aparte porque el simulador y la migración
 * necesitan exactamente uno —hay que cotizarle UN precio al cliente que migra— y un guardián
 * del test de grandfathering exige que esos tres bloques lo resuelvan por ese helper.
 */
export async function planesDePrepagoEnVenta(
  db: LectorDePlanes,
): Promise<{ planes: PlanPrepago[]; unit: UnidadPrepago } | null> {
  const creditos: PlanPrepago[] = [];
  for (const code of PLANES_CREDITOS) {
    const p = await db.plan.findUnique({ where: { code } }).catch(() => null);
    if (p?.active === true) creditos.push(p);
  }
  if (creditos.length > 0) {
    return { planes: creditos.sort((a, b) => diasDelPeriodo(a) - diasDelPeriodo(b)), unit: "credit" };
  }
  const conversaciones = await db.plan.findUnique({ where: { code: PLAN_CONVERSACIONES } }).catch(() => null);
  if (conversaciones?.active === true) return { planes: [conversaciones], unit: "conversation" };
  return null;
}

/** Cuánto trae incluido el plan al mes, en SU unidad. */
export function incluidoDelPlan(plan: PlanPrepago, unit: UnidadPrepago): number {
  const f = (plan.features ?? {}) as Record<string, unknown>;
  const n = Number(unit === "credit" ? f.aiCreditsIncluded : f.conversationsIncluded);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * Cortesía del primer mes al migrar, leída del PLAN y no del código: el catálogo de
 * créditos pone 1.000 y el de conversaciones 100, y un "100" escrito a mano regalaría diez
 * veces menos de lo que corresponde el día del cambio.
 */
export function cortesiaDelPlan(plan: PlanPrepago): number {
  const n = Number(((plan.features ?? {}) as Record<string, unknown>).migrationCourtesyCredits);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 100;
}
