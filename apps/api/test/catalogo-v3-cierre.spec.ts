import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * QA DE CIERRE DEL CATÁLOGO v3 (§7) — las tres piezas de dinero que no se pueden probar solas.
 *
 * Las reglas del catálogo v3 tienen sus pruebas con fixtures (el catálogo, la vigencia, el motor
 * recurrente, la recarga por plan, la compra sin cuenta). Lo que queda sin cubrir son tres
 * CABLEADOS dentro de métodos privados de controladores, que no se pueden instanciar en un test
 * unitario y que si se rompen no fallan: cobran mal, y eso se descubre en la cuenta del banco.
 *
 *   1. **`subAmount` respeta el precio sellado.** No lo hacía: a la misma organización el motor
 *      recurrente le cobraba su precio de grandfathering y «Pagar ahora» de la pantalla le
 *      cobraba el precio nuevo del plan. Con v3 la diferencia es de $10.000.
 *   2. **El webhook de una compra sin cuenta es idempotente.** Flow reenvía los avisos; sin sello
 *      y sin la guarda de estado, el segundo aviso vuelve a mandar el correo del enlace (y, el día
 *      que ese camino acredite algo, lo acreditaría dos veces).
 *   3. **El token de compra se consume de forma atómica.** Es lo único que impide que dos
 *      registros simultáneos reclamen el mismo plan pagado. Verificado además contra Postgres
 *      real: sin la guarda del `where`, las dos reclamaciones ganan.
 *
 * Es un guardián de FUENTE a propósito: lo que hay que proteger es que el cableado siga ahí.
 */

const raiz = join(__dirname, "..", "..", "..");
const leer = (p: string) => readFileSync(join(raiz, p), "utf8").replace(/\r\n/g, "\n");

const billing = leer("apps/api/src/billing/billing.controller.ts");
const auth = leer("apps/api/src/auth/auth.service.ts");

/**
 * El fuente SIN comentarios.
 *
 * Hace falta: un comentario que EXPLICA por qué algo no está —«SIN `trial`: ya pagó»— contiene la
 * palabra que el test busca, y el guardián se caería por su propia documentación. El primer
 * intento de este archivo falló exactamente así.
 */
const sinComentarios = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

function trozo(src: string, desdeTxt: string, hastaTxt: string, nombre: string): string {
  const desde = src.indexOf(desdeTxt);
  expect(desde, `no se encontró el inicio de ${nombre}`).toBeGreaterThan(-1);
  const hasta = src.indexOf(hastaTxt, desde + 1);
  expect(hasta, `no se encontró el final de ${nombre}`).toBeGreaterThan(desde);
  const t = src.slice(desde, hasta);
  expect(t.length, `la rebanada de ${nombre} salió vacía`).toBeGreaterThan(150);
  return t;
}

describe("1. el monto a cobrar respeta el precio SELLADO", () => {
  const fn = trozo(billing, "  private subAmount(", "  private async flowCfg()", "subAmount");

  it("mira el precio sellado DE LA SUSCRIPCIÓN", () => {
    // No basta con que el nombre aparezca: el valor tiene que venir de `sub`. La primera versión
    // de esta prueba solo buscaba la palabra `lockedPriceClp`, y una mutación que dejaba
    // `const lockedClp = null` pasaba igual — el guardián comprobaba la forma y no el origen.
    expect(fn).toMatch(/const lockedClp = sub\?\.lockedPriceClp/);
    expect(fn).toMatch(/const lockedUsd = sub\?\.lockedPriceUsd/);
    expect(fn).toMatch(/Number\(sub\.lockedPriceClp\)/);
  });

  it("el sello manda en la cadencia MENSUAL y el precio vigente en la anual", () => {
    // La anual no se sella (el `priceClpYearly` del plan es el que rige). Si el sello se aplicara
    // ahí, un cliente anual quedaría pagando para siempre el precio de su primer año.
    expect(fn).toMatch(/yearly && plan\.priceClpYearly != null \? Number\(plan\.priceClpYearly\) : lockedClp \?\?/);
  });

  it("y los dos llamadores le pasan la suscripción", () => {
    // Sin eso el sello no llega y la función no puede respetarlo, aunque sepa cómo.
    const veces = (billing.match(/this\.subAmount\(plan, sub\.interval, currency, org, sub\)/g) ?? []).length;
    expect(veces, "«confirmar tarjeta» y «pagar ahora» tienen que pasar la suscripción").toBe(2);
  });
});

