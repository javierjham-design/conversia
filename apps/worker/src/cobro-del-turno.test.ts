import { promises as fs } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { TOOL_LINK_DE_PAGO, cobroListo, decidirCobroDelTurno } from "./cobro-del-turno.js";

/**
 * EL ASISTENTE COBRA CUANDO EL DUEÑO LO ENCENDIÓ — Y SOLO ENTONCES.
 *
 * La vitrina promete «Cobra por WhatsApp», pero `enviarLinkDePago` solo llegaba al modelo si
 * la versión del agente la traía, y en Conversia ninguna plantilla la trae ni el dueño puede
 * agregarla. Esta tabla es el contrato del arreglo: en Conversia manda el interruptor del
 * dueño (con sus llaves), en TuBot nada cambia.
 */

const BASE = ["getAvailability", "createAppointment"];
const SIN_LLAVES = { flow: false, getnet: false };
const CON_FLOW = { flow: true, getnet: false };
const CON_GETNET = { flow: false, getnet: true };

describe("decidirCobroDelTurno — la tabla", () => {
  const casos: Array<{
    caso: string;
    marca: string;
    herramientas: string[];
    cobro: Record<string, unknown> | null;
    llaves: { flow: boolean; getnet: boolean };
    expuesta: boolean;
  }> = [
    { caso: "TuBot sin la tool: no se agrega aunque el cobro esté listo", marca: "tubot", herramientas: BASE, cobro: { enabled: true, provider: "flow" }, llaves: CON_FLOW, expuesta: false },
    { caso: "TuBot con la tool: se queda aunque el cobro esté apagado", marca: "tubot", herramientas: [...BASE, TOOL_LINK_DE_PAGO], cobro: { enabled: false }, llaves: SIN_LLAVES, expuesta: true },
    { caso: "Conversia con el cobro apagado: no hay tool", marca: "conversia", herramientas: BASE, cobro: { enabled: false, provider: "flow" }, llaves: CON_FLOW, expuesta: false },
    { caso: "Conversia sin configuración de cobro: no hay tool", marca: "conversia", herramientas: BASE, cobro: null, llaves: CON_FLOW, expuesta: false },
    { caso: "Conversia encendido pero SIN llaves: no hay tool", marca: "conversia", herramientas: BASE, cobro: { enabled: true, provider: "flow" }, llaves: SIN_LLAVES, expuesta: false },
    { caso: "Conversia encendido con Getnet elegido y solo llaves de Flow: no hay tool", marca: "conversia", herramientas: BASE, cobro: { enabled: true, provider: "getnet" }, llaves: CON_FLOW, expuesta: false },
    { caso: "Conversia encendido + llaves de Flow: la tool se agrega", marca: "conversia", herramientas: BASE, cobro: { enabled: true, provider: "flow" }, llaves: CON_FLOW, expuesta: true },
    { caso: "Conversia encendido + Getnet con sus llaves: la tool se agrega", marca: "conversia", herramientas: BASE, cobro: { enabled: true, provider: "getnet" }, llaves: CON_GETNET, expuesta: true },
    { caso: "Conversia sin proveedor guardado cobra con Flow (como enviarLinkDePago)", marca: "conversia", herramientas: BASE, cobro: { enabled: true }, llaves: CON_FLOW, expuesta: true },
    { caso: "Conversia: 'enabled' tiene que ser true de verdad, no algo que lo parezca", marca: "conversia", herramientas: BASE, cobro: { enabled: "true", provider: "flow" }, llaves: CON_FLOW, expuesta: false },
    { caso: "Conversia apagado QUITA la tool aunque el Super Admin la haya puesto", marca: "conversia", herramientas: [...BASE, TOOL_LINK_DE_PAGO], cobro: { enabled: false }, llaves: CON_FLOW, expuesta: false },
  ];

  for (const c of casos) {
    it(c.caso, () => {
      const r = decidirCobroDelTurno({ marca: c.marca, herramientas: c.herramientas, cobro: c.cobro, llaves: c.llaves });
      expect(r.herramientas.includes(TOOL_LINK_DE_PAGO)).toBe(c.expuesta);
      // Las demás tools del agente no se tocan nunca.
      for (const t of BASE) expect(r.herramientas).toContain(t);
      // Si no hay tool, no puede haber instrucciones de cobro (serían una promesa sin herramienta).
      if (!c.expuesta) expect(r.bloque).toBe("");
    });
  }
});

