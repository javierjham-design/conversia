import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MetaCrmController, MetaCrmOauthCallbackController } from "../src/integrations/meta-crm.controller";
import { firmarEstado, marcaSinVerificar, verificarEstado } from "../src/integrations/meta-oauth-state";
import { hashDelNonce, motivoDeRechazo, noncesOAuth } from "../src/integrations/oauth-nonce";
import { runWithContext, type RequestContext } from "../src/tenancy/context";

/**
 * EL OAUTH DE META LIGADO AL NAVEGADOR QUE LO PIDIÓ (prelanzamiento, 12-dic-2026).
 *
 * El `state` firmado decía de qué organización era, pero cualquiera que lo tuviera podía completar
 * la autorización: el token del que aceptaba quedaba en la organización del que la había pedido.
 * Ahora el callback público no canjea nada; el panel termina la conexión con su sesión y un nonce de
 * un solo uso que solo ese navegador tiene. (Sin cookies: panel y API son sitios distintos y Safari
 * bloquea las cookies de terceros.)
 */
process.env.META_CRM_APP_ID ||= "123456789";
process.env.JWT_SECRET ||= "dev-secret-cambiar";
const SECRETO = process.env.JWT_SECRET;
const ctxDe = (organizationId: string, userId = "u1"): RequestContext => ({ userId, organizationId, roleCode: "owner", permissions: ["integrations:write"] });

const original = globalThis.fetch;
let llamadasGraph: string[] = [];
beforeEach(() => {
  noncesOAuth._soloEnMemoria();
  noncesOAuth._limpiar();
  llamadasGraph = [];
  globalThis.fetch = vi.fn(async (url: any) => {
    const u = String(url);
    llamadasGraph.push(u);
    const json = u.includes("oauth/access_token")
      ? { access_token: u.includes("fb_exchange_token") ? "token-largo" : "token-corto", expires_in: 5184000 }
      : u.includes("me/permissions")
        ? { data: ["pages_show_list", "pages_messaging", "instagram_basic", "instagram_manage_messages", "leads_retrieval", "pages_manage_metadata"].map((permission) => ({ permission, status: "granted" })) }
        : { id: "meta-user", name: "Cuenta" };
    return { ok: true, status: 200, json: async () => json } as unknown as Response;
  }) as never;
});
afterEach(() => {
  globalThis.fetch = original;
});

function prismaFalso() {
  const credenciales: unknown[] = [];
  const tx = {
    integrationCredential: { create: async ({ data }: any) => (credenciales.push(data), { id: `cred${credenciales.length}` }) },
    metaCrmConnection: { upsert: async () => ({}) },
    integrationEvent: { create: async () => ({}) },
  };
  const prisma: any = {
    admin: { organization: { findUnique: async () => ({ brand: "conversia" }) } },
    withTenant: (_o: string, fn: (t: unknown) => unknown) => fn(tx),
  };
  return { prisma, credenciales };
}

/** Pide la autorización como el panel: devuelve el `state` que viajó a Meta y el nonce que guardó el panel. */
async function autorizar(prisma: unknown, org = "org-a", user = "u1") {
  const r = await runWithContext(ctxDe(org, user), () => new MetaCrmController(prisma as never, {} as never).oauthAuthorize("messaging", "/canales"));
  return { state: new URL(r.url).searchParams.get("state")!, nonce: r.nonce };
}
const terminar = (prisma: unknown, body: unknown, org = "org-a", user = "u1") =>
  runWithContext(ctxDe(org, user), () => new MetaCrmController(prisma as never, {} as never).oauthFinish(body));

function respuesta() {
  const r: { destino?: string; redirect: (u: string) => void } = { redirect: (u: string) => void (r.destino = u) };
  return r;
}

describe("el state lleva el hash del nonce y la marca", () => {
  it("ida y vuelta con n y brand; manipulado → null", () => {
    const n = hashDelNonce("nonce-de-prueba-largo-123456789");
    const s = firmarEstado({ orgId: "org-a", purpose: "messaging", retorno: "/canales", n, brand: "conversia" }, SECRETO);
    expect(verificarEstado(s, SECRETO)).toMatchObject({ orgId: "org-a", n, brand: "conversia" });
    const [b64, sig] = s.split(".");
    const otro = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(b64!, "base64url").toString()), o: "org-x" })).toString("base64url");
    expect(verificarEstado(`${otro}.${sig}`, SECRETO)).toBeNull();
  });

  it("marcaSinVerificar solo elige entre nuestras dos marcas", () => {
    expect(marcaSinVerificar(firmarEstado({ orgId: "o", purpose: "leads", retorno: "", brand: "tubot" }, SECRETO))).toBe("tubot");
    expect(marcaSinVerificar("basura.firma")).toBeNull();
  });
});

describe("motivoDeRechazo (la regla, pura)", () => {
  const nonce = "nonce-de-prueba-largo-123456789";
  const base = { hashDelState: hashDelNonce(nonce), nonce, clave: { orgId: "org-a", userId: "u1", brand: "conversia" }, orgDelState: "org-a", orgDeLaSesion: "org-a", userDeLaSesion: "u1" };
  it.each([
    [{}, null],
    [{ hashDelState: undefined }, "state sin nonce"],
    [{ nonce: "otro-nonce-cualquiera-1234567890" }, "el nonce no calza con el state"],
    [{ clave: null }, "nonce vencido, ya usado o inexistente"],
    [{ orgDeLaSesion: "org-b" }, "otra organización"],
    [{ userDeLaSesion: "u2" }, "otro usuario"],
  ] as const)("%o → %s", (cambio, esperado) => {
    expect(motivoDeRechazo({ ...base, ...cambio } as never)).toBe(esperado);
  });
});

