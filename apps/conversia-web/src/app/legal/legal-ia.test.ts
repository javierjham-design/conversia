import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * L6 (dic-2026) — lo que los términos y la privacidad dicen de la IA, con el texto aprobado por el dueño.
 * Es una promesa a los clientes: que no desaparezca en una edición, y que las dos páginas no se contradigan
 * (la privacidad decía «cuando está disponible» sobre el no-entrenamiento).
 */
const leer = (pagina: string) => readFileSync(join(__dirname, pagina, "page.tsx"), "utf8").replace(/\s+/g, " ");

describe("términos y privacidad: la IA", () => {
  it("los dos dicen que hay proveedores de IA, revisión automatizada de muestras y que no se entrena a terceros", () => {
    for (const p of ["terminos", "privacidad"]) {
      const t = leer(p);
      expect(t, p).toMatch(/proveedores de inteligencia artificial/);
      expect(t, p).toMatch(/revisamos de forma automatizada muestras/);
      expect(t, p).toMatch(/no se usan para entrenar modelos de inteligencia artificial de terceros/);
    }
  });
  it("la privacidad ya no condiciona el no-entrenamiento («cuando está disponible»)", () => {
    expect(leer("privacidad")).not.toMatch(/cuando está disponible/);
  });
});
