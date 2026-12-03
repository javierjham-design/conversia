import { describe, expect, it, vi, beforeEach } from "vitest";
import { runSetupTool, setupToolSpecs, type SetupToolCtx } from "../src/assistant/setup-tools";
import { confirmaciones } from "../src/assistant/confirmaciones";
import type { PrismaService } from "../src/prisma.service";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * E3 — FACULTADES COMPLETAS: lo que el panel hace, Convi lo hace.
 *
 * El principio del encargo es «una tool por acción del panel, llamando a la MISMA función de
 * servicio». No es burocracia: invitar a alguien tiene que pasar por el límite de usuarios del
 * plan y por la verificación del correo del dueño; etiquetar, por el evento `tag.added` que
 * dispara los flujos; enviar un mensaje, por la cola de salientes. Una copia de esa lógica acá se
 * saltaría todo eso, y el dueño no tendría manera de saberlo.
 *
 * Lo que esta prueba cuida, y por qué:
 *
 *  1. **Ambigüedad: preguntar, no elegir.** Dar de baja «Corte» cuando existen «Corte de dama» y
 *     «Corte de caballero» deja al negocio sin un servicio que vendía, y nadie se entera hasta
 *     que un cliente lo pide. Lo mismo con un flujo o un cliente.
 *  2. **Lo destructivo pasa por confirmación, y lo que se ejecuta son los argumentos del
 *     SERVIDOR.** Entre el «sí» y la acción no hay ninguna ronda de modelo que pueda cambiarlos.
 *  3. **Nada se inventa.** Ni un rol, ni una etiqueta, ni un horario que no se entendió: se
 *     devuelve lo que SÍ existe. Un rol inventado vuelve del endpoint como «Rol desconocido», que
 *     no le dice al dueño qué escribir; una etiqueta creada al pasar llena el negocio de
 *     etiquetas casi iguales y después ningún filtro sirve.
 */

type Fila = Record<string, any>;

beforeEach(() => confirmaciones._limpiar());

function baseFalsa(datos: { servicios?: Fila[]; profesionales?: Fila[]; versiones?: Fila[]; agente?: Fila | null; mensajeDelBot?: Fila | null; numero?: Fila | null } = {}) {
  const auditLogs: Fila[] = [];
  const escrito: Fila[] = [];
  const tx = {
    service: {
      findMany: async ({ where }: any) => (datos.servicios ?? []).filter((s) => String(s.name).toLowerCase().includes(String(where?.name?.contains ?? "").toLowerCase())),
      update: async ({ where, data }: any) => void escrito.push({ tabla: "service", where, data }),
    },
    professional: {
      findMany: async ({ where }: any) => (datos.profesionales ?? []).filter((s) => String(s.name).toLowerCase().includes(String(where?.name?.contains ?? "").toLowerCase())),
      findUnique: async () => ({ meta: { workingHours: [{ day: "mon", start: "09:00", end: "18:00" }], type: "persona" } }),
      update: async ({ where, data }: any) => void escrito.push({ tabla: "professional", where, data }),
    },
    agent: { findFirst: async () => datos.agente ?? { id: "ag1", name: "Recepción" }, update: async ({ data }: any) => void escrito.push({ tabla: "agent", data }) },
    agentVersion: {
      findMany: async () => datos.versiones ?? [],
      findFirst: async ({ where }: any) =>
        where?.version != null ? (datos.versiones ?? []).find((v) => v.version === where.version) ?? null : (datos.versiones ?? [])[0] ?? null,
      create: async ({ data }: any) => void escrito.push({ tabla: "agentVersion", data }),
    },
    message: { findFirst: async () => datos.mensajeDelBot ?? null },
    whatsappPhoneNumber: { findFirst: async () => datos.numero ?? null },
    conversation: { findUnique: async ({ where }: any) => (where.id === "ckconv0000000000000000001" ? { id: "ckconv0000000000000000001", contact: { firstName: "Ana", lastName: "Soto", phone: "+56911111111" } } : null) },
    auditLog: { create: async ({ data }: any) => void auditLogs.push(data) },
  };
  const prisma = {
    withTenant: async (_o: string, fn: (t: unknown) => unknown) => fn(tx),
    admin: {
      auditLog: { create: async ({ data }: any) => void auditLogs.push(data) },
      user: { findUnique: async () => ({ name: "Javier", email: "j@x.cl" }) },
      // `agenteDelNegocio` lee por el cliente ADMIN, no por la transacción del tenant.
      agent: { findFirst: async () => (datos.agente === undefined ? { id: "ag1", name: "Recepción" } : datos.agente) },
    },
  } as unknown as PrismaService;
  return { prisma, auditLogs, escrito };
}

