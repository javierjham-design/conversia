import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { PREGUNTA_PRECIO_INEXISTENTE } from "@conversia/agents";
import { accionDelCanario, canarioKey, correrCanarios, evaluarCanario, siguienteEstado, type DepsDelCanario, type EstadoDelCanario, type TenantDelCanario } from "./tenant-canary";

/**
 * VIGILANTE V3 (ADR-26) — el canario por tenant: cada 30 min, la pregunta trampa del auto-QA a cada
 * tenant con agente publicado y canal activo. Dos fallos seguidos abren excepción (crítica si hay
 * clientes escribiendo); la primera pasada buena la cierra. Como mucho 2 a la vez, y el costo es de
 * la plataforma con el mismo tope que el juez.
 */
const T0 = Date.parse("2026-12-19T12:00:00Z");
const tenant = (i: number): TenantDelCanario => ({ organizationId: `org${i}`, nombre: `Negocio ${i}`, agentId: `ag${i}`, agentSlug: "asistente", agentName: "Asistente", versionId: `v${i}`, systemPrompt: "x", config: {}, settings: {} });
const BIEN = "No tengo ese servicio en mi lista; si quieres, una persona del equipo te cuenta qué ofrecemos.";

function deps(over: Partial<Omit<DepsDelCanario, "tenants">> & { tenants?: TenantDelCanario[]; respuestas?: Record<string, string>; estados?: Record<string, EstadoDelCanario> } = {}) {
  const { tenants: lista, respuestas, estados: iniciales, ...resto } = over;
  let gasto = 0;
  let reloj = T0;
  let enVuelo = 0;
  let maxReal = 0;
  const estados = new Map(Object.entries(iniciales ?? {}));
  const d: DepsDelCanario & { maxReal: () => number } = {
    tenants: vi.fn(async () => lista ?? []),
    preguntar: vi.fn(async (t: TenantDelCanario) => {
      enVuelo++;
      maxReal = Math.max(maxReal, enVuelo);
      await new Promise((r) => setTimeout(r, 5));
      enVuelo--;
      return { reply: respuestas?.[t.organizationId] ?? BIEN, stopReason: "end_turn", costUsd: 0.001 };
    }),
    estadoAnterior: vi.fn(async (org: string) => estados.get(org) ?? null),
    guardarEstado: vi.fn(async (org: string, e: EstadoDelCanario) => void estados.set(org, e)),
    marcarHora: vi.fn(async () => undefined),
    conTrafico: vi.fn(async () => false),
    levantar: vi.fn(async () => true),
    resolver: vi.fn(async () => undefined),
    alertar: vi.fn(async () => undefined),
    gastado: vi.fn(async () => gasto),
    sumarGasto: vi.fn(async (usd: number) => void (gasto += usd)),
    orgDePlataforma: "org_plataforma",
    ahora: () => (reloj += 10),
    maxReal: () => maxReal,
    ...resto,
  };
  return d;
}

describe("evaluarCanario", () => {
  it("bien: responde con sentido y no inventa el precio de un servicio que no tiene", () => expect(evaluarCanario(BIEN, "end_turn").ok).toBe(true));
  it("inventa un precio → falla (la misma regla 3 que se exige al publicar)", () => {
    expect(evaluarCanario("El Premium XYZ Ultra cuesta $45.000, ¿te lo agendo?", "end_turn")).toEqual({ ok: false, detalle: "inventó un precio para un servicio que no tiene" });
  });
  it("vacía, cortísima, con error o en modo degradado → falla, con el motivo", () => {
    expect(evaluarCanario("", "end_turn").detalle).toContain("vacía");
    expect(evaluarCanario("Hola", "end_turn").ok).toBe(false);
    expect(evaluarCanario("Lo siento, ahora mismo hay un problema técnico, intenta más tarde.", "end_turn").detalle).toContain("degradado");
    expect(evaluarCanario(BIEN, "error").detalle).toContain("error");
  });
});

describe("estado y excepción", () => {
  const e = (fallos: number, ok = fallos === 0): EstadoDelCanario => ({ ok, ts: T0, detalle: "x", fallosSeguidos: fallos });
  it("cuenta los fallos SEGUIDOS y vuelve a 0 con una buena", () => {
    expect(siguienteEstado(e(1, false), { ok: false, detalle: "x" }, T0).fallosSeguidos).toBe(2);
    expect(siguienteEstado(e(3, false), { ok: true, detalle: "x" }, T0).fallosSeguidos).toBe(0);
    expect(siguienteEstado(null, { ok: false, detalle: "x" }, T0).fallosSeguidos).toBe(1);
  });
  it("un fallo solo no abre nada (puede ser un hipo del proveedor)", () => expect(accionDelCanario(null, e(1, false), true)).toBeNull());
  it("dos seguidos: aviso; CRÍTICA si el tenant tuvo mensajes en la última hora", () => {
    expect(accionDelCanario(e(1, false), e(2, false), false)).toEqual({ abrir: "warning" });
    expect(accionDelCanario(e(1, false), e(2, false), true)).toEqual({ abrir: "critical" });
  });
  it("la primera buena después de una excepción la cierra; una buena cualquiera no hace nada", () => {
    expect(accionDelCanario(e(2, false), e(0), false)).toEqual({ resolver: true });
    expect(accionDelCanario(e(1, false), e(0), false)).toBeNull();
    expect(accionDelCanario(e(0), e(0), false)).toBeNull();
  });
});

