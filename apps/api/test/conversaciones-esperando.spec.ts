import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConversationsController, idsEsperandoRespuesta } from "../src/conversations/conversations.controller";
import { runWithContext, type RequestContext } from "../src/tenancy/context";

/**
 * «TE ESPERAN» TIENE QUE DECIR LA VERDAD.
 *
 * Hoy contaba solo las conversaciones con estado `PENDING`. Una conversación sigue `OPEN`
 * aunque nadie le conteste, así que con tres clientes escribiendo y NINGÚN asistente publicado
 * la pantalla decía «Tu asistente está al día. Nada pendiente». Con `?waiting=1` la lista trae
 * las que de verdad esperan: las no cerradas cuyo último mensaje que el cliente ve es SUYO.
 *
 * La decisión vive en SQL (un LATERAL sobre el último mensaje), así que acá se prueba que
 * `list()` filtra por lo que esa consulta devuelve —incluida la lista vacía— y que la consulta
 * dice lo que tiene que decir. Contra un Postgres real se verificó a mano en el sim (EXPLAIN:
 * usa el índice `messages(organization_id, conversation_id, created_at)` hacia atrás).
 */

const CONVERSACIONES = [
  { id: "c-espera", contactId: "k1", status: "OPEN" },
  { id: "c-respondida", contactId: "k2", status: "OPEN" },
  { id: "c-pendiente", contactId: "k3", status: "PENDING" },
];

/** Evalúa el where que arma list(): lo que no entiende, lo DENUNCIA (un verde ciego no sirve). */
function cumple(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
  for (const [campo, cond] of Object.entries(where)) {
    const valor = row[campo];
    if (cond && typeof cond === "object") {
      const ops = Object.keys(cond as object);
      if (ops.length === 1 && ops[0] === "in") {
        if (!(cond as { in: unknown[] }).in.includes(valor)) return false;
        continue;
      }
      throw new Error(`el evaluador no entiende ${campo}=${JSON.stringify(cond)}`);
    }
    if (valor !== cond) return false;
  }
  return true;
}

function makePrisma(esperan: string[]) {
  const consultas: { sql: string; valores: unknown[] }[] = [];
  const tx = {
    inboxView: { findUnique: async () => null },
    channelConnection: { findMany: async () => [] },
    conversation: {
      findMany: async ({ where }: any) =>
        CONVERSACIONES.filter((c) => cumple(c as any, where)).map((c) => ({
          ...c,
          channelConnectionId: null,
          unreadCount: 0,
          aiEnabled: true,
          assignedUserId: null,
          assignedTeamId: null,
          activeAgentId: null,
          lastMessagePreview: null,
          lastMessageAt: null,
          contact: { id: c.contactId, firstName: "A", lastName: null, profileName: null, phone: "1", country: null, blocked: false, ctwaClid: null, adId: null, attributes: null },
        })),
    },
    tag: { findMany: async () => [] },
    tagAssignment: { findMany: async () => [] },
    organizationUser: { findMany: async () => [] },
    team: { findMany: async () => [] },
    agent: { findMany: async () => [] },
    $queryRaw: async (strings: TemplateStringsArray, ...valores: unknown[]) => {
      const sql = strings.join("$?");
      consultas.push({ sql, valores });
      // La de las etapas también pasa por acá: solo la de «esperando» devuelve ids.
      return /CROSS JOIN LATERAL/.test(sql) ? esperan.map((id) => ({ id })) : [];
    },
  };
  const prisma: any = { withTenant: (_org: string, fn: any) => fn(tx), admin: {} };
  return { prisma, tx, consultas };
}

const ctx: RequestContext = { userId: "u1", organizationId: "org-7", roleCode: "owner", permissions: ["inbox:read"] };
const controlador = (prisma: any) => new ConversationsController(prisma, {} as any, {} as any);

/** list() recibe los filtros POSICIONALES; `waiting` es el 14.º (el último). */
function listar(c: ConversationsController, p: { status?: string; waiting?: string } = {}) {
  return runWithContext(ctx, () =>
    c.list(p.status, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, p.waiting),
  ) as Promise<{ items: { id: string }[] }>;
}
const ids = (r: { items: { id: string }[] }) => r.items.map((i) => i.id).sort();

