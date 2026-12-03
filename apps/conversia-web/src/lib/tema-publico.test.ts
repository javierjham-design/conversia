import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { RUTAS_EN_CLARO, guionDeArranque, temaPorDefecto } from "./tema-publico";

/**
 * CON QUÉ TEMA NACE CADA RUTA.
 *
 * El panel es Nocturna y la vitrina nace en claro. La decisión se toma en un guion que corre
 * ANTES del primer pintado, porque hacerlo en React significa servir la página oscura y
 * cambiarla a clara un instante después.
 *
 * Lo que se prueba acá es el guion QUE DE VERDAD SE SIRVE: se ejecuta con un `document`, un
 * `location` y un `localStorage` de mentira. Comparar una copia parecida no sirve de nada — es
 * justo el error que deja la lista de rutas y el guion diciendo cosas distintas.
 */

/** Corre el guion real con un DOM de mentira y devuelve el tema que dejó puesto. */
function arrancar(pathname: string, guardado: string | null = null): string | undefined {
  const atributos: Record<string, string> = {};
  const document = { documentElement: { setAttribute: (k: string, v: string) => void (atributos[k] = v) } };
  const location = { pathname };
  const localStorage = { getItem: (k: string) => (k === "conversia_theme" ? guardado : null) };
  // eslint-disable-next-line no-new-func
  new Function("document", "location", "localStorage", guionDeArranque())(document, location, localStorage);
  return atributos["data-theme"];
}

const RUTAS: [string, string][] = [
  ["/", "light"],
  ["/precios", "light"],
  ["/crear", "light"],
  ["/legal", "light"],
  ["/legal/terminos", "light"],
  ["/legal/privacidad", "light"],
  ["/inicio", "dark"],
  ["/conversaciones", "dark"],
  ["/admin", "dark"],
  ["/admin/marketing", "dark"],
  ["/n/clinica-sonrie", "dark"],
  // El embudo público entero nace en claro: portada → /crear → /registro sin cambiar de piel.
  ["/registro", "light"],
  ["/login", "light"],
  ["/recuperar", "light"],
  ["/verify", "light"],
  ["/baja", "light"],
  // …pero la puerta del SUPER ADMIN es parte del panel.
  ["/admin/login", "dark"],
  // La trampa del prefijo: `/preciosito` NO es la página de precios.
  ["/preciosito", "dark"],
  ["/crearcuenta", "dark"],
  ["/registros-viejos", "dark"],
];

describe("el tema con el que nace cada ruta", () => {
  it("la vitrina en claro y el panel en Nocturna", () => {
    expect(RUTAS.map(([ruta]) => [ruta, temaPorDefecto(ruta)])).toEqual(RUTAS);
  });

  it("y el guion que se sirve dice EXACTAMENTE lo mismo", () => {
    // Si la lista y el guion se separan, la página sale del color equivocado y nada falla.
    for (const [ruta, tema] of RUTAS) {
      expect(arrancar(ruta), `el guion se equivoca en ${ruta}`).toBe(tema);
    }
  });

  it("lo que el visitante eligió MANDA sobre el valor por defecto", () => {
    expect(arrancar("/", "dark")).toBe("dark");
    expect(arrancar("/precios", "dark")).toBe("dark");
    expect(arrancar("/inicio", "light")).toBe("light");
  });

  it("el guion también deja puesto el acento", () => {
    const atributos: Record<string, string> = {};
    const document = { documentElement: { setAttribute: (k: string, v: string) => void (atributos[k] = v) } };
    // eslint-disable-next-line no-new-func
    new Function("document", "location", "localStorage", guionDeArranque())(
      document,
      { pathname: "/" },
      { getItem: () => null },
    );
    expect(atributos["data-accent"]).toBe("menta");
  });

  it("y no revienta si el navegador no deja leer el almacenamiento", () => {
    // Ventana privada, cookies bloqueadas: `localStorage` TIRA al leerlo. Sin el try/catch, el
    // guion muere y la página se queda sin tema NI acento.
    const atributos: Record<string, string> = {};
    const document = { documentElement: { setAttribute: (k: string, v: string) => void (atributos[k] = v) } };
    expect(() =>
      // eslint-disable-next-line no-new-func
      new Function("document", "location", "localStorage", guionDeArranque())(
        document,
        { pathname: "/" },
        {
          getItem: () => {
            throw new Error("SecurityError");
          },
        },
      ),
    ).not.toThrow();
  });
});

describe("el layout usa ese guion y no una copia", () => {
  const layout = readFileSync(join(__dirname, "..", "app", "layout.tsx"), "utf8");

  it("el `<head>` inyecta `guionDeArranque()`", () => {
    expect(layout).toContain("guionDeArranque()");
    // Un `||'dark'` escrito en el layout es la copia que se desincroniza.
    expect(layout).not.toMatch(/localStorage\.getItem\('conversia_theme'\)/);
  });

  it("y la lista de rutas claras no está escrita dos veces", () => {
    for (const ruta of RUTAS_EN_CLARO) {
      expect(layout, `${ruta} está escrita a mano en el layout`).not.toContain(`'${ruta}'`);
    }
  });
});
