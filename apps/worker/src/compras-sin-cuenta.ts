import { getAdminPrisma } from "@conversia/database";
import { brandOf, getEnv } from "@conversia/config";
import { alertOwner } from "./subscription-billing/billing-emails";

/**
 * PAGÓ Y NO CREÓ LA CUENTA.
 *
 * El checkout público (§6.1 del catálogo v3) deja a alguien que ya pagó con un token para crear
 * su cuenta después. La mayoría lo hace en minutos. Pero una parte no: cierra la pestaña, el
 * correo le cae en spam, lo deja para «mañana». Esa plata está cobrada y ese cliente no tiene
 * nada — y nadie se enteraría, porque no hay cuenta donde aparezca.
 *
 * Este ciclo es lo único que mira esas filas:
 *
 *   1. **Recordatorios** a las 24 h y a los 7 días del pago. La mayoría de los abandonos se
 *      recuperan con el primero: el enlace estaba, no lo vieron.
 *   2. **Vencimiento** a los 30 días: se marca `EXPIRED` y se le escribe diciéndole que no
 *      perdió su plata y cómo recuperarla (decisión del dueño, §8 D5: devolución a mano, nunca
 *      automática).
 *
 * ## Por qué no abre un SupportTicket
 *
 * La especificación pedía abrir uno. No se puede: `SupportTicket.organizationId` es obligatorio
 * y una compra previa nace ANTES de que exista el tenant — es la misma razón por la que
 * `pending_purchases` no entra en RLS. Inventarle una organización para colgarle el ticket sería
 * meter una fila falsa en el modelo multi-tenant.
 *
 * Lo que se hace en su lugar es lo que de verdad cierra el caso: **escribirle al comprador**, que
 * es el único que puede pedir la devolución, con el monto y el motivo a la vista. Su respuesta ES
 * el ticket, y entra por el canal de soporte normal. Además se avisa a operaciones (best-effort)
 * y la fila queda como `EXPIRED`, que es el registro autoritativo y se puede consultar.
 */

const UN_DIA = 24 * 3600 * 1000;

/** Hitos de recordatorio, en horas desde el pago. */
const HITOS: Array<{ clave: "24h" | "7d"; horas: number }> = [
  { clave: "7d", horas: 7 * 24 },
  { clave: "24h", horas: 24 },
];

/** Lo ya recordado se guarda en la propia fila, en `utm.recordatorios`. */
function yaEnviados(utm: unknown): string[] {
  const v = ((utm ?? {}) as Record<string, unknown>).recordatorios;
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

/**
 * Cuál recordatorio toca. PURA.
 *
 * El de 7 días primero: una compra que estuvo diez días sin mirarse no tiene que recibir los dos
 * correos seguidos. Y se decide por lo YA ENVIADO y no por una ventana de tiempo, porque el ciclo
 * puede correr dos veces el mismo día y una ventana manda dos veces.
 */
export function recordatorioPendiente(input: { pagadaEn: Date | null; ahora: Date; enviados: string[] }): "24h" | "7d" | null {
  if (!input.pagadaEn) return null;
  const horas = (input.ahora.getTime() - input.pagadaEn.getTime()) / 3_600_000;
  for (const h of HITOS) {
    if (horas >= h.horas && !input.enviados.includes(h.clave)) return h.clave;
  }
  return null;
}

const enlaceDeRegistro = (token: string) => `${getEnv().WEB_URL_CONVERSIA ?? getEnv().WEB_URL}/registro?purchase=${token}`;

/**
 * Correo por el remitente de la MARCA, a alguien que todavía NO es cliente.
 *
 * No se usa `sendBillingEmail` ni `sendTenantEmail` porque las dos resuelven los destinatarios
 * desde una organización, y acá justamente no hay ninguna: la persona pagó y nunca creó su
 * cuenta. El destinatario es el correo que dejó en el checkout.
 *
 * Si la marca no tiene remitente configurado, no se manda (y no se marca como enviado por el
 * llamador: el ciclo siguiente lo reintenta).
 */
async function correoAlComprador(to: string, subject: string, html: string): Promise<boolean> {
  const brand = brandOf({ brand: "conversia" });
  if (!brand.resendApiKey) return false;
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: `Bearer ${brand.resendApiKey}`, "content-type": "application/json" },
    body: JSON.stringify({ from: brand.mailFrom, to, subject, html }),
  }).catch(() => null);
  return !!res?.ok;
}
const clp = (n: number) => `$${Math.round(n).toLocaleString("es-CL")}`;

