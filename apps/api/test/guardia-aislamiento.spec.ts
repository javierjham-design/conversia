import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { veredictoDeAislamiento } from "@conversia/database";

/* ¿LA CONEXIÓN DE TENANT AÍSLA DE VERDAD?
 *
 * `withTenant` no aísla por sí mismo: setea `app.org_id` y confía en que RLS filtre. Con un rol
 * que salta las políticas no filtra nada y NO AVISA.
 *
 * El 1-dic-2026, `fix-media-types.ts` apuntado a `DATABASE_PUBLIC_URL` informó «25 mensajes» en
 * cada una de las 14 organizaciones —350 en total— cuando en la base había 25, las mismas 25
 * contadas catorce veces. El resultado final habría sido correcto de casualidad (el script es
 * idempotente), pero el informe era falso y las escrituras cruzaban tenants. */

const RAIZ = join(__dirname, "..", "..", "..");
const leer = (...p: string[]) => readFileSync(join(RAIZ, ...p), "utf8");

describe("el veredicto", () => {
  it("si el rol de tenant ve filas sin contexto, NO aísla", () => {
    // Es el caso de `postgres`: las políticas no le rigen, así que ve todo.
    expect(veredictoDeAislamiento(25, 25)).toBe("no_aisla");
  });

  it("y basta con que vea UNA: la política es «solo las de mi organización»", () => {
    // No hace falta que vea todas. Afuera de una transacción no hay organización, así que
    // cualquier fila visible significa que la política no está rigiendo.
    expect(veredictoDeAislamiento(1000, 1)).toBe("no_aisla");
  });

  it("si no ve ninguna, aísla", () => {
    expect(veredictoDeAislamiento(25, 0)).toBe("aisla");
  });

  it("con la tabla vacía no se puede concluir", () => {
    // Una base nueva o de pruebas: «no ve filas» no prueba nada si no hay filas.
    expect(veredictoDeAislamiento(0, 0)).toBe("sin_datos");
  });

  it("y «sin datos» manda incluso si el tenant viera algo (no puede, pero no se adivina)", () => {
    expect(veredictoDeAislamiento(0, 5)).toBe("sin_datos");
  });
});

describe("el guardián corta antes de hacer nada", () => {
  const db = leer("packages", "database", "src", "index.ts");
  const script = leer("apps", "worker", "scripts", "fix-media-types.ts");

  it("«no_aisla» LANZA, no avisa", () => {
    // Un aviso en un barrido de 14 organizaciones se pierde en el scroll y el informe se cree.
    expect(db).toMatch(/if \(r === "no_aisla"\)[\s\S]{0,120}throw new Error\(/);
  });

  it("y el mensaje dice qué poner en DATABASE_URL", () => {
    // Sin eso, el operador reintenta con la misma conexión. La aserción va acotada AL MENSAJE:
    // `conversia_app` aparece en otros tres comentarios del archivo, así que mirarlo entero
    // pasaba siempre — lo cazó una mutación que vaciaba justo esta línea.
    const msg = db.match(/if \(r === "no_aisla"\) \{[\s\S]*?\);\s*\n\s*\}/);
    expect(msg, "no se encontró el bloque del error").toBeTruthy();
    expect(msg![0]).toContain("conversia_app");
    expect(msg![0]).toContain("NO `postgres`");
    expect(msg![0]).toContain("DIRECT_DATABASE_URL sí es el superusuario");
  });

  it("«sin_datos» NO corta: una base vacía no es un error", () => {
    expect(db).toMatch(/if \(r === "sin_datos"\)[\s\S]{0,200}console\.warn/);
  });

  it("el script lo exige ANTES de tocar una sola organización", () => {
    // Que la llamada exista no alcanza: tiene que ir antes de leer las organizaciones, o el
    // barrido ya habría arrancado cuando se entera.
    const guardia = script.indexOf('await exigirAislamiento("fix-media-types")');
    const primerUso = script.indexOf("admin.organization.findMany");
    expect(guardia, "no se encontró la guardia").toBeGreaterThan(-1);
    expect(primerUso).toBeGreaterThan(-1);
    expect(guardia).toBeLessThan(primerUso);
    // Y en el cuerpo de main, no comentada.
    expect(script).toMatch(/^\s*await exigirAislamiento\("fix-media-types"\);$/m);
  });
});
