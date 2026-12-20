import type IORedis from "ioredis";
import { WORKFLOWS_VIGILADOS, type CorridaDeWorkflow } from "./vigilante-resumen";

/**
 * VIGILANTE V1 (ADR-26) — el último resultado de los workflows de GitHub que vigilan producción
 * (humo diario, auditoría de créditos, e2e del dueño), para la pantalla `/admin/vigilante`.
 *
 * La pantalla NUNCA espera a GitHub: devuelve lo último guardado en Redis y, si tiene más de
 * 10 min, lo refresca en segundo plano (un solo refresco a la vez entre réplicas, por cerrojo).
 * La primera vez dice «consultando» y a los segundos ya está. Así una caída o un límite de
 * GitHub no le cuesta a la pantalla su tiempo de respuesta.
 *
 * El repositorio es público: sin `GITHUB_TOKEN` se lee igual (60 pedidos/hora por IP; con la caché
 * son 3 cada 10 min). Con un token de SOLO LECTURA el tope sube.
 */
export const CACHE_KEY = "conversia:vigilante:github";
const LOCK_KEY = "conversia:vigilante:github:refrescando";
export const FRESCO_MS = 10 * 60_000;

type Redis = Pick<IORedis, "get" | "set">;

export interface EstadoGithub {
  ts: number | null; // cuándo se consultó; null = todavía nunca
  corridas: Record<string, CorridaDeWorkflow | null>;
  error: string | null;
  apagado?: boolean;
}

/** Pide la última corrida en `main` de cada workflow vigilado. Lanza solo si NINGUNO respondió. */
export async function consultarGithub(repo: string, token: string, fetchImpl: typeof fetch = fetch): Promise<EstadoGithub> {
  const corridas: Record<string, CorridaDeWorkflow | null> = {};
  const errores: string[] = [];
  await Promise.all(
    WORKFLOWS_VIGILADOS.map(async (w) => {
      try {
        const res = await fetchImpl(`https://api.github.com/repos/${repo}/actions/workflows/${w.archivo}/runs?branch=main&per_page=1`, {
          headers: { accept: "application/vnd.github+json", "user-agent": "conversia-vigilante", ...(token ? { authorization: `Bearer ${token}` } : {}) },
          signal: AbortSignal.timeout(5_000),
        });
        if (!res.ok) {
          errores.push(`${w.archivo}: GitHub respondió ${res.status}`);
          return;
        }
        const json = (await res.json()) as { workflow_runs?: Array<{ status?: string; conclusion?: string | null; created_at?: string; html_url?: string }> };
        const r = json.workflow_runs?.[0];
        corridas[w.archivo] = r ? { status: r.status ?? null, conclusion: r.conclusion ?? null, createdAt: r.created_at ?? null, url: r.html_url ?? null } : null;
      } catch (e) {
        errores.push(`${w.archivo}: ${(e as Error).name === "TimeoutError" ? "GitHub no respondió en 5 s" : "sin conexión con GitHub"}`);
      }
    }),
  );
  if (Object.keys(corridas).length === 0 && errores.length) throw new Error(errores.join(" · "));
  return { ts: Date.now(), corridas, error: errores.length ? errores.join(" · ") : null };
}

/** ¿Hay que refrescar lo guardado? PURA. */
export function hayQueRefrescar(guardado: EstadoGithub | null, ahora: number): boolean {
  return !guardado?.ts || ahora - guardado.ts > FRESCO_MS;
}

/**
 * Lo que muestra la pantalla: lo guardado (aunque esté viejo) y, si toca, dispara el refresco SIN
 * esperarlo. `refrescar` se inyecta para poder probarlo sin red.
 */
export async function estadoDeGithub(
  redis: Redis,
  opts: { apagado: boolean; repo: string; token: string; ahora?: number; refrescar?: () => Promise<EstadoGithub> },
): Promise<EstadoGithub> {
  if (opts.apagado) return { ts: null, corridas: {}, error: null, apagado: true };
  const ahora = opts.ahora ?? Date.now();
  let guardado: EstadoGithub | null = null;
  try {
    const raw = await redis.get(CACHE_KEY);
    guardado = raw ? (JSON.parse(raw) as EstadoGithub) : null;
  } catch {
    guardado = null;
  }
  if (hayQueRefrescar(guardado, ahora)) {
    const refrescar = opts.refrescar ?? (() => consultarGithub(opts.repo, opts.token));
    void (async () => {
      const tomado = await redis.set(LOCK_KEY, "1", "EX", 30, "NX").catch(() => null);
      if (tomado === null) return; // otro proceso ya está refrescando
      try {
        const nuevo = await refrescar();
        await redis.set(CACHE_KEY, JSON.stringify(nuevo), "EX", 86_400);
      } catch (e) {
        // Se guarda el error CON lo último bueno: la pantalla sigue mostrando la última corrida
        // conocida y dice por qué no se pudo actualizar.
        const conError: EstadoGithub = { ts: Date.now(), corridas: guardado?.corridas ?? {}, error: (e as Error).message.slice(0, 300) };
        await redis.set(CACHE_KEY, JSON.stringify(conError), "EX", 86_400).catch(() => undefined);
      }
    })().catch(() => undefined);
  }
  return guardado ?? { ts: null, corridas: {}, error: null };
}
