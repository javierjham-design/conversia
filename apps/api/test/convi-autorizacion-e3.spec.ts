import { describe, expect, it, vi } from "vitest";
import { runSetupTool, setupToolSpecs, type SetupToolCtx } from "../src/assistant/setup-tools";
import { getEvent } from "@conversia/notifications";
import type { PrismaService } from "../src/prisma.service";

/**
 * E3.f — «NO PUEDO» DEJA DE SER UNA RESPUESTA.
 *
 * El defecto no era técnico: Convi contestaba «no puedo, pídeselo al dueño» y ahí terminaba todo.
 * El operador no tenía forma de pedirlo y el dueño no se enteraba de que alguien lo necesitaba,
 * así que la tarea quedaba muerta **sin que nadie lo supiera**. Para quien pidió, se ve igual que
 * si el producto no sirviera.
 *
 * Lo que esta prueba cuida, en orden de lo que cuesta:
 *
 *  1. Que el aviso salga por la MISMA cola del panel, para que respete las preferencias del
 *     destinatario en vez de ser un correo suelto que alguien filtró.
 *  2. Que vaya DIRIGIDO a quien puede autorizar, y no a quien lo pidió — recibir tu propia
 *     solicitud es ruido, y al dueño le enseña a ignorar estos avisos.
 *  3. Que si no hay nadie a quien pedirle, Convi lo DIGA en vez de prometer un aviso que no sale.
 */

type Fila = Record<string, any>;

function baseFalsa(opts: { roles?: Fila[]; miembros?: Fila[]; usuario?: Fila | null } = {}) {
  const auditLogs: Fila[] = [];
  const roles = opts.roles ?? [
    { id: "r-owner", code: "owner" },
    { id: "r-admin", code: "admin" },
    { id: "r-oper", code: "operator" },
  ];
  const miembros =
    opts.miembros ?? [
      { userId: "u-dueno", roleId: "r-owner", active: true },
      { userId: "u-admin", roleId: "r-admin", active: true },
      { userId: "u-admin-inactivo", roleId: "r-admin", active: false },
      { userId: "u-oper", roleId: "r-oper", active: true },
    ];
  const tx = {
    role: { findMany: async ({ where }: any) => roles.filter((r) => (where?.code?.in ?? []).includes(r.code)) },
    organizationUser: {
      findMany: async ({ where }: any) =>
        miembros.filter((m) => m.active === (where?.active ?? true) && (where?.roleId?.in ?? []).includes(m.roleId)),
    },
  };
  const prisma = {
    withTenant: async (_org: string, fn: (t: unknown) => unknown) => fn(tx),
    admin: {
      auditLog: { create: async ({ data }: any) => void auditLogs.push(data) },
      user: {
        findUnique: async () => (opts.usuario === undefined ? { name: "Carla Pérez", email: "carla@negocio.cl" } : opts.usuario),
      },
    },
  } as unknown as PrismaService;
  return { prisma, auditLogs };
}

/** Mock TIPADO del puerto: sin el tipo, `mock.calls` es una tupla vacía y no se puede leer. */
type Aviso = { eventKey: string; userIds: string[]; data: Record<string, unknown> };
const mockAvisar = () => vi.fn(async (_job: Aviso) => undefined);

const ctxDe = (avisar?: SetupToolCtx["avisar"], userId = "u-oper"): SetupToolCtx => ({
  organizationId: "org1",
  userId,
  avisar,
});

describe("la herramienta está declarada para que el modelo la use en vez de rendirse", () => {
  const specs = setupToolSpecs();

  it("existe y es de LECTURA: no la bloquea el filtro de dueño/admin", () => {
    // Si fuera de escritura, el único que podría pedir una autorización sería quien ya la tiene.
    expect(specs.read.some((s) => s.name === "pedirAutorizacion")).toBe(true);
    expect(specs.write.some((s) => s.name === "pedirAutorizacion")).toBe(false);
  });

  it("su descripción le dice al modelo que la use EN VEZ de contestar «no puedo»", () => {
    const spec = specs.read.find((s) => s.name === "pedirAutorizacion")!;
    expect(spec.description).toMatch(/en vez de contestar «no puedo»/i);
  });

  it("y el aviso existe en el catálogo, con panel y correo por defecto", () => {
    // Sin entrada en el catálogo el job se encola y el worker lo descarta: nadie se enteraría,
    // que es exactamente el defecto que esto viene a cerrar.
    const ev = getEvent("convi.authorization_request");
    expect(ev, "falta la entrada en el catálogo de notificaciones").toBeTruthy();
    expect(ev!.defaultChannels).toContain("in_app");
    expect(ev!.defaultChannels).toContain("email");
    expect(ev!.audience).toContain("owner");
  });
});

