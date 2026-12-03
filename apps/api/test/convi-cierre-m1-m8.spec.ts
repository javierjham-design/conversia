import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BadRequestException } from "@nestjs/common";

// El proveedor de IA se reemplaza por un guion: cada prueba decide qué contesta el modelo.
const chatMock = vi.fn();
vi.mock("@conversia/agents", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createAIProvider: () => ({ kind: "test", chat: chatMock }),
}));

import { AssistantService } from "../src/assistant/assistant.service";
import { afirmaQuePublico, mensajeDeErrorParaElDueno, nombreLegible, pareceTextoParaPersonas, PUBLICACION_PENDIENTE, RESPUESTA_VACIA, respuestaDeCierre, sinLlamadasEscritas } from "../src/assistant/cierre-del-turno";

/**
 * M1 — cuando la misma herramienta fallaba dos veces, o se acababan las 12 rondas, Convi
 * contestaba «Estoy aquí para ayudarte con tu asistente. ¿Qué necesitas?»: para el dueño, Convi
 * ignorándolo justo cuando algo falló.
 *
 * M8 — al confirmar una acción, el error salía crudo y en inglés: «No pude completarlo: Invalid
 * `prisma.service.update()` invocation… Record to update not found.»
 */

const estadoStub = () => ({ reporte: async () => ({}), invalidar: async () => undefined }) as never;
/** Una base que falla en todo: estas pruebas miran el CIERRE del turno, no el contexto. */
const prismaCaido = () => ({ admin: { organization: { findUnique: vi.fn(async () => { throw new Error("db down"); }) } } }) as never;

let errSpy: ReturnType<typeof vi.spyOn>;
let warnSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  chatMock.mockReset();
  errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  errSpy.mockRestore();
  warnSpy.mockRestore();
});

describe("M1 — el turno cortado dice QUÉ falló (de punta a punta, con el turno real)", () => {
  it("misma herramienta, mismo error, dos veces → lo nombra y ofrece una persona", async () => {
    // El modelo insiste en crear un servicio sin nombre: el servidor lo rechaza igual las dos veces.
    chatMock.mockResolvedValue({ stopReason: "tool_use", text: "", toolCalls: [{ id: "c1", name: "crearServicio", input: {} }] });
    const svc = new AssistantService(prismaCaido(), estadoStub());
    const out = await svc.run({ organizationId: "org1", userId: "u1", role: "owner" }, "crea un servicio", []);
    expect(out.reply).not.toBe(RESPUESTA_VACIA);
    expect(out.reply).toMatch(/crear servicio dos veces/);
    expect(out.reply).toMatch(/persona del equipo/);
    expect(out.ofrecerSoporte).toBe(true);
    expect(chatMock).toHaveBeenCalledTimes(2);
  });

  it("el preámbulo de la herramienta («déjame revisar…») NO queda como respuesta final", async () => {
    chatMock.mockResolvedValue({ stopReason: "tool_use", text: "Déjame crear el servicio…", toolCalls: [{ id: "c1", name: "crearServicio", input: {} }] });
    const out = await new AssistantService(prismaCaido(), estadoStub()).run({ organizationId: "org1", userId: "u1", role: "owner" }, "crea", []);
    expect(out.reply).not.toBe("Déjame crear el servicio…");
    expect(out.reply).toMatch(/falló igual/);
  });

  it("se acabaron las 12 rondas → lo dice y ofrece seguir, no la frase genérica", async () => {
    chatMock.mockResolvedValue({ stopReason: "tool_use", text: "", toolCalls: [{ id: "c1", name: "acompanarPaso", input: { paso: "negocio" } }] });
    const out = await new AssistantService(prismaCaido(), estadoStub()).run({ organizationId: "org1", userId: "u1", role: "owner" }, "ayúdame", []);
    expect(chatMock).toHaveBeenCalledTimes(12);
    expect(out.reply).not.toBe(RESPUESTA_VACIA);
    expect(out.reply).toMatch(/no alcancé a cerrar la respuesta/);
    expect(out.reply).toMatch(/acompanar paso/);
  });

  it("un turno normal no cambia", async () => {
    chatMock.mockResolvedValue({ stopReason: "end", text: "Hola, te ayudo 👋", toolCalls: [] });
    const out = await new AssistantService(prismaCaido(), estadoStub()).run({ organizationId: "org1", userId: "u1", role: "owner" }, "hola", []);
    expect(out.reply).toBe("Hola, te ayudo 👋");
    expect(out.ofrecerSoporte).toBe(false);
  });
});

