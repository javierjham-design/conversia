import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getEvent, linkParaMarca } from "@conversia/notifications";
import { AssistantService } from "../src/assistant/assistant.service";
import { entregarRespuestaDelEquipo, textoDeRespuestaDelEquipo } from "../src/assistant/respuesta-del-equipo";
import { sanitizeActions } from "../src/assistant/actions";
import { resumenDeCasos } from "../src/organizations/soporte-tickets";
import { setupToolSpecs } from "../src/assistant/setup-tools";

/**
 * A2 — LA RESPUESTA DEL EQUIPO LE LLEGA AL DUEÑO.
 *
 * Convi le promete «te respondo por acá mismo apenas haya novedad». Lo que el equipo escribía en
 * la consola se agregaba al hilo del TICKET, y el panel de Conversia nunca lee ese hilo: el dueño
 * no veía jamás la respuesta. Y el ticket nacía con `email: null`, así que ni por correo.
 */

type Fila = Record<string, any>;

function baseFalsa(opts: { marca?: string; hiloAbierto?: boolean; tickets?: Fila[] } = {}) {
  const hilos: Fila[] = opts.hiloAbierto ? [{ id: "h-abierto", userId: "u-ana", status: "open", lastMessageAt: new Date(0) }] : [];
  const mensajes: Fila[] = [];
  const tickets: Fila[] = opts.tickets ?? [];
  const excepciones: Fila[] = [];
  const tx = {
    assistantThread: {
      findFirst: async ({ where }: Fila) => hilos.find((h) => h.userId === where.userId && h.status === where.status) ?? null,
      create: async ({ data }: Fila) => {
        const h = { id: `h${hilos.length + 1}`, ...data };
        hilos.push(h);
        return h;
      },
      update: async ({ where, data }: Fila) => Object.assign(hilos.find((h) => h.id === where.id)!, data),
    },
    assistantMessage: { create: async ({ data }: Fila) => void mensajes.push(data) },
    supportTicket: {
      findMany: async ({ where }: Fila) => tickets.filter((t) => t.userId === where.userId && (!where.code || t.code === where.code)),
      findFirst: async ({ where }: Fila) =>
        tickets.find((t) => t.userId === where.userId && t.status === where.status && (!where.code || t.code === where.code)) ?? null,
      update: async ({ where, data }: Fila) => Object.assign(tickets.find((t) => t.id === where.id)!, data),
    },
  };
  const admin = {
    organization: { findUnique: async () => ({ brand: opts.marca ?? "conversia", name: "Peluquería Ana" }) },
    user: { findUnique: async () => ({ email: "ana@negocio.cl", name: "Ana" }) },
    platformException: {
      findFirst: async () => null,
      create: async ({ data }: Fila) => void excepciones.push(data),
    },
  };
  return { prisma: { admin, withTenant: async (_o: string, fn: (t: unknown) => unknown) => fn(tx) }, hilos, mensajes, tickets, excepciones };
}

const ticket = { id: "t1", organizationId: "org1", userId: "u-ana", email: "ana@negocio.cl", code: "CV-482913" };

let errSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => errSpy.mockRestore());

