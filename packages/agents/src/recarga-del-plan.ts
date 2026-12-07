/**
 * QUÉ RECARGA LE TOCA A CADA CLIENTE — una sola respuesta, en un solo lugar.
 *
 * Con el catálogo v3 (30-nov-2026) **cada plan tiene SU recarga de 400 créditos a SU precio**:
 * $34.990 en el Mensual y el Bimestral, $24.990 en el Trimestral. Eso significa que «el precio
 * de la recarga» dejó de ser un dato del catálogo y pasó a ser una pregunta sobre el cliente.
 *
 * Y es una pregunta que hay que contestar IGUAL en cinco sitios: la compra manual, el webhook
 * que acredita, la pantalla de cobros, la configuración de la recarga automática y el worker que
 * la cobra. Si uno de los cinco contesta distinto, el agujero es el mismo que el de los packs
 * viejos: un cliente del Mensual comprando la recarga del Trimestral se lleva los mismos 400
 * créditos por $10.000 menos, y le basta con escribir el código a mano en la API.
 *
 * VIVE EN `@conversia/agents` y no en la API porque el WORKER también la necesita —es él quien
 * emite el cobro de la recarga automática— y el worker no puede importar de `apps/api`. Un
 * espejo copiado a mano en el worker es como el tope de recargas terminó valiendo una cosa en
 * la pantalla y otra en el cobro. Acá está la regla, PURA; cada app le pone su consulta.
 */

import { ESTADOS_DE_SUSCRIPCION_VIVA } from "./vigencia.js";

/** Lo que se necesita saber de una recarga para venderla y cobrarla. */
export interface Recarga {
  code: string;
  name: string;
  credits: number;
  priceClp: number;
  priceUsd: number;
  /** El plan al que pertenece. Nunca `null` en una recarga de v3. */
  planCode: string;
}

/** Una fila de `message_packages` tal como sale de la base. */
export interface FilaDeRecarga {
  code: string;
  name: string;
  credits: number;
  priceClp: unknown;
  priceUsd: unknown;
  planCode?: string | null;
  active?: boolean;
  type?: string | null;
}

/** Una fila de la base, con los decimales de Prisma ya pasados a números. */
export const normalizarRecarga = (f: FilaDeRecarga): Recarga => ({
  code: f.code,
  name: f.name,
  credits: f.credits,
  priceClp: Number(f.priceClp),
  priceUsd: Number(f.priceUsd),
  planCode: String(f.planCode),
});

/**
 * La recarga que le corresponde a `planCode` entre las que hay. PURA.
 *
 * `null` cuando el cliente no tiene plan (está en la prueba) o cuando su plan no tiene recarga
 * sembrada: en los dos casos lo correcto es ofrecerle contratar un plan, no venderle la recarga
 * de otro. Devolver «la primera que haya» sería exactamente el agujero que esto viene a cerrar.
 *
 * Si hubiera DOS recargas activas para el mismo plan —un error de siembra— se elige la más
 * BARATA: ante una ambigüedad de precio, la que no le cobra de más al cliente.
 */
export function elegirRecarga(planCode: string | null | undefined, filas: FilaDeRecarga[]): Recarga | null {
  if (!planCode) return null;
  const suyas = filas
    .filter((f) => f.planCode === planCode && f.active !== false && Number(f.priceClp) > 0 && f.credits > 0)
    .map(normalizarRecarga)
    .sort((a, b) => a.priceClp - b.priceClp);
  return suyas[0] ?? null;
}

/**
 * ¿EL PLAN DE ESTA SUSCRIPCIÓN HABILITA LA RECARGA HOY? PURA.
 *
 * El dueño (7-dic-2026): «cuando se contrate el plan y esté habilitado, se le debe habilitar el
 * botón de recarga con el monto de su plan». Habilitado son DOS condiciones, y antes solo se
 * miraba la primera:
 *   1. la suscripción está viva (ACTIVE o TRIALING), y
 *   2. el período pagado CUBRE HOY.
 *
 * Un plan prepagado que no se renovó queda ACTIVE con el período vencido (en producción hay
 * cuentas así), y con el período vencido el asistente deja de responder (`evaluarVigencia`).
 * Ofrecerle la recarga ahí es venderle créditos que su asistente no puede gastar, y la recarga
 * automática se los cobraría sola. Lo que le corresponde es renovar el plan.
 *
 * Sin fecha de fin no hay nada que vencer: cuenta como vigente, igual que en `evaluarVigencia`.
 */
export function planHabilitaRecarga(
  sub: { status?: string | null; periodEnd?: Date | string | null } | null | undefined,
  ahora: Date = new Date(),
): boolean {
  if (!sub?.status || !(ESTADOS_DE_SUSCRIPCION_VIVA as readonly string[]).includes(sub.status)) return false;
  if (sub.periodEnd == null) return true;
  const fin = new Date(sub.periodEnd).getTime();
  return Number.isFinite(fin) && fin > ahora.getTime();
}

