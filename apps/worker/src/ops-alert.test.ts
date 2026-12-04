import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Las alertas de operación llegan por CORREO (4-dic-2026).
 *
 * En producción no había webhook de operación cargado: el fusible cortado, el token de WhatsApp
 * caído, el cobro recurrente sin credenciales o una compra sin cuenta que vence y hay que
 * devolver quedaban SOLO en el log. Ahora `opsAlert` también manda un correo a `OPS_ALERT_EMAIL`,
 * y todas las alertas del worker pasan por ahí.
 */

let entorno: Record<string, string> = {};
vi.mock("@conversia/config", () => ({
  getEnv: () => entorno,
  brandOf: () => ({ mailFrom: "TuBot <no-reply@tubot.cl>", resendApiKey: entorno.RESEND_API_KEY ?? "" }),
}));
vi.mock("@conversia/database", () => ({ getAdminPrisma: () => ({}) }));

import { opsAlert, alertaRepetida, correoDeLaAlerta } from "./ops-alert";
import { alertOwner } from "./subscription-billing/billing-emails";

type Llamada = { url: string; cuerpo: any };
let llamadas: Llamada[] = [];
let respuestaResend = { ok: true, status: 200 };

beforeEach(() => {
  llamadas = [];
  respuestaResend = { ok: true, status: 200 };
  vi.stubGlobal("fetch", async (url: string, init: { body: string }) => {
    llamadas.push({ url, cuerpo: JSON.parse(init.body) });
    return url.includes("resend.com") ? respuestaResend : { ok: true, status: 200 };
  });
});
afterEach(() => vi.unstubAllGlobals());

// Cada prueba usa un resumen propio: la ventana de una hora vive en el proceso.
let n = 0;
const unica = (t: string) => `${t} #${++n}`;

describe("opsAlert manda la alerta por correo", () => {
  it("EL DEFECTO: sin webhook, con OPS_ALERT_EMAIL, la alerta SALE por correo", async () => {
    entorno = { OPS_ALERT_WEBHOOK_URL: "", OPS_ALERT_EMAIL: "jaedo@tubot.cl", RESEND_API_KEY: "re_x" };
    const resumen = unica("Fusible de mensajería cortado (conversia)");
    await opsAlert({ summary: resumen, description: "Se superó el techo global.", severity: "critical" });
    expect(llamadas).toHaveLength(1);
    expect(llamadas[0]!.url).toBe("https://api.resend.com/emails");
    expect(llamadas[0]!.cuerpo.to).toEqual(["jaedo@tubot.cl"]);
    expect(llamadas[0]!.cuerpo.subject).toContain(resumen);
    expect(llamadas[0]!.cuerpo.from).toBe("TuBot <no-reply@tubot.cl>");
  });

  it("sin ningún canal no hace nada", async () => {
    entorno = { OPS_ALERT_WEBHOOK_URL: "", OPS_ALERT_EMAIL: "", RESEND_API_KEY: "re_x" };
    await opsAlert({ summary: unica("x"), description: "y" });
    expect(llamadas).toHaveLength(0);
  });

  it("con webhook y correo, salen los dos", async () => {
    entorno = { OPS_ALERT_WEBHOOK_URL: "https://hooks.example/ops", OPS_ALERT_EMAIL: "a@b.cl, c@d.cl", RESEND_API_KEY: "re_x" };
    await opsAlert({ summary: unica("Token caído"), description: "d", severity: "warning" });
    expect(llamadas.map((l) => l.url).sort()).toEqual(["https://api.resend.com/emails", "https://hooks.example/ops"]);
    expect(llamadas.find((l) => l.url.includes("resend"))!.cuerpo.to).toEqual(["a@b.cl", "c@d.cl"]);
    expect(llamadas.find((l) => l.url.includes("hooks"))!.cuerpo).toMatchObject({ severity: "warning" });
  });

  it("la misma alerta dentro de la hora no vuelve a salir (un débito caído no manda un correo por mensaje)", async () => {
    entorno = { OPS_ALERT_WEBHOOK_URL: "", OPS_ALERT_EMAIL: "jaedo@tubot.cl", RESEND_API_KEY: "re_x" };
    const resumen = unica("Débito de bolsa caído");
    await opsAlert({ summary: resumen, description: "mensaje 1" });
    await opsAlert({ summary: resumen, description: "mensaje 2" });
    await opsAlert({ summary: resumen, description: "mensaje 3" });
    expect(llamadas).toHaveLength(1);
  });

  it("con dedupeKey distinta, dos organizaciones caídas avisan las dos", async () => {
    entorno = { OPS_ALERT_WEBHOOK_URL: "", OPS_ALERT_EMAIL: "jaedo@tubot.cl", RESEND_API_KEY: "re_x" };
    const resumen = unica("WhatsApp token inválido (190)");
    await opsAlert({ summary: resumen, description: "org A" }, { dedupeKey: `${resumen}:a` });
    await opsAlert({ summary: resumen, description: "org B" }, { dedupeKey: `${resumen}:b` });
    expect(llamadas).toHaveLength(2);
  });

  it("si Resend lo rechaza, lo GRITA en el log (y no lanza)", async () => {
    entorno = { OPS_ALERT_WEBHOOK_URL: "", OPS_ALERT_EMAIL: "jaedo@tubot.cl", RESEND_API_KEY: "re_x" };
    respuestaResend = { ok: false, status: 403 };
    const errores: string[] = [];
    const espia = vi.spyOn(console, "error").mockImplementation((m: string) => void errores.push(String(m)));
    await expect(opsAlert({ summary: unica("x"), description: "y" })).resolves.toBeUndefined();
    espia.mockRestore();
    expect(errores.join("\n")).toMatch(/NO salió: Resend 403/);
  });

  it("alertOwner (cobro rechazado, compra sin cuenta vencida) también llega por correo", async () => {
    entorno = { OPS_ALERT_WEBHOOK_URL: "", OPS_ALERT_EMAIL: "jaedo@tubot.cl", RESEND_API_KEY: "re_x" };
    await alertOwner(unica("Compra sin cuenta VENCIDA a los 30 días: ana@x.cl · trimestral · $74.990"));
    expect(llamadas).toHaveLength(1);
    expect(llamadas[0]!.cuerpo.subject).toContain("Compra sin cuenta VENCIDA");
  });
});