describe("2. el webhook de una compra sin cuenta no acredita ni avisa dos veces", () => {
  const rama = trozo(billing, "if (compraPrevia) {", "if (meta.organizationId && meta.planCode) {", "rama pre-");

  it("va ANTES de la rama de tenant", () => {
    // Una compra previa no tiene `organizationId`, así que si la rama de tenant fuera primero
    // nunca llegaría acá — y la compra quedaría pagada en la pasarela y PENDING en la base.
    expect(billing.indexOf("if (compraPrevia) {")).toBeGreaterThan(-1);
    expect(billing.indexOf("if (compraPrevia) {")).toBeLessThan(
      billing.indexOf("if (meta.organizationId && meta.planCode) {"),
    );
  });

  it("pasa por el sello del webhook", () => {
    // Flow reenvía callbacks del mismo token.
    expect(rama).toContain("this.conSello(");
    expect(rama).toContain("flow.precompra");
  });

  it("valida el MONTO antes de marcar pagada", () => {
    expect(rama).toContain("amountMismatch");
    // Y un monto que no calza no deja la compra como un checkout abandonado.
    expect(rama).toContain("REFUND_REQUESTED");
  });

  it("y el marcado exige que siga PENDING: el segundo aviso no reenvía el correo", () => {
    const marca = trozo(billing, "private async marcarCompraPagada(", "private async emitPurchaseEvent(", "marcarCompraPagada");
    expect(marca).toMatch(/where:\s*\{\s*token,\s*status:\s*"PENDING"\s*\}/);
    expect(marca).toContain("if (r.count !== 1) return");
  });

  it("dispara el evento Purchase con los datos que Meta necesita (M1)", () => {
    const marca = trozo(billing, "private async marcarCompraPagada(", "private async emitPurchaseEvent(", "marcarCompraPagada");
    expect(marca).toContain("emitPurchaseEvent");
    // La referencia del hecho es el `commerceOrder`, que es único: de ahí sale el `event_id` que
    // hace el evento deduplicable del lado de Meta. Sin él, un reenvio cuenta la venta dos veces
    // en el informe de la campaña.
    expect(marca).toContain("commerceOrder: compra.commerceOrder");
    expect(marca).toContain("ctwaClid");
    // Y el `fbc` del CLIC, no uno reconstruido con la hora del pago.
    expect(marca).toContain("compra.fbc ??");
  });

  it("y ese evento va por el camino SIN cuenta, que no busca una organización", () => {
    // En este punto no hay organización: la plata entró y la persona recién va a registrarse.
    // Por el camino normal, el emisor buscaría la marca de una org que no existe, caería al
    // default `tubot` y la venta no se mediría nunca.
    const emision = trozo(billing, "private async emitPurchaseEvent(", "/** Valida un cupón", "emitPurchaseEvent");
    expect(emision).toContain("informarCompraSinCuenta");
    expect(emision).not.toContain("informarHitoCapiApi");
  });
});

describe("3. el token de compra se consume de forma ATÓMICA", () => {
  const registro = trozo(auth, "if (planComprado && finDelPeriodoComprado) {", "} else if (v2Mode && v2TrialPlan) {", "registro pagado");

  it("usa un `updateMany` condicional, no un read-then-write", () => {
    // Leer y después escribir deja una ventana en la que dos registros simultáneos reclaman el
    // mismo plan pagado. Verificado contra Postgres real: sin estas guardas ganan los dos.
    expect(registro).toContain("pendingPurchase.updateMany");
    expect(registro).toMatch(/status:\s*"PAID"/);
    expect(registro).toMatch(/registeredOrgId:\s*null/);
    expect(registro).toContain("reclamada.count !== 1");
  });

  it("la suscripción nace ACTIVE con el precio sellado al que pagó", () => {
    expect(registro).toMatch(/status:\s*"ACTIVE"/);
    expect(registro).toContain("lockedPriceClp: planComprado.priceClp");
  });

  it("el período se cuenta desde el REGISTRO, no desde el pago", () => {
    // El tiempo que la persona tardó en crear su cuenta no se le descuenta de lo que compró.
    expect(auth).toContain("finDelPeriodo(now, planComprado as never");
  });

  it("y la cuenta NO nace con prueba encima", () => {
    // Con el ciclo de prueba activo, a los 7 días se le avisa que «se termina su prueba» con el
    // período pagado corriendo, y el tick podría pausarle el bot.
    // Solo la RAMA de la compra: el ternario completo contiene además la rama de TuBot, que sí
    // lleva prueba con todo derecho. Mirar el ternario entero haría fallar el test por el camino
    // correcto de otra marca.
    const rama = sinComentarios(trozo(auth, "settings: (planComprado && finDelPeriodoComprado", ": v2Mode", "rama pagada de settings"));
    expect(rama).toContain("validUntil: finDelPeriodoComprado.toISOString()");
    expect(rama).not.toMatch(/\btrial\b/);
    // Y lleva el consentimiento y la atribución que venían con la compra.
    expect(rama).toContain("autoRecharge");
    expect(rama).toContain("atribucion");
  });
});
