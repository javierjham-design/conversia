import { getEnv, brandOf } from "@conversia/config";

/**
 * Alerta al SUPER ADMIN por los canales externos de operación: el webhook (`OPS_ALERT_WEBHOOK_URL`
 * → BetterStack/Slack) y el CORREO (`OPS_ALERT_EMAIL`). Es el mecanismo real para "avisar al super
 * admin" (no existe un notifySuperAdmin en código; la consola in-app son las platform_exceptions).
 * No-op si no hay ningún canal. Best-effort: nunca lanza.
 *
 * 4-dic-2026, antes de las campañas: en producción NO había webhook cargado, así que estas alertas
 * (fusible cortado, token de WhatsApp caído, cobro recurrente sin credenciales, una compra sin
 * cuenta que vence y hay que devolver…) solo quedaban en el log, donde nadie las lee. Por eso el
 * correo: llega aunque nadie haya armado un BetterStack.
 *
 * Una misma alerta sale UNA vez por hora: con `connection` + `dedupeKey` la ventana vive en Redis
 * (SET NX EX, entre procesos); sin eso, en este proceso, por `dedupeKey` o por el `summary`. Sin
 * ese tope, un débito de bolsa caído mandaría un correo por cada mensaje que no salió.
 */
export type OpsAlertInput = { summary: string; description: string; severity?: "info" | "warning" | "critical" };

const UNA_HORA_MS = 60 * 60 * 1000;
const vistasEnEsteProceso = new Map<string, number>();

/** ¿Esta alerta ya salió dentro de la ventana? Si no, la anota. Pura sobre el mapa que recibe. */
export function alertaRepetida(clave: string, ahora: number, vistas: Map<string, number>, ventanaMs = UNA_HORA_MS): boolean {
  const antes = vistas.get(clave);
  if (antes !== undefined && ahora - antes < ventanaMs) return true;
  vistas.set(clave, ahora);
  if (vistas.size > 500) {
    for (const [k, t] of vistas) if (ahora - t >= ventanaMs) vistas.delete(k);
  }
  return false;
}

const esc = (t: string) => t.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const ICONO = { critical: "🚨", warning: "⚠️", info: "ℹ️" } as const;

/** El correo de la alerta (puro: asunto y cuerpo). */
export function correoDeLaAlerta(input: OpsAlertInput): { subject: string; html: string } {
  const severity = input.severity ?? "critical";
  return {
    subject: `${ICONO[severity]} Operación: ${input.summary}`.slice(0, 200),
    html:
      `<div style="font-family:system-ui,Arial;max-width:560px;color:#0f172a">` +
      `<h3 style="margin:0 0 12px">${esc(input.summary)}</h3>` +
      `<p style="white-space:pre-wrap;margin:0 0 16px">${esc(input.description)}</p>` +
      `<p style="font-size:12px;color:#64748b">Alerta automática de operación (${severity}). La misma alerta se repite como máximo una vez por hora.</p>` +
      `</div>`,
  };
}

export async function opsAlert(
  input: OpsAlertInput,
  opts?: { connection?: { set: (k: string, v: string, ...args: unknown[]) => Promise<unknown> }; dedupeKey?: string; dedupeSeconds?: number },
): Promise<void> {
  const env = getEnv();
  const url = env.OPS_ALERT_WEBHOOK_URL;
  const correo = env.OPS_ALERT_EMAIL;
  if (!url && !correo) return;
  try {
    if (opts?.connection && opts.dedupeKey) {
      const ok = await opts.connection.set(`ops-alert:${opts.dedupeKey}`, "1", "EX", opts.dedupeSeconds ?? 3600, "NX");
      if (ok === null) return; // ya se avisó dentro de la ventana
    } else if (alertaRepetida(opts?.dedupeKey ?? input.summary, Date.now(), vistasEnEsteProceso)) {
      return;
    }
    const envios: Promise<unknown>[] = [];
    if (url) {
      envios.push(
        fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ summary: input.summary, description: input.description, severity: input.severity ?? "critical" }),
        }).catch(() => undefined),
      );
    }
    if (correo) envios.push(enviarCorreoDeOperacion(correo, input));
    await Promise.all(envios);
  } catch {
    /* best-effort */
  }
}

/**
 * Manda un correo de operación con el remitente de la plataforma (TuBot: su llave de Resend es la de
 * siempre) a una o varias direcciones separadas por coma. Lo usan las alertas y el resumen diario del
 * vigilante (V5). Devuelve si salió; nunca lanza, pero GRITA en el log cuando no sale.
 */
export async function enviarCorreoHtml(to: string, subject: string, html: string): Promise<boolean> {
  const marca = brandOf({ brand: "tubot" });
  if (!marca.resendApiKey) {
    console.error(`🚨 Correo de operación SIN enviar (falta RESEND_API_KEY): ${subject}`);
    return false;
  }
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { authorization: `Bearer ${marca.resendApiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ from: marca.mailFrom, to: to.split(",").map((s) => s.trim()).filter(Boolean), subject, html }),
    });
    if (!res.ok) console.error(`🚨 El correo «${subject}» NO salió: Resend ${res.status}`);
    return res.ok;
  } catch (err) {
    console.error(`🚨 El correo «${subject}» NO salió: ${(err as Error).message?.slice(0, 160)}`);
    return false;
  }
}

async function enviarCorreoDeOperacion(to: string, input: OpsAlertInput): Promise<void> {
  const { subject, html } = correoDeLaAlerta(input);
  await enviarCorreoHtml(to, subject, html);
}
