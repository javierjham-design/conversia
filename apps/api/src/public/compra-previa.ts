import { randomBytes } from "node:crypto";

/**
 * PAGAR ANTES DE TENER CUENTA.
 *
 * El visitante paga el plan desde `/precios` —o desde el enlace que le manda el bot vendedor por
 * WhatsApp— y crea la cuenta después, con un token que le llega por correo. La fila vive en
 * `pending_purchases`, que nace ANTES del tenant (ver el comentario del modelo: por eso no tiene
 * `organization_id` y la columna a la cuenta creada se llama `registered_org_id`).
 *
 * Las reglas de «se puede usar este token» viven acá, PURAS, por una razón concreta: deciden si
 * alguien recibe un plan pagado o un error, y los dos errores posibles son caros. Dejar pasar un
 * token ya usado regala un plan; rechazar uno válido deja a alguien que pagó sin cuenta y
 * escribiendo a soporte. Eso merece pruebas con fixtures, no confianza.
 *
 * ## Lo que NO se hace acá, a propósito
 *
 * No se cobra ni se acredita nada: esto solo describe el estado de una compra. El cobro lo emite
 * `POST /public/checkout` y la acreditación ocurre al registrarse, por el mismo camino que un
 * pago normal. Un segundo camino de acreditación es un segundo lugar donde se puede regalar
 * saldo.
 */

/**
 * Prefijo del `commerceOrder` de una compra SIN cuenta.
 *
 * Es lo que le permite al webhook de la pasarela distinguirla sin mirar nada más: el resto de los
 * caminos exigen `organizationId` en la metadata, y acá todavía no existe ninguno. Mismo patrón
 * que `rec-` para las recargas, que ya evitó que una recarga confirmada le renovara el mes gratis
 * a un cliente.
 */
export const PREFIJO_ORDEN_PRECOMPRA = "pre-";

/**
 * Días que el comprador tiene para crear su cuenta.
 *
 * Pasados estos, la compra se marca vencida y se abre un ticket para devolverle la plata a mano
 * (decisión del dueño, §8 D5: sin devolución automática). No se le queda la plata en silencio.
 */
export const DIAS_PARA_RECLAMAR = 30;

/** Lo que el webhook necesita de una compra previa pagada. */
export type CompraPreviaDelPago = { token: string; planCode: string; expectedAmount: unknown };

/**
 * ¿Este pago confirmado es una compra SIN cuenta? Y si lo es, cuál.
 *
 * Antes el token viajaba en el `optional` de Flow, y Flow muestra ese campo EN LA PÁGINA DE PAGO:
 * el cliente veía «pendingPurchaseToken: <64 caracteres>», «planCode: conversia_creditos_base»,
 * «expectedAmount: 34990» debajo del monto (revisión del 4-dic-2026, antes de las campañas). Y el
 * token entero es justo lo que la orden evita llevar (ver `ordenDeCompra`).
 *
 * Ahora la compra se encuentra por su ORDEN, que ya es única y está guardada desde el checkout. El
 * monto esperado sale de la fila, no de lo que vuelve de la pasarela. Las órdenes emitidas antes de
 * este cambio todavía traen el token en el `optional`: esas se siguen reconociendo por ahí.
 */
export async function compraPreviaDelPago(
  meta: { pendingPurchaseToken?: unknown; planCode?: unknown; expectedAmount?: unknown } | null | undefined,
  commerceOrder: string,
  buscarPorOrden: (orden: string) => Promise<{ token: string; planCode: string; amountClp: number } | null>,
): Promise<CompraPreviaDelPago | null> {
  if (meta?.pendingPurchaseToken) {
    return { token: String(meta.pendingPurchaseToken), planCode: String(meta.planCode ?? ""), expectedAmount: meta.expectedAmount };
  }
  if (!commerceOrder.startsWith(PREFIJO_ORDEN_PRECOMPRA)) return null;
  const fila = await buscarPorOrden(commerceOrder);
  if (!fila) {
    console.error(`🚨 Flow confirmó PAGADA la orden ${commerceOrder} de una compra sin cuenta que NO está en la base. Alguien pagó y no va a recibir su enlace: revisar a mano.`);
    return null;
  }
  return { token: fila.token, planCode: fila.planCode, expectedAmount: fila.amountClp };
}

/** Un token de compra: 32 bytes aleatorios. Es la única llave con la que el comprador vuelve. */
export function nuevoTokenDeCompra(): string {
  return randomBytes(32).toString("hex");
}

/**
 * `commerceOrder` de una compra previa. Lleva el prefijo y un tramo del token.
 *
 * NO lleva el token completo: el `commerceOrder` viaja por la pasarela, aparece en sus paneles y
 * en los correos que ella manda, y el token entero es la llave para reclamar un plan pagado.
 * Doce caracteres bastan para encontrar la fila y no sirven para adivinar el resto.
 */
