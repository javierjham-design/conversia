import { describe, expect, it, vi } from "vitest";

/**
 * M3 — una cuenta SUSPENDIDA queda en solo lectura (402 en toda escritura), y eso incluía pedir
 * ayuda: el formulario de soporte rebotaba igual que todo lo demás. Justo la cuenta que más
 * necesita a una persona («pagué y sigo suspendido» es un error NUESTRO) se quedaba sin ninguna
 * salida. Pedir ayuda y marcar un aviso como leído no operan el negocio; el resto sigue cerrado.
 */

vi.mock("../src/tenancy/context", () => ({ getContext: () => ({ organizationId: "org-suspendida" }) }));
vi.mock("@conversia/database", () => ({
  getAdminPrisma: () => ({ organization: { findUnique: async () => ({ status: "SUSPENDED" }) } }),
}));

import { BillingSuspensionGuard } from "../src/tenancy/billing-suspension.guard";

const peticion = (method: string, url: string) =>
  ({ switchToHttp: () => ({ getRequest: () => ({ method, originalUrl: url, url }) }) }) as never;

describe("M3 — suspendida: se puede pedir ayuda, no operar", () => {
  const guard = new BillingSuspensionGuard();

  it("el formulario de soporte pasa (crear y seguir el caso)", async () => {
    await expect(guard.canActivate(peticion("POST", "/support"))).resolves.toBe(true);
    await expect(guard.canActivate(peticion("POST", "/support/messages"))).resolves.toBe(true);
  });

  it("marcar un aviso como leído pasa", async () => {
    await expect(guard.canActivate(peticion("POST", "/notifications/read"))).resolves.toBe(true);
  });

  it("todo lo demás sigue en 402 (el panel queda en solo lectura de verdad)", async () => {
    for (const url of ["/assistant/message", "/notifications/preferences", "/services", "/supporters"]) {
      await expect(guard.canActivate(peticion("POST", url)), url).rejects.toMatchObject({ status: 402 });
    }
  });
});
