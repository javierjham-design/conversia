import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * DESCONECTAR INSTAGRAM O MESSENGER DESCONECTA DE VERDAD — el lado del worker (prelanzamiento,
 * 12-dic-2026).
 *
 * Antes: el tenant del DM salía de CUALQUIER activo con ese id (aunque estuviera desconectado), y
 * si no había canal se creaba uno con `config.pageId` = el id que llegara —en Instagram, el de la
 * cuenta IG—, así que cada respuesta pedía el token de página a `/{igId}` y fallaba.
 */
const estado = {
  activos: [] as Array<{ id?: string; kind: string; externalId: string; enabled: boolean; organizationId: string; name: string | null; meta: unknown; createdAt: Date }>,
  eventos: [] as Array<Record<string, unknown>>,
  canales: [] as Array<Record<string, unknown>>,
  canalesCreados: [] as Array<Record<string, unknown>>,
  canalActualizado: [] as Array<Record<string, unknown>>,
  excepciones: [] as Array<Record<string, unknown>>,
  mensajes: [] as Array<Record<string, unknown>>,
};

const tx: any = {
  integrationEvent: { create: async ({ data }: any) => void estado.eventos.push(data) },
  message: {
    findUnique: async () => null,
    findFirst: async () => ({ createdAt: new Date() }),
    create: async ({ data }: any) => void estado.mensajes.push(data),
    update: async ({ data }: any) => void estado.mensajes.push({ update: data }),
  },
  channelConnection: {
    findMany: async () => estado.canales,
    findUnique: async () => estado.canales[0] ?? null,
    create: async ({ data }: any) => {
      const c = { id: `ch${estado.canalesCreados.length + 1}`, ...data };
      estado.canalesCreados.push(c);
      return c;
    },
    update: async ({ data }: any) => void estado.canalActualizado.push(data),
  },
  contactIdentity: { findUnique: async () => null, create: async () => ({}), findFirst: async () => ({ externalId: "igsid-1" }) },
  contact: { create: async () => ({ id: "k1", attributes: {} }), update: async () => ({}) },
  conversation: {
    findFirst: async () => null,
    findUnique: async () => ({ id: "c1", channelConnectionId: "ch-ig", contactId: "k1" }),
    create: async ({ data }: any) => ({ id: "c1", status: "OPEN", ...data }),
    update: async ({ data }: any) => ({ id: "c1", ...data }),
  },
};

vi.mock("@conversia/database", () => ({
  getAdminPrisma: () => ({
    metaAsset: {
      findMany: async ({ where }: any) =>
        estado.activos.filter((a) => a.kind === where.kind && a.externalId === where.externalId && (where.enabled === undefined || a.enabled === where.enabled)),
    },
  }),
  withTenant: async (_o: string, fn: (t: unknown) => unknown) => fn(tx),
  raiseException: async (_a: unknown, input: Record<string, unknown>) => void estado.excepciones.push(input),
}));
// Lo que corre DESPUÉS de guardar el mensaje (flujos, notificaciones, turno) no es de esta prueba.
vi.mock("./workflow-runtime", () => ({ cancelTimersOnReply: async () => undefined, dispatchEvent: async () => undefined, handlePendingObjective: async () => true }));
vi.mock("./platform-events", () => ({ emitPlatformEvent: async () => undefined }));
vi.mock("./notifications/human-message", () => ({ notifyHumanAttendedMessage: async () => undefined }));
vi.mock("./agent-turn", () => ({ runAgentTurn: async () => undefined }));

import { canalParaActivo, elegirActivo, processMessagingEvent } from "./messaging-inbound";
import { enviarPorPagina, messagingChannelInfo } from "./messaging-send";

const dm = (platform: "instagram" | "messenger", channelExternalId: string) => ({
  platform,
  channelExternalId,
  senderId: "igsid-1",
  externalId: `mid.${Math.random()}`,
  text: "hola",
  attachmentType: null,
  timestamp: Date.now(),
  isEcho: false,
});

beforeEach(() => {
  estado.activos = [];
  estado.canales = [];
  estado.canalesCreados = [];
  estado.canalActualizado = [];
  estado.excepciones = [];
  estado.mensajes = [];
  estado.eventos = [];
});

describe("ingesta de DMs", () => {
  it("un DM para un activo DESCONECTADO se descarta: ni mensaje ni canal", async () => {
    estado.activos = [{ kind: "instagram", externalId: "ig_777", enabled: false, organizationId: "org1", name: "@barberia", meta: { pageId: "777" }, createdAt: new Date() }];
    await processMessagingEvent(dm("instagram", "ig_777"));
    expect(estado.canalesCreados).toEqual([]);
    expect(estado.mensajes).toEqual([]);
  });

  it("activo habilitado sin canal → el canal de Instagram nace con la PÁGINA, no con el id de IG", async () => {
    estado.activos = [{ kind: "instagram", externalId: "ig_777", enabled: true, organizationId: "org1", name: "@barberia", meta: { pageId: "777" }, createdAt: new Date() }];
    await processMessagingEvent(dm("instagram", "ig_777"));
    expect(estado.canalesCreados).toHaveLength(1);
    expect(estado.canalesCreados[0]).toMatchObject({ type: "INSTAGRAM", status: "active", name: "Instagram · @barberia", config: { igId: "ig_777", pageId: "777" } });
    expect(estado.mensajes).toHaveLength(1);
  });
});