describe("M1 — la regla pura", () => {
  it("nombra la herramienta con palabras", () => {
    expect(nombreLegible("probarCanal")).toBe("probar canal");
    expect(nombreLegible("asignarAsistenteACanal")).toBe("asignar asistente a canal");
  });

  it("muestra el error solo si es para personas", () => {
    const humano = respuestaDeCierre({ reply: "", cortarPorFallos: true, ultimoFallo: { herramienta: "probarCanal", error: "Error: El número no está conectado" }, agotoRondas: false, consultado: [] });
    expect(humano.texto).toContain("El número no está conectado");
    const tecnico = respuestaDeCierre({ reply: "", cortarPorFallos: true, ultimoFallo: { herramienta: "probarCanal", error: "Error: fetch failed ECONNRESET" }, agotoRondas: false, consultado: [] });
    expect(tecnico.texto).not.toMatch(/ECONNRESET|fetch failed/);
  });

  it("sin corte, devuelve lo que escribió el modelo", () => {
    expect(respuestaDeCierre({ reply: "Listo.", cortarPorFallos: false, ultimoFallo: null, agotoRondas: false, consultado: [] })).toEqual({ texto: "Listo.", ofrecerPersona: false });
  });

  it.each(["escalarAHumano", "responderAlEquipo"])("si lo que falló es %s, no vuelve a ofrecer abrir el caso: manda al botón de soporte", (herramienta) => {
    const r = respuestaDeCierre({ reply: "", cortarPorFallos: true, ultimoFallo: { herramienta, error: "Error: Transaction already closed" }, agotoRondas: false, consultado: [] });
    expect(r.ofrecerPersona).toBe(true);
    expect(r.texto).not.toMatch(/con una persona»|abro el caso/);
    expect(r.texto).toMatch(/botón/);
    expect(r.texto).not.toMatch(/Transaction/);
  });

  it("cualquier otra herramienta sigue ofreciendo abrir el caso", () => {
    const r = respuestaDeCierre({ reply: "", cortarPorFallos: true, ultimoFallo: { herramienta: "probarAsistente", error: "Error: x" }, agotoRondas: false, consultado: [] });
    expect(r.texto).toMatch(/abro el caso/);
  });
});

describe("M8 — el error de una acción confirmada, dicho para el dueño", () => {
  it("Prisma P2025 (no existe) se traduce, sin nombres de tablas ni inglés", () => {
    const e = Object.assign(new Error("Invalid `prisma.service.update()` invocation: Record to update not found."), { code: "P2025" });
    const t = mensajeDeErrorParaElDueno(e);
    expect(t).not.toMatch(/prisma|invocation|Record to update/i);
    expect(t).toMatch(/ya no existe/);
  });

  it("un error de nuestras pantallas (en castellano) se conserva: el dueño puede hacer algo con él", () => {
    expect(mensajeDeErrorParaElDueno(new BadRequestException("Tu tarjeta fue rechazada por el banco"))).toBe("No pude completarlo: Tu tarjeta fue rechazada por el banco.");
  });

  it("un error técnico cualquiera no sale crudo", () => {
    const t = mensajeDeErrorParaElDueno(new TypeError("Cannot read properties of undefined (reading 'id')"));
    expect(t).not.toMatch(/Cannot read|undefined/);
    expect(t).toMatch(/de nuestro lado/);
  });

  it("el detector de texto para personas", () => {
    expect(pareceTextoParaPersonas("Tu tarjeta fue rechazada")).toBe(true);
    expect(pareceTextoParaPersonas("connect ETIMEDOUT 10.0.0.1:443")).toBe(false);
    expect(pareceTextoParaPersonas("Request failed with status code 500")).toBe(false);
  });

  it("y ejecutarConfirmada lo usa (P2025 al dar de baja un servicio que ya no está)", async () => {
    const prisma = {
      withTenant: async () => {
        throw Object.assign(new Error("Invalid `prisma.service.update()` invocation: Record to update not found."), { code: "P2025" });
      },
      admin: {},
    };
    const svc = new AssistantService(prisma as never, estadoStub());
    const r = await svc.ejecutarConfirmada({ organizationId: "org1", userId: "u1" }, "eliminarServicio", { id: "s1", nombre: "Corte" }, "¿Doy de baja Corte?");
    expect(r.ok).toBe(false);
    expect(r.reply).not.toMatch(/prisma|invocation|Record to update/i);
    expect(r.reply).toMatch(/ya no existe/);
  });
});

