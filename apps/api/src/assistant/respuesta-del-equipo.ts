import { brandOf } from "@conversia/config";
import type { AssistantAction } from "@conversia/types";
import type { NotifJob } from "@conversia/notifications";
import { sendEmail } from "../common/email";
import type { PrismaService } from "../prisma.service";

/**
 * A2 — LA RESPUESTA DEL EQUIPO LE LLEGA AL DUEÑO.
 *
 * Convi le promete al dueño «te respondo por acá mismo apenas haya novedad». Hasta ahora, lo que
 * el equipo escribía en la consola (`POST /platform/support/:id/reply`) se agregaba al hilo del
 * ticket y ahí se quedaba: conversia-web nunca lee ese hilo, así que el dueño NO VEÍA NUNCA la
 * respuesta. Y el ticket nacía sin correo, así que tampoco había a dónde escribirle.
 *
 * Ahora la respuesta sale por tres lados, y la consola dice por cuáles salió:
 *
 *  1. Se agrega a SU conversación con Convi (la abierta, o una nueva), que es exactamente donde
 *     se le prometió. El widget ya carga ese historial al abrirse.
 *  2. Un aviso en su campana (y push si lo tiene activado), por la MISMA cola de notificaciones
 *     del panel: respeta sus preferencias.
 *  3. Un correo con el remitente de la marca, si hay correo y clave de envío.
 *
 * Solo para la marca Conversia: el panel de TuBot tiene su propio widget, que lee el hilo del
 * ticket desde `/support/active` y no se toca.
 */

export interface EntregaDeRespuesta {
  /** Quedó en la conversación con Convi del dueño. */
  enLaConversacion: boolean;
  /** Se encoló el aviso de la campana/push. */
  aviso: boolean;
  /** El proveedor de correo aceptó el correo. */
  correo: boolean;
  /** Por qué no se entregó nada, si no se entregó. */
  motivo?: string;
}

const NADA: EntregaDeRespuesta = { enLaConversacion: false, aviso: false, correo: false };

/** Primeras palabras de la respuesta, para el aviso. */
export function extracto(cuerpo: string, largo = 140): string {
  const limpio = cuerpo.replace(/\s+/g, " ").trim();
  return limpio.length > largo ? `${limpio.slice(0, largo - 1)}…` : limpio;
}

/** Cómo se ve la respuesta en la conversación con Convi. */
export function textoDeRespuestaDelEquipo(code: string | null, cuerpo: string, marca = "Conversia"): string {
  return [
    `**Respuesta del equipo de ${marca}**${code ? ` · caso ${code}` : ""}`,
    "",
    cuerpo.trim(),
    "",
    "Si quieres contestarle, escríbemelo acá y se lo hago llegar.",
  ].join(String.fromCharCode(10));
}

