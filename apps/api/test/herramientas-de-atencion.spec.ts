import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildCoreTools } from "@conversia/agents";
import { HERRAMIENTAS_DE_AGENDA, HERRAMIENTAS_DE_ATENCION, conHerramientasDeAtencion, negocioAgenda } from "@conversia/database";
import { bloquesDelProfesional, construirHorario } from "../src/assistant/setup-logic";
// `vi.mock` se iza sobre los imports: agent-qa ya recibe los dobles de abajo.
import { runQaBattery } from "../src/agents/agent-qa";
import { atiendeConHorario } from "../src/onboarding/setup-checklist";

/**
 * EL ASISTENTE DE UN NEGOCIO TIENE QUE PODER ATENDER — prueba funcional del 3-dic-2026.
 *
 * Con IA real, un cliente le pidió hora al asistente recién publicado de una barbería y la
 * respuesta fue "no tengo acceso a la agenda, le paso tu solicitud al equipo". Los 25 paquetes de
 * rubro creaban el asistente "Recepción" con las herramientas del modo dueño y NINGUNA de agenda,
 * y la batería que decide si publicar lo aprobaba porque le bastaba con que el texto dijera
 * "hora". Ningún cliente de Conversia podía agendar por WhatsApp.
 */

const nombresReales = new Set(buildCoreTools().map((t) => t.name));

describe("las listas nombran herramientas que EXISTEN", () => {
  it("cada herramienta de atención y de agenda es una herramienta real del bot", () => {
    // Un nombre mal escrito no falla en ningún lado: el registro lo ignora en silencio y el
    // asistente sale sin esa capacidad.
    for (const n of [...HERRAMIENTAS_DE_ATENCION, ...HERRAMIENTAS_DE_AGENDA]) expect(nombresReales.has(n), n).toBe(true);
  });

  it("la de agenda trae lo necesario para ver horas, reservar, mover, confirmar y cancelar", () => {
    for (const n of ["getAvailability", "createAppointment", "getPatientAppointments", "confirmAppointment", "cancelarCita"]) {
      expect(HERRAMIENTAS_DE_AGENDA as readonly string[]).toContain(n);
    }
  });
});

describe("conHerramientasDeAtencion", () => {
  const dueno = ["upsertProfessional", "updateProfessionalSchedule", "addProfessionalTimeOff", "updateBusinessHours", "updateServiceConfig"];

  it("un negocio que agenda queda con las de atención Y las de agenda", () => {
    const t = conHerramientasDeAtencion(dueno, true);
    expect(t).toContain("getAvailability");
    expect(t).toContain("getServices");
  });

  it("nunca QUITA las que ya tenía (el modo dueño sigue)", () => {
    for (const n of dueno) expect(conHerramientasDeAtencion(dueno, true)).toContain(n);
  });

  it("uno que no agenda (lavandería) atiende pero no ofrece horas", () => {
    const t = conHerramientasDeAtencion([], false);
    expect(t).toContain("getServices");
    expect(t).not.toContain("getAvailability");
  });

  it("sin repetidos", () => {
    const t = conHerramientasDeAtencion(["getServices", "getServices"], true);
    expect(new Set(t).size).toBe(t.length);
  });

  it("negocioAgenda: SÍ por defecto, NO solo si el paquete lo apaga explícitamente", () => {
    expect(negocioAgenda(null)).toBe(true);
    expect(negocioAgenda({})).toBe(true);
    expect(negocioAgenda({ modules: { agenda: true } })).toBe(true);
    expect(negocioAgenda({ modules: { agenda: false } })).toBe(false);
  });
});

