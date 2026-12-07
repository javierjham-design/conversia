/**
 * RETORNO DE LA PASARELA hacia /cobros. La API arma los URLs de retorno por MARCA de la
 * organización (packages/config/src/brands.ts → billingReturnUrls): una org Conversia
 * vuelve a `/cobros?pago=ok|cancelado` y, tras registrar la tarjeta en Flow, a
 * `/cobros?card=1`. Encima de eso, cada pasarela agrega su propia marca al retorno
 * (`paid=1` en Flow/Stripe/Lemon, `mock_session` en el mock de desarrollo), así que la
 * lectura tiene que tolerar las dos cosas a la vez (`?pago=ok&paid=1`).
 *
 * Función pura (sin `window`) para poder probarla: la pantalla le pasa
 * `window.location.search`.
 */
export type Retorno = "tarjeta" | "pago-ok" | "pago-cancelado" | null;

export function leerRetorno(search: string): Retorno {
  const p = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  // La tarjeta manda: ese retorno exige confirmar la operación contra la API.
  if (p.get("card") === "1") return "tarjeta";
  const pago = p.get("pago");
  if (pago === "ok") return "pago-ok";
  if (pago === "cancelado") return "pago-cancelado";
  // Sin `pago` explícito: las marcas que agregan las pasarelas al volver de un pago.
  if (p.get("paid") === "1" || p.has("mock_session")) return "pago-ok";
  return null;
}

/** Lo que importa de una factura para saber si un pago ya se confirmó (`GET /billing/me`). */
export type FacturaReciente = { id: string; createdAt: string };

/** Una factura de hace menos que esto es la del pago del que el cliente acaba de volver. */
export const FACTURA_RECIENTE_MS = 3 * 60 * 1000;

/**
 * ¿YA SE CONFIRMÓ EL PAGO DEL QUE EL CLIENTE ACABA DE VOLVER? PURA.
 *
 * La pasarela confirma por su cuenta (webhook), y a veces llega unos segundos DESPUÉS que el
 * cliente. Antes la pantalla se leía una sola vez al volver: si la confirmación no había llegado,
 * el cliente que acababa de pagar seguía viendo «prueba gratis» y SIN el botón de recarga de su
 * plan hasta que recargara a mano (dueño, 7-dic-2026: «cuando se contrate el plan y esté
 * habilitado se le debe habilitar el botón de recarga»).
 *
 * Todo pago confirmado deja una factura (plan o recarga), así que la señal es esa:
 *  - apareció una factura distinta de la que había al volver → se confirmó mientras esperaba;
 *  - la que había al volver es de hace menos de `FACTURA_RECIENTE_MS` → se confirmó ANTES de
 *    que volviera (el caso más común: el webhook gana la carrera).
 */
export function pagoConfirmado(
  alVolver: FacturaReciente | null,
  ahora: FacturaReciente | null,
  instante: Date = new Date(),
): boolean {
  if (!ahora) return false;
  if (!alVolver || ahora.id !== alVolver.id) return true;
  const creada = new Date(ahora.createdAt).getTime();
  return Number.isFinite(creada) && instante.getTime() - creada < FACTURA_RECIENTE_MS;
}
