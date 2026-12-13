import { fetchGraphWithProof, getEnv } from "@conversia/config";
import { getAdminPrisma, raiseException, withTenant } from "@conversia/database";
import { decryptCredential } from "./credentials.js";
import { enqueueNotification } from "./notifications/queue.js";

/**
 * SALUD DEL TOKEN DE INSTAGRAM / MESSENGER (prelanzamiento, 12-dic-2026).
 *
 * WhatsApp tenía su chequeo activo de tokens (`whatsapp-token-health.ts`); la conexión de Meta CRM,
 * de la que salen los tokens de página de Instagram y Messenger, no. Cuando el token vencía o Meta lo
 * revocaba, cada respuesta del bot fallaba mensaje a mensaje sin marcar nada ni avisar a nadie.
 *
 * Cada 15 min (la primera ~40 s después del arranque), un `GET me?fields=id` por conexión CONNECTED,
 * con `appsecret_proof` y 10 a la vez, como el de WhatsApp:
 *   - 190 / 102 (token inválido o vencido) → conexión `ERROR`, canales IG/Messenger en `error` (desde
 *     la etapa 6 nadie responde ni cobra por ellos), excepción y aviso al dueño. Se avisa UNA vez: la
 *     siguiente pasada ya no la mira, porque solo revisa las CONNECTED.
 *   - vence en menos de 7 días → un aviso, una sola vez por vencimiento.
 *   - bien → `lastCheckedAt`.
 * Cualquier otra falla (Meta caído, red) no marca nada: no se desconecta a un cliente por un hipo.
 */
export const PARALELO = 10;
const SIETE_DIAS_MS = 7 * 86_400_000;

export type ResultadoDelChequeo = "ok" | "vencido" | "indeterminado";

/** Qué significa la respuesta de Graph. PURA. */
export function clasificarRespuesta(ok: boolean, error?: { code?: unknown } | null): ResultadoDelChequeo {
  if (ok) return "ok";
  const code = Number(error?.code);
  return code === 190 || code === 102 ? "vencido" : "indeterminado";
}

/** ¿Toca avisar que vence? PURA. Solo con fecha conocida, futura y a menos de 7 días. */
export function venceProntamente(expiresAt: Date | null, ahora = new Date()): boolean {
  if (!expiresAt) return false;
  const falta = expiresAt.getTime() - ahora.getTime();
  return falta > 0 && falta < SIETE_DIAS_MS;
}

export interface ResumenSalud {
  revisadas: number;
  caidas: number;
  avisosDeVencimiento: number;
  indeterminadas: number;
  ms: number;
}

/**
 * Marca caída la conexión de Meta CRM de una org y sus canales de Instagram/Messenger, levanta la
 * excepción y avisa al dueño. Idempotente: si la conexión ya no estaba CONNECTED, no hace nada (así
 * el chequeo y un envío fallido a la vez no avisan dos veces). La usa también `messaging-send`.
 */
export async function marcarConexionMetaCaida(organizationId: string, detalle: string): Promise<boolean> {
  const cambio = await withTenant(organizationId, async (tx) => {
    const r = await tx.metaCrmConnection.updateMany({
      where: { organizationId, status: "CONNECTED" },
      data: { status: "ERROR", lastError: `Meta rechazó el token: ${detalle}`.slice(0, 500) },
    });
    if (r.count === 0) return false;
    await tx.channelConnection.updateMany({ where: { type: { in: ["INSTAGRAM", "MESSENGER"] as never }, status: "active" }, data: { status: "error" } });
    await tx.integrationEvent.create({
      data: {
        organizationId,
        provider: "meta_crm",
        type: "connection.token_invalid",
        status: "error",
        message: "Meta rechazó el token de Instagram y Messenger: reconéctalos desde Canales para que el asistente siga respondiendo.",
        payload: { detalle: detalle.slice(0, 300) } as object,
      },
    });
    return true;
  });
  if (!cambio) return false;
  await raiseException(getAdminPrisma(), {
    organizationId,
    type: "meta_crm_token_invalido",
    severity: "warning",
    title: "Instagram y Messenger desconectados: Meta rechazó el token",
    detail: `El chequeo de salud recibió ${detalle.slice(0, 200)}. El cliente tiene que reconectar desde Canales.`,
    dedupeKey: organizationId,
  }).catch(() => undefined);
  await enqueueNotification({ eventKey: "meta.disconnected", organizationId, data: {} }).catch(() => undefined);
  return true;
}

