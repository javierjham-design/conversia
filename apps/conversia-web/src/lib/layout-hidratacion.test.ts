import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * SIN EL AVISO DE HIDRATACIÓN EN CADA PÁGINA (recorrido QA, 12-dic-2026).
 *
 * El guion de arranque fija `data-theme`/`data-accent` en <html> antes de que React hidrate, así
 * que el atributo del servidor y el del navegador difieren a propósito. Se mira la etiqueta <html>
 * MISMA (no el archivo entero: un comentario que la nombre no puede dar el verde).
 */
const layout = readFileSync(join(__dirname, "..", "app", "layout.tsx"), "utf8");

describe("<html> del layout raíz", () => {
  it("lleva suppressHydrationWarning en su etiqueta de apertura", () => {
    // La etiqueta JSX de verdad (con atributos): el `<html>` suelto de un comentario no cuenta.
    const etiqueta = layout.match(/<html\s+lang=[^>]*>/);
    expect(etiqueta, "no se encontró la etiqueta <html>").toBeTruthy();
    expect(etiqueta![0]).toMatch(/\bsuppressHydrationWarning\b/);
  });

  it("y el guion que la cambia antes de hidratar sigue ahí (si se va, el atributo sobra)", () => {
    expect(layout).toMatch(/guionDeArranque\(\)/);
  });
});
