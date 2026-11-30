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
 * **Lo que viene INCLUIDO en el plan dura 30 días desde que se acreditó** (decisión del dueño,
 * 2026-11-30). Antes rodaba dos meses: lo que no usabas se sumaba al mes siguiente. Ya no — el
 * cupo del plan es del mes que se pagó.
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
 * En un mes de 31 días el cupo vence un día antes de que entre el del período siguiente. Ese
 * día la cuenta sigue atendiendo con la gracia (se descuenta de la acreditación siguiente), así
 * que no deja al bot mudo — pero el día existe. Si se prefiere que el cupo dure hasta el fin
 * del período, hay que anclarlo al `periodEnd` de la suscripción en vez de a estos 30 días.
 */

/** Días que dura el cupo INCLUIDO en el plan, contados desde que se acreditó. */
export const PLAN_DIAS_DE_VIGENCIA = 30;

/** Meses que duran los créditos COMPRADOS (recargas y packs). */
export const COMPRA_MESES_DE_VIGENCIA = 12;

/**
 * Con cuántos días de antelación un lote cuenta como «vence pronto».
 *
 * Con el cupo del plan venciendo a los 30 días, un horizonte de un mes mostraría SIEMPRE el
 * saldo entero y no diría nada útil. Una semana sí es accionable: da tiempo a usarlo o a
 * decidir si conviene recargar.
 */
export const DIAS_PARA_VENCER_PRONTO = 7;

const DIA_MS = 86_400_000;

/** Cuándo vence el cupo del plan acreditado al empezar un período. */
export function vencimientoDelCupoDelPlan(periodStart: Date): Date {
  return new Date(periodStart.getTime() + PLAN_DIAS_DE_VIGENCIA * DIA_MS);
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