/**
 * ¿Es ésta la recarga de este cliente? PURA. Es la pregunta que hacen la compra y el webhook.
 *
 * Se compara el CÓDIGO y también el MONTO: un código correcto con un monto distinto del vigente
 * es un pago que no corresponde a lo que se iba a vender (un precio que cambió a mitad de
 * checkout, o un monto manipulado), y acreditarlo igual sería regalar o cobrar de más.
 */
export function esLaRecargaDelCliente(input: {
  codigo: string;
  montoClp?: number | null;
  recarga: Recarga | null;
}): { ok: true } | { ok: false; motivo: "sin_plan" | "otro_plan" | "monto_distinto" } {
  if (!input.recarga) return { ok: false, motivo: "sin_plan" };
  if (input.codigo !== input.recarga.code) return { ok: false, motivo: "otro_plan" };
  if (input.montoClp != null && Math.round(input.montoClp) !== Math.round(input.recarga.priceClp)) {
    return { ok: false, motivo: "monto_distinto" };
  }
  return { ok: true };
}

/** Mensaje para el cliente. Dice qué pasó y qué puede hacer, no solo que no se puede. */
export function explicarRecargaInvalida(
  motivo: "sin_plan" | "otro_plan" | "monto_distinto",
  recarga: Recarga | null,
): string {
  if (motivo === "sin_plan") {
    return "Para recargar créditos necesitas un plan vigente. Si estás en la prueba, elige un plan en Cobros; si tu plan venció, renuévalo ahí mismo y la recarga vuelve a aparecer.";
  }
  if (motivo === "otro_plan") {
    return recarga
      ? `Esa recarga es de otro plan. La de tu plan es «${recarga.name}» por $${recarga.priceClp.toLocaleString("es-CL")}.`
      : "Esa recarga no corresponde a tu plan.";
  }
  return "El monto del pago no coincide con el precio de tu recarga. No se acreditó nada; volvé a intentarlo desde Cobros.";
}

/**
 * VERSIÓN del texto de consentimiento. Se guarda junto con el consentimiento.
 *
 * No es burocracia: el cliente aceptó UN texto, con un monto y un tope concretos. Si mañana
 * cambia la redacción —o el tope por defecto— hay que poder saber qué aceptó cada uno, porque
 * eso es lo que autoriza el cobro. Un `consentAt` sin versión solo dice que dijo sí a algo.
 */
// v3-2026-12: «2 recarga(s)» pasó a «2 recargas» (y «1 recarga»). El monto y el tope no
// cambiaron, pero la REDACCIÓN sí, y quien aceptó la anterior aceptó ese texto: por eso sube.
export const VERSION_TEXTO_CONSENTIMIENTO = "v3-2026-12";

/**
 * EL TEXTO QUE EL CLIENTE ACEPTA al activar la recarga automática en el pago.
 *
 * Lo produce el SERVIDOR y la pantalla solo lo muestra. Es a propósito: el servidor es quien
 * guarda qué se aceptó, así que si el texto lo escribiera la pantalla, lo mostrado y lo
 * guardado podrían decir cosas distintas — y lo que vale ante un reclamo es lo que se mostró.
 * `apps/conversia-web` además no depende de este paquete (para no arrastrar el catálogo al
 * navegador), así que compartirlo por código no es una opción.
 *
 * Dice las cuatro cosas que tiene que decir para que el consentimiento sea explícito: CUÁNDO
 * se cobra, CUÁNTO, el TOPE, y que se puede desactivar. Sin alguna de ellas es una casilla
 * oscura, que es lo que el SERNAC mira mal — no la casilla marcada.
 */
export function textoDeConsentimiento(input: {
  recarga: Pick<Recarga, "credits" | "priceClp">;
  topeClp: number;
  umbralCreditos: number;
  recargasDelTope: number;
}): string {
  const clp = (n: number) => `$${Math.round(n).toLocaleString("es-CL")}`;
  // «recarga(s)» se leía como un formulario: es la frase que el cliente FIRMA, va en castellano.
  const recargas = `${input.recargasDelTope} ${input.recargasDelTope === 1 ? "recarga" : "recargas"}`;
  return (
    `Recarga automática: si mis créditos bajan de ${input.umbralCreditos} antes de terminar el período, ` +
    `Conversia cobra ${input.recarga.credits.toLocaleString("es-CL")} créditos por ${clp(input.recarga.priceClp)} ` +
    `a mi medio de pago. Tope: ${recargas} al mes (${clp(input.topeClp)}), ` +
    "lo puedo cambiar o desactivar en Cobros."
  );
}
