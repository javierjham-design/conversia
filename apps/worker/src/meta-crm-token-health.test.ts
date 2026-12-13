import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * SALUD DEL TOKEN DE INSTAGRAM / MESSENGER (prelanzamiento, 12-dic-2026).
 *
 * Sin este chequeo, un token vencido o revocado dejaba la conexión «CONNECTED» y cada respuesta del
 * bot fallaba mensaje a mensaje sin que nadie se enterara. Se prueba la regla (tablas) y el barrido
 * real con la base, Graph y la cola de avisos doblados.
 */
const estado = {
  conexiones: [] as Array<{ id: string; organizationId: string; credentialId: string; expiresAt: Date | null; status: string; lastCheckedAt?: Date | null }>,
  canalesEnError: [] as string[],
  eventos: [] as Array<{ organizationId: string; type: string; payload?: unknown }>,
  excepciones: [] as Array<Record<string, unknown>>,
  avisos: [] as Array<{ eventKey: string; organizationId: string; data: unknown }>,
};

const txDe = (org: string) => ({
  metaCrmConnection: {
    updateMany: async ({ where, data }: any) => {
      const c = estado.conexiones.find((x) => x.organizationId === org && x.status === where.status);
      if (!c) return { count: 0 };
      Object.assign(c, data);
      return { count: 1 };
    },
    update: async ({ data }: any) => Object.assign(estado.conexiones.find((x) => x.organizationId === org)!, data),
  },
  channelConnection: { updateMany: async () => void estado.canalesEnError.push(org) },
  integrationEvent: {
    create: async ({ data }: any) => void estado.eventos.push(data),
    findFirst: async ({ where }: any) => estado.eventos.find((e) => e.organizationId === org && e.type === where.type && (e.payload as any)?.expiresAt === where.payload.equals) ?? null,
  },
});

vi.mock("@conversia/database", () => ({
  getAdminPrisma: () => ({
    metaCrmConnection: { findMany: async () => estado.conexiones.filter((c) => c.status === "CONNECTED") },
    integrationCredential: { findMany: async ({ where }: any) => where.id.in.map((id: string) => ({ id, ciphertext: `cifrado:${id}` })) },
  }),
  withTenant: async (org: string, fn: (t: unknown) => unknown) => fn(txDe(org)),
  raiseException: async (_a: unknown, input: Record<string, unknown>) => void estado.excepciones.push(input),
}));
vi.mock("./credentials.js", () => ({ decryptCredential: (s: string) => s.replace("cifrado:", "token-") }));
vi.mock("./notifications/queue.js", () => ({ enqueueNotification: async (job: any) => void estado.avisos.push(job) }));

import { clasificarRespuesta, runMetaCrmTokenHealth, venceProntamente } from "./meta-crm-token-health";

const original = globalThis.fetch;
/** Graph de juguete: los tokens que contienen «muerto» reciben 190. */
beforeEach(() => {
  estado.conexiones = [];
  estado.canalesEnError = [];
  estado.eventos = [];
  estado.excepciones = [];
  estado.avisos = [];
  globalThis.fetch = vi.fn(async (url: any) => {
    const muerto = String(url).includes("muerto");
    return {
      ok: !muerto,
      status: muerto ? 400 : 200,
      json: async () => (muerto ? { error: { code: 190, message: "Session has expired" } } : { id: "meta-user" }),
      clone() { return this; },
    } as unknown as Response;
  }) as never;
});
afterEach(() => {
  globalThis.fetch = original;
});

const conexion = (org: string, cred: string, expiresAt: Date | null = null) => ({ id: `c-${org}`, organizationId: org, credentialId: cred, expiresAt, status: "CONNECTED" });

describe("la regla", () => {
  it.each([
    [true, null, "ok"],
    [false, { code: 190 }, "vencido"],
    [false, { code: 102 }, "vencido"],
    [false, { code: 4 }, "indeterminado"], // límite de llamadas: no se desconecta a nadie por eso
    [false, null, "indeterminado"], // Meta caído o red
  ] as const)("ok=%s error=%o → %s", (ok, error, esperado) => {
    expect(clasificarRespuesta(ok, error)).toBe(esperado);
  });

  it("vence pronto: con fecha, futura y a menos de 7 días", () => {
    const ahora = new Date("2026-12-12T12:00:00Z");
    expect(venceProntamente(new Date("2026-12-17T12:00:00Z"), ahora)).toBe(true);
    expect(venceProntamente(new Date("2026-12-25T12:00:00Z"), ahora)).toBe(false);
    expect(venceProntamente(new Date("2026-12-10T12:00:00Z"), ahora)).toBe(false); // ya venció: lo marca el 190
    expect(venceProntamente(null, ahora)).toBe(false); // token de negocio: no vence
  });
});

describe("el barrido", () => {
  it("token con 190 → conexión ERROR, canales en error, 1 excepción y 1 aviso; la segunda pasada no repite", async () => {
    estado.conexiones = [conexion("org-a", "muerto"), conexion("org-b", "vivo")];
    const r = await runMetaCrmTokenHealth();
    expect(r).toMatchObject({ revisadas: 2, caidas: 1 });
    expect(estado.conexiones.find((c) => c.organizationId === "org-a")!.status).toBe("ERROR");
    expect(estado.canalesEnError).toEqual(["org-a"]);
    expect(estado.excepciones).toEqual([expect.objectContaining({ type: "meta_crm_token_invalido", organizationId: "org-a" })]);
    expect(estado.avisos).toEqual([expect.objectContaining({ eventKey: "meta.disconnected", organizationId: "org-a" })]);
    const r2 = await runMetaCrmTokenHealth();
    expect(r2.caidas).toBe(0);
    expect(estado.avisos).toHaveLength(1);
    expect(estado.excepciones).toHaveLength(1);
  });

  it("token sano → solo lastCheckedAt, nada más cambia", async () => {
    estado.conexiones = [conexion("org-b", "vivo")];
    await runMetaCrmTokenHealth();
    const c = estado.conexiones[0]!;
    expect(c.status).toBe("CONNECTED");
    expect(c.lastCheckedAt).toBeInstanceOf(Date);
    expect(estado.avisos).toEqual([]);
    expect(estado.canalesEnError).toEqual([]);
  });

  it("vence en 5 días → un aviso, UNA sola vez", async () => {
    estado.conexiones = [conexion("org-c", "vivo", new Date(Date.now() + 5 * 86_400_000))];
    const r = await runMetaCrmTokenHealth();
    expect(r.avisosDeVencimiento).toBe(1);
    expect(estado.avisos).toEqual([expect.objectContaining({ eventKey: "meta.expiring", organizationId: "org-c" })]);
    await runMetaCrmTokenHealth();
    expect(estado.avisos).toHaveLength(1);
  });
});
