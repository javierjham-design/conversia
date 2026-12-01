import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/* EL AUDITOR DEL CONTADOR, Y QUE ALGUIEN LO CORRA.
 *
 * `auditar-creditos.mjs` responde la pregunta de la que cuelga la rentabilidad: ¿cada respuesta
 * que dio el bot quedó cobrada, UNA vez y por el monto exacto? Existía desde el 28-oct-2026 y
 * **nadie lo corría solo**: había que acordarse.
 *
 * Al correrlo a mano el 1-dic aparecieron dos cosas:
 *
 *  1. La única cuenta en Créditos IA no había dado NI UNA respuesta, así que el contador no se
 *     podía validar con datos. De ahí el canario: el día que entre el primer cliente de verdad
 *     —que es cuando un crédito regalado empieza a costar plata— avisa solo.
 *  2. `EXIGIR_COSTO=1` **no fallaba** con cero respuestas. La bandera existe para que el margen
 *     no se dé por bueno sin datos, y su chequeo vivía dentro de la rama «hay créditos pero sin
 *     costo», inalcanzable cuando no hay créditos. Resultado: imprimía «✔ EL CONTADOR CUADRA» y
 *     salía con 0 justo en el caso de no tener ningún dato. Un sello verde sobre un silencio. */

const RAIZ = join(__dirname, "..", "..", "..");
const leer = (...p: string[]) => readFileSync(join(RAIZ, ...p), "utf8");

const SCRIPT = leer("packages", "database", "scripts", "auditar-creditos.mjs");
const FLUJO = leer(".github", "workflows", "auditoria-creditos.yml");

describe("«no hay datos» se decide en UN lugar", () => {
  it("las DOS maneras de no tener datos cuentan: sin créditos o sin costo", () => {
    // Si solo mirara una, la otra volvería a quedar sin cubrir — que es el defecto original.
    expect(SCRIPT).toMatch(
      /const sinDatosDeCosto = creditosCobradosTotal <= 0 \|\| costoUsdTotal <= 0;/,
    );
  });

  it("y EXIGIR_COSTO se evalúa FUERA de las ramas, contra ese dato", () => {
    const check = SCRIPT.match(/if \(sinDatosDeCosto && process\.env\.EXIGIR_COSTO === "1"\) \{[\s\S]*?\n  \}/);
    expect(check, "no se encontró el chequeo de EXIGIR_COSTO").toBeTruthy();
    expect(check![0]).toContain("problemas++");
  });

  it("no quedó una segunda copia del chequeo dentro de una rama", () => {
    // Dos copias es como el chequeo terminó cubriendo un caso y no el otro.
    expect(SCRIPT.match(/EXIGIR_COSTO === "1"/g) ?? []).toHaveLength(1);
  });

  it("el chequeo va ANTES del veredicto, o no lo cambia", () => {
    // `problemas++` después del veredicto no mueve ni el texto ni el código de salida.
    //
    // El ancla es la LÍNEA DEL CÓDIGO, no el texto «EL CONTADOR CUADRA»: ese texto aparece
    // también en el comentario de arriba, que cuenta el defecto viejo, y buscarlo hacía fallar
    // la prueba contra el comentario en vez de medir el orden real.
    const i = SCRIPT.indexOf('if (sinDatosDeCosto && process.env.EXIGIR_COSTO === "1")');
    const j = SCRIPT.indexOf("process.exitCode = problemas === 0");
    expect(i).toBeGreaterThan(-1);
    expect(j).toBeGreaterThan(-1);
    expect(i).toBeLessThan(j);
  });

  it("y el código de salida sale de `problemas`, que es lo que ve el canario", () => {
    expect(SCRIPT).toMatch(/process\.exitCode = problemas === 0 \? 0 : 1;/);
  });
});

describe("el canario diario", () => {
  it("corre solo, con horario", () => {
    expect(FLUJO).toMatch(/schedule:/);
    expect(FLUJO).toMatch(/cron: "30 13 \* \* \*"/);
  });

  it("apunta al auditor y por la URL PÚBLICA de la base", () => {
    // Acotado a la LÍNEA DEL COMANDO. Buscar «DATABASE_PUBLIC_URL» en todo el archivo pasaba
    // igual con la base cambiada, porque el nombre aparece también en el comentario que explica
    // qué shell expande cada variable. Tercera vez en la misma sesión que una aserción caza un
    // comentario propio en vez del código.
    const cmd = FLUJO.match(/railway run -s Postgres[^\n]*/);
    expect(cmd, "no se encontró el comando del auditor").toBeTruthy();
    expect(cmd![0]).toContain("scripts/auditar-creditos.mjs");
    expect(cmd![0]).toContain('DATABASE_URL=\\"\\$DATABASE_PUBLIC_URL\\"');
  });

  it("construye los paquetes antes: la aritmética del cobro sale del `dist` de agents", () => {
    // Sin esto el script mide con un `dist` viejo —o no arranca— y el verde no significaría nada.
    //
    // Y tiene que ser el build COMPLETO (turbo), no `--filter @conversia/agents`: ese compila
    // agents SOLO, sin sus dependencias, y en un checkout limpio revienta con `TS7006 implicitly
    // has an 'any' type` porque no resuelve sus tipos. En mi máquina pasaba porque los `dist` de
    // los otros paquetes ya existían: lo destapó el primer disparo REAL del workflow.
    // Las dos aserciones van contra LÍNEAS DE COMANDO (`- run:`), no contra el archivo: el
    // comentario de arriba nombra el build filtrado para explicar por qué no sirve, y un
    // `not.toContain` sobre el archivo entero se caía contra ese comentario. Cuarta vez en la
    // sesión con la misma trampa — y esta, escribiendo justo el arreglo de esa trampa.
    // El archivo esta en CRLF, asi que el final de linea se absorbe con \s*: en modo
    // multilinea, $ no matchea antes del retorno de carro.
    const i = FLUJO.search(/^[ 	]*- run: pnpm build\s*$/m);
    const j = FLUJO.indexOf("scripts/auditar-creditos.mjs");
    expect(i, "el canario tiene que construir el monorepo completo").toBeGreaterThan(-1);
    expect(i).toBeLessThan(j);
    expect(FLUJO, "ningún paso puede construir agents SOLO").not.toMatch(
      /^[ 	]*- run: pnpm --filter @conversia\/agents build/m,
    );
  });

  it("si falta el token, FALLA avisando: nadie vigilando no puede verse verde", () => {
    expect(FLUJO).toMatch(/if \[ -z "\$RAILWAY_TOKEN" \]; then/);
    expect(FLUJO).toContain("::error title=");
    expect(FLUJO).toMatch(/exit 1/);
  });

  it("NO exige costo real en la corrida diaria", () => {
    // Hoy ninguna cuenta en créditos consumió nada: exigirlo lo dejaría rojo todos los días y en
    // una semana nadie lo mira. Rojo tiene que significar «hay un descuadre».
    expect(FLUJO).toMatch(/EXIGIR_COSTO: \$\{\{ github\.event\.inputs\.exigir_costo == 'true' && '1' \|\| '' \}\}/);
  });

  it("y no corre en los PRs: apunta a producción", () => {
    expect(FLUJO).not.toMatch(/^\s*pull_request:/m);
  });
});
