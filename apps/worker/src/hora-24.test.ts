import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * LAS HORAS VAN EN 24 H, EN TODO LO QUE LEE UN PACIENTE O UN DUEÑO (revisión prelanzamiento,
 * 7-dic-2026).
 *
 * Con el ICU de Node 22 (el de producción), `toLocaleTimeString("es-CL", { hour: "2-digit",
 * minute: "2-digit" })` da «09:45 a. m.». Los recordatorios y confirmaciones de cita salían así
 * —150 a 200 mensajes por semana— mientras el bot escribía «15:00» en la misma conversación:
 * el paciente recibía las horas en dos formatos. Con `hourCycle: "h23"` sale «09:45» siempre,
 * sin depender de la versión de ICU del servidor ni del navegador.
 */

const RAIZ = join(__dirname, "..", "..", "..");
const CARPETAS = ["apps/worker/src", "apps/api/src", "apps/conversia-web/src", "packages/notifications/src", "packages/workflows/src", "packages/agents/src"];

function archivos(dir: string): string[] {
  const out: string[] = [];
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) {
      if (n !== "node_modules" && n !== "dist") out.push(...archivos(p));
    } else if (/\.(ts|tsx)$/.test(n) && !/\.(test|spec)\.tsx?$/.test(n)) out.push(p);
  }
  return out;
}

describe("horas en 24 h", () => {
  it("con hourCycle h23, es-CL da «14:00» (y sin él, en este Node, NO)", () => {
    const d = new Date("2026-12-07T17:00:00Z");
    const base = { hour: "2-digit", minute: "2-digit", timeZone: "America/Santiago" } as const;
    expect(d.toLocaleTimeString("es-CL", { ...base, hourCycle: "h23" })).toBe("14:00");
    expect(d.toLocaleString("es-CL", { weekday: "long", day: "numeric", month: "long", ...base, hourCycle: "h23" })).toMatch(/14:00$/);
  });

  it("ningún formateador de hora queda sin fijar el ciclo de 24 h", () => {
    const sinFijar: string[] = [];
    for (const carpeta of CARPETAS) {
      for (const f of archivos(join(RAIZ, carpeta))) {
        const s = readFileSync(f, "utf8");
        // Un objeto de opciones con hora y minutos que no dice ni `hourCycle` ni `hour12`.
        for (const m of s.matchAll(/\{[^{}]*hour: "(2-digit|numeric)"[^{}]*\}/g)) {
          if (!/hourCycle|hour12/.test(m[0])) sinFijar.push(`${f.slice(RAIZ.length + 1)}: ${m[0].slice(0, 90)}`);
        }
      }
    }
    expect(sinFijar).toEqual([]);
  });
});
