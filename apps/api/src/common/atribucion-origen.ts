import type { PrismaClient } from "@conversia/database";
import { getEnv } from "@conversia/config";
import { esRefValido, refVigente } from "@conversia/agents";
import type { QueueService } from "../queues";

/**
 * L2 (19-dic-2026) — DE QUÉ CONVERSACIÓN (Y DE QUÉ ANUNCIO) VINO LA VENTA.
 *
 * El bot vendedor manda sus enlaces con `?ref=<8>` (worker, `atribucion-vendedor.ts`); la web lo
 * guarda en la cookie de atribución y lo pasa al checkout (`pending_purchases.ref`) y al registro.
 * Acá se resuelve:
 *   - al crear la cuenta: la org guarda su origen en `organizations.acquisition`;
 *   - al pagar: además se etiqueta la conversación de origen con «pagado» en el tenant vendedor, que
 *     es el disparador del flujo que ya existe (el lead pasa a cliente y avisa al equipo).
 *
 * Un `ref` vale solo si tiene la forma, está vigente (30 días) y es del bot vendedor configurado
 * (`VIGILANTE_VENDEDOR`): un `ref` de otro tenant no le atribuye ventas a nadie.
 */

export interface OrigenDelRef {
  ref: string;
  vendedorOrgId: string;
  conversationId: string;
  contactId: string | null;
  campaignId: string | null;
  refCreadoEn: string;
}

type Admin = Pick<PrismaClient, "attributionRef" | "organization" | "tag" | "tagAssignment">;

/** Resuelve el `ref` que llegó del navegador o de la compra, o null si no vale. */
export async function origenDelRef(admin: Admin, ref: unknown, ahora: Date = new Date(), vendedor: string = getEnv().VIGILANTE_VENDEDOR): Promise<OrigenDelRef | null> {
  if (!esRefValido(ref)) return null;
  const fila = await admin.attributionRef.findUnique({ where: { ref } });
  if (!fila || !refVigente(fila.createdAt, ahora)) return null;
  const slug = (vendedor || "").split("/")[0]?.trim();
  if (!slug) return null;
  const org = await admin.organization.findFirst({ where: { slug }, select: { id: true } });
  if (!org || org.id !== fila.organizationId) return null; // tenant equivocado
  return {
    ref: fila.ref,
    vendedorOrgId: fila.organizationId,
    conversationId: fila.conversationId,
    contactId: fila.contactId,
    campaignId: fila.campaignId,
    refCreadoEn: fila.createdAt.toISOString(),
  };
}

export interface PagoAtribuido {
  referencia: string;
  montoClp: number | null;
  pagadoEn: string;
}

/**
 * Etiqueta «pagado» la conversación de origen en el tenant vendedor y emite `tag.added` (el worker lo
 * convierte en el disparador `tag_added` de sus flujos). Idempotente: una conversación ya etiquetada
 * no vuelve a disparar el flujo. Devuelve si etiquetó ahora.
 */
export async function etiquetarConversacionPagada(admin: Admin, queues: Pick<QueueService, "events">, origen: OrigenDelRef, pago: PagoAtribuido): Promise<boolean> {
  const tag = await admin.tag.upsert({
    where: { organizationId_name: { organizationId: origen.vendedorOrgId, name: "pagado" } },
    update: {},
    create: { organizationId: origen.vendedorOrgId, name: "pagado" },
  });
  const llave = { organizationId: origen.vendedorOrgId, tagId: tag.id, entityType: "conversation", entityId: origen.conversationId };
  const ya = await admin.tagAssignment.findUnique({ where: { organizationId_tagId_entityType_entityId: llave } });
  if (ya) return false;
  try {
    await admin.tagAssignment.create({ data: llave });
  } catch (e) {
    if ((e as { code?: string }).code === "P2002") return false; // otra réplica la etiquetó recién
    throw e;
  }
  await queues.events.add("emit", {
    organizationId: origen.vendedorOrgId,
    type: "tag.added",
    conversationId: origen.conversationId,
    contactId: origen.contactId ?? undefined,
    data: { tag: "pagado", via: "pago", ref: origen.ref, referencia: pago.referencia, montoClp: pago.montoClp },
    occurredAt: new Date().toISOString(),
  });
  return true;
}

/** Lo que guarda la org en `acquisition`: su origen, cuándo se registró y, si ya pagó, el pago. PURA. */
export function adquisicionNueva(previa: unknown, origen: OrigenDelRef, cambios: { registradoEn?: string; pago?: PagoAtribuido }): Record<string, unknown> {
  const p = (previa && typeof previa === "object" ? previa : {}) as Record<string, unknown>;
  // El primer origen manda: una cuenta que volvió por otro enlace no cambia de dueño de la venta.
  const base = p.ref ? p : { ...p, ...origen, fuente: "bot_vendedor" };
  return {
    ...base,
    ...(cambios.registradoEn && !base.registradoEn ? { registradoEn: cambios.registradoEn } : {}),
    ...(cambios.pago && !base.pago ? { pago: cambios.pago } : {}),
  };
}
