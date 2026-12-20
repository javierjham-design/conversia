import { describe, expect, it } from "vitest";
import { AssistantService } from "../src/assistant/assistant.service";
import { sanitizeActions } from "../src/assistant/actions";
import { respuestaDeHerramienta } from "../src/assistant/propuestas";

/**
 * L1 — CONVI TOMA LA INICIATIVA: lo que pasa cuando el dueño pulsa «Aplicar», «Después» o «No me
 * interesa». Prueba de COMPORTAMIENTO con una base falsa: la propuesta se aplica UNA vez (también con dos
 * clics a la vez), lo que se ejecuta es lo guardado y no lo que mande nadie, si falla vuelve a quedar
 * abierta, y el ajuste queda en BORRADOR con el paso siguiente (publicar) listo con un botón.
 */

type Nudge = { id: string; organizationId: string; userId: string; kind: string; dedupeKey: string; status: string; payload: any; actedAt: Date | null; actedById: string | null };

function baseFalsa(opts: { fallaAlCrearVersion?: boolean } = {}) {
  const nudges = new Map<string, Nudge>();
  const versiones: Array<{ agentId: string; version: number; status: string; systemPrompt: string; config: unknown; tools: unknown; organizationId: string }> = [
    { agentId: "ag1", version: 3, status: "PUBLISHED", systemPrompt: "Eres el asistente de la Clínica Sol.", config: { temperatura: 0.3 }, tools: ["agenda"], organizationId: "org1" },
  ];
  const auditoria: Array<{ action: string; after: any }> = [];
  let n = 0;
  const espera = () => new Promise((r) => setTimeout(r, 1));
  const tx = {
    conviNudge: {
      findUnique: async ({ where }: any) => {
        await espera();
        const x = nudges.get(where.id);
        return x ? { ...x } : null;
      },
      findMany: async () => [],
      updateMany: async ({ where, data }: any) => {
        await espera();
        const x = nudges.get(where.id);
        const estados = typeof where.status === "string" ? [where.status] : where.status?.in;
        if (!x || (estados && !estados.includes(x.status))) return { count: 0 };
        Object.assign(x, data);
        return { count: 1 };
      },
      create: async ({ data }: any) => {
        const id = `seg${++n}aaaaaa`;
        nudges.set(id, { id, actedAt: null, actedById: null, ...data });
        return { id };
      },
    },
    agent: {
      findFirst: async ({ where }: any) => (where.id && where.id !== "ag1" ? null : { id: "ag1" }),
      update: async () => ({}),
    },
    agentVersion: {
      findFirst: async ({ where }: any) => {
        const vs = versiones.filter((v) => v.agentId === where.agentId).sort((a, b) => b.version - a.version);
        return vs[0] ?? null;
      },
      create: async ({ data }: any) => {
        await espera();
        if (opts.fallaAlCrearVersion) throw new Error("Transaction already closed");
        versiones.push(data);
        return data;
      },
      updateMany: async () => ({ count: 0 }),
    },
    auditLog: { create: async ({ data }: any) => auditoria.push({ action: data.action, after: data.after }) },
  };
  const prisma = { withTenant: async (_org: string, fn: (t: typeof tx) => unknown) => fn(tx), admin: {} };
  const agregar = (p: Partial<Nudge> & { payload: any }) => {
    const id = p.id ?? `nud${++n}aaaaaa`;
    nudges.set(id, { id, organizationId: "org1", userId: "u1", kind: "respuesta_deficiente", dedupeKey: `respuesta_deficiente:m${n}`, status: "open", actedAt: null, actedById: null, ...p });
    return id;
  };
  return { prisma, nudges, versiones, auditoria, agregar };
}

const dueno = { organizationId: "org1", userId: "u1", role: "owner" };
const ajuste = { titulo: "Una respuesta salió mal", texto: "¿Agrego «Da solo los precios de la lista»?", etiqueta: "Corregirlo", accion: { accion: "agregar_a_instrucciones", texto: "Da solo los precios de la lista de servicios." }, asistenteId: "ag1" };

