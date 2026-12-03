import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AssistantService } from "../src/assistant/assistant.service";
import { mensajeDeEscalamiento, SLA_POR_DEFECTO } from "../src/assistant/escalamiento";
import {
  avisarTicketAlEquipo,
  conCodigoUnico,
  equipoAvisado,
  esChoqueDeCodigo,
  generarCodigoDeTicket,
  ordenarPorActividad,
  reservarCodigoDeTicket,
  TIPO_EXCEPCION_SOPORTE,
  type DependenciasDelAviso,
} from "../src/organizations/soporte-tickets";
import { ordenarExcepciones } from "../src/platform/orden-excepciones";

/**
 * A1 + A3 + B1 — CUANDO CONVI ESCALA, ALGUIEN SE ENTERA, Y EL CÓDIGO EXISTE.
 *
 * Lo que pasaba en producción (auditoría 3-dic-2026):
 *
 *  - A1: el único aviso al equipo era un correo a `SUPPORT_NOTIFY_EMAIL`. Esa variable está VACÍA
 *    en producción, así que `avisarAlEquipo` volvía sin hacer nada y sin decir nada. Al dueño, en
 *    cambio, se le prometía un código y «menos de 4 horas». Nadie se enteraba de ningún escalamiento.
 *  - A3: si el dueño ya tenía un ticket abierto, se le leía un `CV-` NUEVO que no se guardaba en
 *    ninguna parte: un código fantasma que el equipo no podía encontrar.
 *  - B1: el código eran 4 dígitos con índice único; un choque reventaba el `create` con P2002.
 */

type Fila = Record<string, any>;

function coincide(where: Fila | undefined, t: Fila): boolean {
  if (!where) return true;
  return Object.entries(where).every(([k, v]) => {
    if (v && typeof v === "object" && "in" in (v as Fila)) return ((v as Fila).in as unknown[]).includes(t[k]);
    return t[k] === v;
  });
}

function baseFalsa(opts: { tickets?: Fila[]; sinCola?: boolean } = {}) {
  const tickets: Fila[] = opts.tickets ?? [];
  const excepciones: Fila[] = [];
  let reloj = Date.parse("2026-12-03T12:00:00Z");
  const tx = {
    supportTicket: {
      findFirst: async ({ where }: Fila) =>
        tickets.filter((t) => coincide(where, t)).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0] ?? null,
      findMany: async ({ where, take }: Fila) => tickets.filter((t) => coincide(where, t)).slice(0, take ?? 50),
      update: async ({ where, data }: Fila) => {
        const t = tickets.find((x) => x.id === where.id)!;
        Object.assign(t, data);
        return t;
      },
      create: async ({ data }: Fila) => {
        if (data.code && tickets.some((t) => t.code === data.code)) {
          throw Object.assign(new Error("Unique constraint failed on the fields: (`code`)"), { code: "P2002", meta: { target: ["code"] } });
        }
        reloj += 60_000;
        const t = { id: `t${tickets.length + 1}`, status: "open", createdAt: new Date(reloj), ...data };
        tickets.push(t);
        return t;
      },
    },
  };
  const admin = {
    organization: { findUnique: async () => ({ name: "Peluquería Ana", brand: "conversia" }) },
    user: { findUnique: async () => ({ name: "Ana Pérez", email: "ana@negocio.cl" }) },
    supportTicket: { findUnique: async ({ where }: Fila) => (tickets.some((t) => t.code === where.code) ? { id: "ocupado" } : null) },
    platformException: {
      findFirst: async ({ where }: Fila) => excepciones.find((e) => coincide({ ...where, status: undefined }, { ...e, status: undefined }) && ["open", "assigned"].includes(e.status)) ?? null,
      create: async ({ data }: Fila) => {
        if (opts.sinCola) throw new Error("db down");
        excepciones.push({ ...data, status: "open" });
        return data;
      },
    },
    platformSetting: { findUnique: async () => null },
  };
  const prisma = { admin, withTenant: async (_org: string, fn: (t: unknown) => unknown) => fn(tx) };
  return { prisma, tickets, excepciones };
}

const ctx = { organizationId: "org1", userId: "u-ana", role: "owner" };

async function escalar(svc: AssistantService, motivo: string, detalle = "Quiere hablar con alguien") {
  return (svc as unknown as { executeTool: (...a: unknown[]) => Promise<{ content: string; actions?: Fila[] }> }).executeTool(
    ctx,
    "escalarAHumano",
    { motivo, detalle },
    "/inicio",
    ["estadoDeCuenta → al día"],
  );
}

let errSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => errSpy.mockRestore());