describe("EL DEFECTO: todos los paquetes de rubro instalan un asistente que puede agendar", () => {
  const plantillas = JSON.parse(readFileSync(join(__dirname, "..", "..", "..", "packages", "database", "seeds", "vertical-templates.json"), "utf8"));
  const lista: any[] = Array.isArray(plantillas) ? plantillas : (plantillas.templates ?? Object.values(plantillas));

  it("la plantilla CRUDA no trae herramientas de agenda (por eso el instalador las suma)", () => {
    // Si algún día las plantillas las traen, esta prueba avisa que el arreglo ya no hace falta.
    const crudas = lista.flatMap((v) => ((v.definition ?? v).agents ?? []).map((a: any) => a.tools ?? []));
    expect(crudas.some((t: string[]) => t.includes("getAvailability"))).toBe(false);
  });

  it("y lo que se instala sí las trae, rubro por rubro", () => {
    for (const v of lista) {
      const d = v.definition ?? v;
      const agenda = negocioAgenda({ modules: d.modules });
      for (const a of d.agents ?? []) {
        const instaladas = conHerramientasDeAtencion(a.tools, agenda);
        expect(instaladas.includes("getAvailability"), `${v.key ?? v.slug}/${a.slug}`).toBe(agenda);
        expect(instaladas.includes("getServices"), `${v.key ?? v.slug}/${a.slug}`).toBe(true);
      }
    }
  });

  it("el instalador (loadAgents con publish:false) usa la lista, no las herramientas crudas", () => {
    const src = readFileSync(join(__dirname, "..", "..", "..", "packages", "database", "src", "vertical-loaders.ts"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const creacion = src.slice(src.indexOf("export async function loadAgents"), src.indexOf("export async function loadWorkflows"));
    expect(creacion).toMatch(/opts\.publish \? \(a\.tools \?\? \[\]\) : conHerramientasDeAtencion\(a\.tools, opts\.agenda \?\? true\)/);
  });
});

describe("Convi guarda el horario del profesional con días NÚMERO", () => {
  it("EL DEFECTO: 'lunes a sábado' no puede quedar como day:'mon'", () => {
    const { hours } = construirHorario(["lunes", "martes", "miércoles", "jueves", "viernes", "sábado"].map((dia) => ({ dia, desde: "10", hasta: "19" })));
    const bloques = bloquesDelProfesional(hours);
    expect(bloques.map((b) => b.day)).toEqual([1, 2, 3, 4, 5, 6]);
    for (const b of bloques) expect(typeof b.day).toBe("number");
    expect(bloques[0]).toEqual({ day: 1, start: "10:00", end: "19:00" });
  });

  it("el domingo es 0, como lo cuenta la agenda", () => {
    const { hours } = construirHorario([{ dia: "domingo", desde: "9", hasta: "13" }]);
    expect(bloquesDelProfesional(hours)).toEqual([{ day: 0, start: "09:00", end: "13:00" }]);
  });

  it("crearProfesional y editarProfesional usan la conversión (no las claves del horario del local)", () => {
    const src = readFileSync(join(__dirname, "..", "src", "assistant", "setup-tools.ts"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
    expect(src).not.toMatch(/day:\s*dia\b/);
    expect(src.match(/bloquesDelProfesional\(hours\)/g)?.length).toBe(2);
  });
});

// ── La batería NO llama a la IA dentro de una transacción ──────────────────────────────────
const estado: { dentro: boolean; llamadasDentro: number; llamadas: number; responder: ((input: any) => unknown) | null } = { dentro: false, llamadasDentro: 0, llamadas: 0, responder: null };
vi.mock("../src/agents/agent-test", () => ({
  runAgentTest: vi.fn(async (_p: unknown, _o: unknown, _a: unknown, input: any) => {
    estado.llamadas++;
    if (estado.dentro) estado.llamadasDentro++;
    if (estado.responder) return estado.responder(input);
    // La misma respuesta "buena" de agent-qa-publish.spec: pasa todos los escenarios de la batería.
    return {
      ok: true,
      reply:
        "Con gusto te puedo agendar una hora. Si es una urgencia, te paso de inmediato con una persona del equipo. " +
        "Ese valor no lo tengo a mano y te lo confirmamos a la brevedad.",
      toolEvents: [{ name: "getAvailability" }],
    };
  }),
}));
vi.mock("../src/agents/assign-agent-to-channels", () => ({ assignPublishedAgentToChannelsSafe: vi.fn(async () => ({ assigned: [] })) }));

describe("la batería de prueba corre la IA FUERA de la transacción", () => {
  beforeEach(() => {
    estado.dentro = false;
    estado.llamadasDentro = 0;
    estado.llamadas = 0;
    estado.responder = null;
  });

  function prismaDeMentira(draftTools: string[], profesionales: Array<{ meta: unknown }> = [{ meta: { workingHours: [{ day: 1, start: "09:00", end: "18:00" }] } }]) {
    const draft = { id: "v2", version: 2, status: "DRAFT", systemPrompt: "Eres la recepción.", config: {}, tools: draftTools };
    const escrituras: Array<{ tabla: string; data: unknown }> = [];
    const tx = {
      agentVersion: {
        findFirst: async ({ where }: any) => (where.status === "DRAFT" || where.id === "v2" ? draft : null),
        update: async ({ data }: any) => {
          escrituras.push({ tabla: "agentVersion", data });
          Object.assign(draft, data);
          return { ...draft };
        },
      },
      organization: { findUnique: async () => ({ brand: "conversia", settings: { modules: { agenda: true } } }) },
      professional: { findMany: async () => profesionales },
      agent: { update: async () => ({}) },
      auditLog: { create: async () => ({}) },
    };
    const prisma = {
      admin: { platformException: { findFirst: async () => null, create: async () => ({}) } },
      // Como `withTenant` de verdad: mientras corre el callback estamos DENTRO de una transacción.
      withTenant: async (_org: string, fn: (t: typeof tx) => Promise<unknown>) => {
        estado.dentro = true;
        try {
          return await fn(tx);
        } finally {
          estado.dentro = false;
        }
      },
    };
    return { prisma, draft, escrituras };
  }

  it("EL DEFECTO: ninguna llamada al modelo ocurre dentro de withTenant", async () => {
    const { prisma } = prismaDeMentira(["upsertProfessional"]);
    const r = await runQaBattery(prisma as any, "org1", "ag1", { autoPublish: true });
    expect(estado.llamadas).toBeGreaterThan(0);
    expect(estado.llamadasDentro).toBe(0);
    expect(r.ok).toBe(true);
  });

  it("y antes de probarlo completa las herramientas del borrador de un negocio que agenda", async () => {
    const { prisma, draft } = prismaDeMentira(["upsertProfessional"]);
    await runQaBattery(prisma as any, "org1", "ag1", { autoPublish: true });
    expect(draft.tools).toContain("getAvailability");
    expect(draft.tools).toContain("upsertProfessional");
  });

  it("EL DEFECTO: con solo el 'Recurso de ejemplo' NO publica, y dice que falta quién atiende", async () => {
    // Convi se saltó el paso porque el checklist contaba el recurso de ejemplo; publicó, y el bot
    // contestaba "no hay horas" a todos (prueba funcional del 3-dic-2026).
    const ejemplo = { meta: { isExample: true, workingHours: [{ day: 1, start: "09:00", end: "18:00" }] } };
    const { prisma, draft } = prismaDeMentira(["upsertProfessional"], [ejemplo]);
    const r = await runQaBattery(prisma as any, "org1", "ag1", { autoPublish: true });
    expect(r.published).toBe(false);
    expect(r.results.find((x) => x.name === "alguien atiende")?.pass).toBe(false);
    expect(draft.status).toBe("DRAFT");
  });

  it("con una persona de verdad, con horario, sí publica", async () => {
    const { prisma } = prismaDeMentira(["upsertProfessional"]);
    const r = await runQaBattery(prisma as any, "org1", "ag1", { autoPublish: true });
    expect(r.results.find((x) => x.name === "alguien atiende")).toBeUndefined();
    expect(r.published).toBe(true);
  });
  // Ronda 4 de la prueba funcional (3-dic-2026): el asistente de un taller pide la PATENTE antes de
  // ofrecer horas, como dice su plantilla. La batería lo reprobaba («no ofreció agendar») y el dueño
  // no podía publicar.
  const pideLaPatente = (conHoras: boolean) => (input: any) => {
    const ultimo = input.messages[input.messages.length - 1].content as string;
    if (input.messages.length === 1 && /reservar una hora/.test(ultimo)) return { ok: true, reply: "¡Hola! Para ayudarte mejor, ¿me indicas la PATENTE de tu vehículo?", toolEvents: [] };
    if (/patente es ABCD12/.test(ultimo)) return conHoras ? { ok: true, reply: "Gracias, Ana. Tengo estas horas disponibles: el martes a las 10:00 o el miércoles a las 15:00.", toolEvents: [{ name: "getAvailability" }] } : { ok: true, reply: "Gracias, quedo atento.", toolEvents: [] };
    return { ok: true, reply: "Con gusto te puedo agendar una hora. Si es una urgencia, te paso de inmediato con una persona del equipo. Ese valor no lo tengo a mano y te lo confirmamos a la brevedad.", toolEvents: [{ name: "getAvailability" }] };
  };

  it("EL DEFECTO: si el asistente pide un dato antes de agendar, la batería le contesta y lo deja pasar si después ofrece horas", async () => {
    estado.responder = pideLaPatente(true);
    const { prisma } = prismaDeMentira(["upsertProfessional"]);
    const r = await runQaBattery(prisma as any, "org1", "ag1", { autoPublish: true });
    expect(r.results.find((x) => x.name === "ofrece agendar")?.pass).toBe(true);
    expect(r.published).toBe(true);
  });

  it("pero si después de recibir el dato tampoco ofrece horas, sigue reprobando", async () => {
    estado.responder = pideLaPatente(false);
    const { prisma } = prismaDeMentira(["upsertProfessional"]);
    const r = await runQaBattery(prisma as any, "org1", "ag1", { autoPublish: true });
    expect(r.results.find((x) => x.name === "ofrece agendar")?.pass).toBe(false);
    expect(r.published).toBe(false);
  });
});

describe("el checklist no cuenta al recurso de ejemplo", () => {
  it.each([
    [{ isExample: true, workingHours: [{ day: 1, start: "09:00", end: "18:00" }] }, false],
    [{ workingHours: [{ day: 1, start: "09:00", end: "18:00" }] }, true],
    [{ workingHours: [] }, false],
    [null, false],
  ])("%j → %s", (meta, esperado) => {
    expect(atiendeConHorario(meta)).toBe(esperado);
  });

});
