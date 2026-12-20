import type IORedis from "ioredis";
import { getEnv } from "@conversia/config";
import { sendEmail } from "./email";

/**
 * Alerta de operación desde la API (vigilante V4, ADR-26): el mismo trato que `apps/worker/src/ops-alert.ts`
 * (webhook `OPS_ALERT_WEBHOOK_URL` + correo `OPS_ALERT_EMAIL`), para lo que solo la API puede ver: que
 * el worker dejó de latir. Hasta ahora la API no tenía canal de alerta (hueco 2 del documento del
 * vigilante): lo que nacía acá se quedaba en el log.
 *
 * Una misma alerta sale como mucho una vez por `dedupeSeconds` (SET NX EX en Redis, entre réplicas).
 * Best-effort: nunca lanza. Sin ningún canal configurado, deja el aviso en el log.
 */
type Redis = Pick<IORedis, "set">;

export async function opsAlertApi(
  input: { summary: string; description: string; severity: "warning" | "critical" },
  opts: { redis?: Redis; dedupeKey?: string; dedupeSeconds?: number } = {},
): Promise<void> {
  const env = getEnv();
  try {
    if (opts.redis && opts.dedupeKey) {
      const ok = await opts.redis.set(`ops-alert:${opts.dedupeKey}`, "1", "EX", opts.dedupeSeconds ?? 3600, "NX");
      if (ok === null) return;
    }
    if (!env.OPS_ALERT_WEBHOOK_URL && !env.OPS_ALERT_EMAIL) {
      console.error(`🚨 Alerta de operación SIN canal (falta OPS_ALERT_EMAIL u OPS_ALERT_WEBHOOK_URL en la API): ${input.summary}`);
      return;
    }
    const envios: Promise<unknown>[] = [];
    if (env.OPS_ALERT_WEBHOOK_URL) {
      envios.push(
        fetch(env.OPS_ALERT_WEBHOOK_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) }).catch(() => undefined),
      );
    }
    if (env.OPS_ALERT_EMAIL) {
      const esc = (t: string) => t.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
      for (const to of env.OPS_ALERT_EMAIL.split(",").map((s) => s.trim()).filter(Boolean)) {
        envios.push(
          sendEmail({
            to,
            subject: `${input.severity === "critical" ? "🚨" : "⚠️"} Operación: ${input.summary}`.slice(0, 200),
            html: `<div style="font-family:system-ui,Arial;max-width:560px"><h3 style="margin:0 0 12px">${esc(input.summary)}</h3><p style="white-space:pre-wrap">${esc(input.description)}</p></div>`,
          }),
        );
      }
    }
    await Promise.all(envios);
  } catch {
    /* best-effort */
  }
}
