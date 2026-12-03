import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * EL TEXTO EN EL COLOR DEL ACENTO SE TIENE QUE LEER, con los SEIS acentos y en los DOS modos.
 *
 * El panel pintaba letra con `--acc-deep` en los dos modos. El canon (§3) dice que `acc-deep` es
 * el texto del modo claro y que en Nocturna va `acc`; medido el 3-dic-2026 con Menta en oscuro:
 * ítem activo del menú 3,5:1, pestaña 3,9, iniciales 2,8-3,9. Y en claro `#0d9488` sobre la
 * porcelana tampoco llegaba al 4,5 que pide la letra chica.
 *
 * El test no confía en una cifra escrita a mano: LEE de `globals.css` los hex de cada acento y
 * la mezcla con la que se arma `--acc-txt`, y calcula el contraste contra los fondos reales.
 */

const CSS = readFileSync(join(__dirname, "globals.css"), "utf8");
const sinComentarios = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "");
const codigo = sinComentarios(CSS);

type RGB = [number, number, number];
const hex = (h: string): RGB => {
  const s = h.replace("#", "");
  return [0, 2, 4].map((i) => parseInt(s.slice(i, i + 2), 16)) as RGB;
};
const lum = ([r, g, b]: RGB) => {
  const c = (v: number) => {
    const x = v / 255;
    return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * c(r) + 0.7152 * c(g) + 0.0722 * c(b);
};
const contraste = (a: RGB, b: RGB) => {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
};
/** Color con transparencia apoyado sobre un fondo opaco. */
const sobre = (c: RGB, alfa: number, fondo: RGB): RGB => c.map((v, i) => v * alfa + fondo[i] * (1 - alfa)) as RGB;

/** Los seis acentos tal como están en globals.css (no copiados acá). */
function acentos(): { nombre: string; acc: RGB; deep: RGB; dimAlfa: number }[] {
  const out: { nombre: string; acc: RGB; deep: RGB; dimAlfa: number }[] = [];
  for (const m of codigo.matchAll(/\[data-accent="(\w+)"\]\s*\{([^}]*)\}/g)) {
    const cuerpo = m[2];
    const acc = /--acc:\s*(#[0-9a-f]{6})/i.exec(cuerpo)?.[1];
    const deep = /--acc-deep:\s*(#[0-9a-f]{6})/i.exec(cuerpo)?.[1];
    const dim = /--acc-dim:\s*rgba\([^)]*,\s*([\d.]+)\)/.exec(cuerpo)?.[1];
    if (acc && deep && dim) out.push({ nombre: m[1], acc: hex(acc), deep: hex(deep), dimAlfa: Number(dim) });
  }
  return out;
}

/** El porcentaje de `--acc-deep` en la mezcla con negro del modo claro. */
function mezclaClara(): number {
  const m = /:root\s*\{\s*--acc-txt:\s*color-mix\(in srgb,\s*var\(--acc-deep\)\s*(\d+)%,\s*#000\)/.exec(codigo);
  return m ? Number(m[1]) / 100 : NaN;
}

// Fondos reales del panel (§2): porcelana, blanco de las tarjetas/hojas; grafito y su superficie.
const CLAROS: Record<string, RGB> = { porcelana: hex("#f4f2ec"), blanco: hex("#ffffff"), "fondo claro": hex("#fbfaf7") };
const OSCUROS: Record<string, RGB> = { grafito: hex("#0d1016"), superficie: hex("#141a24"), "fondo oscuro": hex("#07080b") };

describe("--acc-txt: el token de texto en el acento", () => {
  it("se lee la paleta entera (si el parser fallara, el resto pasaría sin mirar nada)", () => {
    expect(acentos().map((a) => a.nombre).sort()).toEqual(["artico", "coral", "indigo", "lima", "menta", "oro"]);
    expect(mezclaClara()).toBeGreaterThan(0);
  });

  it("en Nocturna el texto es el acento brillante (`--acc`), como dice el canon §3", () => {
    expect(codigo).toMatch(/\[data-theme="dark"\]\s*\{\s*--acc-txt:\s*var\(--acc\);/);
  });

  it("en CLARO llega a 4,5:1 con los seis acentos, también sobre el fondo tenue del ítem activo", () => {
    const k = mezclaClara();
    const fallas: string[] = [];
    for (const a of acentos()) {
      const txt = a.deep.map((v) => v * k) as RGB;
      for (const [nombre, fondo] of Object.entries(CLAROS)) {
        for (const [capa, f] of [["", fondo], [" + acc-dim", sobre(a.acc, a.dimAlfa, fondo)]] as const) {
          const c = contraste(txt, f);
          if (c < 4.5) fallas.push(`${a.nombre} sobre ${nombre}${capa}: ${c.toFixed(2)}`);
        }
      }
    }
    expect(fallas).toEqual([]);
  });

  it("en OSCURO llega a 4,5:1 con los seis acentos, también sobre el fondo tenue del ítem activo", () => {
    const fallas: string[] = [];
    for (const a of acentos()) {
      for (const [nombre, fondo] of Object.entries(OSCUROS)) {
        for (const [capa, f] of [["", fondo], [" + acc-dim", sobre(a.acc, a.dimAlfa, fondo)]] as const) {
          const c = contraste(a.acc, f);
          if (c < 4.5) fallas.push(`${a.nombre} sobre ${nombre}${capa}: ${c.toFixed(2)}`);
        }
      }
    }
    expect(fallas).toEqual([]);
  });

  it("y `--acc-deep` como texto en oscuro NO llegaba sobre el fondo del ítem activo (control)", () => {
    // Sobre el grafito pelado `#0d9488` da 5,1; lo que lo hundía es el `acc-dim` del ítem
    // activo, la pestaña y las iniciales (3,5-3,9 medido). Si esto dejara de ser cierto
    // (cambió la paleta), el token sigue sirviendo, pero el motivo de arriba hay que revisarlo.
    const menta = acentos().find((a) => a.nombre === "menta")!;
    expect(contraste(menta.deep, sobre(menta.acc, menta.dimAlfa, OSCUROS.grafito))).toBeLessThan(4.5);
  });
});

describe("texto de estado (--ok-txt / --warn-txt / --danger-txt)", () => {
  /** Los valores de un token en :root (claro) y en [data-theme="dark"]. */
  function token(nombre: string): { claro: RGB; oscuro: RGB; base: { claro: RGB; oscuro: RGB } } {
    const claro = new RegExp(`:root\\s*\\{[^}]*--${nombre}-txt:\\s*(#[0-9a-f]{6})`, "i").exec(codigo)?.[1];
    const oscuro = new RegExp(`\\[data-theme="dark"\\]\\s*\\{[^}]*--${nombre}-txt:\\s*(#[0-9a-f]{6})`, "i").exec(codigo)?.[1];
    const baseClaro = new RegExp(`:root\\s*\\{[^}]*--${nombre}:\\s*(#[0-9a-f]{6})`, "i").exec(codigo)?.[1];
    const baseOscuro = new RegExp(`\\[data-theme="dark"\\]\\s*\\{[^}]*--${nombre}:\\s*(#[0-9a-f]{6})`, "i").exec(codigo)?.[1];
    expect([claro, oscuro, baseClaro, baseOscuro].every(Boolean), `no se pudieron leer los tokens de ${nombre}`).toBe(true);
    return { claro: hex(claro!), oscuro: hex(oscuro!), base: { claro: hex(baseClaro!), oscuro: hex(baseOscuro!) } };
  }

  it("se leen sobre los fondos del panel y sobre el fondo tenido del estado (14%), en los dos modos", () => {
    // El caso que lo pidió: «Ingreso» activo en Caja era BLANCO sobre `--ok` (1,9 en oscuro,
    // 3,2 en claro); y «Asistente en preparación» / «Falta la dirección.» iban en el ámbar del
    // semáforo sobre porcelana (2,87).
    const fallas: string[] = [];
    for (const nombre of ["ok", "warn", "danger"]) {
      const t = token(nombre);
      for (const [fn, f] of Object.entries(CLAROS)) {
        for (const [capa, fondo] of [["", f], [" tenido", sobre(t.base.claro, 0.14, f)]] as const) {
          const c = contraste(t.claro, fondo);
          if (c < 4.5) fallas.push(`${nombre} claro sobre ${fn}${capa}: ${c.toFixed(2)}`);
        }
      }
      for (const [fn, f] of Object.entries(OSCUROS)) {
        for (const [capa, fondo] of [["", f], [" tenido", sobre(t.base.oscuro, 0.14, f)]] as const) {
          const c = contraste(t.oscuro, fondo);
          if (c < 4.5) fallas.push(`${nombre} oscuro sobre ${fn}${capa}: ${c.toFixed(2)}`);
        }
      }
    }
    expect(fallas).toEqual([]);
  });

  it("el semáforo NO servía como letra en claro (control: por eso existen los -txt)", () => {
    expect(contraste(token("warn").base.claro, CLAROS.porcelana)).toBeLessThan(4.5);
    expect(contraste(token("ok").base.claro, CLAROS.porcelana)).toBeLessThan(4.5);
  });

  it("Caja ya no pone letra blanca sobre el verde del semáforo", () => {
    const caja = readFileSync(join(__dirname, "caja", "page.tsx"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    expect(caja).not.toMatch(/color:\s*type === t \? "#fff"/);
    expect(caja).toContain('"var(--ok-txt)"');
  });
});

describe("el panel no pinta letra con --acc-deep", () => {
  /** Pantallas del PANEL. Las públicas (portada, precios, legal) y la consola tienen su propio token. */
  const RAIZ = join(__dirname, "..");
  const FUERA = [/\/landing\.tsx$/, /\/precios\//, /\/legal\//, /\/admin\//, /\/n\/\[slug\]\//, /tema-publico/, /SupportWidget\.tsx$/, /copilot-actions\.tsx$/, /AvisoCookies\.tsx$/, /ConviAvatar\.tsx$/];

  function tsx(dir: string, acc: string[] = []): string[] {
    for (const e of readdirSync(dir)) {
      const p = join(dir, e);
      if (statSync(p).isDirectory()) tsx(p, acc);
      else if (p.endsWith(".tsx")) acc.push(p);
    }
    return acc;
  }
  const sinComentariosTsx = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

  it("ningún `color:` del panel usa --acc-deep (sí puede usarse de FONDO o de borde)", () => {
    const culpables: string[] = [];
    for (const archivo of tsx(RAIZ)) {
      const rel = "/" + relative(RAIZ, archivo).replace(/\\/g, "/");
      if (FUERA.some((r) => r.test(rel))) continue;
      const src = sinComentariosTsx(readFileSync(archivo, "utf8"));
      // `color: "var(--acc-deep)"` y también `color: x ? "var(--acc-deep)" : …`, pero NO
      // `background:` ni `borderColor:` (la palabra `color` tiene que ir sola, sin prefijo).
      for (const m of src.matchAll(/(?<![\w-])color:\s*[^,}\n]*var\(--acc-deep\)/g)) {
        culpables.push(`${rel}:${src.slice(0, m.index).split("\n").length}`);
      }
    }
    expect(culpables).toEqual([]);
  });

  it("el detector caza el caso real (control positivo)", () => {
    const muestra = `<span style={{ background: "var(--acc-dim)", color: "var(--acc-deep)" }} />`;
    expect([...muestra.matchAll(/(?<![\w-])color:\s*[^,}\n]*var\(--acc-deep\)/g)].length).toBe(1);
    expect([...`{ background: "var(--acc-deep)" }`.matchAll(/(?<![\w-])color:\s*[^,}\n]*var\(--acc-deep\)/g)].length).toBe(0);
  });

  it("las reglas del panel en globals.css tampoco (las `.lp` quedan fuera: tienen su token)", () => {
    const panel = codigo.slice(0, codigo.indexOf(".lp {"));
    expect(panel.length, "no se encontró dónde empiezan las reglas públicas").toBeGreaterThan(1000);
    expect(panel).not.toMatch(/(?<![\w-])color:\s*var\(--acc-deep\)/);
  });
});
