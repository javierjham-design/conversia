import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { derivarPrecios, porMesQueSePuedeAnunciar, type Plan } from "@/lib/precios-nucleo";

/**
 * LA PÁGINA DE PRECIOS NO ESCRIBE NINGÚN PRECIO.
 *
 * Es la regla que el 3-nov se rompió en la portada: sirvió «Desde $24.990 al mes» durante horas
 * con el plan activo cobrando $18.900, porque el precio lo pedía solo el navegador y el HTML
 * prerenderizado llevaba el respaldo. Y el HTML es lo que indexa Google y lo que abre el revisor
 * de anuncios de Meta.
 *
 * Acá se vigilan las dos mitades de eso:
 *
 *  1. **El fuente no tiene cifras.** Un precio escrito a mano en la página queda mintiendo en el
 *     primer cambio de catálogo, y el día del go-live nadie se acuerda de esta línea.
 *  2. **Sin catálogo confirmado no hay precios.** Mostrar el respaldo como si fuera el precio
 *     vigente es exactamente lo que pasó en noviembre.
 *
 * La página es un componente de SERVIDOR, así que no se puede renderizar en un test unitario sin
 * montar Next. Lo que sí se puede —y es donde está el riesgo— es mirar su fuente y probar la
 * derivación que la alimenta.
 */

const RAIZ = join(__dirname, "..", "..");
const leer = (rel: string) => readFileSync(join(RAIZ, rel), "utf8").replace(/\r\n/g, "\n");

/** El fuente SIN comentarios: un comentario que nombra un precio viejo no es una promesa. */
const sinComentarios = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

const pagina = sinComentarios(leer("app/precios/page.tsx"));
const formulario = sinComentarios(leer("app/precios/comprar-plan.tsx"));

describe("la página no escribe precios ni cantidades del catálogo", () => {
  it("no aparece ninguna cifra de peso en el fuente", () => {
    // Cualquier `$12.345` o `12.990` escrito es un precio que el catálogo no controla.
    const cifras = pagina.match(/\$\s?\d[\d.,]{2,}|\b\d{2}[.,]\d{3}\b/g) ?? [];
    expect(cifras, `cifras escritas a mano: ${cifras.join(", ")}`).toEqual([]);
  });

  it("tampoco los códigos de los planes", () => {
    // Un `conversia_creditos_trimestral` escrito acá deja de seguir al catálogo el día que el
    // dueño cambie cuál se destaca.
    expect(pagina).not.toMatch(/conversia_creditos_/);
  });

  it("ni la cantidad de créditos ni los días del período", () => {
    expect(pagina).not.toMatch(/\b(400|800|1200|1\.200)\s*cr[ée]ditos/i);
    expect(pagina).not.toMatch(/\b(30|60|90)\s*d[íi]as/);
  });

  it("lee el catálogo por el servidor, no por el navegador", () => {
    // Si lo pidiera el cliente, el HTML saldría con el respaldo — el defecto del 3-nov.
    expect(pagina).toContain("leerCatalogo");
    expect(pagina).toContain("export const revalidate");
    expect(pagina).not.toContain('"use client"');
  });

  it("el formulario de compra sí es de cliente, y manda la casilla explícita", () => {
    expect(formulario).toContain('"use client"');
    expect(formulario).toContain("/public/checkout");
    // El servidor no infiere el consentimiento: la casilla viaja en el cuerpo.
    expect(formulario).toContain("autoRecharge");
  });

  it("el texto de la casilla lo pone el SERVIDOR, no el formulario", () => {
    // Lo que vale ante un reclamo es lo que se mostró, y el servidor es quien lo guarda al
    // aceptar. Redactado acá, lo mostrado y lo guardado pueden decir montos distintos.
    expect(formulario).toContain("consentTexto");
    expect(formulario).not.toMatch(/cobra\s+\d/i);
    expect(formulario).not.toMatch(/Tope:/);
  });
});