const esc = (t: string) => t.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export async function entregarRespuestaDelEquipo(
  deps: {
    prisma: Pick<PrismaService, "admin" | "withTenant">;
    notificar?: (job: NotifJob) => Promise<unknown>;
    enviarCorreo?: typeof sendEmail;
  },
  ticket: { id: string; organizationId: string; userId: string | null; email: string | null; code: string | null },
  cuerpo: string,
): Promise<EntregaDeRespuesta> {
  const org = await deps.prisma.admin.organization
    .findUnique({ where: { id: ticket.organizationId }, select: { brand: true } })
    .catch(() => null);
  const marca = brandOf(org);
  if (marca.key !== "conversia") return { ...NADA, motivo: "El panel de esta marca muestra la respuesta en su propio widget de soporte." };

  const out: EntregaDeRespuesta = { ...NADA };
  const accion: AssistantAction[] =
    ticket.code && /^CV-\d{4,12}$/.test(ticket.code) ? [{ type: "ticket", codigo: ticket.code, estado: "respondido" }] : [];

  // 1) En SU conversación con Convi: la abierta, o una nueva si no tiene ninguna.
  if (ticket.userId) {
    const userId = ticket.userId;
    try {
      await deps.prisma.withTenant(ticket.organizationId, async (tx) => {
        const abierto = await tx.assistantThread.findFirst({ where: { userId, status: "open" }, orderBy: { lastMessageAt: "desc" }, select: { id: true } });
        const hilo =
          abierto ??
          (await tx.assistantThread.create({
            data: { organizationId: ticket.organizationId, userId, status: "open", title: ticket.code ? `Caso ${ticket.code}` : "Respuesta del equipo" },
            select: { id: true },
          }));
        await tx.assistantMessage.create({
          data: {
            organizationId: ticket.organizationId,
            threadId: hilo.id,
            role: "assistant",
            content: textoDeRespuestaDelEquipo(ticket.code, cuerpo, marca.name),
            actions: accion.length ? (accion as unknown as object) : undefined,
            toolDigest: `respuesta del equipo en ${ticket.code ?? "su caso"}`,
          },
        });
        await tx.assistantThread.update({ where: { id: hilo.id }, data: { lastMessageAt: new Date() } });
      });
      out.enLaConversacion = true;
    } catch (e) {
      console.error(`✖ Soporte: la respuesta del ticket ${ticket.code ?? ticket.id} NO quedó en la conversación con Convi (${(e as Error).message?.slice(0, 160)})`);
    }

    // 2) El aviso de la campana (y push): la misma cola del panel, con sus preferencias.
    if (deps.notificar) {
      try {
        await deps.notificar({
          eventKey: "support.reply",
          organizationId: ticket.organizationId,
          userIds: [userId],
          data: { code: ticket.code ?? "", excerpt: extracto(cuerpo) },
        });
        out.aviso = true;
      } catch (e) {
        console.error(`✖ Soporte: no se pudo encolar el aviso de respuesta del ticket ${ticket.code ?? ticket.id} (${(e as Error).message?.slice(0, 160)})`);
      }
    }
  }

  // 3) Correo, con el remitente y la clave de la marca. El ticket viejo puede venir sin correo:
  //    se busca el del usuario.
  let to = ticket.email;
  if (!to && ticket.userId) {
    const u = await deps.prisma.admin.user.findUnique({ where: { id: ticket.userId }, select: { email: true } }).catch(() => null);
    to = u?.email ?? null;
  }
  if (to) {
    const enlace = `${marca.webUrl}/inicio?convi=1`;
    out.correo = await (deps.enviarCorreo ?? sendEmail)({
      to,
      subject: `El equipo de ${marca.name} respondió tu caso${ticket.code ? ` ${ticket.code}` : ""}`,
      from: marca.mailFrom,
      apiKey: marca.resendApiKey,
      ...(marca.replyTo ? { replyTo: marca.replyTo } : {}),
      html: `<p>Hola, el equipo de ${esc(marca.name)} respondió tu caso${ticket.code ? ` <b>${esc(ticket.code)}</b>` : ""}:</p>
<blockquote style="margin:12px 0;padding:10px 14px;border-left:3px solid #999;white-space:pre-wrap">${esc(cuerpo.trim())}</blockquote>
<p>Para contestar, abre tu panel y escríbele a Convi: se lo hacemos llegar al equipo. Este correo no recibe respuestas.</p>
<p><a href="${esc(enlace)}">Abrir mi conversación con Convi</a></p>`,
    }).catch(() => false);
    if (!out.correo) {
      console.error(`✖ Soporte: el correo con la respuesta del ticket ${ticket.code ?? ticket.id} NO salió (¿falta RESEND_API_KEY_CONVERSIA / RESEND_API_KEY?).`);
    }
  }

  if (!out.enLaConversacion && !out.aviso && !out.correo) {
    console.error(`🚨 Soporte: la respuesta del ticket ${ticket.code ?? ticket.id} no le llegó al cliente por NINGÚN lado.`);
    out.motivo = ticket.userId ? "No se pudo guardar ni avisar; revisa el log del api." : "El ticket no tiene usuario ni correo al que avisarle.";
  }
  return out;
}