describe("TuBot queda exactamente como estaba", () => {
  it("devuelve la MISMA lista de tools que trae la versión", () => {
    const herramientas = [...BASE, TOOL_LINK_DE_PAGO];
    const r = decidirCobroDelTurno({ marca: "tubot", herramientas, cobro: { enabled: true, instructions: "x" }, llaves: CON_FLOW });
    expect(r.herramientas).toBe(herramientas);
  });

  it("el bloque es el texto de siempre, y solo si la versión trae la tool y hay indicaciones", () => {
    const con = decidirCobroDelTurno({ marca: "tubot", herramientas: [TOOL_LINK_DE_PAGO], cobro: { instructions: "  Cobra al confirmar.  " }, llaves: SIN_LLAVES });
    expect(con.bloque).toBe("\n\n## Cobros (link de pago) — indicaciones del negocio\nCobra al confirmar.");
    expect(decidirCobroDelTurno({ marca: "tubot", herramientas: [TOOL_LINK_DE_PAGO], cobro: { instructions: "   " }, llaves: SIN_LLAVES }).bloque).toBe("");
    expect(decidirCobroDelTurno({ marca: "tubot", herramientas: BASE, cobro: { instructions: "Cobra" }, llaves: CON_FLOW }).bloque).toBe("");
  });
});

describe("Conversia con el cobro listo", () => {
  it("no duplica la tool si la versión ya la traía", () => {
    const r = decidirCobroDelTurno({ marca: "conversia", herramientas: [...BASE, TOOL_LINK_DE_PAGO], cobro: { enabled: true }, llaves: CON_FLOW });
    expect(r.herramientas.filter((t) => t === TOOL_LINK_DE_PAGO)).toHaveLength(1);
  });

  it("siempre le dice al modelo de dónde sale el monto, aunque el dueño no haya escrito indicaciones", () => {
    const r = decidirCobroDelTurno({ marca: "conversia", herramientas: BASE, cobro: { enabled: true }, llaves: CON_FLOW });
    expect(r.bloque).toContain(TOOL_LINK_DE_PAGO);
    expect(r.bloque).toMatch(/NO lo inventes/);
    expect(r.bloque).toMatch(/monto y el concepto/);
    expect(r.bloque).not.toContain("Indicaciones del negocio");
  });

  it("suma las indicaciones del dueño cuando las hay", () => {
    const r = decidirCobroDelTurno({ marca: "conversia", herramientas: BASE, cobro: { enabled: true, instructions: "Cobra la reserva: $10.000." }, llaves: CON_FLOW });
    expect(r.bloque).toContain("### Indicaciones del negocio para cobrar\nCobra la reserva: $10.000.");
  });
});

describe("cobroListo", () => {
  it("exige encendido Y las llaves del proveedor elegido", () => {
    expect(cobroListo({ enabled: true, provider: "flow" }, CON_FLOW)).toBe(true);
    expect(cobroListo({ enabled: true, provider: "getnet" }, CON_GETNET)).toBe(true);
    expect(cobroListo({ enabled: true, provider: "getnet" }, CON_FLOW)).toBe(false);
    expect(cobroListo({ enabled: false, provider: "flow" }, CON_FLOW)).toBe(false);
    expect(cobroListo(undefined, CON_FLOW)).toBe(false);
  });
});

/**
 * Que la regla esté bien no prueba que el TURNO la use: el turno no se puede montar sin BD,
 * así que se lee su código (sin comentarios: una línea comentada o un comentario que nombra
 * el arreglo no pueden dejar esto en verde).
 */
describe("guardián: el turno del agente usa la decisión", () => {
  it("las tools y el bloque del prompt salen de decidirCobroDelTurno, no de version.tools", async () => {
    const candidatas = [path.resolve(process.cwd(), "src/agent-turn.ts"), path.resolve(process.cwd(), "apps/worker/src/agent-turn.ts")];
    let src = "";
    for (const c of candidatas) {
      src = await fs.readFile(c, "utf-8").catch(() => "");
      if (src) break;
    }
    expect(src, `no encontré agent-turn.ts (probé: ${candidatas.join(", ")})`).toBeTruthy();
    const codigo = src
      .replace(/\r\n/g, "\n")
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .replace(/^[ \t]*\/\/[^\n]*/gm, " ");
    expect(codigo).toMatch(/const cobroDelTurno = decidirCobroDelTurno\(\{ marca: brandOf\(org\)\.key,/);
    expect(codigo).toMatch(/\n\s*tools: cobroDelTurno\.herramientas,\n/);
    expect(codigo).not.toMatch(/\n\s*tools: Array\.isArray\(version\.tools\)/);
    expect(codigo).toMatch(/const chargingBlock = cobroDelTurno\.bloque;/);
    expect(codigo).toMatch(/\n\s*chargingBlock \+\n/);
  });
});