describe("la derivación que alimenta la página", () => {
  const plan = (over: Partial<Plan> = {}): Plan => ({
    code: "conversia_creditos_base",
    name: "Mensual",
    priceClp: 34_990,
    periodDays: 30,
    highlight: false,
    recarga: { code: "conversia-rec-mensual", name: "Recarga", credits: 400, priceClp: 34_990 },
    features: { aiCreditsIncluded: 400 },
    ...over,
  });
  const TRES: Plan[] = [
    plan(),
    plan({ code: "conversia_creditos_bimestral", name: "Bimestral", priceClp: 69_990, periodDays: 60, features: { aiCreditsIncluded: 800 } }),
    plan({
      code: "conversia_creditos_trimestral",
      name: "Trimestral",
      priceClp: 74_990,
      periodDays: 90,
      highlight: true,
      features: { aiCreditsIncluded: 1200 },
      recarga: { code: "conversia-rec-trimestral", name: "Recarga", credits: 400, priceClp: 24_990 },
    }),
  ];

  it("con catálogo: tres tarjetas, en orden de período, con el destacado señalado", () => {
    const p = derivarPrecios(TRES[0], [], TRES);
    expect(p.planes.map((x) => x.periodDays)).toEqual([30, 60, 90]);
    expect(p.destacado?.name).toBe("Trimestral");
    expect(p.desdeElServidor).toBe(true);
  });

  it("el precio por mes y el ahorro los calcula la derivación, no la página", () => {
    const p = derivarPrecios(TRES[0], [], TRES);
    const tri = p.planes.find((x) => x.periodDays === 90)!;
    expect(Math.round(tri.porMesEquivalente)).toBe(24_997);
    expect(tri.ahorroVsMensual).toBe(29_980);
  });

  it("el BIMESTRAL no anuncia ahorro: cuesta $10 más que dos mensuales", () => {
    // Es el señuelo, a propósito. Un «ahorras -$10» en una tarjeta de precios es peor que nada.
    const p = derivarPrecios(TRES[0], [], TRES);
    expect(p.planes.find((x) => x.periodDays === 60)!.ahorroVsMensual).toBeNull();
  });

  it("el «al mes» de la tarjeta: la TABLA de los tres planes reales", () => {
    // Colgado del PERÍODO, el bimestral anunciaba «menos de $35.000 al mes» al lado de un
    // mensual de $34.990: se lee más barato y cuesta $10 más. Cuelga del ahorro.
    const p = derivarPrecios(TRES[0], [], TRES);
    const dicho = p.planes.map((x) => [x.name, porMesQueSePuedeAnunciar(x)]);
    expect(dicho).toEqual([
      ["Mensual", null],
      ["Bimestral", null],
      ["Trimestral", "Menos de $25.000 al mes"],
    ]);
  });

  it("y nunca escribe el precio redondo de un plan que ya no existe", () => {
    // $74.990 / 3 = $24.996,67. Redondeado hacia abajo daría «$24.990», que era el plan Base
    // retirado: verlo en la tarjeta haría pensar que sigue a la venta.
    const p = derivarPrecios(TRES[0], [], TRES);
    const tri = p.planes.find((x) => x.periodDays === 90)!;
    expect(porMesQueSePuedeAnunciar(tri)).not.toContain("24.990");
  });

  it("SIN catálogo confirmado no hay precio que mostrar", () => {
    // La página pinta el aviso de «estamos actualizando» en vez del respaldo. Es el defecto del
    // 3-nov: un respaldo mostrado como precio vigente.
    const p = derivarPrecios(null, [], null);
    expect(p.desdeElServidor).toBe(false);
    expect(p.basePrice).toBeNull();
    expect(p.baseIncluded).toBeNull();
    expect(p.planes).toEqual([]);
    expect(p.destacado).toBeNull();
  });

  it("con el catálogo de CONVERSACIONES tampoco inventa las tarjetas de v3", () => {
    // El respaldo de planes es del catálogo de CRÉDITOS. Usarlo con el modelo viejo activo es
    // justo lo que mezcló el precio de uno con los incluidos del otro.
    const v2: Plan = { code: "conversia_v2_base", priceClp: 18_900, features: { conversationsIncluded: 30 } };
    const p = derivarPrecios(v2, [], [v2]);
    expect(p.esCreditos).toBe(false);
    expect(p.planes).toEqual([]);
  });
});