/** Aviso de vencimiento, UNA vez por fecha de vencimiento (se reconoce por el evento ya dejado). */
async function avisarVencimiento(organizationId: string, expiresAt: Date): Promise<boolean> {
  const clave = expiresAt.toISOString();
  const nuevo = await withTenant(organizationId, async (tx) => {
    const ya = await tx.integrationEvent.findFirst({
      where: { organizationId, type: "connection.expiry_warned", payload: { path: ["expiresAt"], equals: clave } },
      select: { id: true },
    });
    if (ya) return false;
    await tx.integrationEvent.create({
      data: { organizationId, provider: "meta_crm", type: "connection.expiry_warned", status: "warning", message: "La conexión con Meta vence en menos de 7 días: hay que reconectarla desde Canales.", payload: { expiresAt: clave } as object },
    });
    return true;
  });
  if (!nuevo) return false;
  const fecha = new Intl.DateTimeFormat("es-CL", { timeZone: "America/Santiago", day: "numeric", month: "long" }).format(expiresAt);
  await enqueueNotification({ eventKey: "meta.expiring", organizationId, data: { fecha } }).catch(() => undefined);
  return true;
}

export async function runMetaCrmTokenHealth(): Promise<ResumenSalud> {
  const t0 = Date.now();
  const admin = getAdminPrisma();
  const v = getEnv().META_GRAPH_VERSION;
  const conexiones = await admin.metaCrmConnection.findMany({
    where: { status: "CONNECTED", credentialId: { not: null } },
    select: { id: true, organizationId: true, credentialId: true, expiresAt: true },
  });
  const credenciales = await admin.integrationCredential.findMany({
    where: { id: { in: conexiones.map((c) => c.credentialId!) } },
    select: { id: true, ciphertext: true },
  });
  const cifrado = new Map(credenciales.map((c) => [c.id, c.ciphertext]));
  const resumen: ResumenSalud = { revisadas: 0, caidas: 0, avisosDeVencimiento: 0, indeterminadas: 0, ms: 0 };

  let i = 0;
  const trabajar = async () => {
    while (i < conexiones.length) {
      const c = conexiones[i++]!;
      resumen.revisadas++;
      try {
        const texto = cifrado.get(c.credentialId!);
        if (!texto) continue;
        const token = decryptCredential(texto);
        const res = await fetchGraphWithProof(`https://graph.facebook.com/${v}/me?fields=id&access_token=${encodeURIComponent(token)}`, token);
        const json = (await res.json().catch(() => ({}))) as { error?: { code?: unknown; message?: string } };
        const r = clasificarRespuesta(res.ok, json.error);
        if (r === "vencido") {
          if (await marcarConexionMetaCaida(c.organizationId, `error ${String(json.error?.code)}: ${json.error?.message ?? ""}`)) resumen.caidas++;
        } else if (r === "ok") {
          await withTenant(c.organizationId, (tx) => tx.metaCrmConnection.update({ where: { organizationId: c.organizationId }, data: { lastCheckedAt: new Date() } }));
          if (venceProntamente(c.expiresAt) && (await avisarVencimiento(c.organizationId, c.expiresAt!))) resumen.avisosDeVencimiento++;
        } else {
          resumen.indeterminadas++;
        }
      } catch {
        resumen.indeterminadas++;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALELO, conexiones.length) }, trabajar));
  resumen.ms = Date.now() - t0;
  return resumen;
}

export function startMetaCrmTokenHealth(): () => void {
  const cada = setInterval(() => void runMetaCrmTokenHealth().catch((e) => console.error("meta-crm-token-health:", e)), 15 * 60_000);
  cada.unref?.();
  const primera = setTimeout(() => void runMetaCrmTokenHealth().catch(() => undefined), 40_000);
  primera.unref?.();
  return () => {
    clearInterval(cada);
    clearTimeout(primera);
  };
}
