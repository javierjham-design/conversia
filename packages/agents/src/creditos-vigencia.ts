/**
 * CUÁNTO DURA CADA CRÉDITO. Una sola definición, compartida por la API y el worker.
 *
 * Vive aquí y no en cada app a propósito, por el mismo motivo que `AUTO_RECARGA_DEFAULTS`:
 * escrito a mano en los dos lados, el día que alguien cambia uno el otro sigue con el valor
 * viejo y el cliente ve una fecha en la pantalla y otra en el cobro, sin un solo error que lo
 * explique.
 *
 * ## La regla
 *
 * **Lo que viene INCLUIDO en el plan dura LO QUE DURA EL PERÍODO QUE SE PAGÓ** (decisión del
 * dueño, 2026-11-30; extendida con el catálogo v3 el mismo día). Antes rodaba dos meses: lo que
 * no usabas se sumaba al mes siguiente. Ya no — el cupo es del período que se pagó, sean 30, 60
 * o 90 días.
 *
 * **Lo COMPRADO (recargas) sigue durando 12 meses**, y eso no cambia: el cliente lo pagó
 * aparte y no tiene por qué morir con el mes.
 *
 * Las dos reglas juntas funcionan porque el consumo saca primero del lote que vence ANTES
 * (`consumeCreditsInTx` ordena por `expiresAt`): el cupo del plan se gasta antes que una
 * recarga, así que nadie pierde lo comprado por tener saldo del plan sin usar.
 *
 * ## El borde del mes largo
 *
 * **CERRADO el 30-nov-2026 con el catálogo v3.** Antes el cupo se contaba como «periodStart +
 * 30 días», así que en un mes de 31 vencía un día antes de que entrara el del período
 * siguiente: ese día la cuenta atendía con la gracia, no quedaba muda, pero el día existía. Y
 * con períodos de 60 y 90 días el error dejaba de ser un día: un trimestral habría perdido el
 * cupo a los 30 de los 90 que pagó.
 *
 * Ahora `vencimientoDelCupoDelPlan` se ANCLA al `periodEnd` de la suscripción cuando se conoce,
 * que es la fecha exacta en que entra el cupo siguiente. Los días del plan quedan solo como
 * respaldo para cuando no hay suscripción que mirar (una cuenta sin período todavía).
 */

/**
 * Días que dura el cupo del plan cuando NO se sabe su período: el valor de siempre.
 *
 * Dejó de ser «la regla» para ser el respaldo. La regla es el período del plan (30/60/90), y
 * la fecha exacta es el `periodEnd` de la suscripción.
 */
export const PLAN_DIAS_DE_VIGENCIA = 30;

/**
 * Días del período de un plan. 30 si el plan no lo declara, que es lo que valía todo antes del
 * catálogo v3 (y lo que la migración dejó por defecto en la columna).
 */
export function diasDeVigenciaDelPlan(plan: { periodDays?: unknown } | null | undefined): number {
  const n = Number(plan?.periodDays);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : PLAN_DIAS_DE_VIGENCIA;
}

/** Meses que duran los créditos COMPRADOS (recargas y packs). */
export const COMPRA_MESES_DE_VIGENCIA = 12;

/**
 * Con cuántos días de antelación se avisa el cobro de la RENOVACIÓN del plan. Lo cumple el
 * worker (`renovacion-aviso.ts`) y lo promete la pantalla de Cobros: vive acá para que las dos
 * puntas lean el mismo número (vivía solo en el worker y el panel lo tenía escrito a mano).
 */
export const DIAS_DE_AVISO_DE_RENOVACION = 10;

/**
 * Con cuántos días de antelación un lote cuenta como «vence pronto».
 *
 * Con el cupo del plan venciendo a los 30 días, un horizonte de un mes mostraría SIEMPRE el
 * saldo entero y no diría nada útil. Una semana sí es accionable: da tiempo a usarlo o a
 * decidir si conviene recargar.
 */
export const DIAS_PARA_VENCER_PRONTO = 7;

const DIA_MS = 86_400_000;

/**
 * Cuándo vence el cupo del plan acreditado al empezar un período.
 *
 * Con `periodEnd` vence EXACTAMENTE ahí: es el instante en que entra el cupo siguiente, así que
 * no queda ni un hueco ni un solape. Sin `periodEnd` —una cuenta que todavía no tiene período—
 * se cuentan los días del plan desde el inicio.
 *
 * `periodEnd` se ignora si no es posterior al inicio: una fecha invertida (un dato viejo, un
 * período ya cerrado) haría nacer el lote ya vencido, o sea acreditar 1.200 créditos que nadie
 * puede gastar. Ante un dato incoherente, los días del plan.
 */
export function vencimientoDelCupoDelPlan(
  periodStart: Date,
  periodDays: number = PLAN_DIAS_DE_VIGENCIA,
  periodEnd?: Date | null,
): Date {
  if (periodEnd && periodEnd.getTime() > periodStart.getTime()) return new Date(periodEnd.getTime());
  const dias = Number.isFinite(periodDays) && periodDays > 0 ? Math.floor(periodDays) : PLAN_DIAS_DE_VIGENCIA;
  return new Date(periodStart.getTime() + dias * DIA_MS);
}

/** Cuándo vence una compra hecha en esa fecha. */
export function vencimientoDeLoComprado(comprado: Date): Date {
  const x = new Date(comprado);
  x.setUTCMonth(x.getUTCMonth() + COMPRA_MESES_DE_VIGENCIA);
  return x;
}

/** Desde cuándo un lote cuenta como «vence pronto», mirando desde `ahora`. */
export function horizonteDeVencimiento(ahora: Date): Date {
  return new Date(ahora.getTime() + DIAS_PARA_VENCER_PRONTO * DIA_MS);
}