describe("A1 — el escalamiento llega a un canal humano que EXISTE", () => {
  it("con SUPPORT_NOTIFY_EMAIL vacío, igual queda en la cola de excepciones de la consola", async () => {
    const { prisma, excepciones, tickets } = baseFalsa();
    const svc = new AssistantService(prisma as never, {} as never);
    await escalar(svc, "pidio_una_persona");

    expect(excepciones, "nadie se enteró del escalamiento: no hay nada en la cola de la consola").toHaveLength(1);
    expect(excepciones[0].type).toBe(TIPO_EXCEPCION_SOPORTE);
    // Una persona esperando: arriba de la cola, no al fondo.
    expect(excepciones[0].severity).toBe("critical");
    // Enlazada al ticket, para abrirlo desde la consola.
    expect(excepciones[0].dedupeKey).toBe(tickets[0].id);
    expect(excepciones[0].title).toContain(tickets[0].code);
  });

  it("y lo DICE en el log: un aviso que no sale por correo ya no es silencioso", async () => {
    const { prisma } = baseFalsa();
    await escalar(new AssistantService(prisma as never, {} as never), "pidio_una_persona");
    const log = errSpy.mock.calls.flat().map(String).join("\n");
    expect(log).toMatch(/SUPPORT_NOTIFY_EMAIL está vacío/);
  });

  it("si el correo existe pero el proveedor lo rechaza, también se grita", async () => {
    const deps: DependenciasDelAviso = {
      levantar: async () => true,
      enviarCorreo: async () => false,
      llamarWebhook: async () => true,
      destinatario: "soporte@equipo.cl",
      webhook: "",
    };
    const r = await avisarTicketAlEquipo({}, { organizationId: "o", ticketId: "t", code: "CV-123456", titulo: "x", detalle: "y", severidad: "critical", origen: "convi" }, deps);
    expect(r).toEqual({ cola: true, correo: false, webhook: false });
    expect(errSpy.mock.calls.flat().map(String).join("\n")).toMatch(/NO salió/);
  });

  it("si NO salió por ningún lado, no se le promete un plazo al dueño", async () => {
    const { prisma } = baseFalsa({ sinCola: true });
    const out = await escalar(new AssistantService(prisma as never, {} as never), "pidio_una_persona");
    expect(out.content).not.toContain(SLA_POR_DEFECTO);
    expect(out.content).toMatch(/no pude confirmar que el aviso le llegó/i);
    expect(errSpy.mock.calls.flat().map(String).join("\n")).toMatch(/NADIE fue avisado/);
  });

  it("basta UN canal para contar como avisado", () => {
    expect(equipoAvisado({ cola: false, correo: false, webhook: false })).toBe(false);
    expect(equipoAvisado({ cola: true, correo: false, webhook: false })).toBe(true);
    expect(equipoAvisado({ cola: false, correo: false, webhook: true })).toBe(true);
  });

  it("el plazo por defecto ya no promete un número de horas que nadie se comprometió a cumplir", () => {
    expect(SLA_POR_DEFECTO).not.toMatch(/\d+\s*horas/);
  });

  it("el mensaje dice por dónde llega la respuesta: esta misma conversación y la campana", () => {
    const t = mensajeDeEscalamiento({ motivo: "pidio_una_persona", codigo: "CV-123456", consultado: [], sla: null });
    expect(t).toMatch(/acá mismo, en esta conversación/);
    expect(t).toMatch(/campana/);
    // Y nunca un correo: conversia.cl no recibe correo.
    expect(t).not.toMatch(/correo|mail/i);
  });
});

describe("A1 — en la consola lo crítico va ARRIBA", () => {
  it("ordena critical > warning > info, y dentro de cada una lo más nuevo primero", () => {
    // Antes: `orderBy: { severity: "desc" }` sobre TEXTO → warning, info, critical.
    const filas = [
      { id: "w", severity: "warning", createdAt: new Date("2026-12-03T10:00:00Z") },
      { id: "c-viejo", severity: "critical", createdAt: new Date("2026-12-01T10:00:00Z") },
      { id: "i", severity: "info", createdAt: new Date("2026-12-03T11:00:00Z") },
      { id: "c-nuevo", severity: "critical", createdAt: new Date("2026-12-03T09:00:00Z") },
    ];
    expect(ordenarExcepciones(filas).map((f) => f.id)).toEqual(["c-nuevo", "c-viejo", "w", "i"]);
  });
});