describe("callback público: no canjea nada", () => {
  it("con un state válido manda al panel de SU marca a terminar, sin una sola llamada a Graph", async () => {
    const { prisma } = prismaFalso();
    const { state } = await autorizar(prisma);
    const res = respuesta();
    await new MetaCrmOauthCallbackController().callback("CODIGO", state, res as never);
    expect(res.destino).toMatch(/\/oauth\/meta\?code=CODIGO&state=/);
    expect(llamadasGraph).toEqual([]);
  });

  it("sin state válido → meta=invalid en el panel de Conversia (no en el de TuBot), sin Graph", async () => {
    const res = respuesta();
    await new MetaCrmOauthCallbackController().callback("CODIGO", "manipulado.firma", res as never);
    expect(res.destino).toMatch(/\/canales\?meta=invalid$/);
    expect(llamadasGraph).toEqual([]);
  });

  it("un state de TuBot vencido vuelve al Centro Meta CRM de TuBot con oauth=invalid", async () => {
    const viejo = firmarEstado({ orgId: "o", purpose: "leads", retorno: "", brand: "tubot", n: hashDelNonce("x".repeat(30)) }, SECRETO, Math.floor(Date.now() / 1000) - 3600);
    const res = respuesta();
    await new MetaCrmOauthCallbackController().callback("CODIGO", viejo, res as never);
    expect(res.destino).toMatch(/\/integrations\/meta-crm\?oauth=invalid$/);
  });

  it("canceló en Meta (sin code) → meta=denied, y esa vuelta ya no sirve", async () => {
    const { prisma } = prismaFalso();
    const { state, nonce } = await autorizar(prisma);
    const res = respuesta();
    await new MetaCrmOauthCallbackController().callback(undefined, state, res as never);
    expect(res.destino).toMatch(/\/canales\?meta=denied$/);
    expect(await terminar(prisma, { code: "C", state, nonce })).toMatchObject({ resultado: "invalid" });
  });
});

describe("POST oauth/finish: el panel termina con su sesión y su nonce", () => {
  it("nonce correcto → conecta, y repetir la MISMA vuelta ya no sirve", async () => {
    const { prisma, credenciales } = prismaFalso();
    const { state, nonce } = await autorizar(prisma);
    expect(await terminar(prisma, { code: "C", state, nonce })).toEqual({ resultado: "ok", retorno: "/canales" });
    expect(credenciales).toHaveLength(1);
    const graphAntes = llamadasGraph.length;
    expect(await terminar(prisma, { code: "C", state, nonce })).toMatchObject({ resultado: "invalid" });
    expect(credenciales).toHaveLength(1);
    expect(llamadasGraph.length).toBe(graphAntes);
  });

  it("nonce de OTRO navegador → invalid, 0 llamadas a Graph, 0 credenciales", async () => {
    const { prisma, credenciales } = prismaFalso();
    const { state } = await autorizar(prisma);
    const otro = await autorizar(prisma, "org-a", "u1");
    expect(await terminar(prisma, { code: "C", state, nonce: otro.nonce })).toMatchObject({ resultado: "invalid" });
    expect(llamadasGraph).toEqual([]);
    expect(credenciales).toEqual([]);
  });

  it("EL ATAQUE: el state y el nonce de la org A, completados por alguien con sesión en la org B → invalid", async () => {
    const { prisma, credenciales } = prismaFalso();
    const { state, nonce } = await autorizar(prisma, "org-a");
    expect(await terminar(prisma, { code: "C", state, nonce }, "org-b", "u9")).toMatchObject({ resultado: "invalid" });
    expect(credenciales).toEqual([]);
  });

  it("sin nonce (se abrió en otro navegador) → invalid", async () => {
    const { prisma } = prismaFalso();
    const { state } = await autorizar(prisma);
    expect(await terminar(prisma, { code: "C", state })).toMatchObject({ resultado: "invalid" });
  });
});

describe("canje a larga duración OBLIGATORIO (etapa 5)", () => {
  it("si Meta no entrega el token largo → error, 0 credenciales y el error anotado (nunca se guarda el corto)", async () => {
    globalThis.fetch = vi.fn(async (url: any) => {
      const u = String(url);
      llamadasGraph.push(u);
      if (u.includes("fb_exchange_token")) return { ok: false, status: 400, json: async () => ({ error: { message: "Invalid fb_exchange_token" } }) } as unknown as Response;
      return { ok: true, status: 200, json: async () => ({ access_token: "token-corto" }) } as unknown as Response;
    }) as never;
    const eventos: Array<Record<string, unknown>> = [];
    const credenciales: unknown[] = [];
    const prisma: any = {
      admin: { organization: { findUnique: async () => ({ brand: "conversia" }) } },
      withTenant: (_o: string, fn: (t: unknown) => unknown) =>
        fn({
          integrationCredential: { create: async ({ data }: any) => (credenciales.push(data), { id: "c" }) },
          metaCrmConnection: { upsert: async () => ({}) },
          integrationEvent: { create: async ({ data }: any) => void eventos.push(data) },
        }),
    };
    const { state, nonce } = await autorizar(prisma);
    expect(await terminar(prisma, { code: "C", state, nonce })).toMatchObject({ resultado: "error" });
    expect(credenciales).toEqual([]);
    expect(eventos).toEqual([expect.objectContaining({ type: "connection.oauth_long_token_failed", status: "error" })]);
  });
});
