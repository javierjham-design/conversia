import { getEnv } from "@conversia/config";
import { withTenant } from "@conversia/database";
import { DIAS_DE_VIGENCIA_REF, enlacesConRef, nuevoRef } from "@conversia/agents";

/**
 * L2 (19-dic-2026) — LOS ENLACES DEL BOT VENDEDOR LLEVAN EL `ref` DE SU CONVERSACIÓN.
 *
 * El bot vendedor (el agente `conversia-ventas` del tenant TuBot, el mismo que el vigilante juzga
 * entero: `VIGILANTE_VENDEDOR`) manda enlaces a `/precios` y `/crear`. Antes de mandar su respuesta,
 * cada uno recibe `?ref=<8>` y queda en `attribution_refs` a qué conversación, contacto y campaña
 * del anuncio pertenece. La web ya guarda el `ref` y lo pasa al checkout y al registro; el pago lo
 * resuelve contra esta tabla y etiqueta la conversación de origen.
 *
 * Un `ref` por conversación mientras esté vigente (30 días): el mismo cliente que vuelve al chat la
 * semana siguiente sigue siendo la misma venta.
 */

/** ¿Este agente es el bot vendedor? `VIGILANTE_VENDEDOR` = "<slug de la org>/<slug del agente>". PURA. */
export function esElBotVendedor(orgSlug: string | null | undefined, agentSlug: string | null | undefined, config: string = getEnv().VIGILANTE_VENDEDOR): boolean {
  const [org, agente] = (config || "").split("/").map((s) => s.trim());
  return Boolean(org && agente && orgSlug === org && agentSlug === agente);
}

const PIDE_REF = /conversia\.cl\/(precios|crear)/i;

export interface DepsDelRef {
  /** El ref vigente de la conversación, o null. */
  vigente(organizationId: string, conversationId: string, desde: Date): Promise<string | null>;
  /** Intenta crear `ref`; false si la llave ya existía (choque). */
  crear(organizationId: string, conversationId: string, ref: string): Promise<boolean>;
}

const depsReales: DepsDelRef = {
  vigente: (organizationId, conversationId, desde) =>
    withTenant(organizationId, async (tx) => {
      const r = await tx.attributionRef.findFirst({
        where: { conversationId, createdAt: { gte: desde } },
        orderBy: { createdAt: "desc" },
        select: { ref: true },
      });
      return r?.ref ?? null;
    }),
  // Una transacción por intento: un choque de llave aborta la transacción entera (Postgres), y
  // reintentar adentro de la misma no sirve.
  crear: async (organizationId, conversationId, ref) => {
    try {
      await withTenant(organizationId, async (tx) => {
        const c = await tx.conversation.findUnique({ where: { id: conversationId }, select: { contactId: true, contact: { select: { campaignId: true } } } });
        await tx.attributionRef.create({
          data: { ref, organizationId, conversationId, contactId: c?.contactId ?? null, campaignId: c?.contact?.campaignId ?? null },
        });
      });
      return true;
    } catch (e) {
      if ((e as { code?: string }).code === "P2002") return false;
      throw e;
    }
  },
};

/** El ref de la conversación: el vigente o uno nuevo (reintenta ante el choque improbable). */
export async function refDeLaConversacion(organizationId: string, conversationId: string, ahora = new Date(), deps: DepsDelRef = depsReales): Promise<string> {
  const desde = new Date(ahora.getTime() - DIAS_DE_VIGENCIA_REF * 24 * 3600_000);
  const ya = await deps.vigente(organizationId, conversationId, desde);
  if (ya) return ya;
  for (let i = 0; i < 5; i++) {
    const ref = nuevoRef();
    if (await deps.crear(organizationId, conversationId, ref)) return ref;
  }
  throw new Error("no se pudo crear un ref de atribución en 5 intentos");
}

/** La respuesta del bot vendedor con el ref en sus enlaces a /precios y /crear. Sin enlaces, intacta. */
export async function conRefDeAtribucion(organizationId: string, conversationId: string, texto: string, deps: DepsDelRef = depsReales): Promise<string> {
  if (!PIDE_REF.test(texto)) return texto;
  const ref = await refDeLaConversacion(organizationId, conversationId, new Date(), deps);
  return enlacesConRef(texto, ref).texto;
}
