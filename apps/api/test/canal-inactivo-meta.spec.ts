import { afterEach, describe, expect, it, vi } from "vitest";
import { MetaCrmController } from "../src/integrations/meta-crm.controller";
import { MetaAppController } from "../src/channels/meta-app.controller";
import { runWithContext, type RequestContext } from "../src/tenancy/context";

/**
 * DESAUTORIZAR LA APP EN META APAGA TAMBIÉN INSTAGRAM Y MESSENGER (prelanzamiento, 12-dic-2026).
 *
 * `deauthorize` encuentra los canales por `config.metaUserId`, pero `connectPage` no lo guardaba en
 * los canales de Instagram y Messenger: desautorizar la app apagaba WhatsApp y dejaba IG/Messenger
 * recibiendo (y, hasta la etapa 6, respondiendo y cobrando) con un token que Meta ya había revocado.
 */
const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
});

describe("connectPage guarda quién autorizó en los canales IG y Messenger", () => {
  const ctx = (): RequestContext => ({ userId: "u1", organizationId: "org1", roleCode: "owner", permissions: ["integrations:write"] });

  function fake(canalesPrevios: Array<Record<string, unknown>> = []) {
    const canales = [...canalesPrevios];
    const actualizados: Array<Record<string, unknown>> = [];
    const tx = {
      $executeRaw: async () => 0,
      metaCrmConnection: { findUnique: async () => ({ organizationId: "org1", status: "CONNECTED", credentialId: "cred1", businessName: "Negocio" }) },
      metaBusinessConnection: { findUnique: async () => ({ id: "gen1" }), create: async () => ({ id: "gen1" }) },
      metaAsset: { upsert: async () => ({}) },
      channelConnection: {
        findMany: async () => canales,
        create: async ({ data }: any) => {
          canales.push(data);
          return data;
        },
        update: async ({ data }: any) => {
          actualizados.push(data);
          return data;
        },
      },
      integrationEvent: { create: async ({ data }: any) => data },
      auditLog: { create: async () => ({}) },
      integrationCredential: { findUnique: async () => ({ ciphertext: "x" }) },
    };
    const prisma = { withTenant: (_o: string, fn: (t: unknown) => unknown) => fn(tx), admin: { organization: { findUnique: async () => ({ brand: "conversia" }) }, metaAsset: { findFirst: async () => null } } } as never;
    return { prisma, canales, actualizados };
  }

  function metaFalso(meId: string | null) {
    globalThis.fetch = vi.fn(async (url: any) => {
      const u = String(url);
      const json = u.includes("/me?fields=id")
        ? meId ? { id: meId } : { error: { message: "x" } }
        : u.includes("subscribed_apps")
          ? { success: true }
          : u.includes("fields=id,name,access_token")
            ? { id: "123", name: "Barbería Centro", access_token: "page-token", instagram_business_account: { id: "ig1" } }
            : u.includes("fields=username")
              ? { username: "barberiacentro" }
              : {};
      return { ok: !(u.includes("/me?") && !meId), status: 200, json: async () => json } as unknown as Response;
    }) as never;
  }

  const conectar = async (prisma: never) => {
    const c = new MetaCrmController(prisma, {} as never);
    (c as unknown as { crmToken: (o: string) => Promise<string> }).crmToken = async () => "crm-token";
    return runWithContext(ctx(), () => c.connectPage("123", { purpose: "messaging" }));
  };

  it("los canales nuevos nacen con el metaUserId de quien conectó", async () => {
    metaFalso("meta-user-9");
    const { prisma, canales } = fake();
    await conectar(prisma);
    expect(canales.map((c) => (c.config as Record<string, unknown>).metaUserId)).toEqual(["meta-user-9", "meta-user-9"]);
  });

  it("al RECONECTAR, un canal existente sin metaUserId lo recibe", async () => {
    metaFalso("meta-user-9");
    const { prisma, actualizados } = fake([
      { id: "m1", type: "MESSENGER", name: "Messenger · Barbería Centro", config: { pageId: "123" } },
      { id: "i1", type: "INSTAGRAM", name: "Instagram · @barberiacentro", config: { pageId: "123", igId: "ig1" } },
    ]);
    await conectar(prisma);
    expect(actualizados.map((d) => (d.config as Record<string, unknown>).metaUserId)).toEqual(["meta-user-9", "meta-user-9"]);
  });

  it("si Meta no dice quién es, se conecta igual (sin metaUserId, no se inventa)", async () => {
    metaFalso(null);
    const { prisma, canales } = fake();
    await conectar(prisma);
    expect(canales).toHaveLength(2);
    expect(canales.every((c) => !("metaUserId" in (c.config as Record<string, unknown>)))).toBe(true);
  });
});

