import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * LA REGLA DE LA RECARGA ESTÁ CABLEADA EN LOS CINCO SITIOS DE DINERO.
 *
 * `elegirRecarga` / `esLaRecargaDelCliente` están probadas aparte, con fixtures. Pero una regla
 * correcta que nadie llama no protege nada, y acá el agujero es concreto: las tres recargas del
 * catálogo v3 son de 400 créditos y lo único que cambia es el precio ($34.990 el Mensual y el
 * Bimestral, $24.990 el Trimestral). Un cliente del Mensual que consiga comprar la del
 * Trimestral se lleva **los mismos 400 créditos por $10.000 menos**, y para intentarlo solo
 * tiene que escribir el código a mano en la API: la pantalla filtra, pero la pantalla no decide.
 *
 * Este guardián es de nivel de FUENTE a propósito. Lo que hay que proteger no es una función
 * pura —esa ya tiene sus pruebas— sino que los cinco caminos sigan preguntándole a ella:
 *
 *   1. la compra manual (`POST /billing/buy-package`),
 *   2. el webhook que acredita (`creditPackage`),
 *   3. la pantalla de cobros (`GET /billing/wallet`),
 *   4. la configuración de la recarga automática (`GET /billing/auto-recharge`),
 *   5. el worker que la cobra (`auto-recharge.ts` + su puerto).
 *
 * Si alguien vuelve a resolver la recarga por su cuenta en uno de ellos —leyendo el `packCode`
 * guardado, o tomando «el primer pack activo»— los cinco dejan de contestar lo mismo y el
 * agujero vuelve sin que ninguna prueba de comportamiento se caiga.
 */

const raiz = join(__dirname, "..", "..", "..");
const leer = (p: string) => readFileSync(join(raiz, p), "utf8").replace(/\r\n/g, "\n");

const billing = leer("apps/api/src/billing/billing.controller.ts");
const workerAuto = leer("apps/worker/src/auto-recharge.ts");
const workerPort = leer("apps/worker/src/auto-recharge-port.ts");

/** Rebanada de un archivo entre dos marcas, para mirar UN camino y no todo el controlador. */
function trozo(src: string, desdeTxt: string, hastaTxt: string, nombre: string): string {
  const desde = src.indexOf(desdeTxt);
  expect(desde, `no se encontró el inicio de ${nombre}`).toBeGreaterThan(-1);
  const hasta = src.indexOf(hastaTxt, desde + 1);
  expect(hasta, `no se encontró el final de ${nombre}`).toBeGreaterThan(desde);
  const t = src.slice(desde, hasta);
  expect(t.length, `la rebanada de ${nombre} salió vacía`).toBeGreaterThan(200);
  return t;
}

describe("la compra manual rechaza la recarga de otro plan", () => {
  const compra = trozo(billing, '@Post("buy-package")', "/** Valida un cupón", "buy-package");

  it("le pregunta a la regla compartida, con el monto", () => {
    expect(compra).toContain("recargaDelPlan(");
    expect(compra).toContain("esLaRecargaDelCliente(");
    // El MONTO se compara también: un código correcto a otro precio es un pago que no
    // corresponde a lo que se iba a vender.
    expect(compra).toMatch(/montoClp:\s*Number\(pkg\.priceClp\)/);
  });

  it("y rechaza con un mensaje que dice cuál es la suya", () => {
    expect(compra).toContain("explicarRecargaInvalida(");
    expect(compra).toContain("BadRequestException");
  });
});

describe("el webhook acredita pero AVISA si no es la del plan", () => {
  const webhook = trozo(billing, "private async creditPackage(", "private async creditConversationPackage", "creditPackage");

  it("vuelve a preguntarle a la regla en el momento de acreditar", () => {
    expect(webhook).toContain("recargaDelPlan(");
    expect(webhook).toContain("esLaRecargaDelCliente(");
  });

  it("NO rechaza el pago: levanta una excepción de operación", () => {
    // Rechazar acá reintroduce el defecto que el propio archivo documenta —pagar y no recibir
    // nada, sin factura y sin rastro— por un caso que además es legítimo: cambiar de plan entre
    // el checkout y la confirmación. Lo que no puede pasar es que nadie se entere.
    expect(webhook).toContain("recarga_de_otro_plan");
    expect(webhook).toContain("raiseException");
    // Ningún `throw` en la rama de la recarga: el cliente ya pagó.
    const rama = webhook.slice(webhook.indexOf('if (pkg.type === "credit")'));
    expect(rama).not.toContain("throw new BadRequestException");
  });
});

describe("las dos pantallas ofrecen UNA sola recarga: la del plan", () => {
  it("la bolsa (`GET /billing/wallet`)", () => {
    const wallet = trozo(billing, '@Get("wallet")\n  async wallet()', '@Post("checkout")', "wallet");
    expect(wallet).toContain("recargaDelPlan(");
    // Y ya no calcula bonos para créditos: las tres son de 400 y un «+40%» mandaría al cliente
    // a cambiar de PLAN creyendo que se lleva más créditos.
    expect(wallet).toMatch(/type === "credit"\s*\?/);
  });

  it("la recarga automática (`GET /billing/auto-recharge`)", () => {
    const auto = trozo(billing, '@Get("auto-recharge")', '@Put("auto-recharge")', "auto-recharge GET");
    expect(auto).toContain("recargaDelPlan(");
    // El texto del consentimiento lo redacta el SERVIDOR, no la pantalla.
    expect(auto).toContain("textoDeConsentimiento(");
  });
});

describe("el worker cobra la recarga del PLAN, no la del código guardado", () => {
  it("resuelve por organización, no por `cfg.packCode`", () => {
    // `settings.autoRecharge.packCode` es una preferencia guardada que queda vieja cuando el
    // cliente cambia de plan, y cobrar por un código viejo es cobrarle el precio de un plan que
    // ya no tiene.
    expect(workerAuto).toContain("port.recargaDe(c.organizationId)");
    expect(workerAuto).not.toContain("port.packOf(");
  });

  it("y el puerto usa la MISMA función pura que la API", () => {
    // Un espejo copiado a mano es como el tope de recargas terminó valiendo una cosa en la
    // pantalla y otra en el cobro.
    expect(workerPort).toContain("elegirRecarga(");
    expect(workerPort).toContain('from "@conversia/agents"');
  });
});

describe("el consentimiento NO se infiere del lado del servidor", () => {
  const activar = trozo(billing, "private async activarRecargaAlPagar(", "/** Valida un cupón", "activarRecargaAlPagar");

  it("exige `enabled === true` explícito", () => {
    // La casilla va pre-marcada en la PANTALLA. Si el servidor lo infiriera, una pantalla con un
    // bug —o una llamada directa a la API— dejaría autorizados cobros a una tarjeta por omisión.
    expect(activar).toContain("pedido?.enabled !== true");
  });

  it("guarda el TEXTO que se mostró y su versión", () => {
    // Lo que autoriza el cobro es qué decía la casilla, y el texto cambia. Un `consentAt` suelto
    // solo dice que dijo sí a algo.
    expect(activar).toContain("consentText");
    expect(activar).toContain("consentTextVersion");
    expect(activar).toContain("textoDeConsentimiento(");
  });

  it("el tope sale del plan que se está CONTRATANDO", () => {
    // No del que tiene ahora: viene de la prueba o de otro plan, y el precio de la recarga
    // cambia con el plan ($69.980 el Mensual y el Bimestral, $49.980 el Trimestral).
    expect(activar).toContain("recargaDeUnPlan(");
    expect(activar).toContain("topeMensualPorDefecto(");
  });
});