describe("?waiting=1 — las conversaciones que esperan respuesta", () => {
  it("trae SOLO las que devuelve la consulta (abiertas y pendientes por igual)", async () => {
    const { prisma } = makePrisma(["c-espera", "c-pendiente"]);
    expect(ids(await listar(controlador(prisma), { waiting: "1" }))).toEqual(["c-espera", "c-pendiente"]);
  });

  it("si no espera ninguna, la lista sale VACÍA (no «todas»)", async () => {
    const { prisma } = makePrisma([]);
    expect((await listar(controlador(prisma), { waiting: "1" })).items).toEqual([]);
  });

  it("sin el parámetro no cambia nada: ni consulta extra ni filtro", async () => {
    const { prisma, consultas } = makePrisma(["c-espera"]);
    expect(ids(await listar(controlador(prisma)))).toEqual(["c-espera", "c-pendiente", "c-respondida"]);
    expect(consultas.filter((q) => /CROSS JOIN LATERAL/.test(q.sql))).toEqual([]);
  });

  it("se combina con el estado: `status=pending&waiting=1` no trae las abiertas", async () => {
    const { prisma } = makePrisma(["c-espera", "c-pendiente"]);
    expect(ids(await listar(controlador(prisma), { status: "pending", waiting: "1" }))).toEqual(["c-pendiente"]);
  });
});

describe("la consulta de «esperando» dice lo que tiene que decir", () => {
  async function sqlDe() {
    const { tx, consultas } = makePrisma([]);
    await idsEsperandoRespuesta(tx as any, "org-7");
    expect(consultas).toHaveLength(1);
    return consultas[0]!;
  }

  it("filtra por la organización de forma EXPLÍCITA (no confía en el RLS) y con parámetro", async () => {
    const q = await sqlDe();
    expect(q.sql).toMatch(/WHERE c\.organization_id = \$\?/);
    expect(q.valores).toEqual(["org-7"]);
    expect(q.sql).toMatch(/m\.organization_id = c\.organization_id/);
  });

  it("mira el ÚLTIMO mensaje y exige que sea del cliente, en una conversación no cerrada", async () => {
    const q = await sqlDe();
    expect(q.sql).toMatch(/ORDER BY m\.created_at DESC\s+LIMIT 1/);
    expect(q.sql).toMatch(/ultimo\.direction = 'INBOUND'/);
    expect(q.sql).toMatch(/c\.status <> 'CLOSED'/);
  });

  it("lo que el cliente NO recibió no cuenta como respuesta: nota interna, sugerencia sin aprobar, envío fallido", async () => {
    const q = await sqlDe();
    expect(q.sql).toMatch(/m\.visibility = 'PUBLIC'/);
    expect(q.sql).toMatch(/m\.status NOT IN \('SUGGESTED', 'FAILED'\)/);
  });

  it("una reacción o una tarjeta de sistema no es un mensaje que espere respuesta", async () => {
    const q = await sqlDe();
    expect(q.sql).toMatch(/m\.type NOT IN \('SYSTEM', 'NOTE', 'REACTION'\)/);
  });

  it("los valores de los enums existen en el esquema (un valor inventado revienta en Postgres)", () => {
    const schema = readFileSync(join(__dirname, "..", "..", "..", "packages", "database", "prisma", "schema.prisma"), "utf8");
    const enumDe = (nombre: string) =>
      (new RegExp(`enum ${nombre} \\{([^}]*)\\}`).exec(schema)?.[1] ?? "")
        .split("\n")
        .map((l) => l.trim().split(/\s/)[0])
        .filter((l) => /^[A-Z_]+$/.test(l ?? ""));
    expect(enumDe("MessageStatus")).toEqual(expect.arrayContaining(["SUGGESTED", "FAILED"]));
    expect(enumDe("MessageType")).toEqual(expect.arrayContaining(["SYSTEM", "NOTE", "REACTION"]));
    expect(enumDe("MessageVisibility")).toContain("PUBLIC");
    expect(enumDe("MessageDirection")).toContain("INBOUND");
    expect(enumDe("ConversationStatus")).toContain("CLOSED");
  });
});

describe("firma de list()", () => {
  it("`waiting` es el ÚLTIMO parámetro (el 14.º): los posicionales de antes no se corren", () => {
    const src = readFileSync(join(__dirname, "..", "src", "conversations", "conversations.controller.ts"), "utf8");
    const firma = /async list\(([\s\S]*?)\n  \) \{/.exec(src)?.[1] ?? "";
    const nombres = [...firma.matchAll(/@Query\("([^"]+)"\)/g)].map((m) => m[1]);
    expect(nombres.at(-1)).toBe("waiting");
    expect(nombres).toHaveLength(14);
    expect(nombres[9]).toBe("channel");
  });
});
