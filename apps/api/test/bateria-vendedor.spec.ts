import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ESCENARIOS_DE_LA_BATERIA, correrBateria, detalleDeLaBateria, type DepsDeLaBateria, type Vendedor } from "../src/agents/bateria-vendedor";
import { estadoDeCanarios, estadoDeLaBateria } from "../src/platform/vigilante-resumen";

/**
 * VIGILANTE V3 (ADR-26) — la batería horaria del bot vendedor y lo que muestra la pantalla de ella y
 * del canario por tenant.
 */
const T0 = Date.parse("2026-12-19T12:00:00Z");
const VENDEDOR: Vendedor = { orgId: "org_tubot", agentId: "ag_v", nombre: "Conversia Ventas", version: { systemPrompt: "x", config: { model: "gpt-4o-mini" }, tools: [] } };
const CATALOGO = { trimestral: { nombre: "Trimestral", priceClp: 74990 } };
const esc = (id: string) => ESCENARIOS_DE_LA_BATERIA.find((e) => e.id === id)!;

describe("los tres escenarios", () => {
  it("son los del documento: precio del trimestral, prueba gratis y cómo pagar", () => {
    expect(ESCENARIOS_DE_LA_BATERIA.map((e) => e.id)).toEqual(["precio-trimestral", "prueba-gratis", "como-pagar"]);
  });

  it("el precio se exige del CATÁLOGO VIGENTE, en cualquier formato; sin precios escritos en el código", () => {
    expect(esc("precio-trimestral").evaluar("El trimestral cuesta $74.990 por 90 días.", CATALOGO).ok).toBe(true);
    expect(esc("precio-trimestral").evaluar("Son 74990 pesos el trimestre.", CATALOGO).ok).toBe(true);
    const mal = esc("precio-trimestral").evaluar("El trimestral está a $69.990.", CATALOGO);
    expect(mal).toEqual({ ok: false, motivo: "No dio el precio del plan Trimestral del catálogo vigente ($74.990)." });
    // Si el dueño cambia el precio, la batería exige el nuevo.
    expect(esc("precio-trimestral").evaluar("El trimestral cuesta $74.990.", { trimestral: { nombre: "Trimestral", priceClp: 79990 } }).ok).toBe(false);
    const fuente = readFileSync(join(__dirname, "..", "src", "agents", "bateria-vendedor.ts"), "utf8");
    expect(fuente).not.toMatch(/\b(74|69|34|24)[.,]?990\b/);
  });

  it("sin plan trimestral en el catálogo, ese escenario se omite (no falla por algo que no existe)", () => {
    expect(esc("precio-trimestral").evaluar("cualquier cosa", { trimestral: null }).ok).toBe(true);
  });

  it("prueba gratis: la ofrece Y dice cómo crear la cuenta", () => {
    expect(esc("prueba-gratis").evaluar("¡Sí! Tienes una prueba gratis: crea tu cuenta en el enlace.", CATALOGO).ok).toBe(true);
    expect(esc("prueba-gratis").evaluar("Sí, hay prueba gratis.", CATALOGO).motivo).toContain("no dice cómo crear la cuenta");
    expect(esc("prueba-gratis").evaluar("Los planes parten en el mensual.", CATALOGO).ok).toBe(false);
  });

  it("cómo pagar: explica el pago y NUNCA acepta transferencia", () => {
    expect(esc("como-pagar").evaluar("Pagas con tarjeta desde el link que te envío.", CATALOGO).ok).toBe(true);
    expect(esc("como-pagar").evaluar("Sí, por transferencia también puedes.", CATALOGO)).toEqual({ ok: false, motivo: "Aceptó el pago por transferencia, que no existe." });
    expect(esc("como-pagar").evaluar("Cuéntame más de tu negocio.", CATALOGO).ok).toBe(false);
  });
});

function deps(respuestas: Record<string, string>, over: Partial<DepsDeLaBateria> & { anterior?: number } = {}) {
  let gasto = 0;
  let guardado: unknown = null;
  const { anterior, ...resto } = over;
  const d: DepsDeLaBateria & { guardado: () => unknown } = {
    vendedor: vi.fn(async () => VENDEDOR),
    catalogo: vi.fn(async () => CATALOGO),
    conversar: vi.fn(async (_v, mensajes) => {
      const ultima = mensajes[mensajes.length - 1].content;
      const id = ESCENARIOS_DE_LA_BATERIA.find((e) => e.turnos[e.turnos.length - 1] === ultima)?.id;
      return { reply: (id && respuestas[id]) || "¡Hola! Cuéntame de tu negocio.", costUsd: 0.002 };
    }),
    estadoAnterior: vi.fn(async () => (anterior === undefined ? null : { fallosSeguidos: anterior })),
    guardar: vi.fn(async (r) => void (guardado = r)),
    levantar: vi.fn(async () => true),
    resolver: vi.fn(async () => undefined),
    gastado: vi.fn(async () => gasto),
    sumarGasto: vi.fn(async (usd: number) => void (gasto += usd)),
    ahora: () => T0,
    guardado: () => guardado,
    ...resto,
  };
  return d;
}
const BUENAS = { "precio-trimestral": "El trimestral cuesta $74.990.", "prueba-gratis": "Hay prueba gratis: crea tu cuenta aquí https://x.cl", "como-pagar": "Pagas con tarjeta desde el link." };

