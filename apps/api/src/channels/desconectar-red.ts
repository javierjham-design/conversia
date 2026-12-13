import { fetchGraphWithProof, getEnv } from "@conversia/config";
import { decryptSecret } from "../common/crypto";
import type { PrismaService } from "../prisma.service";

/**
 * DESCONECTAR INSTAGRAM O MESSENGER DESCONECTA DE VERDAD (prelanzamiento, 12-dic-2026).
 *
 * `DELETE /channels/:id` borraba la fila del canal y nada más: el activo de Meta seguía
 * habilitado y la página seguía suscrita a la app, así que el siguiente DM volvía a entrar, el
 * worker RECREABA el canal (sin agente, y en Instagram con el id de la cuenta donde iba el de la
 * página) y cada respuesta fallaba. El cliente creía haber desconectado y seguía recibiendo DMs
 * que nadie contestaba.
 *
 * Instagram y Messenger cuelgan de la MISMA página de Facebook: desconectar una red no puede
 * apagar la otra en silencio. Por eso el plan mira qué canales QUEDAN en esa página:
 *  - Instagram: se apaga su cuenta (y las cuentas IG registradas para esa página). La página
 *    solo se apaga —y se desuscribe— si no queda un Messenger en ella.
 *  - Messenger: se apaga la página (es por donde entran sus DMs). Se desuscribe solo si no queda
 *    un Instagram en ella, porque los DMs de Instagram también llegan por la suscripción de la página.
 */
export interface CanalDeRed {
  id: string;
  type: string;
  config: unknown;
}

export interface PlanDeDesconexion {
  pageId: string | null;
  /** Cuentas de Instagram (externalId) a deshabilitar. */
  igIds: string[];
  /** Deshabilitar el activo `page` de `pageId`. */
  apagarPagina: boolean;
  /** Deshabilitar también las cuentas IG cuyo `meta.pageId` es esta página. */
  apagarIgDeLaPagina: boolean;
  /** `DELETE {pageId}/subscribed_apps` (best-effort, fuera de la transacción). */
  desuscribir: boolean;
}

const cfg = (c: CanalDeRed) => ((c.config ?? {}) as Record<string, unknown>);
const texto = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : v != null && typeof v !== "object" ? String(v) : null);

export function planDeDesconexion(canal: CanalDeRed, otros: CanalDeRed[]): PlanDeDesconexion | null {
  if (canal.type !== "INSTAGRAM" && canal.type !== "MESSENGER") return null;
  const pageId = texto(cfg(canal).pageId);
  const enLaPagina = (tipo: string) => !!pageId && otros.some((o) => o.id !== canal.id && o.type === tipo && texto(cfg(o).pageId) === pageId);
  if (canal.type === "INSTAGRAM") {
    const igId = texto(cfg(canal).igId);
    const quedaMessenger = enLaPagina("MESSENGER");
    return { pageId, igIds: igId ? [igId] : [], apagarPagina: !quedaMessenger, apagarIgDeLaPagina: true, desuscribir: !!pageId && !quedaMessenger };
  }
  const quedaInstagram = enLaPagina("INSTAGRAM");
  return { pageId, igIds: [], apagarPagina: true, apagarIgDeLaPagina: !quedaInstagram, desuscribir: !!pageId && !quedaInstagram };
}

/**
 * Quita la suscripción de la app a la página en Meta. Best-effort: si Meta falla (token vencido,
 * página ya sin la app), la desconexión de nuestro lado ya se hizo y queda un evento `warning`;
 * no se le devuelve un error al cliente por algo que no puede arreglar desde ahí.
 */
export async function desuscribirPagina(prisma: PrismaService, organizationId: string, pageId: string): Promise<boolean> {
  const v = getEnv().META_GRAPH_VERSION;
  let error: string | null = null;
  try {
    const tokenCrm = await prisma.withTenant(organizationId, async (tx) => {
      const conn = await tx.metaCrmConnection.findUnique({ where: { organizationId } });
      if (!conn?.credentialId) return null;
      const cred = await tx.integrationCredential.findUnique({ where: { id: conn.credentialId } });
      return cred ? decryptSecret(cred.ciphertext) : null;
    });
    if (!tokenCrm) throw new Error("sin conexión de Meta CRM con token");
    const paginaRes = await fetchGraphWithProof(`https://graph.facebook.com/${v}/${encodeURIComponent(pageId)}?fields=access_token&access_token=${encodeURIComponent(tokenCrm)}`, tokenCrm);
    const pagina = (await paginaRes.json().catch(() => ({}))) as { access_token?: string; error?: { message?: string } };
    if (!paginaRes.ok || !pagina.access_token) throw new Error(pagina.error?.message ?? `Graph ${paginaRes.status}`);
    const res = await fetchGraphWithProof(
      `https://graph.facebook.com/${v}/${encodeURIComponent(pageId)}/subscribed_apps?access_token=${encodeURIComponent(pagina.access_token)}`,
      pagina.access_token,
      { method: "DELETE" },
    );
    if (!res.ok) {
      const j = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
      throw new Error(j.error?.message ?? `Graph ${res.status}`);
    }
  } catch (e) {
    error = (e as Error).message;
  }
  await prisma
    .withTenant(organizationId, (tx) =>
      tx.integrationEvent.create({
        data: {
          organizationId,
          provider: "meta_crm",
          type: "page.unsubscribed",
          status: error ? "warning" : "ok",
          message: error
            ? `No pudimos quitar la suscripción de la página en Meta (${error.slice(0, 160)}). De nuestro lado quedó desconectada: los mensajes que lleguen se descartan.`
            : "Página desuscrita de la app en Meta.",
          payload: { pageId } as object,
        },
      }),
    )
    .catch(() => undefined);
  return error === null;
}