describe("A2 — la respuesta del equipo se ENTREGA", () => {
  it("queda en la conversación con Convi del dueño, que es donde se le prometió", async () => {
    const { prisma, mensajes, hilos } = baseFalsa({ hiloAbierto: true });
    const r = await entregarRespuestaDelEquipo({ prisma: prisma as never, notificar: async () => undefined, enviarCorreo: async () => true }, ticket, "Hola Ana, ya revisamos tu verificación.");
    expect(r.enLaConversacion).toBe(true);
    expect(mensajes).toHaveLength(1);
    expect(mensajes[0].threadId).toBe("h-abierto");
    expect(mensajes[0].role).toBe("assistant");
    expect(mensajes[0].content).toContain("ya revisamos tu verificación");
    expect(mensajes[0].content).toContain("CV-482913");
    // La tarjeta del caso, marcada como respondida, y que pasa la lista blanca de acciones.
    expect(sanitizeActions(mensajes[0].actions)).toEqual([{ type: "ticket", codigo: "CV-482913", estado: "respondido" }]);
    expect(hilos[0].lastMessageAt.getTime()).toBeGreaterThan(0);
  });

  it("si no tiene una conversación abierta, se le abre una", async () => {
    const { prisma, mensajes, hilos } = baseFalsa();
    await entregarRespuestaDelEquipo({ prisma: prisma as never }, ticket, "Listo.");
    expect(hilos).toHaveLength(1);
    expect(hilos[0]).toMatchObject({ userId: "u-ana", status: "open", organizationId: "org1" });
    expect(mensajes[0].threadId).toBe(hilos[0].id);
  });

  it("le avisa en la campana por la cola de notificaciones, SOLO a él", async () => {
    const { prisma } = baseFalsa({ hiloAbierto: true });
    const notificar = vi.fn(async (_j: Fila) => undefined);
    const r = await entregarRespuestaDelEquipo({ prisma: prisma as never, notificar }, ticket, "Ya está resuelto.");
    expect(r.aviso).toBe(true);
    expect(notificar).toHaveBeenCalledWith(
      expect.objectContaining({ eventKey: "support.reply", organizationId: "org1", userIds: ["u-ana"], data: expect.objectContaining({ code: "CV-482913" }) }),
    );
  });

  it("y por correo, con el remitente de la marca y sin pedir que responda al correo", async () => {
    const { prisma } = baseFalsa({ hiloAbierto: true });
    const enviarCorreo = vi.fn(async (_o: Fila) => true);
    const r = await entregarRespuestaDelEquipo({ prisma: prisma as never, enviarCorreo: enviarCorreo as never }, ticket, "Ya está.");
    expect(r.correo).toBe(true);
    const c = enviarCorreo.mock.calls[0][0];
    expect(c.to).toBe("ana@negocio.cl");
    expect(c.from).toMatch(/Conversia/);
    expect(c.subject).toContain("CV-482913");
    expect(c.html).toMatch(/no recibe respuestas/);
  });

  it("un ticket viejo SIN correo usa el del usuario", async () => {
    const { prisma } = baseFalsa({ hiloAbierto: true });
    const enviarCorreo = vi.fn(async (_o: Fila) => true);
    await entregarRespuestaDelEquipo({ prisma: prisma as never, enviarCorreo: enviarCorreo as never }, { ...ticket, email: null }, "Ya está.");
    expect(enviarCorreo.mock.calls[0][0].to).toBe("ana@negocio.cl");
  });

  it("si el correo no sale, se dice en el log y la consola lo sabe", async () => {
    const { prisma } = baseFalsa({ hiloAbierto: true });
    const r = await entregarRespuestaDelEquipo({ prisma: prisma as never, enviarCorreo: async () => false }, ticket, "Ya está.");
    expect(r.correo).toBe(false);
    expect(errSpy.mock.calls.flat().map(String).join("\n")).toMatch(/NO salió/);
  });

  it("TuBot no se toca: su panel lee la respuesta desde su propio widget", async () => {
    const { prisma, mensajes } = baseFalsa({ marca: "tubot", hiloAbierto: true });
    const notificar = vi.fn(async () => undefined);
    const r = await entregarRespuestaDelEquipo({ prisma: prisma as never, notificar }, ticket, "Hola.");
    expect(r).toMatchObject({ enLaConversacion: false, aviso: false, correo: false });
    expect(mensajes).toHaveLength(0);
    expect(notificar).not.toHaveBeenCalled();
  });

  it("el texto en el chat dice que es del EQUIPO y cómo contestarle", () => {
    const t = textoDeRespuestaDelEquipo("CV-482913", "Revisa tu correo de Meta.");
    expect(t).toMatch(/Respuesta del equipo/);
    expect(t).toMatch(/escríbemelo acá/);
  });
});

describe("A2 — el aviso existe en el catálogo y lleva a Convi abierto", () => {
  it("support.reply: panel bloqueado (no se puede apagar) y sin correo duplicado", () => {
    const ev = getEvent("support.reply");
    expect(ev, "sin entrada en el catálogo, el worker descarta el aviso en silencio").toBeTruthy();
    expect(ev!.lockedChannels).toContain("in_app");
    expect(ev!.defaultChannels).toContain("in_app");
    expect(ev!.channels).not.toContain("email");
  });

  it("el enlace es una pantalla que existe en Conversia y abre a Convi", () => {
    const ev = getEvent("support.reply")!;
    expect(linkParaMarca(ev.link, "conversia")).toBe("/inicio?convi=1");
  });
});

