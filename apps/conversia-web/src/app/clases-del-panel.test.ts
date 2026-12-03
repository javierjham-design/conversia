import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * TODA CLASE QUE USA EL PANEL TIENE QUE EXISTIR.
 *
 * «Ajustes → Medición de anuncios» usaba `className="input"`, `"btn"` y `"spin"`, y Cobros
 * `"btn-ghost"`: ninguna estaba definida en ninguna parte. No hay error, no hay aviso: el campo
 * sale como texto gris suelto y el botón como un enlace de 20px. Es el mismo defecto que dejó
 * `/precios` sin estilos (ver `publico-estilos.test.ts`, que vigila las `lp-`), en el panel.
 *
 * Una clase cuenta como definida si aparece como selector en `globals.css` o en el CSS que
 * algún componente trae en su propio `<style>`. Las que existen A PROPÓSITO sin estilo (son
 * asideros para pruebas o para Convi) van en la lista de abajo, con el motivo.
 */

const RAIZ = join(__dirname, "..");

const SIN_ESTILO_A_PROPOSITO: Record<string, string> = {
  "hoja-mas": "asidero de las pruebas para la hoja «Más» (en teléfono el riel sigue en el DOM).",
  "topbar-hoy": "asidero de la barra de Hoy; su estilo va en línea.",
  "cv-convi-eye": "los ojos del dibujo de Convi: el SVG ya trae su color; la clase es asidero.",
  "cv-cartel": "asidero de la tarjeta de Convi en Hoy (el estilo es `card` + en línea).",
};

function archivos(dir: string, ext: RegExp, acc: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) archivos(p, ext, acc);
    else if (ext.test(p) && !/\.test\.tsx?$/.test(p)) acc.push(p);
  }
  return acc;
}

/** Todos los selectores de clase definidos: globals.css + cualquier CSS dentro de un .tsx. */
function definidas(): Set<string> {
  const css = [readFileSync(join(RAIZ, "app", "globals.css"), "utf8"), ...archivos(RAIZ, /\.tsx$/).map((f) => readFileSync(f, "utf8"))].join("\n");
  const set = new Set<string>();
  // `.nombre` seguido de algo que solo puede venir en un selector: `{`, `,`, `:`, `.`, `[`, `>`, espacio o `)`.
  for (const m of css.matchAll(/\.([a-zA-Z][\w-]*)(?=[\s{,:.[>)~+])/g)) set.add(m[1]!);
  return set;
}

/** Clases usadas con `className="…"` LITERAL (las armadas con plantillas no se pueden leer). */
function usadas(): { clase: string; donde: string }[] {
  const out: { clase: string; donde: string }[] = [];
  for (const f of archivos(RAIZ, /\.tsx$/)) {
    const rel = relative(RAIZ, f).replace(/\\/g, "/");
    // Fuera de alcance: la vitrina (`lp-`, la vigila publico-estilos) y la consola de admin.
    if (rel.startsWith("app/admin/")) continue;
    const src = readFileSync(f, "utf8");
    for (const m of src.matchAll(/className="([^"]+)"/g)) {
      for (const c of m[1]!.split(/\s+/).filter(Boolean)) {
        if (c.startsWith("lp-") || c === "lp") continue;
        out.push({ clase: c, donde: `${rel}:${src.slice(0, m.index).split("\n").length}` });
      }
    }
  }
  return out;
}

describe("toda clase del panel existe", () => {
  it("ninguna clase usada en el panel está sin definir", () => {
    const def = definidas();
    const faltan = usadas().filter((u) => !def.has(u.clase) && !(u.clase in SIN_ESTILO_A_PROPOSITO));
    expect(faltan.map((f) => `${f.clase} (${f.donde})`)).toEqual([]);
  });

  it("el detector ve las clases que faltaban (control: sin esto el test de arriba no probaría nada)", () => {
    const def = definidas();
    for (const c of ["input", "btn", "btn-ghost", "spin", "card", "boton-icono", "aviso-superior"]) {
      expect(def.has(c), `no encontró .${c} en el CSS`).toBe(true);
    }
    // Y una inventada no aparece como definida.
    expect(def.has("clase-que-no-existe-jamas")).toBe(false);
    expect(usadas().some((u) => u.clase === "input"), "no vio el uso de `input` en MedicionSettings").toBe(true);
  });

  it("las exenciones siguen siendo de verdad sin estilo (si alguien les dio CSS, se sacan de la lista)", () => {
    const def = definidas();
    for (const c of Object.keys(SIN_ESTILO_A_PROPOSITO)) expect(def.has(c), c).toBe(false);
  });
});