describe("«Aplicar» una propuesta de Convi", () => {
  it("el ajuste queda en BORRADOR (la publicada sigue atendiendo), con su config, auditado con lo que leyó el dueño, y el paso siguiente listo", async () => {
    const b = baseFalsa();
    const id = b.agregar({ payload: ajuste });
    const svc = new AssistantService(b.prisma as never, {} as never);
    const r = await svc.aplicarPropuesta(dueno, id);
    expect(r.ok).toBe(true);
    const nueva = b.versiones.find((v) => v.version === 4)!;
    expect(nueva).toMatchObject({ status: "DRAFT", config: { temperatura: 0.3 }, tools: ["agenda"] });
    expect(nueva.systemPrompt).toContain("Eres el asistente de la Clínica Sol.");
    expect(nueva.systemPrompt).toContain("Da solo los precios de la lista de servicios.");
    expect(b.versiones.find((v) => v.version === 3)?.status).toBe("PUBLISHED");
    expect(b.nudges.get(id)).toMatchObject({ status: "applied", actedById: "u1" });
    expect(b.auditoria.find((a) => a.action === "convi.propuesta.aplicada.respuesta_deficiente")?.after).toMatchObject({ consentText: ajuste.texto });
    // Publicar es OTRA propuesta, con su propio «sí».
    const seguimiento = r.actions.find((a) => a.type === "propuesta") as { id: string } | undefined;
    expect(seguimiento).toBeTruthy();
    expect(b.nudges.get(seguimiento!.id)).toMatchObject({ status: "open", payload: { accion: { accion: "publicar" } } });
  });

  it("dos veces (o dos clics a la vez) = UNA versión nueva", async () => {
    const b = baseFalsa();
    const id = b.agregar({ payload: ajuste });
    const svc = new AssistantService(b.prisma as never, {} as never);
    const [a, c] = await Promise.all([svc.aplicarPropuesta(dueno, id), svc.aplicarPropuesta(dueno, id)]);
    expect([a.ok, c.ok].filter(Boolean)).toHaveLength(1);
    expect(b.versiones.filter((v) => v.status === "DRAFT")).toHaveLength(1);
    expect((await svc.aplicarPropuesta(dueno, id)).reply).toMatch(/ya está aplicada/);
  });

  it("si falla, la propuesta vuelve a quedar abierta (se puede reintentar)", async () => {
    const b = baseFalsa({ fallaAlCrearVersion: true });
    const id = b.agregar({ payload: ajuste });
    const r = await new AssistantService(b.prisma as never, {} as never).aplicarPropuesta(dueno, id);
    expect(r.ok).toBe(false);
    expect(b.nudges.get(id)?.status).toBe("open");
    expect(b.auditoria.some((a) => a.action.startsWith("convi.propuesta.aplicada"))).toBe(false);
  });

  it("solo el dueño o un administrador", async () => {
    const b = baseFalsa();
    const id = b.agregar({ payload: ajuste });
    const r = await new AssistantService(b.prisma as never, {} as never).aplicarPropuesta({ ...dueno, role: "viewer" }, id);
    expect(r.ok).toBe(false);
    expect(b.nudges.get(id)?.status).toBe("open");
    expect(b.versiones).toHaveLength(1);
  });

  it("una acción fuera de la lista blanca no corre aunque esté en la base (payload adulterado)", async () => {
    const b = baseFalsa();
    const id = b.agregar({ payload: { ...ajuste, accion: { accion: "herramienta", tool: "enviarMensaje", input: { conversacionId: "c1", texto: "hola" } } } });
    const r = await new AssistantService(b.prisma as never, {} as never).aplicarPropuesta(dueno, id);
    expect(r.ok).toBe(false);
    expect(b.nudges.get(id)?.status).toBe("open");
  });

  it("una propuesta informativa no tiene nada que aplicar; una vencida o descartada, tampoco", async () => {
    const b = baseFalsa();
    const svc = new AssistantService(b.prisma as never, {} as never);
    expect((await svc.aplicarPropuesta(dueno, b.agregar({ payload: { ...ajuste, accion: null } }))).ok).toBe(false);
    expect((await svc.aplicarPropuesta(dueno, b.agregar({ status: "expired", payload: ajuste }))).reply).toMatch(/ya no está disponible/);
    expect(b.versiones).toHaveLength(1);
  });

  it("«Botón»: conectar WhatsApp exige el clic del dueño, así que Aplicar le pone el botón", async () => {
    const b = baseFalsa();
    const id = b.agregar({ kind: "montaje_incompleto", payload: { titulo: "Falta conectar", texto: "…", etiqueta: "Hazlo por mí", accion: { accion: "boton", label: "Conectar WhatsApp", kind: "whatsapp", payload: "coexistencia" } } });
    const r = await new AssistantService(b.prisma as never, {} as never).aplicarPropuesta(dueno, id);
    expect(r.actions).toEqual([{ type: "button", label: "Conectar WhatsApp", kind: "whatsapp", payload: "coexistencia" }]);
  });
});

