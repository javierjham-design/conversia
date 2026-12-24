import { beforeEach, describe, expect, it, vi } from "vitest";
import { correrConviProactivo } from "./convi-proactivo";

/**
 * L1 — CONVI NO LE PROPONE NADA A LA PLATAFORMA (24-dic-2026).
 *
 * La org «conversia» (bot vendedor y soporte) tiene marca conversia y entraba en la pasada: lo que se
 * excluía era `ASSISTED_SETUP_PROVIDER_ORG_ID`, el proveedor del montaje asistido (TuBot). En prod el worker
 * dijo «6 propuestas en 8 tenants» y uno de los 8 era la plataforma; no recibió nada solo porque su único
 * miembro está inactivo. Se corre la pasada REAL con la base doblada: dos orgs con los MISMOS hechos
 * (asistente creado hace 10 días, sin WhatsApp, dueño activo). El tenant recibe «conectar WhatsApp» y la
 * plataforma, nada.
 */

const AHORA = new Date("2026-12-24T15:00:00Z"); // 12:00 en Santiago: fuera del silencio nocturno
const DIA_MS = 86_400_000;

type Org = { id: string; slug: string; name: string; timezone: string; settings: unknown };
const org = (id: string, slug: string): Org => ({ id, slug, name: slug, timezone: "America/Santiago", settings: {} });
const PLATAFORMA = org("org-plataforma", "conversia");
const TENANT = org("org-tenant", "barberia-tester");

const estado = {
  orgs: [] as Org[],
  whereDeOrgs: null as unknown,
  propuestas: [] as Array<{ organizationId: string; kind: string; dedupeKey: string; status: string }>,
  mensajes: [] as Array<{ organizationId: string }>,
  avisos: [] as Array<{ organizationId: string; eventKey: string }>,
};

let ids = 0;
const porOrg = (a: { where: { organizationId: string } }) => a.where.organizationId;
const admin = {
  organization: {
    findMany: async ({ where }: { where: unknown }) => {
      estado.whereDeOrgs = where;
      return estado.orgs;
    },
  },
  conviNudge: {
    updateMany: async () => ({ count: 0 }),
    findMany: async () => [],
    create: async ({ data }: { data: (typeof estado.propuestas)[number] }) => {
      estado.propuestas.push(data);
      return { id: `n${++ids}` };
    },
    update: async () => ({}),
  },
  // Los mismos hechos para cualquier org: asistente creado hace 10 días, sin canal, sin publicar.
  agent: { findFirst: async (a: { where: { organizationId: string } }) => ({ id: `ag-${porOrg(a)}`, createdAt: new Date(AHORA.getTime() - 10 * DIA_MS) }) },
  channelConnection: { findFirst: async () => null },
  agentVersion: { findFirst: async () => null },
  botQualityReview: { findMany: async () => [] },
  notification: { findMany: async () => [], findFirst: async () => null },
  $queryRaw: async () => [{ n: 0n }],
  organizationUser: { findMany: async (a: { where: { organizationId: string } }) => [{ userId: `u-${porOrg(a)}`, roleId: "r-owner" }] },
  role: { findFirst: async () => ({ id: "r-owner" }) },
  assistantThread: { findFirst: async () => null, create: async () => ({ id: `t${++ids}` }), update: async () => ({}) },
  assistantMessage: {
    create: async ({ data }: { data: { organizationId: string } }) => {
      estado.mensajes.push(data);
      return { id: `m${++ids}` };
    },
  },
};

vi.mock("@conversia/database", () => ({
  getAdminPrisma: () => admin,
  leerMuestraConsumoCreditos: async () => ({ conversaciones: 0, creditos: 0, dias: 0 }),
  leerPromedioDelRubro: async () => null,
}));
vi.mock("@conversia/config", () => ({ getEnv: () => ({ ASSISTED_SETUP_PROVIDER_ORG_ID: "org-tubot" }) }));
vi.mock("./notifications/queue", () => ({
  enqueueNotification: async (n: { organizationId: string; eventKey: string }) => void estado.avisos.push(n),
}));

beforeEach(() => {
  estado.orgs = [];
  estado.whereDeOrgs = null;
  estado.propuestas = [];
  estado.mensajes = [];
  estado.avisos = [];
});

describe("Convi proactivo: a quién le propone", () => {
  it("la org de la plataforma (slug conversia, marca conversia) no recibe propuestas; un tenant con los mismos hechos sí", async () => {
    estado.orgs = [PLATAFORMA, TENANT];
    const r = await correrConviProactivo({ ahora: AHORA, redis: null });

    expect(r.errores).toBe(0);
    expect(r.tenants).toBe(1);
    expect(r.propuestas).toBe(1);
    expect(estado.propuestas).toMatchObject([{ organizationId: "org-tenant", kind: "montaje_incompleto", dedupeKey: "montaje_incompleto:conectar_canal:2026-12-24", status: "open" }]);
    expect(estado.mensajes.map((m) => m.organizationId)).toEqual(["org-tenant"]);
    expect(estado.avisos.map((a) => [a.organizationId, a.eventKey])).toEqual([["org-tenant", "convi.propuesta"]]);
    // Sigue pidiendo solo marca conversia y sigue sacando al proveedor del montaje asistido.
    expect(estado.whereDeOrgs).toMatchObject({ brand: "conversia", deletedAt: null, NOT: { id: "org-tubot" } });
  });

  it("tampoco cuando la piden por nombre (soloOrgs, como el CLI)", async () => {
    estado.orgs = [PLATAFORMA];
    const r = await correrConviProactivo({ ahora: AHORA, redis: null, soloOrgs: [PLATAFORMA.id] });

    expect(estado.whereDeOrgs).toMatchObject({ id: { in: [PLATAFORMA.id] } });
    expect(r).toMatchObject({ tenants: 0, propuestas: 0, errores: 0 });
    expect(estado.propuestas).toEqual([]);
    expect(estado.mensajes).toEqual([]);
    expect(estado.avisos).toEqual([]);
  });
});
