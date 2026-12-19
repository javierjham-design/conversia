import type IORedis from "ioredis";
import { getAdminPrisma } from "@conversia/database";
import { opsAlert } from "./ops-alert";

/**
 * VIGILANTE V5 (ADR-26) — ALERTA INMEDIATA SOLO PARA LO CRÍTICO.
 *
 * Las excepciones CRÍTICAS que abre el vigilante (falla grave de un bot, calidad baja, canario que
 * falla con clientes esperando, batería del vendedor dos horas seguidas, tope de IA) salen en el
 * momento por correo y webhook (`opsAlert`). Lo demás espera al resumen de las 08:00: un aviso por
 * cada advertencia sería ruido, y el ruido hace que nadie lea la alerta que importa.
 *
 * Solo los tipos del vigilante: las críticas de otros módulos (token de WhatsApp, cobros) ya avisan
 * por su cuenta y no se duplican. Cada excepción alerta UNA vez (dedupe por su id, en Redis).
 */
export const TIPOS_DEL_VIGILANTE = ["bot_falla_critica", "bot_calidad_baja", "canario_tenant", "bateria_vendedor", "vigilante_tope_alcanzado"] as const;
const LOCK_KEY = "conversia:vigilante:alertas:lock";

export interface ExcepcionCritica {
  id: string;
  type: string;
  title: string;
  detail: string | null;
  orgName: string | null;
}

/** El aviso de una excepción crítica. PURA. */
export function alertaDeExcepcion(e: ExcepcionCritica): { summary: string; description: string; severity: "critical"; dedupeKey: string } {
  return {
    summary: e.title,
    description: `${e.orgName ? `${e.orgName}.\n` : ""}${(e.detail ?? "").slice(0, 1500)}\n\nEn la cola de excepciones y en /admin/vigilante.`,
    severity: "critical",
    dedupeKey: `exc:${e.id}`,
  };
}

export async function runAlertasInmediatas(redis: IORedis, deps: { alertar?: typeof opsAlert } = {}): Promise<number> {
  const tomado = await redis.set(LOCK_KEY, String(process.pid), "EX", 55, "NX").catch(() => "OK");
  if (tomado === null) return 0;
  try {
    const admin = getAdminPrisma();
    const filas = await admin.platformException.findMany({
      where: { severity: "critical", type: { in: [...TIPOS_DEL_VIGILANTE] }, status: { in: ["open", "assigned"] }, createdAt: { gte: new Date(Date.now() - 30 * 60_000) } },
      select: { id: true, type: true, title: true, detail: true, organizationId: true },
      take: 50,
    });
    if (!filas.length) return 0;
    const orgs = await admin.organization.findMany({ where: { id: { in: [...new Set(filas.map((f) => f.organizationId))] } }, select: { id: true, name: true } });
    const nombre = new Map(orgs.map((o) => [o.id, o.name]));
    const alertar = deps.alertar ?? opsAlert;
    for (const f of filas) {
      const a = alertaDeExcepcion({ ...f, orgName: nombre.get(f.organizationId) ?? null });
      // Dedupe de 7 días por excepción: una misma crítica no vuelve a sonar en cada pasada.
      await alertar({ summary: a.summary, description: a.description, severity: a.severity }, { connection: redis as never, dedupeKey: a.dedupeKey, dedupeSeconds: 7 * 86_400 });
    }
    return filas.length;
  } finally {
    await redis.del(LOCK_KEY).catch(() => undefined);
  }
}

export function startAlertasInmediatas(redis: IORedis): () => void {
  const correr = () => void runAlertasInmediatas(redis).catch((e) => console.error("alertas inmediatas:", (e as Error).message));
  const cada = setInterval(correr, 60_000);
  cada.unref?.();
  return () => clearInterval(cada);
}