export function ordenDeCompra(token: string): string {
  return `${PREFIJO_ORDEN_PRECOMPRA}${token.slice(0, 12)}-${Date.now()}`;
}

/** `juan.perez@gmail.com` → `j••••••••z@gmail.com`. Para confirmar sin exponer el correo. */
export function enmascararCorreo(email: string): string {
  const i = email.lastIndexOf("@");
  if (i <= 0) return "•••";
  const usuario = email.slice(0, i);
  const dominio = email.slice(i);
  if (usuario.length <= 2) return `${usuario[0] ?? "•"}•${dominio}`;
  return `${usuario[0]}${"•".repeat(Math.min(8, usuario.length - 2))}${usuario[usuario.length - 1]}${dominio}`;
}

export type EstadoDeCompra = "PENDING" | "PAID" | "REGISTERED" | "EXPIRED" | "REFUND_REQUESTED";

/** Lo mínimo que hay que saber de una compra para decidir si se puede reclamar. */
export interface CompraParaReclamar {
  status: string;
  expiresAt: Date;
  registeredOrgId?: string | null;
}

export type MotivoNoReclamable = "no_existe" | "sin_pagar" | "ya_usada" | "vencida";

/**
 * ¿Se puede crear una cuenta con este token? PURA.
 *
 * El orden de las guardas es el que hace útil el mensaje: «ya se usó» antes que «venció», porque
 * una compra usada también termina venciendo y decirle «venció» a quien ya tiene su cuenta lo
 * manda a pedir una devolución de algo que sí recibió.
 */
export function puedeReclamarse(
  compra: CompraParaReclamar | null | undefined,
  ahora: Date = new Date(),
): { ok: true } | { ok: false; motivo: MotivoNoReclamable } {
  if (!compra) return { ok: false, motivo: "no_existe" };
  if (compra.status === "REGISTERED" || compra.registeredOrgId) return { ok: false, motivo: "ya_usada" };
  if (compra.status !== "PAID") return { ok: false, motivo: "sin_pagar" };
  if (compra.expiresAt.getTime() <= ahora.getTime()) return { ok: false, motivo: "vencida" };
  return { ok: true };
}

/**
 * Qué decirle. Cada mensaje tiene que dejar claro **si su plata está en juego**: es lo primero
 * que piensa alguien que pagó y se encuentra con un error.
 */
export function explicarCompraInvalida(motivo: MotivoNoReclamable): string {
  switch (motivo) {
    case "no_existe":
      return "Ese enlace no corresponde a ninguna compra. Si pagaste y no te llegó el correo, escríbenos y lo revisamos: tu pago está registrado de nuestro lado.";
    case "sin_pagar":
      return "Todavía no nos llegó la confirmación de tu pago. Puede tardar unos minutos; si ya pasó más de eso, escríbenos.";
    case "ya_usada":
      return "Con este enlace ya se creó una cuenta. Si eres tú, entra con tu correo y contraseña; si no reconoces esa cuenta, escríbenos.";
    case "vencida":
      return `Este enlace venció (tenía ${DIAS_PARA_RECLAMAR} días). No perdiste tu plata: escríbenos y la devolvemos o te activamos el plan a mano.`;
  }
}

/** Cuándo vence una compra hecha ahora. */
export function vencimientoDeLaCompra(ahora: Date = new Date()): Date {
  return new Date(ahora.getTime() + DIAS_PARA_RECLAMAR * 86_400_000);
}

/**
 * ¿Hay que recordarle que pagó y no creó la cuenta? PURA.
 *
 * A las 24 h y a los 7 días (§6.1). Devuelve cuál corresponde o `null`. El recordatorio se manda
 * una sola vez por hito, y quién lo recuerda es el propio registro de lo ya enviado — no una
 * fecha calculada, que al reintentarse manda dos veces.
 */
export function recordatorioQueToca(input: {
  pagadaEn: Date | null | undefined;
  ahora: Date;
  yaEnviados: string[];
}): "24h" | "7d" | null {
  if (!input.pagadaEn) return null;
  const horas = (input.ahora.getTime() - input.pagadaEn.getTime()) / 3_600_000;
  // El de 7 días primero: si una cuenta estuvo sin mirarse diez días, lo que corresponde es el
  // último hito, no mandarle los dos seguidos.
  if (horas >= 7 * 24 && !input.yaEnviados.includes("7d")) return "7d";
  if (horas >= 24 && !input.yaEnviados.includes("24h")) return "24h";
  return null;
}