const ctx = (extra: Partial<SetupToolCtx> = {}): SetupToolCtx => ({ organizationId: "org1", userId: "u1", ...extra });

/** El id de la confirmación que devolvió la herramienta. */
const idDe = (r: any) => {
  if (!r?.actions?.[0]) throw new Error(`la herramienta no pidio confirmacion: ${r?.content ?? "sin respuesta"}`);
  return (r.actions[0] as { id: string }).id;
};

describe("todas las facultades nuevas están declaradas y son ASCII", () => {
  const specs = setupToolSpecs();
  const todas = [...specs.read, ...specs.write];

  it("las de LECTURA no necesitan ser dueño", () => {
    for (const n of ["verConversacion", "verCaja", "verFlujos", "buscarContacto", "verUltimasPruebas", "esperarPruebaReal", "pedirAutorizacion"]) {
      expect(specs.read.some((s) => s.name === n), n).toBe(true);
    }
  });

  it("las que ESCRIBEN sí", () => {
    for (const n of [
      "enviarMensaje",
      "editarAsistente",
      "despublicarAsistente",
      "restaurarVersionDelAsistente",
      "eliminarServicio",
      "editarProfesional",
      "eliminarProfesional",
      "invitarUsuario",
      "activarOPausarFlujo",
      "etiquetarContacto",
      "probarNotificacion",
      "configurarNotificaciones",
    ]) {
      expect(specs.write.some((s) => s.name === n), n).toBe(true);
    }
  });

  it("y los nombres siguen siendo ASCII: una ñ deja a Convi MUDO con OpenAI", () => {
    // Pasó de verdad: un nombre de herramienta con ñ hizo que el proveedor rechazara la petición
    // ENTERA, y Convi quedó siete días sin contestar.
    for (const s of todas) expect(s.name, s.name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
  });

  it("ninguna tool se declara dos veces", () => {
    // Dos specs con el mismo nombre hacen que el modelo elija a la suerte cuál llama.
    const nombres = todas.map((s) => s.name);
    expect(new Set(nombres).size).toBe(nombres.length);
  });
});

describe("toda confirmación que se pide, alguien la sabe ejecutar", () => {
  const RAIZ = join(__dirname, "..", "src", "assistant");
  const leer = (f: string) => readFileSync(join(RAIZ, f), "utf8");
  const tools = leer("setup-tools.ts");
  const servicio = leer("assistant.service.ts");

  it("cada `tool` registrada en una confirmación está en `ejecutarConfirmada`", () => {
    // El hueco que esto cierra: si se pide una confirmación con un nombre que el ejecutor no
    // conoce, el dueño lee el texto, aprieta «Confirmar»… y le vuelve «esa confirmación ya no
    // corresponde a nada». No es un error visible en ninguna parte: es una acción que se
    // promete y no ocurre, y para quien la pidió se ve igual que un producto roto.
    //
    // Lo encontré probando las mutaciones: renombrar la `tool` de una confirmación dejaba todas
    // las pruebas en verde.
    const pedidas = [...tools.matchAll(/tool:\s*"([A-Za-z]+)"/g)].map((m) => m[1]!);
    expect(pedidas.length, "deberían haber varias confirmaciones").toBeGreaterThan(4);
    for (const t of new Set(pedidas)) {
      expect(servicio, `nadie ejecuta la confirmación "${t}"`).toContain(`tool === "${t}"`);
    }
  });

  it("y el ejecutor no maneja confirmaciones que nadie pide", () => {
    // Al revés también importa: una rama muerta en el ejecutor es código que parece cubrir algo
    // y no cubre nada.
    const manejadas = [...servicio.matchAll(/tool === "([A-Za-z]+)"/g)].map((m) => m[1]!);
    const pedidas = new Set([...tools.matchAll(/tool:\s*"([A-Za-z]+)"/g)].map((m) => m[1]!));
    for (const t of new Set(manejadas)) {
      expect(pedidas.has(t), `el ejecutor maneja "${t}", que ninguna herramienta pide`).toBe(true);
    }
  });
});

describe("ante ambigüedad, pregunta en vez de elegir", () => {
  it("dos servicios que coinciden → pregunta cuál", async () => {
    const { prisma } = baseFalsa({ servicios: [{ id: "s1", name: "Corte de dama" }, { id: "s2", name: "Corte de caballero" }] });
    const r = await runSetupTool(prisma, ctx(), "eliminarServicio", { servicio: "corte" });
    expect(r!.isError).toBe(true);
    expect(r!.content).toContain("Corte de dama");
    expect(r!.content).toContain("Corte de caballero");
  });

  it("ninguno que coincida → lo dice, no da de baja nada", async () => {
    const { prisma, escrito } = baseFalsa({ servicios: [{ id: "s1", name: "Corte" }] });
    const r = await runSetupTool(prisma, ctx(), "eliminarServicio", { servicio: "manicure" });
    expect(r!.isError).toBe(true);
    expect(escrito).toHaveLength(0);
  });

  it("dos flujos que coinciden → pregunta cuál", async () => {
    const flujos = { list: vi.fn(async () => [{ id: "w1", name: "Recordatorio 24h" }, { id: "w2", name: "Recordatorio 2h" }]), setActive: vi.fn(async () => ({})) };
    const { prisma } = baseFalsa();
    const r = await runSetupTool(prisma, ctx({ flujos }), "activarOPausarFlujo", { flujo: "recordatorio", activar: false });
    expect(r!.isError).toBe(true);
    expect(flujos.setActive).not.toHaveBeenCalled();
  });

  it("dos clientes que coinciden → pregunta cuál, y no etiqueta a nadie", async () => {
    const contactos = {
      list: vi.fn(async () => ({ items: [{ id: "k1", firstName: "Ana", lastName: "Soto" }, { id: "k2", firstName: "Ana", lastName: "Rojas" }] })),
      bulk: vi.fn(async () => ({})),
      meta: vi.fn(async () => ({ tags: [{ id: "t1", name: "VIP" }] })),
    };
    const { prisma } = baseFalsa();
    const r = await runSetupTool(prisma, ctx({ contactos }), "etiquetarContacto", { contacto: "ana", etiqueta: "VIP" });
    expect(r!.isError).toBe(true);
    expect(contactos.bulk).not.toHaveBeenCalled();
  });
});

describe("lo destructivo pasa por confirmación, con los argumentos del SERVIDOR", () => {
  it("dar de baja un servicio guarda el id resuelto, no el texto del modelo", async () => {
    const { prisma, escrito } = baseFalsa({ servicios: [{ id: "s1", name: "Manicure" }] });
    const r = await runSetupTool(prisma, ctx(), "eliminarServicio", { servicio: "manicure" });
    expect(escrito, "no debe tocar nada antes de confirmar").toHaveLength(0);
    expect(r!.actions?.[0]?.type).toBe("confirm");
    const guardada = await confirmaciones.tomar(idDe(r));
    expect(guardada!.input).toMatchObject({ id: "s1", nombre: "Manicure" });
    // Y el texto dice lo que pasa con las citas, que es la duda de cualquiera antes de apretar.
    expect(guardada!.texto).toMatch(/citas que ya estan agendadas NO se borran/i);
  });

  it("enviar un mensaje confirma el TEXTO EXACTO que se va a enviar", async () => {
    // Un mensaje sale del número del negocio, le llega al teléfono de una persona y no se puede
    // borrar de ahí. Lo que se envía es el texto guardado, no uno que el modelo reescriba después.
    const conversaciones = { enviar: vi.fn(async () => ({})), ficha: vi.fn(async () => null) };
    const { prisma } = baseFalsa();
    const r = await runSetupTool(prisma, ctx({ conversaciones }), "enviarMensaje", { conversacionId: "ckconv0000000000000000001", texto: "Hola Ana, tu hora quedó para el jueves." });
    expect(conversaciones.enviar).not.toHaveBeenCalled();
    const guardada = await confirmaciones.tomar(idDe(r));
    expect(guardada!.input).toMatchObject({ conversacionId: "ckconv0000000000000000001", texto: "Hola Ana, tu hora quedó para el jueves." });
    expect(guardada!.texto).toContain("Hola Ana, tu hora quedó para el jueves.");
    expect(guardada!.texto).toContain("Ana Soto");
  });

  it("una conversación que no existe se rechaza antes de pedir la confirmación", async () => {
    const conversaciones = { enviar: vi.fn(async () => ({})), ficha: vi.fn(async () => null) };
    const { prisma } = baseFalsa();
    const r = await runSetupTool(prisma, ctx({ conversaciones }), "enviarMensaje", { conversacionId: "inventada", texto: "hola" });
    expect(r!.isError).toBe(true);
    expect(r!.actions ?? []).toEqual([]);
  });

  it("reemplazar las instrucciones del asistente confirma que lo anterior se pierde", async () => {
    const { prisma, escrito } = baseFalsa();
    const r = await runSetupTool(prisma, ctx(), "editarAsistente", { instrucciones: "a".repeat(60) });
    expect(escrito).toHaveLength(0);
    expect((await confirmaciones.tomar(idDe(r)))!.texto).toMatch(/se pierde/i);
  });

  it("…pero cambiarle el NOMBRE se aplica de una: no borra nada", async () => {
    const { prisma, escrito, auditLogs } = baseFalsa();
    const r = await runSetupTool(prisma, ctx(), "editarAsistente", { nombre: "Sofía" });
    expect(r!.didWrite).toBe(true);
    expect(escrito.find((e) => e.tabla === "agent")?.data).toMatchObject({ name: "Sofía" });
    expect(auditLogs.some((a) => a.action === "assistant.rename_agent")).toBe(true);
  });

  it("despublicar avisa que el bot DEJA de atender", async () => {
    const { prisma } = baseFalsa();
    const r = await runSetupTool(prisma, ctx(), "despublicarAsistente", {});
    expect((await confirmaciones.tomar(idDe(r)))!.texto).toMatch(/el bot NO contesta/i);
  });
});

describe("nada se inventa", () => {
  it("un rol que no existe NO se manda: se devuelven los que hay", async () => {
    const usuarios = { invite: vi.fn(async () => ({})), roles: vi.fn(async () => [{ code: "owner", name: "Dueño" }, { code: "operator", name: "Operador" }]) };
    const { prisma } = baseFalsa();
    const r = await runSetupTool(prisma, ctx({ usuarios }), "invitarUsuario", { email: "a@b.cl", rol: "jefe_supremo" });
    const p = JSON.parse(r!.content);
    expect(p.faltaElRol).toBe(true);
    expect(p.roles.map((x: any) => x.codigo)).toEqual(["owner", "operator"]);
    expect(usuarios.invite).not.toHaveBeenCalled();
  });

  it("y sin rol tampoco adivina", async () => {
    const usuarios = { invite: vi.fn(async () => ({})), roles: vi.fn(async () => [{ code: "operator", name: "Operador" }]) };
    const { prisma } = baseFalsa();
    const r = await runSetupTool(prisma, ctx({ usuarios }), "invitarUsuario", { email: "a@b.cl" });
    expect(JSON.parse(r!.content).faltaElRol).toBe(true);
  });

  it("con un rol válido, confirma diciendo a qué va a tener acceso", async () => {
    const usuarios = { invite: vi.fn(async () => ({})), roles: vi.fn(async () => [{ code: "operator", name: "Operador" }]) };
    const { prisma } = baseFalsa();
    const r = await runSetupTool(prisma, ctx({ usuarios }), "invitarUsuario", { email: "a@b.cl", rol: "operator" });
    expect(usuarios.invite).not.toHaveBeenCalled();
    const g = await confirmaciones.tomar(idDe(r));
    expect(g!.input).toMatchObject({ email: "a@b.cl", roleCode: "operator" });
    expect(g!.texto).toMatch(/datos de tus clientes/i);
  });

  it("una etiqueta que no existe NO se crea: se dicen las que hay", async () => {
    // Crear una al pasar llena el negocio de etiquetas casi iguales («urgente», «Urgente») y
    // después ningún filtro sirve.
    const contactos = {
      list: vi.fn(async () => ({ items: [{ id: "k1", firstName: "Ana" }] })),
      bulk: vi.fn(async () => ({})),
      meta: vi.fn(async () => ({ tags: [{ id: "t1", name: "VIP" }, { id: "t2", name: "Moroso" }] })),
    };
    const { prisma } = baseFalsa();
    const r = await runSetupTool(prisma, ctx({ contactos }), "etiquetarContacto", { contacto: "ana", etiqueta: "urgentísimo" });
    expect(r!.isError).toBe(true);
    expect(JSON.parse(r!.content).disponibles).toEqual(["VIP", "Moroso"]);
    expect(contactos.bulk).not.toHaveBeenCalled();
  });

  it("y con una que existe, etiqueta por el camino del panel (que dispara los flujos)", async () => {
    const contactos = {
      list: vi.fn(async () => ({ items: [{ id: "k1", firstName: "Ana" }] })),
      bulk: vi.fn(async () => ({})),
      meta: vi.fn(async () => ({ tags: [{ id: "t1", name: "VIP" }] })),
    };
    const { prisma } = baseFalsa();
    const r = await runSetupTool(prisma, ctx({ contactos }), "etiquetarContacto", { contacto: "ana", etiqueta: "vip" });
    expect(r!.didWrite).toBe(true);
    expect(contactos.bulk).toHaveBeenCalledWith({ ids: ["k1"], action: "tag_add", tagId: "t1" });
  });

  it("un horario que no se entendió NO se guarda vacío", async () => {
    // Guardarlo vacío dejaría al profesional sin ninguna hora ofrecible, y el checklist lo
    // seguiría contando como pendiente sin decir por qué.
    const { prisma, escrito } = baseFalsa({ profesionales: [{ id: "p1", name: "Marcia" }] });
    const r = await runSetupTool(prisma, ctx(), "editarProfesional", { profesional: "marcia", tramos: [{ dia: "cuandosea", desde: "xx", hasta: "yy" }] });
    expect(r!.isError).toBe(true);
    expect(escrito).toHaveLength(0);
  });

  it("y un horario válido reemplaza el anterior, conservando el resto del meta", async () => {
    const { prisma, escrito } = baseFalsa({ profesionales: [{ id: "p1", name: "Marcia" }] });
    const r = await runSetupTool(prisma, ctx(), "editarProfesional", { profesional: "marcia", tramos: [{ dia: "martes", desde: "10:00", hasta: "14:00" }] });
    expect(r!.didWrite).toBe(true);
    const meta = escrito.find((e) => e.tabla === "professional")!.data.meta;
    expect(meta.type, "el resto del meta se conserva").toBe("persona");
    // Día NÚMERO (2 = martes): con "tue" la agenda no le ofrecía ninguna hora (3-dic-2026).
    expect(meta.workingHours).toEqual([{ day: 2, start: "10:00", end: "14:00" }]);
  });
});

describe("la prueba real: la que de verdad vale", () => {
  it("si el bot ya respondió, lo dice y marca el paso del checklist", async () => {
    const { prisma } = baseFalsa({ mensajeDelBot: { createdAt: new Date("2026-12-01T10:00:00Z"), conversationId: "c1" } });
    const r = await runSetupTool(prisma, ctx(), "esperarPruebaReal", {});
    const p = JSON.parse(r!.content);
    expect(p.yaRespondio).toBe(true);
    expect(r!.actions?.some((a: any) => a.type === "checklist_refresh")).toBe(true);
    expect(r!.actions?.some((a: any) => a.type === "celebrate" && a.step === "prueba")).toBe(true);
  });

  it("si todavía no, entrega el NÚMERO al que escribir", async () => {
    const { prisma } = baseFalsa({ mensajeDelBot: null, numero: { displayPhone: "+56 9 1234 5678" } });
    const r = await runSetupTool(prisma, ctx(), "esperarPruebaReal", {});
    const p = JSON.parse(r!.content);
    expect(p.yaRespondio).toBe(false);
    expect(p.numero).toBe("+56 9 1234 5678");
  });

  it("y sin número conectado manda a conectar WhatsApp, no a escribir al aire", async () => {
    const { prisma } = baseFalsa({ mensajeDelBot: null, numero: null });
    const r = await runSetupTool(prisma, ctx(), "esperarPruebaReal", {});
    expect(JSON.parse(r!.content).sinNumero).toBe(true);
    expect(r!.actions?.[0]).toMatchObject({ payload: "/canales" });
  });
});

describe("restaurar una versión no toca la que está atendiendo", () => {
  it("la copia como borrador NUEVO", async () => {
    // El bot está contestando clientes ahora: restaurar en vivo le cambiaría el asistente a
    // quien está escribiendo en ese momento.
    const { prisma, escrito } = baseFalsa({ versiones: [{ version: 7, systemPrompt: "viejo", config: {}, tools: [] }] });
    const r = await runSetupTool(prisma, ctx(), "restaurarVersionDelAsistente", { version: 7 });
    expect(r!.didWrite).toBe(true);
    const creada = escrito.find((e) => e.tabla === "agentVersion")!.data;
    expect(creada.status).toBe("DRAFT");
    expect(creada.systemPrompt).toBe("viejo");
    expect(creada.version).toBe(8);
  });

  it("una versión que no existe se dice, no se inventa", async () => {
    const { prisma, escrito } = baseFalsa({ versiones: [] });
    const r = await runSetupTool(prisma, ctx(), "restaurarVersionDelAsistente", { version: 99 });
    expect(r!.isError).toBe(true);
    expect(escrito).toHaveLength(0);
  });
});

describe("los avisos", () => {
  it("el aviso de prueba dice si el push está configurado", async () => {
    // Sin claves VAPID el push no sale, y el dueño creería que su teléfono está mal.
    const avisos = { test: vi.fn(async () => ({ ok: true, webDevices: 2, vapidConfigured: false })), savePreferences: vi.fn(), preferences: vi.fn() };
    const { prisma } = baseFalsa();
    const r = await runSetupTool(prisma, ctx({ avisos }), "probarNotificacion", {});
    expect(JSON.parse(r!.content)).toMatchObject({ enviado: true, aparatosConPush: 2, pushConfigurado: false });
  });

  it("apagar el horario silencioso CONSERVA las horas que había elegido", async () => {
    const avisos = {
      test: vi.fn(),
      savePreferences: vi.fn(async () => ({})),
      preferences: vi.fn(async () => ({ quietHours: { enabled: true, start: "23:30", end: "07:15" } })),
    };
    const { prisma } = baseFalsa();
    await runSetupTool(prisma, ctx({ avisos }), "configurarNotificaciones", { horarioSilencioso: false });
    expect(avisos.savePreferences).toHaveBeenCalledWith({ quietHours: { enabled: false, start: "23:30", end: "07:15" } });
  });

  it("una hora mal escrita se rechaza antes de guardar", async () => {
    const avisos = { test: vi.fn(), savePreferences: vi.fn(), preferences: vi.fn() };
    const { prisma } = baseFalsa();
    const r = await runSetupTool(prisma, ctx({ avisos }), "configurarNotificaciones", { horarioSilencioso: true, desde: "10 de la noche" });
    expect(r!.isError).toBe(true);
    expect(avisos.savePreferences).not.toHaveBeenCalled();
  });
});

describe("sin el controlador conectado, lo dice en vez de fingir", () => {
  it("cada herramienta del panel avisa que no puede, y no revienta", async () => {
    const { prisma } = baseFalsa();
    for (const [tool, entrada] of [
      ["verCaja", {}],
      ["verFlujos", {}],
      ["buscarContacto", { texto: "ana" }],
      ["invitarUsuario", { email: "a@b.cl", rol: "operator" }],
      ["activarOPausarFlujo", { flujo: "x", activar: true }],
      ["etiquetarContacto", { contacto: "ana", etiqueta: "VIP" }],
      ["probarNotificacion", {}],
      ["configurarNotificaciones", { horarioSilencioso: true }],
      ["enviarMensaje", { conversacionId: "ckconv0000000000000000001", texto: "hola" }],
    ] as const) {
      const r = await runSetupTool(prisma, ctx(), tool, entrada);
      expect(r!.isError, tool).toBe(true);
    }
  });
});