describe("A2 bis — Convi puede MIRAR el estado de los casos (solo lectura)", () => {
  const svc = new AssistantService({} as never, {} as never);
  const specs = (owner: boolean) => (svc as unknown as { toolSpecs(o: boolean): Array<{ name: string }> }).toolSpecs(owner);

  it("la herramienta existe para cualquier rol, junto a escalarAHumano", () => {
    for (const owner of [true, false]) {
      const nombres = specs(owner).map((s) => s.name);
      expect(nombres).toContain("verMisCasosDeSoporte");
      expect(nombres).toContain("responderAlEquipo");
    }
    expect(setupToolSpecs().write.map((s) => s.name)).not.toContain("verMisCasosDeSoporte");
  });

  it("el nombre de TODAS las herramientas de Convi lo acepta cualquier proveedor", () => {
    // El guardián de `copiloto-herramientas.spec.ts` mira solo las de montaje; las de este archivo
    // (escalarAHumano y compañía) también viajan en la misma petición y una sola mal escrita
    // tumba la petición ENTERA en OpenAI.
    const malos = specs(true)
      .map((s) => s.name)
      .filter((n) => !/^[a-zA-Z0-9_-]{1,64}$/.test(n));
    expect(malos).toEqual([]);
  });

  it("cuenta si el equipo ya respondió y qué dijo, sin estados crudos", () => {
    const [c] = resumenDeCasos([
      {
        code: "CV-482913",
        subject: "Convi · Pidió hablar con una persona",
        message: "x",
        status: "open",
        createdAt: new Date("2026-12-02T10:00:00Z"),
        thread: [
          { author: "agent", body: "escaló", at: "2026-12-02T10:00:00Z" },
          { author: "team", body: "Te llamo a las 4", at: "2026-12-02T12:00:00Z" },
        ],
      },
    ]);
    expect(c).toMatchObject({ codigo: "CV-482913", estado: "abierto", esperandoAlEquipo: false });
    expect(c.ultimaRespuestaDelEquipo?.texto).toBe("Te llamo a las 4");
  });

  it("lee SOLO los casos del propio usuario", async () => {
    const { prisma } = baseFalsa({
      tickets: [
        { id: "t1", userId: "u-ana", code: "CV-100001", subject: "a", message: "a", status: "open", createdAt: new Date(), thread: [] },
        { id: "t2", userId: "u-otro", code: "CV-100002", subject: "b", message: "b", status: "open", createdAt: new Date(), thread: [] },
      ],
    });
    const s = new AssistantService(prisma as never, {} as never);
    const out = await (s as unknown as { executeTool: (...a: unknown[]) => Promise<{ content: string }> }).executeTool(
      { organizationId: "org1", userId: "u-ana", role: "viewer" },
      "verMisCasosDeSoporte",
      {},
    );
    expect(out.content).toContain("CV-100001");
    expect(out.content).not.toContain("CV-100002");
  });

  it("responderAlEquipo deja el mensaje EN el ticket y lo vuelve a poner en la cola", async () => {
    const { prisma, tickets, excepciones } = baseFalsa({
      tickets: [{ id: "t1", userId: "u-ana", code: "CV-100001", status: "open", createdAt: new Date(), thread: [{ author: "team", body: "¿Me mandas el RUT?", at: "2026-12-02T12:00:00Z" }] }],
    });
    const s = new AssistantService(prisma as never, {} as never);
    const out = await (s as unknown as { executeTool: (...a: unknown[]) => Promise<{ content: string; isError?: boolean }> }).executeTool(
      { organizationId: "org1", userId: "u-ana", role: "owner" },
      "responderAlEquipo",
      { mensaje: "Es 76.123.456-7" },
    );
    expect(out.isError).toBeFalsy();
    expect(tickets[0].thread.at(-1)).toMatchObject({ author: "user", body: "Es 76.123.456-7" });
    expect(excepciones).toHaveLength(1);
    expect(excepciones[0].dedupeKey).toBe("t1");
  });
});

describe("M2/M6 — la tarjeta y la confirmación no se pierden en la lista blanca", () => {
  it("la acción `ticket` pasa (un tipo desconocido se descarta EN SILENCIO)", () => {
    const a = { type: "ticket", codigo: "CV-482913", estado: "abierto", titulo: "Pidió hablar con una persona" };
    expect(sanitizeActions([a])).toEqual([a]);
  });

  it("un código mal formado no pasa", () => {
    expect(sanitizeActions([{ type: "ticket", codigo: "<script>", estado: "abierto" }])).toEqual([]);
  });

  it("con el tope lleno, la confirmación y el caso SIGUEN ahí", () => {
    const out = sanitizeActions([
      { type: "navigate", to: "/cobros" },
      { type: "highlight", target: "plan", text: "a" },
      { type: "celebrate", step: "pago" },
      { type: "button", label: "Pagar", kind: "pago" },
      { type: "checklist_refresh" },
      { type: "confirm", id: "conf-12345678", texto: "¿Activo la recarga automática?" },
      { type: "ticket", codigo: "CV-482913", estado: "abierto" },
    ]);
    expect(out.map((a) => a.type)).toContain("confirm");
    expect(out.map((a) => a.type)).toContain("ticket");
  });
});
