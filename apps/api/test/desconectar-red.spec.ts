import { afterEach, describe, expect, it, vi } from "vitest";
import { ChannelsController } from "../src/channels/channels.controller";
import { planDeDesconexion } from "../src/channels/desconectar-red";
import { runWithContext, type RequestContext } from "../src/tenancy/context";

/**
 * DESCONECTAR INSTAGRAM O MESSENGER DESCONECTA DE VERDAD (prelanzamiento, 12-dic-2026).
 *
 * `DELETE /channels/:id` borraba la fila y nada más: el activo de Meta seguía habilitado, la
 * página seguía suscrita, el siguiente DM volvía a entrar y el worker recreaba el canal roto.
 */
const ig = { id: "ig1", type: "INSTAGRAM", config: { pageId: "777", igId: "ig_777" } };
const ms = { id: "ms1", type: "MESSENGER", config: { pageId: "777" } };
const otraPagina = { id: "ms2", type: "MESSENGER", config: { pageId: "888" } };

describe("el plan: desconectar una red no apaga la otra en silencio", () => {
  it("Instagram SOLO en la página → apaga la cuenta, la página, y desuscribe", () => {
    expect(planDeDesconexion(ig, [])).toEqual({ pageId: "777", igIds: ["ig_777"], apagarPagina: true, apagarIgDeLaPagina: true, desuscribir: true });
  });

  it("Instagram con Messenger en la misma página → apaga solo la cuenta IG; la página sigue suscrita", () => {
    expect(planDeDesconexion(ig, [ms])).toEqual({ pageId: "777", igIds: ["ig_777"], apagarPagina: false, apagarIgDeLaPagina: true, desuscribir: false });
  });

  it("Messenger SOLO en la página → apaga la página y desuscribe", () => {
    expect(planDeDesconexion(ms, [])).toMatchObject({ pageId: "777", apagarPagina: true, desuscribir: true });
  });

  it("Messenger con Instagram en la misma página → apaga la página (sus DMs) pero NO desuscribe (IG entra por ahí)", () => {
    expect(planDeDesconexion(ms, [ig])).toEqual({ pageId: "777", igIds: [], apagarPagina: true, apagarIgDeLaPagina: false, desuscribir: false });
  });

  it("un canal en OTRA página no cuenta", () => {
    expect(planDeDesconexion(ig, [otraPagina])?.desuscribir).toBe(true);
  });

  it("WhatsApp u otro tipo no tiene plan", () => {
    expect(planDeDesconexion({ id: "wa", type: "WHATSAPP_CLOUD", config: {} }, [])).toBeNull();
  });
});

const ctx: RequestContext = { userId: "u1", organizationId: "org1", roleCode: "owner", permissions: ["channels:write"] };

function fake(canal: Record<string, unknown>, otros: Array<Record<string, unknown>> = []) {
  const assetsApagados: unknown[] = [];
  const eventos: Array<Record<string, unknown>> = [];
  const borrados: string[] = [];
  const tx: any = {
    channelConnection: {
      findFirst: async () => canal,
      findMany: async () => otros,
      delete: async ({ where }: any) => void borrados.push(where.id),
    },
    whatsappPhoneNumber: { findMany: async () => [], deleteMany: async () => ({}), count: async () => 0 },
    metaAsset: { updateMany: async ({ where }: any) => void assetsApagados.push(where) },
    auditLog: { create: async () => ({}) },
    metaCrmConnection: { findUnique: async () => ({ credentialId: "cred1" }) },
    integrationCredential: { findUnique: async () => ({ ciphertext: "no-se-usa" }) },
    integrationEvent: { create: async ({ data }: any) => void eventos.push(data) },
  };
  const prisma: any = { withTenant: (_o: string, fn: (t: unknown) => unknown) => fn(tx) };
  return { prisma, assetsApagados, eventos, borrados };
}

vi.mock("../src/common/crypto", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/common/crypto")>()),
  decryptSecret: () => "token-crm",
}));

const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
});

function graph(responder: (url: string, init?: RequestInit) => { status: number; body: unknown }) {
  const llamadas: Array<{ url: string; method: string }> = [];
  globalThis.fetch = vi.fn(async (url: any, init?: RequestInit) => {
    llamadas.push({ url: String(url), method: init?.method ?? "GET" });
    const r = responder(String(url), init);
    return { ok: r.status < 300, status: r.status, json: async () => r.body } as unknown as Response;
  }) as never;
  return llamadas;
}

const borrar = (prisma: unknown) => runWithContext(ctx, () => new ChannelsController(prisma as never, {} as never, {} as never).remove("ig1"));

describe("DELETE /channels/:id de Instagram", () => {
  it("apaga los activos en la misma transacción, desuscribe la página UNA vez y responde 200", async () => {
    const { prisma, assetsApagados, eventos, borrados } = fake(ig);
    const llamadas = graph((url) => (url.includes("fields=access_token") ? { status: 200, body: { access_token: "page-token" } } : { status: 200, body: { success: true } }));
    expect(await borrar(prisma)).toEqual({ ok: true });
    expect(borrados).toEqual(["ig1"]);
    expect(assetsApagados).toEqual([
      { organizationId: "org1", kind: "page", externalId: "777" },
      { organizationId: "org1", kind: "instagram", externalId: { in: ["ig_777"] } },
      { organizationId: "org1", kind: "instagram", meta: { path: ["pageId"], equals: "777" } },
    ]);
    const desuscribir = llamadas.filter((l) => l.method === "DELETE");
    expect(desuscribir).toHaveLength(1);
    expect(desuscribir[0]!.url).toMatch(/\/777\/subscribed_apps\?access_token=page-token/);
    expect(eventos).toEqual([expect.objectContaining({ type: "page.unsubscribed", status: "ok" })]);
  });

  it("si Meta responde 500, la desconexión igual responde 200 y queda un evento warning", async () => {
    const { prisma, assetsApagados, eventos } = fake(ig);
    graph((url) => (url.includes("fields=access_token") ? { status: 200, body: { access_token: "page-token" } } : { status: 500, body: { error: { message: "Meta caído" } } }));
    expect(await borrar(prisma)).toEqual({ ok: true });
    expect(assetsApagados).toHaveLength(3);
    expect(eventos).toEqual([expect.objectContaining({ type: "page.unsubscribed", status: "warning" })]);
    expect(String(eventos[0]!.message)).toMatch(/De nuestro lado quedó desconectada/);
  });

  it("con Messenger en la misma página: apaga la cuenta IG y NO toca Meta", async () => {
    const { prisma, assetsApagados } = fake(ig, [ms]);
    const llamadas = graph(() => ({ status: 200, body: {} }));
    await borrar(prisma);
    expect(assetsApagados).toEqual([
      { organizationId: "org1", kind: "instagram", externalId: { in: ["ig_777"] } },
      { organizationId: "org1", kind: "instagram", meta: { path: ["pageId"], equals: "777" } },
    ]);
    expect(llamadas).toEqual([]);
  });
});
