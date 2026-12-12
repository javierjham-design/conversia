import { describe, expect, it } from "vitest";
import { NotFoundException } from "@nestjs/common";
import { ConversationsController } from "../src/conversations/conversations.controller";
import { runWithContext, type RequestContext } from "../src/tenancy/context";

/**
 * ABRIR UN HILO DE LA BANDEJA EN UNA SOLA IDA A LA BASE (prelanzamiento, 12-dic-2026).
 *
 * La prueba de carga e7 (20 personas en la bandeja) dejaba el pool entero «idle in transaction»
 * y el p95 de abrir un hilo en 926 ms. El endpoint ahora va por `leerComoTenant` (lote) y solo abre
 * una transacción interactiva si hay autores humanos cuyo nombre buscar. Acá: que lea con la org
 * del contexto, que marque leída en el mismo lote, que devuelva 404 si no la ve, y que no abra la
 * transacción interactiva cuando no hace falta.
 */
const ctx: RequestContext = { userId: "u1", organizationId: "org-7", roleCode: "owner", permissions: ["inbox:read"] };

function prismaFalso(fila: { conversation: unknown; mensajes: unknown[] }) {
  const llamadas = { lotes: [] as { org: string; consultas: unknown[] }[], interactivas: [] as string[] };
  const db: any = {
    conversation: {
      findUnique: (args: unknown) => ({ q: "conversation.findUnique", args }),
      updateMany: (args: unknown) => ({ q: "conversation.updateMany", args }),
    },
    message: { findMany: (args: unknown) => ({ q: "message.findMany", args }) },
  };
  const prisma: any = {
    leerComoTenant: async (org: string, consultas: (db: unknown) => readonly unknown[]) => {
      const qs = consultas(db);
      llamadas.lotes.push({ org, consultas: [...qs] });
      return [fila.conversation, [...fila.mensajes], { count: 1 }];
    },
    withTenant: async (org: string, fn: (tx: unknown) => unknown) => {
      llamadas.interactivas.push(org);
      return fn({ organizationUser: { findMany: async () => [{ userId: "u9", user: { id: "u9", name: "Camila" } }] } });
    },
  };
  return { prisma, llamadas };
}

const conv = { id: "c1", unreadCount: 3, contact: { id: "k1", attributes: { avatarUrl: "https://x/y.jpg" } } };
const msg = (id: string, extra: Record<string, unknown> = {}) => ({ id, conversationId: "c1", authorUserId: null, payload: {}, type: "TEXT", ...extra });
const abrir = (prisma: unknown, full?: string) => runWithContext(ctx, () => new ConversationsController(prisma as never, {} as never, {} as never).messages("c1", full));

describe("GET /conversations/:id/messages en un lote", () => {
  it("lee con la org del CONTEXTO y marca leída en el mismo lote", async () => {
    const { prisma, llamadas } = prismaFalso({ conversation: conv, mensajes: [msg("m2"), msg("m1")] });
    await abrir(prisma);
    expect(llamadas.lotes).toHaveLength(1);
    expect(llamadas.lotes[0]!.org).toBe("org-7");
    expect(llamadas.lotes[0]!.consultas).toEqual([
      { q: "conversation.findUnique", args: { where: { id: "c1" }, include: { contact: true } } },
      { q: "message.findMany", args: { where: { conversationId: "c1" }, orderBy: { createdAt: "desc" }, take: 300 } },
      { q: "conversation.updateMany", args: { where: { id: "c1", unreadCount: { gt: 0 } }, data: { unreadCount: 0 } } },
    ]);
  });

  it("devuelve los mensajes en orden cronológico y la conversación ya leída", async () => {
    const { prisma } = prismaFalso({ conversation: conv, mensajes: [msg("m2"), msg("m1")] });
    const r = await abrir(prisma);
    expect(r.messages.map((m: { id: string }) => m.id)).toEqual(["m1", "m2"]);
    expect(r.conversation.unreadCount).toBe(0);
    expect(r.conversation.contact.avatarUrl).toBe("https://x/y.jpg");
  });

  it("sin autores humanos NO abre transacción interactiva", async () => {
    const { prisma, llamadas } = prismaFalso({ conversation: conv, mensajes: [msg("m1")] });
    await abrir(prisma);
    expect(llamadas.interactivas).toEqual([]);
  });

  it("con autores humanos busca sus nombres (una transacción, con la org del contexto)", async () => {
    const { prisma, llamadas } = prismaFalso({ conversation: conv, mensajes: [msg("m1", { authorUserId: "u9" })] });
    const r = await abrir(prisma);
    expect(llamadas.interactivas).toEqual(["org-7"]);
    expect(r.messages[0].authorName).toBe("Camila");
  });

  it("si la conversación no se ve (no existe o es de otra org, RLS) → 404", async () => {
    const { prisma } = prismaFalso({ conversation: null, mensajes: [] });
    await expect(abrir(prisma)).rejects.toBeInstanceOf(NotFoundException);
  });

  it("?full=1 sigue pidiendo la conversación completa", async () => {
    const { prisma, llamadas } = prismaFalso({ conversation: conv, mensajes: [] });
    await abrir(prisma, "1");
    expect((llamadas.lotes[0]!.consultas[1] as { args: { take: number } }).args.take).toBe(5000);
  });
});