describe("Convi no dice que publicó si no publicó (ronda 4, peluquería)", () => {
  it.each([
    ["Perfecto. Voy a publicar el asistente. Solo un momento. ¡Listo! Tu asistente ya está publicado y atendiendo.", true],
    ["Listo, lo publiqué y quedó publicado.", true],
    ["¡Tu asistente ya atiende a tus clientes!", true],
    ["Antes de publicarlo, ¿lo probamos con un mensaje?", false],
    ["Para publicarlo necesito que confirmes los precios.", false],
  ])("%j → %s", (texto, esperado) => {
    expect(afirmaQuePublico(texto)).toBe(esperado);
  });

  // Base con el contexto caído (como las de arriba) pero que SÍ contesta cuántos publicados hay.
  const conPublicados = (n: number) =>
    ({ admin: { organization: { findUnique: vi.fn(async () => { throw new Error("db down"); }) }, agentVersion: { count: vi.fn(async () => n) } } }) as never;
  const MENTIRA = "Perfecto. Voy a publicar el asistente. Solo un momento. ¡Listo! Tu asistente ya está publicado y atendiendo.";

  it("EL DEFECTO, con el turno real: dice que publicó, no llamó a nada y no hay publicados → se dice la verdad", async () => {
    chatMock.mockResolvedValue({ stopReason: "end", text: MENTIRA, toolCalls: [] });
    const out = await new AssistantService(conPublicados(0), estadoStub()).run({ organizationId: "org1", userId: "u1", role: "owner" }, "sí, publiquémoslo", []);
    expect(out.reply).toBe(PUBLICACION_PENDIENTE);
  });

  it("si ya estaba publicado de antes, la frase es cierta y no se toca", async () => {
    chatMock.mockResolvedValue({ stopReason: "end", text: MENTIRA, toolCalls: [] });
    const out = await new AssistantService(conPublicados(1), estadoStub()).run({ organizationId: "org1", userId: "u1", role: "owner" }, "¿quedó publicado?", []);
    expect(out.reply).toBe(MENTIRA);
  });

  it("con la base caída no se desmiente nada (y el turno no se cae)", async () => {
    chatMock.mockResolvedValue({ stopReason: "end", text: MENTIRA, toolCalls: [] });
    const out = await new AssistantService(prismaCaido(), estadoStub()).run({ organizationId: "org1", userId: "u1", role: "owner" }, "publícalo", []);
    expect(out.reply).toBe(MENTIRA);
  });

  it("la corrección dice la verdad y ofrece hacerlo", () => {
    expect(PUBLICACION_PENDIENTE).toMatch(/todavía NO publiqué/);
    expect(PUBLICACION_PENDIENTE).toMatch(/publícalo/);
  });
});

describe("una herramienta escrita como texto no le llega al dueño (ronda 4, barbería)", () => {
  const NOMBRES = ["acompanarPaso", "publicarAsistente", "eliminarServicio"];

  it(`EL DEFECTO: «Te acompañaré al paso: acompanarPaso("cobrar_clientes").» → sin el nombre interno, y se sabe qué quiso llamar`, () => {
    const r = sinLlamadasEscritas('Ahí podrás activar el Link de pago. Te acompañaré al paso: acompanarPaso("cobrar_clientes").', NOMBRES);
    expect(r.texto).toBe("Ahí podrás activar el Link de pago. Te acompañaré al paso.");
    expect(r.llamadas).toEqual([{ nombre: "acompanarPaso", argumento: "cobrar_clientes" }]);
  });

  it("lo que no es una herramienta no se toca", () => {
    const t = "El total (con IVA) es $10.000. Revisa Caja → Cobrar a clientes.";
    expect(sinLlamadasEscritas(t, NOMBRES)).toEqual({ texto: t, llamadas: [] });
  });

  it("con el turno real: se quita del texto y el botón del paso aparece", async () => {
    chatMock.mockResolvedValue({ stopReason: "end", text: 'Para activarlo ve a Caja. Te acompaño: acompanarPaso("cobrar_clientes").', toolCalls: [] });
    const out = await new AssistantService(prismaCaido(), estadoStub()).run({ organizationId: "org1", userId: "u1", role: "owner" }, "quiero cobrar con link", [], "/inicio");
    expect(out.reply).not.toMatch(/acompanarPaso/);
    expect(out.actions.length).toBeGreaterThan(0);
  });
});
