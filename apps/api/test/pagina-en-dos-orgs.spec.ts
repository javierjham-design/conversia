import { afterEach, describe, expect, it, vi } from "vitest";
import { ConflictException } from "@nestjs/common";
import { MetaCrmController } from "../src/integrations/meta-crm.controller";
import { MENSAJE_PAGINA_TOMADA } from "../src/integrations/propiedad-pagina";
import { runWithContext, type RequestContext } from "../src/tenancy/context";

/**
 * UNA PÁGINA DE FACEBOOK O CUENTA DE INSTAGRAM NO PUEDE QUEDAR EN DOS ORGANIZACIONES
 * (prelanzamiento, 12-dic-2026).
 *
 * `connectPage` registraba la página aunque otra organización ya la tuviera. Acá: el chequeo corta
 * con 409 ANTES de suscribir y de cualquier upsert, la misma organización puede reconectar, y la
 * carrera contra el índice único se resuelve (409 si ganó otra, reintento si fue la misma).
 */
const ctx: RequestContext = { userId: "u1", organizationId: "org-b", roleCode: "owner", permissions: ["integrations:write"] };
const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
});

function metaFalso() {
  const pedidas: string[] = [];
  globalThis.fetch = vi.fn(async (url: any) => {
    const u = String(url);
    pedidas.push(u);
    const json = u.includes("subscribed_apps")
      ? { success: true }
      : u.includes("fields=id,name,access_token")
        ? { id: "777", name: "Barbería Centro", access_token: "page-token", instagram_business_account: { id: "ig_777" } }
        : u.includes("fields=username")
          ? { username: "barberiacentro" }
          : u.includes("/me?fields=id")
            ? { id: "meta-user-1" }
            : {};
    return { ok: true, status: 200, json: async () => json } as unknown as Response;
  }) as never;
  return pedidas;
}

function fake(opts: { ajeno?: { organizationId: string; kind: string; externalId: string } | null; choques?: Array<"P2002"> ; ajenoTrasChoque?: boolean } = {}) {
  const upserts: unknown[] = [];
  const eventos: Array<{ org: string; data: Record<string, unknown> }> = [];
  let intentos = 0;
  let consultasAjeno = 0;
  const tx = (org: string) => ({
    $executeRaw: async () => 0,
    metaCrmConnection: { findUnique: async () => ({ organizationId: org, status: "CONNECTED", credentialId: "cred1", businessName: "Negocio" }) },
    metaBusinessConnection: { findUnique: async () => ({ id: "gen1" }), create: async () => ({ id: "gen1" }) },
    metaAsset: {
      upsert: async (args: unknown) => {
        upserts.push(args);
        return {};
      },
    },
    channelConnection: { findMany: async () => [], create: async ({ data }: any) => data, update: async () => ({}) },
    integrationEvent: { create: async ({ data }: any) => void eventos.push({ org, data }) },
    auditLog: { create: async () => ({}) },
    integrationCredential: { findUnique: async () => ({ ciphertext: "x" }) },
  });
  const prisma: any = {
    withTenant: async (org: string, fn: (t: unknown) => unknown) => {
      // La transacción del guardado (la que hace upserts) choca con el índice las veces pedidas.
      const r = await fn(tx(org));
      if (org === "org-b" && upserts.length && opts.choques && intentos < opts.choques.length) {
        intentos++;
        upserts.length = 0;
        throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
      }
      return r;
    },
    admin: {
      organization: { findUnique: async () => ({ brand: "conversia" }) },
      metaAsset: {
        findFirst: async () => {
          consultasAjeno++;
          if (consultasAjeno === 1) return opts.ajeno ?? null;
          return opts.ajenoTrasChoque ? { organizationId: "org-a", kind: "page", externalId: "777" } : null;
        },
      },
    },
  };
  return { prisma, upserts, eventos };
}

const conectar = (prisma: unknown) => {
  const c = new MetaCrmController(prisma as never, {} as never);
  (c as unknown as { crmToken: (o: string) => Promise<string> }).crmToken = async () => "crm-token";
  return runWithContext(ctx, () => c.connectPage("777", { purpose: "messaging" }));
};

describe("connectPage con la página de OTRA organización", () => {
  it("→ 409 con el mensaje, sin suscribir y sin un solo upsert", async () => {
    const pedidas = metaFalso();
    const { prisma, upserts, eventos } = fake({ ajeno: { organizationId: "org-a", kind: "page", externalId: "777" } });
    await expect(conectar(prisma)).rejects.toThrow(ConflictException);
    await expect(conectar(fake({ ajeno: { organizationId: "org-a", kind: "page", externalId: "777" } }).prisma)).rejects.toThrow(MENSAJE_PAGINA_TOMADA);
    expect(upserts).toEqual([]);
    expect(pedidas.some((u) => u.includes("subscribed_apps"))).toBe(false);
    // Rastro en las DOS organizaciones, sin nombrar a la otra.
    expect(eventos.map((e) => e.org).sort()).toEqual(["org-a", "org-b"]);
    expect(eventos.every((e) => e.data.type === "connection.page_conflict")).toBe(true);
    for (const e of eventos) {
      const otra = e.org === "org-a" ? "org-b" : "org-a";
      expect(JSON.stringify(e.data)).not.toContain(otra);
    }
  });

  it("también si la tomada es la cuenta de Instagram vinculada", async () => {
    metaFalso();
    const { prisma, upserts } = fake({ ajeno: { organizationId: "org-a", kind: "instagram", externalId: "ig_777" } });
    await expect(conectar(prisma)).rejects.toThrow(ConflictException);
    expect(upserts).toEqual([]);
  });
});

describe("connectPage de la MISMA organización", () => {
  it("reconectar su propia página → 200 (idempotente)", async () => {
    metaFalso();
    const { prisma, upserts } = fake({ ajeno: null });
    const r = (await conectar(prisma)) as { ok?: boolean };
    expect(r).toBeTruthy();
    expect(upserts.length).toBeGreaterThan(0);
  });

  it("carrera de dos conexiones de la misma org (choca con el índice) → reintenta y queda bien", async () => {
    metaFalso();
    const { prisma, upserts } = fake({ ajeno: null, choques: ["P2002"], ajenoTrasChoque: false });
    await conectar(prisma);
    expect(upserts.length).toBeGreaterThan(0);
  });

  it("carrera contra OTRA organización que ganó en el mismo instante → 409", async () => {
    metaFalso();
    const { prisma } = fake({ ajeno: null, choques: ["P2002"], ajenoTrasChoque: true });
    await expect(conectar(prisma)).rejects.toThrow(MENSAJE_PAGINA_TOMADA);
  });
});
