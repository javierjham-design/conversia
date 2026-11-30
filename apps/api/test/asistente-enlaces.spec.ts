import { describe, expect, it } from "vitest";

import { sanearEnlacesPropios } from "../src/assistant/enlaces";

/**
 * Guardián: el asistente no entrega un enlace de nuestro dominio que se inventó.
 *
 * El caso real (30-nov-2026, F4 con IA real y el modelo de producción). A «¿cómo recargo?» dio
 * los tres packs con sus precios exactos —ésos salen de la herramienta— y remató con
 * `[Pagar ahora](https://trafico.conversia.cl/cobros)`. Ese host no existe: no está en el
 * código, ni en la configuración, ni en el entorno del contenedor. En la pasada anterior se
 * había inventado otro distinto, así que no es una casualidad: `ofrecerRecarga` devuelve un
 * BOTÓN y ninguna URL, y el modelo rellena el hueco con algo verosímil.
 *
 * Y lo verosímil es lo peligroso: un dominio con nuestra marca que no es nuestro. Hoy no es de
 * nadie; mañana lo registra cualquiera.
 */

const PANEL = "https://app.conversia.cl";

describe("Enlaces del asistente", () => {
  it("reescribe al panel real un subdominio inventado nuestro, conservando la ruta", () => {
    const r = sanearEnlacesPropios("Te dejo el botón: [Pagar ahora](https://trafico.conversia.cl/cobros)", PANEL);
    expect(r.texto).toBe("Te dejo el botón: [Pagar ahora](https://app.conversia.cl/cobros)");
    expect(r.reescritos).toEqual(["trafico.conversia.cl → app.conversia.cl"]);
  });

  it("también fuera de un enlace markdown, y con la query intacta", () => {
    const r = sanearEnlacesPropios("Entra a https://pagos.conversia.cl/cobros?plan=base y listo", PANEL);
    expect(r.texto).toContain("https://app.conversia.cl/cobros?plan=base");
    expect(r.texto).toContain(" y listo");
  });

  it("no toca los hosts legítimos del panel (el literal, el apex y el www)", () => {
    for (const bueno of ["https://app.conversia.cl/cobros", "https://conversia.cl/precios", "https://www.conversia.cl/"]) {
      const r = sanearEnlacesPropios(`mira ${bueno}`, PANEL);
      expect(r.texto, `${bueno} no debería tocarse`).toContain(bueno);
      expect(r.reescritos).toEqual([]);
    }
  });

  it("NO toca los enlaces ajenos: Meta, el proveedor de pagos y el sitio del propio cliente", () => {
    // Éstos el asistente sí tiene que poder darlos. Un saneador que se los coma rompe el
    // producto para arreglar un caso raro.
    const texto = "Paga en https://business.facebook.com/billing, el cobro sale por https://www.flow.cl/app y tu web es https://barberiadonjose.cl";
    const r = sanearEnlacesPropios(texto, PANEL);
    expect(r.texto).toBe(texto);
    expect(r.reescritos).toEqual([]);
  });

  it("un dominio que SOLO se parece al nuestro queda intacto (no es nuestro)", () => {
    // `conversia.cl.algo.com` es de otro: tocarlo sería peor, porque lo convertiría en nuestro.
    const texto = "ojo con https://conversia.cl.phishing.example/cobros";
    expect(sanearEnlacesPropios(texto, PANEL).texto).toBe(texto);
  });

  it("la puntuación del final de la frase no se come", () => {
    const r = sanearEnlacesPropios("Recarga en https://trafico.conversia.cl/cobros.", PANEL);
    expect(r.texto).toBe("Recarga en https://app.conversia.cl/cobros.");
  });

  it("sin URL del panel configurada no rompe nada: devuelve el texto igual", () => {
    const texto = "Recarga en https://trafico.conversia.cl/cobros";
    expect(sanearEnlacesPropios(texto, null).texto).toBe(texto);
    expect(sanearEnlacesPropios(texto, "no-es-una-url").texto).toBe(texto);
  });

  it("un texto sin enlaces pasa tal cual", () => {
    const texto = "Te quedan 30 conversaciones disponibles.";
    const r = sanearEnlacesPropios(texto, PANEL);
    expect(r.texto).toBe(texto);
    expect(r.reescritos).toEqual([]);
  });

  it("funciona igual para la otra marca, sin nada escrito a mano", () => {
    // El dominio sale de la configuración de la marca, no de una constante de este archivo.
    const r = sanearEnlacesPropios("paga en https://pagos.tubot.cl/cobros", "https://tubot.cl");
    expect(r.texto).toBe("paga en https://tubot.cl/cobros");
  });
});