/** Un ciclo: recuerda a los que pagaron y no se registraron, y vence a los de más de 30 días. */
export async function revisarComprasSinCuenta(ahora: Date = new Date()): Promise<{ recordadas: number; vencidas: number }> {
  const admin = getAdminPrisma();
  let recordadas = 0;
  let vencidas = 0;

  const pendientes = await admin.pendingPurchase
    .findMany({
      where: { status: "PAID", registeredOrgId: null },
      select: { id: true, token: true, email: true, planCode: true, amountClp: true, paidAt: true, expiresAt: true, utm: true },
      take: 500,
    })
    .catch(() => []);

  for (const c of pendientes) {
    // ───── vencida ─────
    if (c.expiresAt.getTime() <= ahora.getTime()) {
      const r = await admin.pendingPurchase
        .updateMany({ where: { id: c.id, status: "PAID" }, data: { status: "EXPIRED" } })
        .catch(() => ({ count: 0 }));
      if (r.count !== 1) continue; // otro ciclo se le adelantó
      vencidas++;
      console.log(`• compra sin cuenta VENCIDA: ${c.email} · ${c.planCode} · ${clp(c.amountClp)} · orden ${c.token.slice(0, 12)}`);
      await correoAlComprador(
        c.email,
        "Tu compra de Conversia venció — tu plata no se perdió",
        `<p>Hace 30 días pagaste el plan <b>${c.planCode}</b> (${clp(c.amountClp)}) y no llegaste a crear tu cuenta, ` +
          `así que el enlace venció.</p>` +
          `<p><b>No perdiste tu plata.</b> Responde a este correo y te devolvemos el monto completo, o te activamos ` +
          `el plan a mano si prefieres empezar ahora.</p>`,
      ).catch(() => false);
      await alertOwner(
        `Compra sin cuenta VENCIDA a los 30 días: ${c.email} · ${c.planCode} · ${clp(c.amountClp)}. Hay que devolver o activar a mano.`,
      ).catch(() => undefined);
      continue;
    }

    // ───── recordatorio ─────
    const enviados = yaEnviados(c.utm);
    const toca = recordatorioPendiente({ pagadaEn: c.paidAt, ahora, enviados });
    if (!toca) continue;
    // Se MARCA antes de mandar: si el envío falla, pierde un recordatorio; si se marcara después
    // y fallara la marca, le llegaría el mismo correo cada día hasta que se registre.
    const utm = { ...(((c.utm ?? {}) as Record<string, unknown>) ?? {}), recordatorios: [...enviados, toca] };
    await admin.pendingPurchase.update({ where: { id: c.id }, data: { utm } }).catch(() => undefined);
    const cuando = toca === "24h" ? "ayer" : "hace una semana";
    const enviado = await correoAlComprador(
      c.email,
      "Te falta un paso: crea tu cuenta de Conversia",
      `<p>Pagaste tu plan ${cuando} y todavía no creaste tu cuenta. Es un minuto:</p>` +
        `<p><a href="${enlaceDeRegistro(c.token)}">${enlaceDeRegistro(c.token)}</a></p>` +
        `<p>El enlace vence el ${c.expiresAt.toISOString().slice(0, 10)}. Si tuviste algún problema, respóndenos este correo.</p>`,
    ).catch(() => false);
    if (enviado) recordadas++;
  }

  return { recordadas, vencidas };
}

export function startComprasSinCuenta(): () => void {
  const run = async () => {
    try {
      const { recordadas, vencidas } = await revisarComprasSinCuenta();
      if (recordadas || vencidas) {
        console.log(`• compras sin cuenta: ${recordadas} recordatorio(s), ${vencidas} vencida(s)`);
      }
    } catch (err) {
      console.error("✖ compras-sin-cuenta tick:", (err as Error).message);
    }
  };
  void run();
  // Una vez al día: los hitos son de 24 h y 7 días, así que correrlo más seguido no adelanta
  // nada y sí multiplica las consultas.
  const interval = setInterval(run, UN_DIA);
  interval.unref?.();
  return () => clearInterval(interval);
}
