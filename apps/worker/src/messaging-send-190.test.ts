import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * ENVÍO A INSTAGRAM / MESSENGER CON EL TOKEN VENCIDO (prelanzamiento, 12-dic-2026).
 *
 * Antes: cada respuesta fallaba con el 190 de Meta, una por una, sin marcar nada; y el token de
 * página quedaba en caché una hora por página, así que reconectar tardaba hasta una hora en servir.
 */
const estado = { userToken: "token-1", marcadas: [] as string[], mensajes: [] as Array<Record<string, unknown>> };

const tx = {
  conversation: { findUnique: async () => ({ id: "c1", channelConnectionId: "ch1", contactId: "k1" }) },
  channelConnection: { findUnique: async () => ({ id: "ch1", type: "MESSENGER", config: { pageId: "777" } }), update: async () => ({}) },
  contactIdentity: { findFirst: async () => ({ externalId: "psid-1" }) },
  message: { findFirst: async () => ({ createdAt: new Date() }), update: async ({ data }: any) => void estado.mensajes.push(data) },
};
vi.mock("@conversia/database", () => ({ withTenant: async (_o: string, fn: (t: unknown) => unknown) => fn(tx), getAdminPrisma: () => ({}), raiseException: async () => true }));
vi.mock("./meta-token", () => ({ resolveMetaLeadToken: async () => estado.userToken }));
vi.mock("./meta-crm-token-health.js", () => ({ marcarConexionMetaCaida: async (org: string) => void estado.marcadas.push(org) }));

import { enviarPorPagina } from "./messaging-send";

let llamadas: string[] = [];
function graph(enviosCon190: number) {
  let quedan = enviosCon190;
  globalThis.fetch = vi.fn(async (url: any) => {
    const u = String(url);
    llamadas.push(u);
    if (u.includes("fields=access_token")) return { ok: true, status: 200, json: async () => ({ access_token: `pagina-de-${u.match(/access_token=([^&]+)/)?.[1]}` }) } as unknown as Response;
    if (quedan > 0) {
      quedan--;
      return { ok: false, status: 400, json: async () => ({ error: { code: 190, message: "Session has expired" } }), clone() { return this; } } as unknown as Response;
    }
    return { ok: true, status: 200, json: async () => ({ message_id: "m-1" }) } as unknown as Response;
  }) as never;
}

beforeEach(() => {
  estado.marcadas = [];
  estado.mensajes = [];
  llamadas = [];
});

describe("190 al enviar", () => {
  it("un 190 suelto: olvida el token de página, reintenta UNA vez y sale", async () => {
    estado.userToken = "token-a";
    graph(1);
    expect(await enviarPorPagina("org1", "c1", "msg1", "hola")).toBe("enviado");
    expect(llamadas.filter((u) => u.includes("fields=access_token"))).toHaveLength(2); // se volvió a pedir
    expect(estado.marcadas).toEqual([]);
  });

  it("190 dos veces: la conexión se marca caída y el mensaje queda FALLIDO con acción", async () => {
    estado.userToken = "token-b";
    graph(2);
    expect(await enviarPorPagina("org1", "c1", "msg1", "hola")).toBe("fallo");
    expect(estado.marcadas).toEqual(["org1"]);
    expect(estado.mensajes.at(-1)).toMatchObject({ status: "FAILED", error: expect.stringMatching(/reconéctalos desde Canales/) });
  });

  it("reconectar surte efecto al instante: con otro token del tenant no se reusa el token de página viejo", async () => {
    estado.userToken = "token-c";
    graph(0);
    await enviarPorPagina("org1", "c1", "msg1", "hola");
    await enviarPorPagina("org1", "c1", "msg2", "hola"); // cacheado: no vuelve a pedirlo
    expect(llamadas.filter((u) => u.includes("fields=access_token"))).toHaveLength(1);
    estado.userToken = "token-d"; // el cliente reconectó
    await enviarPorPagina("org1", "c1", "msg3", "hola");
    expect(llamadas.filter((u) => u.includes("fields=access_token"))).toHaveLength(2);
  });
});
