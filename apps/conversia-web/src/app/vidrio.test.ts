import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * EL VIDRIO ESMERILADO TIENE QUE LLEGAR AL NAVEGADOR.
 *
 * `.card`, `.shell-rail` y la barra de pestañas declaraban `backdrop-filter` y DESPUÉS
 * `-webkit-backdrop-filter`. El optimizador del build (lightningcss, el que trae Tailwind) trata
 * los dos como la misma propiedad y se queda con la última: en producción salía solo el prefijo
 * de Safari, y en Chrome, Edge y Android el desenfoque calculado era `none`. En el teléfono la
 * barra de pestañas —el ÚNICO menú— era un 4% de blanco: los nombres de las pestañas se pisaban
 * con lo que pasaba por detrás («Hoy» encima de «$149.900»). `.lp-nav`, que declaraba solo el
 * estándar, salía con los dos.
 *
 * Mirar el fuente no alcanza: el fuente se veía bien. Por eso este test COMPILA `globals.css`
 * con el mismo optimizador que usa `next build` y revisa lo que sale.
 */

const CSS = readFileSync(join(__dirname, "globals.css"), "utf8");
const sinComentarios = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "");

type Optimizar = (css: string, o: { minify: boolean }) => { code: string };

/** El optimizador de Tailwind (`@tailwindcss/node`), resuelto desde el plugin de PostCSS del panel. */
function optimizador(): Optimizar {
  const desdeLaWeb = createRequire(join(__dirname, "..", "..", "package.json"));
  const desdeElPlugin = createRequire(desdeLaWeb.resolve("@tailwindcss/postcss"));
  return (desdeElPlugin("@tailwindcss/node") as { optimize: Optimizar }).optimize;
}

/** Compila como el build de producción. `@import "tailwindcss"` se saca: no aporta reglas propias. */
function compilado(css = CSS): string {
  return optimizador()(css.replace('@import "tailwindcss";', ""), { minify: true }).code;
}

/** Reglas `selector{cuerpo}` del CSS minificado (las de dentro de un @media incluidas). */
function reglas(css: string): { selector: string; cuerpo: string }[] {
  return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ selector: m[1].trim(), cuerpo: m[2] }));
}

describe("el vidrio esmerilado sobrevive al build", () => {
  it("ninguna regla escribe el `-webkit-backdrop-filter` a mano (el optimizador lo pone solo)", () => {
    const codigo = sinComentarios(CSS);
    expect(codigo).not.toMatch(/-webkit-backdrop-filter\s*:/);
  });

  it("toda regla con desenfoque sale del build con la propiedad ESTÁNDAR, no solo la de Safari", () => {
    const conDesenfoque = reglas(compilado()).filter((r) => /backdrop-filter:/.test(r.cuerpo));
    expect(conDesenfoque.length, "el build no produjo ninguna regla con desenfoque: el test no estaría mirando nada").toBeGreaterThan(2);
    const rotas = conDesenfoque.filter((r) => !/(^|;)backdrop-filter:/.test(r.cuerpo)).map((r) => r.selector);
    expect(rotas, `estas reglas llegan al navegador SIN backdrop-filter estándar: ${rotas.join(", ")}`).toEqual([]);
  });

  it("las tres piezas de vidrio del panel están entre las que se revisan", () => {
    const sel = reglas(compilado())
      .filter((r) => /(^|;)backdrop-filter:blur/.test(r.cuerpo))
      .map((r) => r.selector);
    for (const pieza of [".card", ".shell-rail", ".shell-tabs"]) {
      expect(sel, `${pieza} perdió el desenfoque`).toContain(pieza);
    }
  });
});

describe("la barra de pestañas del teléfono no deja leer lo de atrás", () => {
  const movil = sinComentarios(CSS).slice(sinComentarios(CSS).indexOf("@media (max-width: 767px)"));

  it("su fondo es sólido (`--surface-solid`), no el 4% de `--surface`", () => {
    const barra = /\n\s*\.shell-tabs \{([^}]*)\}/.exec(movil)?.[1] ?? "";
    expect(barra, "no se encontró la regla móvil de .shell-tabs").toContain("position: fixed");
    expect(barra).toMatch(/background:\s*var\(--surface-solid\)/);
  });

  it("se esconde con un chat abierto (canon §5) y la página deja de reservar su alto", () => {
    expect(movil).toMatch(/:root\[data-chat-abierto="1"\] \.shell-tabs \{\s*display: none;/);
    expect(movil).toMatch(/:root\[data-chat-abierto="1"\] \.shell-body \{\s*padding-bottom: 0;/);
  });
});

describe("las hojas que se abren desde abajo son opacas", () => {
  const sinComentariosTsx = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

  it("«Gestionar conversación» usa `--surface-solid`, como la hoja «Más»", () => {
    const op = sinComentariosTsx(readFileSync(join(__dirname, "..", "components", "OperationBar.tsx"), "utf8"));
    const hoja = op.slice(op.indexOf("function Sheet("));
    expect(hoja.length, "no se encontró la hoja de OperationBar").toBeGreaterThan(100);
    // El primer `className="card"` de la hoja es el panel que sube desde abajo.
    const panel = /className="card"[\s\S]{0,200}?style=\{\{([^}]*)\}\}/.exec(hoja)?.[1] ?? "";
    expect(panel, "no se pudo leer el estilo del panel de la hoja").toContain("borderRadius");
    expect(panel).toMatch(/background:\s*"var\(--surface-solid\)"/);
  });
});