describe("A3 — el código que lee el dueño EXISTE en la base", () => {
  it("el primer escalamiento crea el ticket con su código, el correo del dueño y el motivo", async () => {
    const { prisma, tickets } = baseFalsa();
    const out = await escalar(new AssistantService(prisma as never, {} as never), "pidio_una_persona");
    expect(tickets).toHaveLength(1);
    const code = tickets[0].code as string;
    expect(code).toMatch(/^CV-\d{6}$/);
    expect(out.content).toContain(code);
    expect(tickets[0].email, "sin correo en el ticket no hay a dónde avisarle la respuesta").toBe("ana@negocio.cl");
    expect(tickets[0].subject).toMatch(/Pidió hablar con una persona/);
  });

  it("volver a escalar por LO MISMO suma al caso abierto y repite SU código, no uno fantasma", async () => {
    const { prisma, tickets } = baseFalsa();
    const svc = new AssistantService(prisma as never, {} as never);
    await escalar(svc, "pidio_una_persona", "primera vez");
    const segunda = await escalar(svc, "pidio_una_persona", "segunda vez");
    expect(tickets).toHaveLength(1);
    const enLaBase = tickets.map((t) => t.code);
    const leido = /CV-\d+/.exec(segunda.content)?.[0];
    expect(enLaBase, `se le leyó ${leido}, que no está en ninguna fila`).toContain(leido);
    expect(segunda.content).toMatch(/Lo sumé a tu caso abierto/);
    expect(tickets[0].thread).toHaveLength(2);
  });

  it("un motivo DISTINTO abre su propio caso, con su propio código", async () => {
    const { prisma, tickets } = baseFalsa();
    const svc = new AssistantService(prisma as never, {} as never);
    await escalar(svc, "pidio_una_persona");
    const otro = await escalar(svc, "disputa_de_cobro", "Le cobraron dos veces");
    expect(tickets).toHaveLength(2);
    expect(tickets[0].code).not.toBe(tickets[1].code);
    expect(otro.content).toContain(tickets[1].code);
  });

  it("un caso abierto VIEJO sin código recibe uno, y es ese el que se le lee", async () => {
    const { prisma, tickets } = baseFalsa({
      tickets: [{ id: "viejo", organizationId: "org1", userId: "u-ana", status: "open", code: null, email: null, subject: "Convi · Pidió hablar con una persona", message: "x", thread: [], createdAt: new Date("2026-11-01T00:00:00Z") }],
    });
    const out = await escalar(new AssistantService(prisma as never, {} as never), "pidio_una_persona");
    expect(tickets).toHaveLength(1);
    expect(tickets[0].code).toMatch(/^CV-\d{6}$/);
    expect(out.content).toContain(tickets[0].code);
  });

  it("no continúa el ticket de OTRO usuario de la misma organización", async () => {
    const { prisma, tickets } = baseFalsa({
      tickets: [{ id: "ajeno", organizationId: "org1", userId: "u-otro", status: "open", code: "CV-111111", subject: "Convi · Pidió hablar con una persona", message: "x", thread: [], createdAt: new Date("2026-11-01T00:00:00Z") }],
    });
    const out = await escalar(new AssistantService(prisma as never, {} as never), "pidio_una_persona");
    expect(tickets).toHaveLength(2);
    expect(out.content).not.toContain("CV-111111");
  });

  it("M2 — el código viaja también como TARJETA, sin depender de que el modelo lo repita", async () => {
    const { prisma, tickets } = baseFalsa();
    const out = await escalar(new AssistantService(prisma as never, {} as never), "pidio_una_persona");
    expect(out.actions).toEqual([{ type: "ticket", codigo: tickets[0].code, estado: "abierto", titulo: "Pidió hablar con una persona" }]);
  });
});

describe("B1 — un código que no choca", () => {
  it("6 dígitos, en todo el rango", () => {
    expect(generarCodigoDeTicket(() => 0)).toBe("CV-100000");
    expect(generarCodigoDeTicket(() => 0.9999999)).toBe("CV-999999");
    expect(generarCodigoDeTicket()).toMatch(/^CV-\d{6}$/);
  });

  it("se salta los códigos ya tomados (de CUALQUIER organización)", async () => {
    const tomados = new Set(["CV-100000"]);
    const admin = { supportTicket: { findUnique: async ({ where }: Fila) => (tomados.has(where.code) ? { id: "x" } : null) } };
    const azar = vi.fn().mockReturnValueOnce(0).mockReturnValueOnce(0.5);
    expect(await reservarCodigoDeTicket(admin as never, azar)).toBe("CV-550000");
  });

  it("si igual choca (carrera), reintenta la creación ENTERA en vez de reventar con P2002", async () => {
    const admin = { supportTicket: { findUnique: async () => null } };
    let intentos = 0;
    const r = await conCodigoUnico(admin as never, async (code) => {
      intentos++;
      if (intentos === 1) throw Object.assign(new Error("unique"), { code: "P2002", meta: { target: ["code"] } });
      return code;
    });
    expect(intentos).toBe(2);
    expect(r).toMatch(/^CV-\d{6}$/);
  });

  it("un error que NO es el choque del código no se traga", async () => {
    const admin = { supportTicket: { findUnique: async () => null } };
    await expect(conCodigoUnico(admin as never, async () => { throw new Error("db down"); })).rejects.toThrow("db down");
    expect(esChoqueDeCodigo({ code: "P2002", meta: { target: ["email"] } })).toBe(false);
    expect(esChoqueDeCodigo({ code: "P2002", meta: { target: "support_tickets_code_key" } })).toBe(true);
  });
});

describe("A3 — la bandeja del equipo, por ÚLTIMA ACTIVIDAD", () => {
  it("un caso viejo con un mensaje nuevo sube por encima de uno recién creado", () => {
    const viejo = { id: "viejo", createdAt: new Date("2026-11-20T10:00:00Z"), thread: [{ author: "agent", body: "re-escaló", at: "2026-12-03T11:00:00Z" }] };
    const nuevo = { id: "nuevo", createdAt: new Date("2026-12-03T09:00:00Z"), thread: [] };
    expect(ordenarPorActividad([nuevo, viejo]).map((t) => t.id)).toEqual(["viejo", "nuevo"]);
  });
});
