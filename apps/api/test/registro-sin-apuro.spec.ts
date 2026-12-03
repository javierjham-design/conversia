import { describe, expect, it } from "vitest";
import { AuthService, TX_DEL_REGISTRO } from "../src/auth/auth.service";

/**
 * El registro con la base cargada: dos visitantes recibieron «Error interno del servidor» en la
 * prueba funcional del 3-dic-2026 porque su transacción tardó 9 y 11 s contra el tope de 5 s por
 * defecto. Se prueba la LLAMADA (con qué opciones se abre la transacción), no el texto del archivo.
 */
function servicio() {
  const abiertas: unknown[] = [];
  const admin: any = {
    draftSession: { findUnique: async () => null },
    user: { findUnique: async () => null },
    organization: { findUnique: async () => null },
    plan: { findUnique: async () => ({ id: "p_free", code: "free", active: true }) },
    pendingPurchase: { findUnique: async () => null },
    platformSetting: { findUnique: async () => null },
    $transaction: async (_fn: unknown, opciones?: unknown) => {
      abiertas.push(opciones);
      // Se corta acá: lo que importa es CÓMO se abrió, no lo que hace adentro.
      throw new Error("fin de la prueba");
    },
  };
  const service = new AuthService({ admin } as any, {} as any, {} as any, { capi: { add: async () => undefined } } as any, {} as any);
  return { service, abiertas };
}

describe("el registro no se cae por lentitud de la base", () => {
  it("la transacción del registro se abre con un margen propio, no con los 5 s por defecto", async () => {
    const { service, abiertas } = servicio();
    await expect(
      service.register({ email: "a@b.cl", password: "x".repeat(12), name: "Ana", organizationName: "Barbería Ana", brand: "tubot" }),
    ).rejects.toThrow("fin de la prueba");
    expect(abiertas).toHaveLength(1);
    expect(abiertas[0]).toBe(TX_DEL_REGISTRO);
  });

  it("el margen alcanza para lo que se midió con carga (11 s) y deja esperar una conexión libre", () => {
    expect(TX_DEL_REGISTRO.timeout).toBeGreaterThanOrEqual(15_000);
    expect(TX_DEL_REGISTRO.maxWait).toBeGreaterThan(2_000);
  });
});
