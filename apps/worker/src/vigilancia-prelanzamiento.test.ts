import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * EL CANARIO DE LA VIGILANCIA NO PUEDE QUEDAR SORDO (prelanzamiento, dic-2026).
 *
 * `packages/database/scripts/vigilancia-prelanzamiento.mjs` cuenta excepciones por su `type`. Si
 * alguien renombra el tipo donde el worker la levanta, el script sigue contando el nombre viejo y
 * queda en verde para siempre: el peor canario, el que nunca suena. Esto ata los nombres del
 * script a los del código que las levanta, y sostiene que el script solo lee y que el canario
 * diario lo corre.
 */
const RAIZ = join(__dirname, "..", "..", "..");
const script = readFileSync(join(RAIZ, "packages/database/scripts/vigilancia-prelanzamiento.mjs"), "utf8");
const lista = (nombre: string): string[] => {
  const m = new RegExp(`const ${nombre} = \\[([^\\]]*)\\]`).exec(script);
  return m ? [...m[1].matchAll(/"([a-z_]+)"/g)].map((x) => x[1]) : [];
};

describe("vigilancia de prelanzamiento", () => {
  it.each([
    ["modelo_sin_peso_de_credito", "apps/worker/src/ai-credits.ts", "ROJAS"],
    ["activo_meta_duplicado", "apps/worker/src/messaging-inbound.ts", "ROJAS"],
    ["meta_crm_token_invalido", "apps/worker/src/meta-crm-token-health.ts", "AVISOS"],
  ])("cuenta %s con el MISMO nombre con que lo levanta %s", (tipo, archivo, grupo) => {
    expect(lista(grupo)).toContain(tipo);
    expect(readFileSync(join(RAIZ, archivo), "utf8")).toContain(`type: "${tipo}"`);
  });

  it("solo lee: ni un INSERT, UPDATE ni DELETE", () => {
    expect(script).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|DROP)\s/i);
    expect(script).not.toMatch(/\.(create|update|upsert|delete)(Many)?\(/);
  });

  it("el canario diario lo corre aunque la auditoría de créditos falle", () => {
    const wf = readFileSync(join(RAIZ, ".github/workflows/auditoria-creditos.yml"), "utf8");
    const paso = wf.slice(wf.indexOf("Ninguna alarma crítica de prelanzamiento"));
    expect(paso).toMatch(/if: success\(\) \|\| failure\(\)/);
    expect(paso).toContain("node scripts/vigilancia-prelanzamiento.mjs");
    expect(paso).not.toMatch(/echo .*DATABASE_PUBLIC_URL/);
  });
});