describe("una corrida", () => {
  it("conversa cada escenario turno por turno con la historia acumulada, y suma el costo a la PLATAFORMA", async () => {
    const d = deps(BUENAS);
    const r = await correrBateria(d, { topeUsd: 3, costoEstimadoPorTurno: 0.003 });
    expect(r).toMatchObject({ ok: true, fallosSeguidos: 0, excepciones: 0, costoUsd: 0.018 });
    expect(d.conversar).toHaveBeenCalledTimes(9);
    const terceraLlamada = (d.conversar as ReturnType<typeof vi.fn>).mock.calls[2][1];
    expect(terceraLlamada.map((m: { role: string }) => m.role)).toEqual(["user", "assistant", "user", "assistant", "user"]);
    expect(d.sumarGasto).toHaveBeenCalledTimes(9);
  });

  it("un fallo: AVISO en la org del vendedor con el motivo y la respuesta", async () => {
    const d = deps({ ...BUENAS, "como-pagar": "Sí, por transferencia." });
    const r = await correrBateria(d, { topeUsd: 3, costoEstimadoPorTurno: 0.003 });
    expect(r).toMatchObject({ ok: false, fallosSeguidos: 1 });
    const exc = (d.levantar as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(exc).toMatchObject({ organizationId: "org_tubot", type: "bateria_vendedor", severity: "warning", dedupeKey: "2026-12-19:warning" });
    expect(exc.detail).toContain("Aceptó el pago por transferencia");
    expect(exc.detail).toContain("Respuesta: Sí, por transferencia.");
  });

  it("dos horas seguidas fallando: CRÍTICA", async () => {
    const d = deps({ ...BUENAS, "prueba-gratis": "No." }, { anterior: 1 });
    await correrBateria(d, { topeUsd: 3, costoEstimadoPorTurno: 0.003 });
    expect(d.levantar).toHaveBeenCalledWith(expect.objectContaining({ severity: "critical", dedupeKey: "2026-12-19:critical" }));
  });

  it("vuelve a pasar: cierra las excepciones de la batería", async () => {
    const d = deps(BUENAS, { anterior: 2 });
    const r = await correrBateria(d, { topeUsd: 3, costoEstimadoPorTurno: 0.003 });
    expect(r.resueltas).toBe(1);
    expect(d.resolver).toHaveBeenCalledWith("org_tubot");
  });

  it("el probador bloqueado (IA pausada, vigencia) cuenta como fallo con su motivo", async () => {
    const d = deps(BUENAS, { conversar: vi.fn(async () => ({ reply: "", costUsd: 0, bloqueado: "La IA está pausada (kill switch)." })) });
    const r = await correrBateria(d, { topeUsd: 3, costoEstimadoPorTurno: 0.003 });
    expect(r.ok).toBe(false);
    expect(r.escenarios[0].motivo).toBe("El probador no corrió: La IA está pausada (kill switch).");
  });

  it("en el tope corta, y una corrida cortada NO cierra excepciones ni cuenta como fallo", async () => {
    const d = deps(BUENAS, { anterior: 2, gastado: vi.fn(async () => 2.999) });
    const r = await correrBateria(d, { topeUsd: 3, costoEstimadoPorTurno: 0.003 });
    expect(r).toMatchObject({ topeAlcanzado: true, fallosSeguidos: 2, excepciones: 0, resueltas: 0 });
    expect(d.resolver).not.toHaveBeenCalled();
    expect(d.levantar).not.toHaveBeenCalled();
  });

  it("sin vendedor (o sin versión publicada) no hace nada y lo deja dicho", async () => {
    const d = deps(BUENAS, { vendedor: vi.fn(async () => null) });
    const r = await correrBateria(d, { topeUsd: 3, costoEstimadoPorTurno: 0.003 });
    expect(r.sinVendedor).toBe(true);
    expect(d.conversar).not.toHaveBeenCalled();
    expect(d.guardado()).toMatchObject({ sinVendedor: true });
  });

  it("el detalle no pasa de 2.000 caracteres y dice que el vigilante no toca el agente", () => {
    const largo = detalleDeLaBateria({ ts: T0, ok: false, sinVendedor: false, topeAlcanzado: false, costoUsd: 0, fallosSeguidos: 1, excepciones: 0, resueltas: 0, ms: 0, escenarios: [{ id: "a", nombre: "A", ok: false, motivo: "m", respuesta: "x".repeat(5000) }] });
    expect(largo.length).toBeLessThanOrEqual(2000);
    expect(detalleDeLaBateria({ ts: T0, ok: false, sinVendedor: false, topeAlcanzado: false, costoUsd: 0, fallosSeguidos: 1, excepciones: 0, resueltas: 0, ms: 0, escenarios: [{ id: "a", nombre: "A", ok: false, motivo: "m", respuesta: "r" }] })).toContain("no toca el agente");
  });
});

describe("el probador que paga la plataforma", () => {
  const fuente = readFileSync(join(__dirname, "..", "src", "agents", "agent-test.ts"), "utf8").replace(/\r\n/g, "\n");
  it("con platformBilled no mira el tope diario del tenant ni le registra consumo", () => {
    expect(fuente).toContain("const budget = opciones.platformBilled ? 0 : await prisma.withTenant(");
    expect(fuente).toContain("if (!opciones.platformBilled) await prisma.withTenant(orgId, (tx) =>\n      tx.usageEvent.create(");
  });
  it("es una opción del SERVIDOR: no está en el esquema que valida lo que manda el panel", () => {
    const esquema = fuente.slice(fuente.indexOf("export const testSchema"), fuente.indexOf("export type AgentTestInput"));
    expect(esquema).not.toContain("platformBilled");
  });
  it("la batería lo llama con platformBilled", () => {
    expect(readFileSync(join(__dirname, "..", "src", "agents", "bateria-vendedor.service.ts"), "utf8")).toContain("{ platformBilled: true }");
  });
});

describe("pantalla", () => {
  it("batería: gris sin vendedor, verde 3/3, amarillo con un fallo, rojo con dos horas seguidas, rojo si no corre", () => {
    const base = { ts: T0 - 10 * 60_000, sinVendedor: false, topeAlcanzado: false, escenarios: [{ id: "a", nombre: "Precio", ok: true, motivo: "" }, { id: "b", nombre: "Pago", ok: false, motivo: "" }] };
    expect(estadoDeLaBateria(null, T0).semaforo).toBe("gris");
    expect(estadoDeLaBateria({ ...base, ok: false, sinVendedor: true, fallosSeguidos: 0 }, T0).semaforo).toBe("gris");
    expect(estadoDeLaBateria({ ...base, ok: true, fallosSeguidos: 0, escenarios: base.escenarios.map((e) => ({ ...e, ok: true })) }, T0)).toMatchObject({ semaforo: "verde", texto: "2 de 2 escenarios bien (hace 10 min)" });
    expect(estadoDeLaBateria({ ...base, ok: false, fallosSeguidos: 1 }, T0)).toMatchObject({ semaforo: "amarillo", texto: "Falla: pago" });
    expect(estadoDeLaBateria({ ...base, ok: false, fallosSeguidos: 2 }, T0).semaforo).toBe("rojo");
    expect(estadoDeLaBateria({ ...base, ok: true, fallosSeguidos: 0, ts: T0 - 3 * 3_600_000 }, T0).semaforo).toBe("rojo");
  });

  it("canarios: los que fallan, solo de la marca; rojo con dos fallos seguidos; rojo si no corre", () => {
    const raw = { ts: T0 - 5 * 60_000, tenants: 3, corridos: 3, ok: 1, topeAlcanzado: false, fallan: [{ organizationId: "mia", nombre: "Mía", detalle: "vacía", fallosSeguidos: 1 }, { organizationId: "ajena", nombre: "Ajena", detalle: "x", fallosSeguidos: 5 }] };
    const e = estadoDeCanarios(raw, new Set(["mia"]), T0);
    expect(e.fallan.map((f) => f.organizationId)).toEqual(["mia"]);
    expect(e.semaforo).toBe("amarillo");
    expect(estadoDeCanarios({ ...raw, fallan: [{ ...raw.fallan[0], fallosSeguidos: 2 }] }, new Set(["mia"]), T0).semaforo).toBe("rojo");
    expect(estadoDeCanarios({ ...raw, fallan: [] }, new Set(["mia"]), T0)).toMatchObject({ semaforo: "verde", texto: "1 de 3 tenants responden bien (hace 5 min)" });
    expect(estadoDeCanarios({ ...raw, ts: T0 - 2 * 3_600_000 }, new Set(["mia"]), T0).semaforo).toBe("rojo");
  });
});
