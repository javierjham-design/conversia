import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { estadoDelJuez, resumirCalidad, semaforoDeCalidad, type JuicioDeCalidad } from "../src/platform/vigilante-resumen";

/**
 * VIGILANTE V2 (ADR-26) — lo que la pantalla muestra del juez de calidad: la nota por tenant, las
 * banderas, las peores respuestas y si el juez está corriendo (y en qué modo, y cuánto gastó).
 */
const AHORA = Date.parse("2026-12-18T15:00:00Z");
const hace = (h: number) => new Date(AHORA - h * 3_600_000);
let n = 0;
const juicio = (org: string, score: number, flags: string[], horas: number): JuicioDeCalidad => ({ id: `r${++n}`, organizationId: org, conversationId: `c${n}`, score, flags, motivo: `motivo ${n}`, createdAt: hace(horas) });

describe("semáforo de la nota de un tenant", () => {
  it("rojo con la MISMA regla que abre la excepción: < 70 con 10 juicios o más", () => {
    expect(semaforoDeCalidad(65, 10)).toBe("rojo");
    expect(semaforoDeCalidad(65, 9)).toBe("amarillo"); // pocos juicios: se mira, no se alarma
    expect(semaforoDeCalidad(79.9, 30)).toBe("amarillo");
    expect(semaforoDeCalidad(80, 30)).toBe("verde");
    expect(semaforoDeCalidad(null, 0)).toBe("gris");
  });
});

describe("resumirCalidad", () => {
  const juicios = [
    juicio("mia", 40, ["precio_inventado"], 1),
    juicio("mia", 100, [], 2),
    juicio("mia", 90, ["demasiado_larga"], 30), // fuera de 24 h, dentro de 7 días
    juicio("otra", 100, [], 3),
    juicio("otra", 70, ["bucle_o_repeticion"], 5),
    juicio("ajena", 0, ["precio_inventado", "respuesta_vacia_o_cortada"], 1),
  ];
  const r = resumirCalidad(juicios, new Set(["mia", "otra"]), new Map([["mia", "Mi Barbería"]]), AHORA);

  it("solo la marca del super admin (la org ajena no aparece en ningún lado)", () => {
    expect(r.porTenant.map((t) => t.organizationId)).toEqual(["mia", "otra"]);
    expect(r.peores.some((p) => p.organizationId === "ajena")).toBe(false);
    expect(r.juicios24h).toBe(4);
  });

  it("nota de 24 h y de 7 días por tenant, lo peor arriba", () => {
    expect(r.porTenant[0]).toMatchObject({ organizationId: "mia", nombre: "Mi Barbería", promedio24h: 70, juicios24h: 2, promedio7d: 76.7, juicios7d: 3, semaforo: "amarillo" });
    expect(r.porTenant[1]).toMatchObject({ organizationId: "otra", promedio24h: 85, juicios24h: 2 });
  });

  it("banderas de 24 h por frecuencia (la de hace 30 h no cuenta)", () => {
    expect(r.flags24h).toEqual([
      { flag: "precio_inventado", veces: 1 },
      { flag: "bucle_o_repeticion", veces: 1 },
    ]);
  });

  it("las peores de 24 h, de la nota más baja a la más alta, con su id para abrir el transcript", () => {
    expect(r.peores.map((p) => p.score)).toEqual([40, 70, 100, 100]);
    expect(r.peores[0]).toMatchObject({ nombre: "Mi Barbería", flags: ["precio_inventado"] });
    expect(r.peores[0].id).toMatch(/^r\d+$/);
  });

  it("sin juicios: vacío y nota nula, no un 0 que parezca catástrofe", () => {
    expect(resumirCalidad([], new Set(["mia"]), new Map(), AHORA)).toMatchObject({ juicios24h: 0, promedio24h: null, porTenant: [], peores: [] });
  });
});

describe("estado del juez", () => {
  const base = { ts: AHORA - 20 * 60_000, juzgadas: 12, candidatas: 15, modo: "registra", topeUsd: 3, gastadoHoyUsd: 0.21, topeAlcanzado: false };
  it("dice en qué modo está: mientras registra, el dueño sabe que no le van a llegar excepciones", () => {
    const e = estadoDelJuez(base, AHORA);
    expect(e).toMatchObject({ semaforo: "verde", modo: "registra", topeUsd: 3, gastadoHoyUsd: 0.21 });
    expect(e.texto).toContain("solo registra");
  });
  it("en el tope: amarillo y lo dice", () => expect(estadoDelJuez({ ...base, topeAlcanzado: true }, AHORA)).toMatchObject({ semaforo: "amarillo", texto: "Paró por el tope diario de IA (US$ 3)" }));
  it("sin correr más de 2,5 h (corre cada hora): rojo", () => expect(estadoDelJuez({ ...base, ts: AHORA - 3 * 3_600_000 }, AHORA).semaforo).toBe("rojo"));
  it("nunca corrió: gris", () => expect(estadoDelJuez(null, AHORA).semaforo).toBe("gris"));
});

describe("el detalle de un juicio", () => {
  const vig = readFileSync(join(__dirname, "..", "src", "platform", "vigilante.controller.ts"), "utf8").replace(/\r\n/g, "\n");
  const handler = vig.slice(vig.indexOf('@Get("revisiones/:id")'));
  it("es de lectura y verifica la MARCA antes de mostrar una conversación (404 si es de otra)", () => {
    expect(handler).toMatch(/org\.brand \?\? "tubot"\) !== platformReqBrand\(req\)\) throw new NotFoundException/);
    // La única escritura de la pantalla es correr la batería del vendedor (V3); el detalle es un GET.
    expect([...vig.matchAll(/@(Post|Put|Patch|Delete)\(([^)]*)\)/g)].map((m) => `${m[1]} ${m[2]}`)).toEqual(['Post "bateria"']);
  });
  it("el transcript se lee de messages al abrirlo (la tabla de juicios no copia la conversación)", () => {
    expect(handler).toContain("db.message.findMany");
    const esquema = readFileSync(join(__dirname, "..", "..", "..", "packages", "database", "prisma", "schema.prisma"), "utf8");
    const modelo = esquema.slice(esquema.indexOf("model BotQualityReview"), esquema.indexOf("@@map(\"bot_quality_reviews\")"));
    expect(modelo).not.toMatch(/\b(body|texto|transcript|respuesta)\b\s+String/);
  });
});
