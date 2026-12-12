import { describe, expect, it } from "vitest";
import { leerComoTenant } from "@conversia/database";

/**
 * LECTURAS DE TENANT EN UNA SOLA IDA (prelanzamiento, 12-dic-2026).
 *
 * `leerComoTenant` manda el contexto de RLS y las consultas en UNA transacción por lotes. Lo que
 * no puede fallar: que el `set_config('app.org_id', …)` vaya PRIMERO y dentro del MISMO lote (si no,
 * RLS no filtra o no deja ver nada), y que devuelva los resultados de las consultas en su orden,
 * sin el del `set_config`. Que RLS aísle de verdad con esto lo prueba la ola e7 contra Postgres.
 */
function clienteFalso() {
  const lotes: unknown[][] = [];
  const client: any = {
    $queryRaw: (partes: TemplateStringsArray, ...valores: unknown[]) => ({ sql: partes.join("?"), valores }),
    $transaction: async (lote: unknown[]) => {
      lotes.push(lote);
      return lote.map((_, i) => (i === 0 ? [{ set_config: "x" }] : `resultado ${i}`));
    },
    conversation: { findUnique: () => "consulta conversación" },
    message: { findMany: () => "consulta mensajes" },
  };
  return { client, lotes };
}

describe("leerComoTenant", () => {
  it("manda el set_config de la org PRIMERO y en el mismo lote que las consultas", async () => {
    const { client, lotes } = clienteFalso();
    await leerComoTenant("org_1", (db: any) => [db.conversation.findUnique(), db.message.findMany()] as const, client);
    expect(lotes).toHaveLength(1);
    const [primera, ...resto] = lotes[0]!;
    expect(primera).toEqual({ sql: "SELECT set_config('app.org_id', ?, true)", valores: ["org_1"] });
    expect(resto).toEqual(["consulta conversación", "consulta mensajes"]);
  });

  it("devuelve los resultados de las consultas en su orden, sin el del set_config", async () => {
    const { client } = clienteFalso();
    const r = await leerComoTenant("org_1", (db: any) => [db.conversation.findUnique(), db.message.findMany()] as const, client);
    expect(r).toEqual(["resultado 1", "resultado 2"]);
  });

  it("sin organización no consulta nada", async () => {
    const { client, lotes } = clienteFalso();
    await expect(leerComoTenant("", () => [] as const, client)).rejects.toThrow(/organizationId requerido/);
    expect(lotes).toEqual([]);
  });
});
