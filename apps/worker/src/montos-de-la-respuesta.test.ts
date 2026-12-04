import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FRASE_SIN_CIFRA } from "@conversia/agents";
import { cuidarMontosDeLaRespuesta } from "./montos-de-la-respuesta";

/** Ronda 4 de la prueba funcional (3-dic-2026): «entre $300.000 y $800.000» por un divorcio. */
const RESPUESTA = "Cada caso es único. Normalmente, el costo total puede oscilar entre $300.000 y $800.000 CLP. ¿Agendamos la primera consulta de $40.000?";
const base = {
  textos: ["Eres el asistente del Estudio Jurídico."],
  precios: async () => [40000, 30000, 60000],
  conCatalogo: async () => false,
};

describe("cuidarMontosDeLaRespuesta", () => {
  it("EL DEFECTO: el rango inventado no sale; la consulta con su precio real sí", async () => {
    const r = await cuidarMontosDeLaRespuesta(RESPUESTA, base);
    expect(r.quitados).toEqual([300000, 800000]);
    expect(r.texto).toBe(`Cada caso es único. ${FRASE_SIN_CIFRA} ¿Agendamos la primera consulta de $40.000?`);
  });

  it("un monto que devolvió una herramienta del turno vale (p. ej. el total de un link de pago)", async () => {
    const r = await cuidarMontosDeLaRespuesta("Te mandé el link por $85.000.", { ...base, toolEvents: [{ output: '{"ok":true,"amount":85000}' }] });
    expect(r.quitados).toEqual([]);
  });

  it("con catálogo de productos no se toca, y si no se leen los precios tampoco", async () => {
    expect((await cuidarMontosDeLaRespuesta(RESPUESTA, { ...base, conCatalogo: async () => true })).quitados).toEqual([]);
    expect((await cuidarMontosDeLaRespuesta(RESPUESTA, { ...base, precios: async () => { throw new Error("caída"); } })).quitados).toEqual([]);
  });

  it("una respuesta sin plata no consulta nada", async () => {
    let consultas = 0;
    const r = await cuidarMontosDeLaRespuesta("Tengo el lunes a las 10:00.", { ...base, precios: async () => (consultas++, []), conCatalogo: async () => (consultas++, false) });
    expect(r.quitados).toEqual([]);
    expect(consultas).toBe(0);
  });

  it("el turno la aplica en Conversia, después del link exacto y antes del formato de WhatsApp", () => {
    // Sin \r: en un checkout de Windows (autocrlf) los saltos son \r\n y el orden «no se encontraba».
    const src = readFileSync(join(__dirname, "agent-turn.ts"), "utf8").replace(/\r\n/g, "\n").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
    const link = src.indexOf("result.reply = conLinksDePagoExactos(");
    const montos = src.indexOf("if (result.reply && esConversia) {\n    const cuidado = await cuidarMontosDeLaRespuesta(result.reply");
    const asigna = src.indexOf("result.reply = cuidado.texto;");
    const formato = src.indexOf("result.reply = formatoWhatsapp(result.reply)");
    expect(link).toBeGreaterThan(-1);
    expect(montos).toBeGreaterThan(link);
    expect(asigna).toBeGreaterThan(montos);
    expect(formato).toBeGreaterThan(asigna);
  });
});