describe("«Después» y «No me interesa»", () => {
  it("después la deja pospuesta; no me interesa la descarta (también una pospuesta); dos veces no", async () => {
    const b = baseFalsa();
    const svc = new AssistantService(b.prisma as never, {} as never);
    const id = b.agregar({ payload: ajuste });
    expect((await svc.posponerPropuesta(dueno, id)).ok).toBe(true);
    expect(b.nudges.get(id)?.status).toBe("later");
    expect((await svc.posponerPropuesta(dueno, id)).ok).toBe(false);
    expect((await svc.descartarPropuesta(dueno, id)).ok).toBe(true);
    expect(b.nudges.get(id)?.status).toBe("dismissed");
    expect((await svc.descartarPropuesta({ ...dueno, role: "viewer" }, b.agregar({ payload: ajuste }))).ok).toBe(false);
  });
});

describe("lo que se le dice al dueño con el resultado de cada herramienta", () => {
  it("publicar con precios sin confirmar: se los pide (los precios son del dueño) y la propuesta sigue abierta", () => {
    const r = respuestaDeHerramienta("publicarAsistente", { isError: true, content: 'Antes de publicar, muéstrale al dueño sus servicios y confirma los precios: Limpieza: $0 (gratis) · 30 min. Los que están en $0 el asistente los ofrecerá GRATIS y los que no tienen precio, "a confirmar".' });
    expect(r.estado).toBe("reintentar");
    expect(r.reply).toContain("Limpieza: $0 (gratis)");
    expect(r.reply).not.toMatch(/muéstrale|configurarPrecioServicio|preciosConfirmados/);
  });
  it("la prueba real: respondió → hecha; todavía no → sigue abierta, sin JSON a la vista", () => {
    expect(respuestaDeHerramienta("esperarPruebaReal", { content: JSON.stringify({ yaRespondio: true }) }).estado).toBe("hecho");
    const no = respuestaDeHerramienta("esperarPruebaReal", { content: JSON.stringify({ yaRespondio: false, numero: "+56 9 1111 2222" }) });
    expect(no).toMatchObject({ estado: "reintentar" });
    expect(no.reply).toContain("+56 9 1111 2222");
    expect(no.reply).not.toContain("{");
  });
  it("el enlace de pago: con varios planes pregunta cuál (no elige por el dueño)", () => {
    const r = respuestaDeHerramienta("generarEnlaceDePago", { content: JSON.stringify({ faltaElegirPlan: true, planes: [{ nombre: "Mensual", precioClp: 24990, dias: 30 }, { nombre: "Trimestral", precioClp: 64990, dias: 90 }] }) });
    expect(r.estado).toBe("reintentar");
    expect(r.reply).toContain("Mensual ($24.990, 30 días)");
  });
  it("un error se dice tal cual y la propuesta vuelve a abierta", () => {
    expect(respuestaDeHerramienta("retomarBotEnConversacion", { isError: true, content: "No pude reanudarlo: x" })).toEqual({ estado: "fallo", reply: "No pude reanudarlo: x" });
  });
});

describe("la acción en el chat", () => {
  it("la propuesta pasa el filtro de acciones, fuera del tope de 4, y una con id inválido no", () => {
    const muchas = [1, 2, 3, 4].map((i) => ({ type: "navigate", to: "/cobros", _i: i })).concat([{ type: "button", label: "A", kind: "interno", payload: "/cobros" } as never]);
    const limpias = sanitizeActions([...muchas, { type: "propuesta", id: "nudge123456", etiqueta: "Corregirlo" }, { type: "propuesta", id: "x" }]);
    expect(limpias.filter((a) => a.type === "propuesta")).toEqual([{ type: "propuesta", id: "nudge123456", etiqueta: "Corregirlo" }]);
  });
});