describe("deauthorize alcanza WhatsApp, Instagram y Messenger", () => {
  function fake() {
    const estados: Record<string, string> = {};
    const crm = { organizationId: "org1", status: "CONNECTED", credentialId: "credCrm" } as Record<string, unknown>;
    const credencialesBorradas: string[] = [];
    const tx = {
      channelConnection: { update: async ({ where, data }: any) => void (estados[where.id] = data.status) },
      metaBusinessConnection: { findUnique: async () => ({ organizationId: "org1", credentialId: "credWa" }), update: async () => ({}) },
      metaCrmConnection: { findUnique: async () => ({ ...crm }), update: async ({ data }: any) => void Object.assign(crm, data) },
      integrationCredential: { deleteMany: async ({ where }: any) => void credencialesBorradas.push(where.id) },
      integrationEvent: { create: async () => ({}) },
      auditLog: { create: async () => ({}) },
    };
    const prisma = {
      admin: {
        channelConnection: {
          findMany: async () => [
            { id: "wa1", organizationId: "org1", type: "WHATSAPP_CLOUD" },
            { id: "ig1", organizationId: "org1", type: "INSTAGRAM" },
            { id: "ms1", organizationId: "org1", type: "MESSENGER" },
          ],
        },
        auditLog: { create: async () => ({}) },
        // Etapa 5: también se busca por la conexión de Meta CRM (acá ya la alcanzan los canales).
        metaCrmConnection: { findMany: async () => [] },
      },
      withTenant: (_o: string, fn: (t: unknown) => unknown) => fn(tx),
    } as never;
    return { prisma, estados, crm, credencialesBorradas };
  }

  it("los tres canales quedan inactivos y la conexión de IG/Messenger, desconectada y sin credencial", async () => {
    const { prisma, estados, crm, credencialesBorradas } = fake();
    await (new MetaAppController(prisma) as unknown as { revokeByMetaUser: (id: string) => Promise<void> }).revokeByMetaUser("meta-user-9");
    expect(estados).toEqual({ wa1: "inactive", ig1: "inactive", ms1: "inactive" });
    expect(crm.status).toBe("DISCONNECTED");
    expect(crm.credentialId).toBeNull();
    expect(String(crm.lastError)).toMatch(/Reconecta Instagram y Messenger desde Canales/);
    expect(credencialesBorradas).toContain("credCrm");
  });
});

describe("deauthorize por la conexión de Meta CRM (etapa 5: guarda quién autorizó)", () => {
  it("una org SIN canales de página también se desconecta: conexión DISCONNECTED, credencial borrada, IG/Messenger inactivos", async () => {
    const hechos: string[] = [];
    const tx = {
      metaCrmConnection: { update: async ({ data }: any) => void hechos.push(`crm:${data.status}`) },
      integrationCredential: { deleteMany: async ({ where }: any) => void hechos.push(`borra:${where.id}`) },
      channelConnection: { updateMany: async ({ data }: any) => void hechos.push(`canales:${data.status}`) },
      integrationEvent: { create: async () => ({}) },
    };
    const prisma = {
      admin: {
        channelConnection: { findMany: async () => [] },
        metaCrmConnection: { findMany: async ({ where }: any) => (where.metaUserId === "meta-user-9" ? [{ organizationId: "org1", credentialId: "credCrm" }] : []) },
        auditLog: { create: async () => void hechos.push("sin-mapeo") },
      },
      withTenant: (_o: string, fn: (t: unknown) => unknown) => fn(tx),
    } as never;
    await (new MetaAppController(prisma) as unknown as { revokeByMetaUser: (id: string) => Promise<void> }).revokeByMetaUser("meta-user-9");
    expect(hechos).toEqual(["crm:DISCONNECTED", "borra:credCrm", "canales:inactive"]);
  });
});
