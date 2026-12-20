import type IORedis from "ioredis";
import {
  RailwayCliente,
  WORKER_HEARTBEAT_KEY,
  autofixEncendido,
  correrAutocorreccion,
  depsDeRegistro,
  getAdminPrisma,
  type ReglaDeAutocorreccion,
  type ResumenDelMotor,
} from "@conversia/database";
import { opsAlertApi } from "../common/ops-alert";

/**
 * VIGILANTE V4 (ADR-26) — WORKER SIN LATIDO → REINICIO. La única regla de la lista blanca que corre en
 * la API: un worker caído (o con el event loop trabado) no puede reiniciarse a sí mismo, y la API es
 * la que lee su latido en `/health/status`.
 *
 * Sin latido hace más de 2 min → reinicia el despliegue vivo del servicio worker en Railway
 * (`deploymentRestart`), como mucho una vez cada 30 min. A los 5 min mira si volvió a latir; si no,
 * alerta crítica. En seco (`VIGILANTE_AUTOFIX` ≠ "true") solo registra que lo habría reiniciado; sin
 * `RAILWAY_TOKEN`, avisa en vez de actuar.
 */
export const SIN_LATIDO_MS = 120_000;
const LOCK_KEY = "conversia:selfheal:latido:lock";
export const ULTIMA_LATIDO_KEY = "conversia:selfheal:latido:ultima";

/** Edad del latido del worker en ms (Infinity si no hay). PURA. */
export function edadDelLatido(raw: string | null, ahora: number): number {
  if (!raw) return Infinity;
  try {
    const ts = Number((JSON.parse(raw) as { ts?: number }).ts);
    return Number.isFinite(ts) ? ahora - ts : Infinity;
  } catch {
    return Infinity;
  }
}

export function reglaWorkerSinLatido(redis: Pick<IORedis, "get">, cfg: { railwayToken: string; railwayApi: string; servicio: string }, railway = cfg.railwayToken ? new RailwayCliente(cfg.railwayToken, cfg.railwayApi) : null): ReglaDeAutocorreccion {
  return {
    id: "worker_sin_latido",
    tipo: "accion",
    tope: { max: 1, ventanaMs: 30 * 60_000, porTarget: true },
    verificarTrasMs: 5 * 60_000,
    puedeActuar: () => !!railway,
    async detectar() {
      const edad = edadDelLatido(await redis.get(WORKER_HEARTBEAT_KEY), Date.now());
      return edad > SIN_LATIDO_MS ? [{ target: `servicio/${cfg.servicio}`, reason: edad === Infinity ? "el worker no tiene latido" : `el worker no late hace ${Math.round(edad / 1000)} s` }] : [];
    },
    describir: () => `reiniciar el servicio ${cfg.servicio} en Railway`,
    async actuar() {
      if (!railway) return { ok: false, detalle: "sin RAILWAY_TOKEN" };
      const ctx = await railway.contexto();
      const servicio = (await railway.servicios(ctx.projectId)).find((s) => s.name === cfg.servicio);
      if (!servicio) return { ok: false, detalle: `no encontré el servicio «${cfg.servicio}» en Railway` };
      const vivo = (await railway.despliegues({ projectId: ctx.projectId, serviceId: servicio.id, environmentId: ctx.environmentId })).find((d) => d.status === "SUCCESS");
      if (!vivo) return { ok: false, detalle: "el worker no tiene un despliegue en SUCCESS para reiniciar" };
      await railway.reiniciar(vivo.id);
      return { ok: true, detalle: `reiniciado el despliegue ${vivo.id}` };
    },
    async resuelto() {
      return edadDelLatido(await redis.get(WORKER_HEARTBEAT_KEY), Date.now()) < 60_000;
    },
  };
}

/** Una pasada (cerrojo entre réplicas de la API). */
export async function runLatido(redis: IORedis): Promise<(ResumenDelMotor & { autofix: boolean }) | null> {
  const tomado = await redis.set(LOCK_KEY, String(process.pid), "EX", 25, "NX").catch(() => "OK");
  if (tomado === null) return null;
  try {
    const autofix = autofixEncendido(process.env.VIGILANTE_AUTOFIX);
    const regla = reglaWorkerSinLatido(redis, {
      railwayToken: process.env.RAILWAY_TOKEN ?? "",
      railwayApi: process.env.VIGILANTE_RAILWAY_API || "https://backboard.railway.com/graphql/v2",
      servicio: process.env.VIGILANTE_SERVICIO_WORKER || "worker",
    });
    const deps = depsDeRegistro(getAdminPrisma() as never, (a) => opsAlertApi({ summary: a.summary, description: a.description, severity: a.severity }, { redis, dedupeKey: a.dedupeKey }));
    const r = await correrAutocorreccion([regla], deps, { autofix });
    await redis.set(ULTIMA_LATIDO_KEY, JSON.stringify({ ts: Date.now(), autofix, ...r }), "EX", 7 * 86_400).catch(() => undefined);
    return { ...r, autofix };
  } finally {
    await redis.del(LOCK_KEY).catch(() => undefined);
  }
}
