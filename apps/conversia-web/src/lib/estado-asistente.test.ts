import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { estadoDelAsistente, estadoIADelChat, textosDeHoy, type EstadoAsistente } from "./estado-asistente";

const PUB = { id: "a1", active: true, publishedVersion: 3 };
const BORRADOR = { id: "a2", active: true, publishedVersion: null };
const APAGADO = { id: "a3", active: false, publishedVersion: 2 };
const CANAL = { id: "c1", status: "active", defaultAgentId: null };
const CANAL_CAIDO = { id: "c1", status: "inactive", defaultAgentId: null };

describe("estadoDelAsistente — ¿contesta alguien solo?", () => {
  const casos: [string, Parameters<typeof estadoDelAsistente>, EstadoAsistente][] = [
    ["aún sin respuesta de la API", [null, [CANAL]], "comprobando"],
    ["sin agentes", [[], [CANAL]], "sin_publicar"],
    ["solo un BORRADOR (el caso del defecto)", [[BORRADOR], [CANAL]], "sin_publicar"],
    ["publicado pero APAGADO", [[APAGADO], [CANAL]], "sin_publicar"],
    ["publicado y sin canal activo", [[PUB], [CANAL_CAIDO]], "sin_canal"],
    ["publicado y canal activo", [[PUB, BORRADOR], [CANAL]], "activo"],
    ["estado del canal en mayúsculas", [[PUB], [{ status: "ACTIVE" }]], "activo"],
  ];
  for (const [nombre, args, esperado] of casos) {
    it(nombre, () => expect(estadoDelAsistente(...args)).toBe(esperado));
  }
});

describe("textosDeHoy — «al día» solo si es verdad", () => {
  it("«al día» SOLO con el asistente activo", () => {
    const estados: EstadoAsistente[] = ["comprobando", "sin_publicar", "sin_canal", "activo"];
    const conAlDia = estados.filter((e) => /al día/.test(textosDeHoy(e, 0).vacio));
    expect(conAlDia).toEqual(["activo"]);
  });

  it("sin asistente publicado lo dice en la pastilla, en tono de aviso", () => {
    const t = textosDeHoy("sin_publicar", 0);
    expect(t.pastilla).toMatch(/no está publicado/);
    expect(t.tono).toBe("warn");
    expect(t.vacio).toMatch(/no contesta solo/);
  });

  it("con clientes esperando y nadie que conteste, avisa que hay que responder a mano", () => {
    expect(textosDeHoy("sin_publicar", 3).aviso).toMatch(/Respóndeles tú/);
    expect(textosDeHoy("sin_canal", 1).aviso).toMatch(/respóndeles tú/);
    // Con el asistente activo no hace falta: lo está atendiendo él.
    expect(textosDeHoy("activo", 3).aviso).toBeNull();
    // Y sin nadie esperando no hay nada que avisar.
    expect(textosDeHoy("sin_publicar", 0).aviso).toBeNull();
  });
});

describe("estadoIADelChat — «IA activa» solo si hay quién conteste", () => {
  const publicados = new Set(["a1"]);
  const casos: [string, Parameters<typeof estadoIADelChat>[0], string, string | null][] = [
    ["IA apagada → Manual", { aiEnabled: false, activeAgentId: "a1", agenteDelCanal: null, publicados }, "Manual", null],
    ["sin agente y canal sin default (el defecto: «IA activa» + «Sin agente»)", { aiEnabled: true, activeAgentId: null, agenteDelCanal: null, publicados }, "Nadie responde solo", null],
    ["agente de la conversación publicado", { aiEnabled: true, activeAgentId: "a1", agenteDelCanal: null, publicados }, "IA activa", "a1"],
    ["agente de la conversación SIN publicar", { aiEnabled: true, activeAgentId: "a2", agenteDelCanal: null, publicados }, "Nadie responde solo", null],
    ["sin agente propio pero el canal tiene uno publicado", { aiEnabled: true, activeAgentId: null, agenteDelCanal: "a1", publicados }, "IA activa", "a1"],
    ["el propio manda sobre el del canal", { aiEnabled: true, activeAgentId: "a2", agenteDelCanal: "a1", publicados }, "Nadie responde solo", null],
    ["todavía cargando: no afirma nada", { aiEnabled: true, activeAgentId: null, agenteDelCanal: null, publicados: null }, "IA", null],
  ];
  for (const [nombre, entrada, texto, efectivo] of casos) {
    it(nombre, () => {
      const r = estadoIADelChat(entrada);
      expect(r.texto).toBe(texto);
      expect(r.agenteEfectivo).toBe(efectivo);
    });
  }
});

describe("las pantallas usan estas reglas (y no las suyas)", () => {
  const sinComentarios = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const hoy = sinComentarios(readFileSync(join(__dirname, "..", "app", "inicio", "page.tsx"), "utf8"));
  const chat = sinComentarios(readFileSync(join(__dirname, "..", "app", "conversaciones", "page.tsx"), "utf8"));

  it("Hoy pide las que ESPERAN respuesta (`waiting=1`), no solo las de estado pendiente", () => {
    expect(hoy).toContain("waiting=1");
    expect(hoy).not.toMatch(/\/conversations\?status=pending/);
    expect(hoy).toContain("textosDeHoy(");
    expect(hoy).toContain("estadoDelAsistente(");
  });

  it("el encabezado del chat sale de estadoIADelChat()", () => {
    expect(chat).toContain("estadoIADelChat(");
    // El texto suelto «IA activa» ya no se escribe en la pantalla: lo decide la regla.
    expect(chat).not.toContain("IA activa");
  });
});