describe("canalParaActivo (la config del canal recreado)", () => {
  it.each([
    ["messenger", "777", { name: "Mi Página", meta: {} }, { status: "active", config: { pageId: "777" }, name: "Messenger · Mi Página" }],
    ["instagram", "ig_777", { name: "@barberia", meta: { pageId: "777" } }, { status: "active", config: { igId: "ig_777", pageId: "777" } }],
    // Sin página conocida: nace en error (nadie responde con una config rota; la pantalla ofrece reconectar).
    ["instagram", "ig_777", { name: "@barberia", meta: {} }, { status: "error", config: { igId: "ig_777" } }],
  ] as const)("%s %s", (platform, id, activo, esperado) => {
    expect(canalParaActivo({ platform, channelExternalId: id }, activo)).toMatchObject(esperado);
  });
});

describe("envío de Instagram", () => {
  it("messagingChannelInfo nunca usa el id de IG como página", () => {
    expect(messagingChannelInfo({ type: "INSTAGRAM", config: { igId: "ig_777", pageId: "777" } })).toEqual({ channelType: "INSTAGRAM", pageId: "777" });
    expect(messagingChannelInfo({ type: "INSTAGRAM", config: { igId: "ig_777" } })).toEqual({ channelType: "INSTAGRAM", pageId: null });
  });

  it("Instagram sin página: no intenta enviar, marca el canal en error, levanta excepción y el mensaje queda FALLIDO con acción", async () => {
    estado.canales = [{ id: "ch-ig", type: "INSTAGRAM", config: { igId: "ig_777" } }];
    const fetchMock = vi.fn();
    const original = globalThis.fetch;
    globalThis.fetch = fetchMock as never;
    try {
      expect(await enviarPorPagina("org1", "c1", "m1", "hola")).toBe("fallo");
    } finally {
      globalThis.fetch = original;
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(estado.canalActualizado).toEqual([{ status: "error" }]);
    expect(estado.excepciones[0]).toMatchObject({ type: "instagram_sin_pagina", dedupeKey: "ch-ig" });
    expect(estado.mensajes.at(-1)).toMatchObject({ update: { status: "FAILED", error: expect.stringMatching(/reconéctalo desde Canales/) } });
  });
});

/**
 * UNA PÁGINA EN DOS ORGANIZACIONES (etapa 2). El índice único ya no lo deja, pero si pasara, el
 * DM no se manda a la organización que la base devuelva primero.
 */
describe("dos activos habilitados con el mismo id", () => {
  const viejo = new Date("2026-11-01T00:00:00Z");
  const nuevo = new Date("2026-12-01T00:00:00Z");

  it("elegirActivo: gana el más reciente y avisa que hay duplicado", () => {
    expect(elegirActivo([{ id: "a", createdAt: viejo }, { id: "b", createdAt: nuevo }])).toEqual({ activo: { id: "b", createdAt: nuevo }, duplicado: true });
    expect(elegirActivo([{ id: "a", createdAt: viejo }])).toEqual({ activo: { id: "a", createdAt: viejo }, duplicado: false });
    expect(elegirActivo([])).toEqual({ activo: null, duplicado: false });
  });

  it("el DM va a la organización más reciente, con excepción CRÍTICA y el activo usado anotado", async () => {
    estado.activos = [
      { id: "asset-viejo", kind: "page", externalId: "777", enabled: true, organizationId: "org-vieja", name: "Página", meta: {}, createdAt: viejo },
      { id: "asset-nuevo", kind: "page", externalId: "777", enabled: true, organizationId: "org-nueva", name: "Página", meta: {}, createdAt: nuevo },
    ];
    await processMessagingEvent(dm("messenger", "777"));
    expect(estado.excepciones).toEqual([expect.objectContaining({ type: "activo_meta_duplicado", severity: "critical", organizationId: "org-nueva" })]);
    expect(estado.eventos).toEqual([expect.objectContaining({ organizationId: "org-nueva", type: "message.duplicate_asset", payload: expect.objectContaining({ metaAssetId: "asset-nuevo" }) })]);
    expect(estado.canalesCreados[0]).toMatchObject({ organizationId: "org-nueva" });
  });

  it("con UN solo activo habilitado no hay excepción", async () => {
    estado.activos = [{ id: "a1", kind: "page", externalId: "777", enabled: true, organizationId: "org1", name: "Página", meta: {}, createdAt: nuevo }];
    await processMessagingEvent(dm("messenger", "777"));
    expect(estado.excepciones).toEqual([]);
  });
});