describe("el correo de la alerta", () => {
  it("escapa lo que viene de afuera (nombres de tenant, mensajes de error)", () => {
    const { subject, html } = correoDeLaAlerta({ summary: "Bolsa agotada — <b>Clínica</b>", description: `El tenant "<script>x</script>"` });
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
    expect(subject.startsWith("🚨")).toBe(true);
  });
});

describe("alertaRepetida — la ventana de una hora", () => {
  const H = 60 * 60 * 1000;
  it.each([
    ["primera vez", [], 0, false],
    ["a los 10 minutos", [0], 10 * 60 * 1000, true],
    ["justo antes de la hora", [0], H - 1, true],
    ["a la hora", [0], H, false],
  ] as const)("%s → repetida=%s", (_t, antes, ahora, esperado) => {
    const vistas = new Map<string, number>();
    for (const t of antes) vistas.set("k", t);
    expect(alertaRepetida("k", ahora, vistas)).toBe(esperado);
  });
  it("claves distintas no se pisan", () => {
    const vistas = new Map<string, number>();
    expect(alertaRepetida("a", 0, vistas)).toBe(false);
    expect(alertaRepetida("b", 1, vistas)).toBe(false);
  });
});

describe("nadie más llama al webhook por su cuenta", () => {
  // Si una alerta vuelve a hacer su propio fetch al webhook, se salta el correo y vuelve a
  // quedar muda en producción. Se busca en el CÓDIGO (sin comentarios), no en el texto.
  const sinComentarios = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
  const archivos = (dir: string): string[] =>
    readdirSync(dir).flatMap((f) => {
      const p = join(dir, f);
      return statSync(p).isDirectory() ? archivos(p) : /\.ts$/.test(f) && !/\.test\.ts$/.test(f) ? [p] : [];
    });
  it("solo ops-alert.ts lee OPS_ALERT_WEBHOOK_URL", () => {
    const leen = archivos(join(__dirname))
      .filter((p) => sinComentarios(readFileSync(p, "utf8")).includes("OPS_ALERT_WEBHOOK_URL"))
      .map((p) => p.replace(/\\/g, "/").split("/src/")[1]);
    expect(leen).toEqual(["ops-alert.ts"]);
  });
});