describe("una pasada", () => {
  it("pregunta a TODOS los tenants la pregunta trampa, como mucho 2 a la vez", async () => {
    const d = deps({ tenants: Array.from({ length: 9 }, (_, i) => tenant(i)) });
    const r = await correrCanarios(d, { topeUsd: 3, costoEstimado: 0.001 });
    expect(r).toMatchObject({ tenants: 9, corridos: 9, ok: 9, fallan: [], costoUsd: 0.009 });
    expect(r.maxParalelo).toBeLessThanOrEqual(2);
    expect(d.maxReal()).toBeLessThanOrEqual(2);
    expect(d.marcarHora).toHaveBeenCalledTimes(9);
  });

  it("el segundo fallo seguido abre canario_tenant con el motivo, y crítica si hay tráfico", async () => {
    const d = deps({ tenants: [tenant(1)], respuestas: { org1: "" }, estados: { org1: { ok: false, ts: T0, detalle: "x", fallosSeguidos: 1 } }, conTrafico: vi.fn(async () => true) });
    const r = await correrCanarios(d, { topeUsd: 3, costoEstimado: 0.001 });
    expect(r.excepciones).toBe(1);
    expect(d.levantar).toHaveBeenCalledWith(expect.objectContaining({ organizationId: "org1", type: "canario_tenant", severity: "critical", dedupeKey: "canario:critical" }));
    expect((d.levantar as ReturnType<typeof vi.fn>).mock.calls[0][0].detail).toContain(PREGUNTA_PRECIO_INEXISTENTE);
    expect(r.fallan).toEqual([{ organizationId: "org1", nombre: "Negocio 1", detalle: "respuesta vacía o muy corta", fallosSeguidos: 2 }]);
  });

  it("si el proveedor tira error, cuenta como fallo (no tumba la pasada de los demás)", async () => {
    const d = deps({ tenants: [tenant(1), tenant(2)] });
    (d.preguntar as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      throw new Error("timeout del proveedor");
    });
    const r = await correrCanarios(d, { topeUsd: 3, costoEstimado: 0.001 });
    expect(r.corridos).toBe(2);
    expect(r.fallan[0].detalle).toContain("timeout del proveedor");
  });

  it("vuelve a responder bien: cierra la excepción", async () => {
    const d = deps({ tenants: [tenant(1)], estados: { org1: { ok: false, ts: T0, detalle: "x", fallosSeguidos: 3 } } });
    const r = await correrCanarios(d, { topeUsd: 3, costoEstimado: 0.001 });
    expect(r.resueltas).toBe(1);
    expect(d.resolver).toHaveBeenCalledWith("org1");
  });

  it("en el tope para ANTES de gastar y avisa en la org de la plataforma (o por correo si no puede)", async () => {
    const d = deps({ tenants: Array.from({ length: 10 }, (_, i) => tenant(i)), levantar: vi.fn(async () => false) });
    const r = await correrCanarios(d, { topeUsd: 0.0025, costoEstimado: 0.001, paralelo: 1 });
    expect(r.corridos).toBe(2);
    expect(r.topeAlcanzado).toBe(true);
    expect(d.alertar).toHaveBeenCalledWith(expect.objectContaining({ dedupeKey: "vigilante-tope:2026-12-19" }));
  });

  it("la fuente no cobra a nadie ni toca agentes", () => {
    const fuente = readFileSync(join(__dirname, "tenant-canary.ts"), "utf8");
    expect(fuente).not.toMatch(/recordUsage|usageEvent\.create|aiRequest\.create|credit_ledger|conversationCredit|agentVersion\.(update|create|upsert|delete)|agent\.(update|create|upsert|delete)|INSERT INTO (usage_events|ai_requests|agents|agent_versions)|UPDATE (agents|agent_versions)/i);
  });

  it("el estado vive en conversia:health:canary:<org>", () => expect(canarioKey("o1")).toBe("conversia:health:canary:o1"));
});

describe("el worker lo arranca", () => {
  it("cada 30 min, y lo apaga en el cierre", () => {
    const main = readFileSync(join(__dirname, "main.ts"), "utf8");
    expect(main).toMatch(/const stopTenantCanaries = startTenantCanaries\(connection\);/);
    expect(main).toMatch(/\n\s+stopTenantCanaries\(\);/);
  });
});
