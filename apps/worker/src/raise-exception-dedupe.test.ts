import { describe, expect, it } from "vitest";
import { raiseException } from "@conversia/database";

/**
 * UNA EXCEPCIÓN POR CLAVE, AUNQUE LLEGUEN TREINTA A LA VEZ (prelanzamiento, 12-dic-2026).
 *
 * `raiseException` deduplicaba con «mirar si hay una abierta y, si no, crear». En la prueba de
 * carga, treinta turnos simultáneos del mismo cliente con un modelo sin tarifa miraron todos a la
 * vez, ninguno vio la abierta y quedaron dos o tres excepciones iguales por org. Ahora la mirada
 * y la creación van dentro de una transacción con un cerrojo de aviso por (org, tipo, clave).
 *
 * El cliente de acá imita lo que importa del cerrojo de Postgres: quien lo pide espera a que el
 * anterior TERMINE su transacción. Si el código soltara el cerrojo antes de crear (o no lo
 * pidiera), las treinta verían la cola vacía y la cuenta daría más de una.
 */
function clienteFalso() {
  const filas: { organizationId: string; type: string; dedupeKey: string | null; status: string }[] = [];
  const cerrojos = new Map<string, Promise<void>>();
  const sentencias: string[] = [];
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const tabla = {
    findFirst: async ({ where }: any) => {
      await tick();
      return filas.find((f) => f.organizationId === where.organizationId && f.type === where.type && f.dedupeKey === where.dedupeKey && where.status.in.includes(f.status)) ?? null;
    },
    create: async ({ data }: any) => {
      await tick();
      filas.push({ ...data, status: "open" });
      return data;
    },
  };
  const admin: any = {
    platformException: tabla,
    $transaction: async (fn: (tx: any) => Promise<unknown>) => {
      let soltar: () => void = () => undefined;
      let claveTomada: string | null = null;
      const tx = {
        platformException: tabla,
        $executeRaw: async (partes: TemplateStringsArray, ...valores: unknown[]) => {
          sentencias.push(partes.join("?"));
          const clave = String(valores[0]);
          while (cerrojos.has(clave)) await cerrojos.get(clave);
          cerrojos.set(clave, new Promise<void>((r) => (soltar = r)));
          claveTomada = clave;
          return 0;
        },
      };
      try {
        return await fn(tx);
      } finally {
        if (claveTomada) cerrojos.delete(claveTomada);
        soltar();
      }
    },
  };
  return { admin, filas, sentencias };
}

const exc = (org: string, key = "gpt-4o-mini-typo") => ({ organizationId: org, type: "modelo_sin_peso_de_credito", title: "x", severity: "critical" as const, dedupeKey: key });

describe("raiseException bajo concurrencia", () => {
  it("treinta a la vez con la misma clave dejan UNA excepción", async () => {
    const { admin, filas } = clienteFalso();
    const r = await Promise.all(Array.from({ length: 30 }, () => raiseException(admin, exc("org-a"))));
    expect(r.every(Boolean)).toBe(true);
    expect(filas).toHaveLength(1);
  });

  it("el cerrojo es por (org, tipo, clave): otra org u otra clave no esperan ni se pisan", async () => {
    const { admin, filas } = clienteFalso();
    await Promise.all([
      ...Array.from({ length: 10 }, () => raiseException(admin, exc("org-a"))),
      ...Array.from({ length: 10 }, () => raiseException(admin, exc("org-b"))),
      ...Array.from({ length: 10 }, () => raiseException(admin, exc("org-a", "otro-modelo"))),
    ]);
    expect(filas).toHaveLength(3);
  });

  it("pide el cerrojo de la transacción con la clave hasheada", async () => {
    const { admin, sentencias } = clienteFalso();
    await raiseException(admin, exc("org-a"));
    expect(sentencias[0]).toMatch(/pg_advisory_xact_lock\(hashtextextended\(\?, 0\)\)/);
  });

  it("con un cliente de transacción (sin $transaction) igual crea la excepción y deduplica en serie", async () => {
    const { admin, filas } = clienteFalso();
    const enTx = { platformException: admin.platformException };
    expect(await raiseException(enTx as never, exc("org-a"))).toBe(true);
    expect(await raiseException(enTx as never, exc("org-a"))).toBe(true);
    expect(filas).toHaveLength(1);
  });

  it("sin dedupeKey crea siempre, sin transacción", async () => {
    const { admin, filas, sentencias } = clienteFalso();
    await raiseException(admin, { organizationId: "org-a", type: "t", title: "x" });
    await raiseException(admin, { organizationId: "org-a", type: "t", title: "x" });
    expect(filas).toHaveLength(2);
    expect(sentencias).toHaveLength(0);
  });
});
