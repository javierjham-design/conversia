import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { conMayusculaInicial, horaEn, partesDeAhora, saludoPorHora } from "./reloj-negocio";

/**
 * Relojes FIJOS y en UTC a propósito: el defecto era mostrar la hora del servidor (UTC). Una
 * prueba que usara la hora de la máquina pasaría en un notebook en Chile y no vería nada.
 * Diciembre: Chile continental está en UTC−3 (horario de verano).
 */
const T = (iso: string) => new Date(iso);

describe("la hora de Hoy es la del negocio", () => {
  const casos: [string, string | undefined, string, string][] = [
    // [instante UTC, zona, hora esperada, saludo]
    ["2026-12-03T04:50:00Z", "America/Santiago", "01:50", "Buenos días"], // el caso del defecto (mostraba 04:08)
    ["2026-12-03T14:59:00Z", "America/Santiago", "11:59", "Buenos días"],
    ["2026-12-03T15:00:00Z", "America/Santiago", "12:00", "Buenas tardes"],
    ["2026-12-03T22:59:00Z", "America/Santiago", "19:59", "Buenas tardes"],
    ["2026-12-03T23:00:00Z", "America/Santiago", "20:00", "Buenas noches"],
    ["2026-12-03T03:00:00Z", undefined, "00:00", "Buenos días"], // sin zona: Santiago, nunca UTC
    ["2026-12-03T03:00:00Z", "Zona/Inventada", "00:00", "Buenos días"], // zona rota: Santiago
    ["2026-07-03T04:00:00Z", "America/Santiago", "00:00", "Buenos días"], // invierno: UTC−4
    ["2026-12-03T15:00:00Z", "America/Bogota", "10:00", "Buenos días"],
  ];
  for (const [iso, tz, hora, saludo] of casos) {
    it(`${iso} en ${tz ?? "(sin zona)"} → ${hora}, ${saludo}`, () => {
      expect(partesDeAhora(T(iso), tz).hora).toBe(hora);
      expect(saludoPorHora(T(iso), tz)).toBe(saludo);
    });
  }

  it("medianoche es 0, no 24", () => {
    expect(horaEn(T("2026-12-03T03:00:00Z"), "America/Santiago")).toBe(0);
  });

  it("la fecha va con mayúscula solo al inicio y en la zona del negocio", () => {
    // 01:50 del jueves en Chile; en UTC ya era jueves también, pero a las 23:30 de Chile es otro día en UTC.
    expect(partesDeAhora(T("2026-12-03T04:50:00Z"), "America/Santiago").fecha).toBe("Jueves, 3 de diciembre");
    expect(partesDeAhora(T("2026-12-04T02:30:00Z"), "America/Santiago").fecha).toBe("Jueves, 3 de diciembre");
  });

  it("conMayusculaInicial no capitaliza cada palabra", () => {
    expect(conMayusculaInicial("jueves, 03 de diciembre")).toBe("Jueves, 03 de diciembre");
    expect(conMayusculaInicial("")).toBe("");
  });
});

describe("las fechas no llevan Mayúscula En Cada Palabra", () => {
  const sinComentarios = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  // «Jueves, 03 De Diciembre» salía de `text-transform: capitalize` sobre una fecha armada con
  // Intl. Estas pantallas muestran fechas o nombres: la mayúscula va con conMayusculaInicial().
  for (const p of ["app/agenda/page.tsx", "app/conversaciones/page.tsx", "components/FichaPanel.tsx"]) {
    it(`${p} no usa text-transform: capitalize`, () => {
      const src = sinComentarios(readFileSync(join(__dirname, "..", p), "utf8"));
      expect(src).not.toMatch(/textTransform:\s*"capitalize"/);
    });
  }
});

describe("Hoy no dibuja la hora en el servidor", () => {
  const sinComentarios = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const src = sinComentarios(readFileSync(join(__dirname, "..", "app", "inicio", "page.tsx"), "utf8"));

  it("la hora sale de un estado que se llena DESPUÉS de montar, no de `new Date()` en el render", () => {
    expect(src).toMatch(/useState<Date \| null>\(null\)/);
    expect(src).toMatch(/setAhora\(new Date\(\)\)/);
    // El parche que escondía el defecto no vuelve.
    expect(src).not.toContain("suppressHydrationWarning");
  });
});
