import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Guardián: un workflow no puede informar ÉXITO sin haber hecho su trabajo.
 *
 * Esto ya había pasado dos veces y la segunda costó caro:
 *
 * 1. `deploy-conversia-web.yml` (28-oct-2026): sin el token se saltaba el deploy con un
 *    aviso y terminaba en verde. Producción sirvió un commit de la mañana con trece
 *    commits ya en main —arreglos de cobro entre ellos— sin una sola señal roja.
 * 2. `db-backup.yml` (descubierto el 30-nov-2026): el preflight emitía un `::notice::`,
 *    ponía `ready=false` y los SEIS pasos siguientes —dump, subida al bucket y
 *    verificación de restore— se omitían. Dos tics verdes al día durante meses diciendo
 *    "backup ok" sobre una base de la que no existía ni una copia fuera de Railway. El
 *    único secret configurado en el repo era `RAILWAY_TOKEN`.
 *
 * La regla que queda escrita: si a un job le falta lo que necesita para hacer su trabajo,
 * se pone ROJO. Un rojo molesta; creer que hay respaldo cuando no hay cuesta el negocio.
 */

const WORKFLOWS = join(__dirname, "..", "..", "..", ".github", "workflows");
const leer = (f: string) => readFileSync(join(WORKFLOWS, f), "utf8").replace(/\r\n/g, "\n");
const todos = () => readdirSync(WORKFLOWS).filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"));

/** Devuelve SOLO el texto del paso que empieza por ese nombre (hasta el siguiente paso). */
function paso(archivo: string, nombre: string): string {
  const src = leer(archivo);
  const i = src.indexOf(`- name: ${nombre}`);
  expect(i, `${archivo} ya no tiene el paso «${nombre}»`).toBeGreaterThanOrEqual(0);
  const resto = src.slice(i + 10);
  const fin = resto.indexOf("- name:");
  return fin === -1 ? resto : resto.slice(0, fin);
}

/** Los jobs que TIENEN que ponerse rojos si les falta su configuración, y el paso que decide. */
const NO_PUEDEN_MENTIR = [
  { archivo: "db-backup.yml", pasoGuardian: "Preflight", porque: "un backup que no corre no se descubre al configurarlo, se descubre el día que hace falta" },
  { archivo: "deploy-conversia-web.yml", pasoGuardian: "Publicar en Railway", porque: "un deploy que informa éxito sin desplegar deja producción atrás en silencio" },
  {
    archivo: "smoke-prod.yml",
    pasoGuardian: "Los cuatro servicios corren el último commit",
    porque: "sin token nadie vigila si api/worker/web se quedaron atrás, que es justo lo que pasó tres días el 30-nov-2026",
  },
];

describe("Los workflows no informan éxito sin trabajar", () => {
  for (const { archivo, pasoGuardian, porque } of NO_PUEDEN_MENTIR) {
    it(`${archivo} se pone ROJO si le falta su configuración (${porque})`, () => {
      // Acotado AL PASO que decide: buscar `exit 1` en todo el archivo era un guardián que
      // no servía —hay `exit 1` en otros pasos—, y una mutación que borraba justo el del
      // preflight pasó por verde. Lo cacé rompiéndolo a propósito.
      const guardian = paso(archivo, pasoGuardian);
      // Tiene que cortar de verdad…
      expect(guardian, `${archivo}: el paso «${pasoGuardian}» no corta cuando falta configuración`).toMatch(/exit 1/);
      // …y decirlo como ERROR, que es lo que pinta el job de rojo. Un `::notice::` no.
      expect(guardian, `${archivo}: el paso «${pasoGuardian}» avisa con ::notice:: en vez de ::error::`).toMatch(/::error/);
    });
  }

  it("ningún workflow se apaga solo con una bandera de «no configurado»", () => {
    // El patrón exacto que dejó el backup en verde: `echo "ready=false" >> $GITHUB_OUTPUT`
    // y después `if: steps.pre.outputs.ready == 'true'` en todo lo que importa. Si vuelve a
    // aparecer, el job entero se vuelve decorativo y nadie lo nota.
    const culpables: string[] = [];
    for (const f of todos()) {
      const src = leer(f);
      for (const m of src.matchAll(/(\w+)\s*=\s*false["']?\s*>>\s*"?\$GITHUB_OUTPUT/g)) {
        culpables.push(`${f}: ${m[1]}=false → $GITHUB_OUTPUT`);
      }
    }
    expect(culpables, "estas banderas apagan los pasos siguientes y dejan el job en verde").toEqual([]);
  });

  it("el backup nombra TODOS los secrets que necesita, para que se sepa qué poner", () => {
    const src = leer("db-backup.yml");
    // Acotado AL PASO del preflight a propósito: los nombres también salen en el comentario
    // de cabecera, así que buscarlos en todo el archivo sería un guardián que no puede
    // fallar — se cumple solo y no protege nada.
    const i = src.indexOf("- name: Preflight");
    expect(i, "db-backup.yml ya no tiene un paso de preflight").toBeGreaterThanOrEqual(0);
    const resto = src.slice(i + 10);
    const paso = resto.slice(0, resto.indexOf("- name:"));
    // Si el preflight comprueba un secret pero no lo nombra en el error, el dueño ve
    // "falta algo" y no sabe qué. Son los cinco que el job usa de verdad.
    for (const s of ["DATABASE_PUBLIC_URL", "BACKUP_S3_ENDPOINT", "BACKUP_S3_BUCKET", "BACKUP_S3_ACCESS_KEY_ID", "BACKUP_S3_SECRET_ACCESS_KEY"]) {
      expect(paso, `el preflight de db-backup.yml no nombra ${s} al fallar`).toContain(s);
    }
  });

  it("el backup sigue VERIFICANDO el restore, no solo subiendo el archivo", () => {
    // Un dump que se sube y no se puede restaurar no es un backup. El paso existe; que no
    // se vaya en una limpieza futura.
    const src = leer("db-backup.yml");
    expect(src).toMatch(/Verificar restore DESDE el storage/);
    expect(src).toMatch(/pg_restore/);
  });
});