describe("a quién le llega", () => {
  it("a los dueños y administradores ACTIVOS", async () => {
    const avisar = mockAvisar();
    const { prisma } = baseFalsa();
    const r = await runSetupTool(prisma, ctxDe(avisar), "pedirAutorizacion", {
      accion: "contratar el plan trimestral",
      motivo: "se nos acabaron los créditos",
    });
    expect(r!.didWrite).toBe(true);
    expect(avisar).toHaveBeenCalledTimes(1);
    const job = avisar.mock.calls[0]![0] as any;
    expect(job.eventKey).toBe("convi.authorization_request");
    expect([...job.userIds].sort()).toEqual(["u-admin", "u-dueno"]);
  });

  it("NO a quien la pidió", async () => {
    // Recibir tu propia solicitud es ruido, y al dueño le enseña a ignorar estos avisos.
    const avisar = mockAvisar();
    const { prisma } = baseFalsa();
    await runSetupTool(prisma, ctxDe(avisar, "u-admin"), "pedirAutorizacion", { accion: "conectar el WhatsApp" });
    const job = avisar.mock.calls[0]![0] as any;
    expect(job.userIds).toEqual(["u-dueno"]);
  });

  it("y si no queda nadie, lo DICE en vez de prometer un aviso que no sale", async () => {
    const avisar = mockAvisar();
    const { prisma } = baseFalsa({ miembros: [{ userId: "u-dueno", roleId: "r-owner", active: true }] });
    const r = await runSetupTool(prisma, ctxDe(avisar, "u-dueno"), "pedirAutorizacion", { accion: "lo que sea" });
    expect(r!.isError).toBe(true);
    expect(r!.content).toMatch(/no hay otro dueno ni administrador activo/i);
    expect(avisar).not.toHaveBeenCalled();
  });

  it("sin la cola conectada tampoco promete nada", async () => {
    const { prisma } = baseFalsa();
    const r = await runSetupTool(prisma, ctxDe(undefined), "pedirAutorizacion", { accion: "pagar el plan" });
    expect(r!.isError).toBe(true);
  });
});

describe("qué dice el aviso", () => {
  it("el nombre de quien pide, qué necesita y por qué", async () => {
    // El dueño tiene que poder decidir sin abrir nada: quién, qué y por qué, en el propio aviso.
    const avisar = mockAvisar();
    const { prisma } = baseFalsa();
    await runSetupTool(prisma, ctxDe(avisar), "pedirAutorizacion", {
      accion: "contratar el plan trimestral",
      motivo: "se nos acabaron los créditos y el bot dejó de responder",
    });
    const job = avisar.mock.calls[0]![0] as any;
    expect(job.data).toMatchObject({
      quien: "Carla Pérez",
      accion: "contratar el plan trimestral",
      motivo: "se nos acabaron los créditos y el bot dejó de responder",
    });
  });

  it("sin nombre cargado usa el correo", async () => {
    const avisar = mockAvisar();
    const { prisma } = baseFalsa({ usuario: { name: "  ", email: "carla@negocio.cl" } });
    const r = await runSetupTool(prisma, ctxDe(avisar), "pedirAutorizacion", { accion: "pagar el plan" });
    expect(r!.isError ?? false).toBe(false);
    expect((avisar.mock.calls[0]![0] as any).data.quien).toBe("carla@negocio.cl");
  });

  it("y sin usuario cargado, una frase que igual se entiende", async () => {
    // Puede pasar: el hilo existe y el usuario se borró. Mejor «alguien de tu equipo» que un
    // aviso que empieza con «undefined te pide autorización».
    const avisar = mockAvisar();
    const { prisma } = baseFalsa({ usuario: null });
    const r = await runSetupTool(prisma, ctxDe(avisar), "pedirAutorizacion", { accion: "pagar el plan" });
    expect(r!.isError ?? false).toBe(false);
    expect((avisar.mock.calls[0]![0] as any).data.quien).toBe("Alguien de tu equipo");
  });

  it("sin motivo no manda «undefined» al cuerpo del correo", async () => {
    // El motivo es opcional; interpolado como `undefined` le llegaría al dueño en el correo.
    const avisar = mockAvisar();
    const { prisma } = baseFalsa();
    await runSetupTool(prisma, ctxDe(avisar), "pedirAutorizacion", { accion: "conectar el WhatsApp" });
    expect((avisar.mock.calls[0]![0] as any).data.motivo).toBe("");
  });
});

describe("queda asiento y el input se valida", () => {
  it("se audita quién pidió qué y a cuántos se avisó", async () => {
    const avisar = mockAvisar();
    const { prisma, auditLogs } = baseFalsa();
    await runSetupTool(prisma, ctxDe(avisar), "pedirAutorizacion", { accion: "pagar el plan", motivo: "sin créditos" });
    expect(auditLogs).toHaveLength(1);
    expect(auditLogs[0]).toMatchObject({
      organizationId: "org1",
      actorId: "u-oper",
      action: "assistant.authorization_requested",
    });
    expect(auditLogs[0]!.after).toMatchObject({ accion: "pagar el plan", avisados: 2 });
  });

  it("una acción vacía o gigante no pasa", async () => {
    const avisar = mockAvisar();
    const { prisma } = baseFalsa();
    for (const entrada of [{}, { accion: "" }, { accion: "ab" }, { accion: "a".repeat(201) }]) {
      const r = await runSetupTool(prisma, ctxDe(avisar), "pedirAutorizacion", entrada);
      expect(r!.isError, JSON.stringify(entrada)).toBe(true);
    }
    expect(avisar).not.toHaveBeenCalled();
  });
});

describe("el prompt obliga a usarla", () => {
  it("prohíbe «no puedo» a secas y nombra la herramienta", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const src = readFileSync(join(__dirname, "..", "src", "assistant", "assistant.service.ts"), "utf8");
    expect(src).toContain("llama pedirAutorizacion");
    expect(src).toMatch(/respuestas prohibidas/);
  });
});
