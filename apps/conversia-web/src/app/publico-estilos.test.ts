import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

/**
 * LAS CLASES `lp-` QUE USA UNA PÁGINA TIENEN QUE EXISTIR DONDE LA PÁGINA LAS CARGA.
 *
 * Esta prueba existe por un defecto que estuvo publicado desde el día que `/precios` se
 * publicó. Las reglas de las páginas públicas vivían dentro de un `<style>` de `landing.tsx`,
 * así que solo existían EN la portada; `/precios` usaba las MISMAS clases —`lp-section`,
 * `lp-price-grid`, `lp-check`, `lp-sub`, `lp-price-amount`— y se servía sin una sola de ellas.
 * En producción eso se veía como tres tarjetas de precios apiladas a lo ancho de la pantalla,
 * sin rejilla, sin cabecera y sin pie: la página que lee justo quien está decidiendo si paga.
 * Encima usaba ocho veces un `lp-wrap` que no estaba definido en NINGUNA parte.
 *
 * Nada fallaba. El HTML salía correcto, con los precios correctos, y ningún test miraba el
 * CSS. Lo único que lo delataba era abrir la página.
 *
 * Las dos mitades que se vigilan acá:
 *
 *  1. **Toda clase `lp-` usada en el código está definida en `globals.css`**, que es el único
 *     CSS que importa el layout RAÍZ y por lo tanto el único que ninguna ruta puede olvidar.
 *  2. **Ninguna regla `lp-` vuelve a esconderse en un `<style>` de un .tsx**, que es
 *     exactamente cómo se perdieron: ahí solo existen para la ruta que renderiza ese
 *     componente, y la siguiente página que copie una clase se queda sin ella.
 */

const RAIZ = join(__dirname, "..");
const leer = (rel: string) => readFileSync(join(RAIZ, rel), "utf8").replace(/\r\n/g, "\n");

/** El fuente SIN comentarios: un comentario que nombra `lp-wrap` no lo usa. */
const sinComentarios = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

/**
 * El CSS SIN comentarios. No es cosmético: una regla comentada no está definida, y leyendo el
 * archivo crudo esta prueba daba por buena una clase que solo aparecía dentro de un `/*…*\/`
 * —incluido el comentario de cabecera de esta misma sección, que nombra media docena—. Lo
 * encontró una mutación: comentar `.lp-spin` y ver el test seguir en verde.
 */
const CSS = leer("app/globals.css").replace(/\/\*[\s\S]*?\*\//g, "");

/** Las clases `lp-` que define el CSS. */
const definidas = new Set([...CSS.matchAll(/\.(lp-[a-z0-9-]+)/g)].map((m) => m[1]!));

/** Todos los .tsx de la app. */
function fuentes(): string[] {
  return readdirSync(RAIZ, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".tsx"))
    .map((f) => f.replace(/\\/g, "/"));
}

describe("las clases de las páginas públicas", () => {
  it("el layout raíz carga `globals.css` (es la única garantía de que lleguen a toda ruta)", () => {
    expect(leer("app/layout.tsx")).toContain('import "./globals.css"');
  });

  it("el CSS de verdad define las clases de la portada y de /precios", () => {
    // Si alguien vacía la sección, el resto de la prueba pasaría por no tener nada que comparar.
    for (const c of ["lp-section", "lp-price-grid", "lp-price", "lp-check", "lp-sub", "lp-nav", "lp-footer", "lp-calc"]) {
      expect(definidas, `falta ${c} en globals.css`).toContain(c);
    }
  });

  it("toda clase `lp-` usada en el código existe en el CSS", () => {
    const faltantes: string[] = [];
    for (const archivo of fuentes()) {
      const src = sinComentarios(leer(archivo));
      for (const m of src.matchAll(/\blp-[a-z0-9-]+/g)) {
        if (!definidas.has(m[0])) faltantes.push(`${archivo}: ${m[0]}`);
      }
    }
    expect(faltantes, `clases sin definir:\n${faltantes.join("\n")}`).toEqual([]);
  });

  it("y ningún .tsx vuelve a esconder reglas `lp-` en un <style>", () => {
    const escondidas: string[] = [];
    for (const archivo of fuentes()) {
      const src = leer(archivo);
      for (const m of src.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)) {
        if (/\.lp-[a-z0-9-]+/.test(m[1]!)) escondidas.push(archivo);
      }
    }
    expect(escondidas, `reglas lp- dentro de un <style>: ${escondidas.join(", ")}`).toEqual([]);
  });
});
