import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { iniciales } from "./iniciales";

describe("iniciales de un cliente", () => {
  const casos: [string | null | undefined, string][] = [
    ["Ana", "A"],
    ["Jorge Muñoz", "JM"],
    ["María José Contreras", "MC"],
    ["María José Contreras Allende", "MC"], // el paterno, no la última palabra («MA» era el defecto)
    ["  maría   josé  ", "MJ"],
    ["Ñuñoa Ávila", "ÑÁ"],
    ["José (Pepe) Pérez", "JP"],
    ["+56 9 1234 5678", "#"], // un teléfono haciendo de nombre
    ["", "?"],
    [null, "?"],
    [undefined, "?"],
  ];
  for (const [nombre, esperado] of casos) {
    it(`${JSON.stringify(nombre)} → ${esperado}`, () => expect(iniciales(nombre)).toBe(esperado));
  }
});

describe("las cuatro pantallas usan el MISMO cálculo", () => {
  const sinComentarios = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const PANTALLAS = ["app/conversaciones/page.tsx", "app/clientes/page.tsx", "app/inicio/page.tsx", "components/FichaPanel.tsx"];

  for (const p of PANTALLAS) {
    it(`${p} importa iniciales() y no corta el nombre a mano`, () => {
      const src = sinComentarios(readFileSync(join(__dirname, "..", p), "utf8"));
      expect(src).toContain('from "@/lib/iniciales"');
      // El defecto era exactamente esto: las dos primeras letras del nombre.
      expect(src).not.toMatch(/\.slice\(0,\s*2\)\.toUpperCase\(\)/);
    });
  }
});
