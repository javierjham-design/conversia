#!/usr/bin/env node
/**
 * ¿ESTÁN LOS CUATRO SERVICIOS DE PRODUCCIÓN CORRIENDO EL ÚLTIMO COMMIT?
 *
 * Por qué existe (30-nov-2026, aprendido a golpes). Railway tuvo el plan vencido tres días y
 * rechazó todo despliegue. Al desbloquearse, el workflow de `conversia-web` se relanzó y
 * quedó al día… pero `api`, `worker` y `web` se autodespliegan por la integración de GitHub,
 * **y esa integración no reintenta sola los commits que rechazó**. Los tres siguieron
 * CUATRO COMMITS ATRÁS sin una sola señal roja en ninguna parte:
 *
 *   - El CI de los PR estaba verde (el código estaba bien; nunca fue el código).
 *   - `/health/status` decía `ok: true` (está sano… corriendo código viejo).
 *   - `smoke-prod` solo mira `app.conversia.cl/version.json`, o sea SOLO la web.
 *
 * Resultado: el dueño vio tres días una función que creía desplegada —los logos de las redes
 * y la tarjeta de TikTok— y lo que había mergeado no estaba en ninguna parte. «Mergeado» no
 * es «en producción», y hasta hoy nada lo comprobaba servicio por servicio.
 *
 * Se pone ROJO si cualquiera está atrás, si su último despliegue falló, o si corre un commit
 * que no está en esta rama (nadie sabría qué está corriendo). Necesita el CLI de Railway
 * autenticado (el `RAILWAY_TOKEN` de proyecto sirve).
 *
 *   node tools/ops/verificar-servicios.mjs
 *   node tools/ops/verificar-servicios.mjs --servicios=api,worker
 *   node tools/ops/verificar-servicios.mjs --ref=origin/main
 *   node tools/ops/verificar-servicios.mjs --autoprueba    (prueba la lógica, sin red ni CLI)
 *
 * Y para arreglarlo cuando canta:  railway redeploy -s <servicio> --from-source -y
 * (sin `--from-source` vuelve a desplegar EL MISMO commit viejo y no arregla nada).
 */
import { execFileSync, execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/**
 * Servicios que NO se despliegan desde el repositorio de GitHub sino subiendo el árbol
 * (`railway up`, que es lo que hace el workflow de conversia-web). Railway no les guarda
 * ningún `commitHash`, así que preguntarle a Railway no sirve: a éstos se les pregunta a
 * ELLOS, por el `version.json` que sella `stamp-version.mjs` en cada publicación. Es, además,
 * la prueba más fuerte: no dice qué se intentó desplegar, dice qué está sirviendo.
 */
export const POR_VERSION_JSON = { "conversia-web": "https://app.conversia.cl/version.json" };

/**
 * El workflow que despliega cada servicio de `POR_VERSION_JSON`. Tiene filtro de rutas (`on.push.paths`):
 * un commit que no las toca no lo despliega, y eso no es atraso. Hasta el 19-dic-2026 se contaba
 * todo commit, y un merge que solo tocaba la API (#710) dejó `smoke-prod` en ROJO cuatro días
 * seguidos sin que faltara desplegar nada: un canario que grita siempre deja de mirarse.
 */
export const WORKFLOW_DE_DESPLIEGUE = { "conversia-web": ".github/workflows/deploy-conversia-web.yml" };

/**
 * Las rutas de `on.push.paths` de un workflow, tal como están escritas. Sin parser de YAML: la lista
 * es plana y es la primera `paths:` del archivo. Si no la encuentra devuelve [] y se cuenta todo
 * commit, que es lo prudente. PURA.
 */
export function rutasDelWorkflow(texto) {
  const lineas = String(texto).split(/\r?\n/);
  const i = lineas.findIndex((l) => /^\s*paths:\s*$/.test(l));
  if (i < 0) return [];
  const rutas = [];
  for (const l of lineas.slice(i + 1)) {
    const m = l.match(/^\s*-\s*["']?([^"'#\s]+)["']?\s*(#.*)?$/);
    if (!m) break;
    rutas.push(m[1]);
  }
  return rutas;
}

/** Estados en los que un despliegue todavía se está cociendo: no son un fallo. */
const EN_CURSO = new Set(["BUILDING", "DEPLOYING", "INITIALIZING", "QUEUED", "WAITING", "NEEDS_APPROVAL"]);
/** Estados que sí son un fallo. */
const FALLIDO = new Set(["FAILED", "CRASHED"]);

export const ARREGLO = [
  "api/worker/web:  railway redeploy -s <servicio> --from-source -y   (sin --from-source se redespliega el MISMO commit viejo)",
  "conversia-web:   gh workflow run deploy-conversia-web.yml --ref main",
];

/**
 * Decide, SIN red y SIN git, si un servicio de Railway está al día.
 *
 * Está suelto de todo a propósito: es la única parte que puede equivocarse de forma
 * interesante, y así la autoprueba (y con ella el CI) la vigila sin credenciales.
 *
 * @param lista  despliegues de más nuevo a más viejo, tal como los da `railway deployment list --json`
 * @param ayudas `{ esAncestro(sha, ref), contarDetras(sha, ref) }` — el trato con git
 */
export function evaluarRailway(servicio, lista, esperado, ayudas) {
  const problemas = [];
  // El que MANDA es el último que llegó a SUCCESS; el más nuevo sirve para ver si hay uno en
  // curso o uno que acaba de fallar.
  const masNuevo = lista[0];
  const vivo = lista.find((d) => d.status === "SUCCESS");

  if (!vivo) {
    const estado = masNuevo ? masNuevo.status : "ninguno";
    problemas.push(`${servicio}: no tiene NINGÚN despliegue en SUCCESS (último: ${estado})`);
    return { fila: [servicio, "—", estado, "sin despliegue bueno"], problemas };
  }

  const sha = String((vivo.meta && vivo.meta.commitHash) || "");
  const corto = sha ? sha.slice(0, 8) : "sin commit";
  let nota = "";

  if (!sha) {
    // Despliegue desde imagen o subida directa: no hay commit que comparar. No se puede
    // afirmar que esté al día, y decirlo es mejor que callarlo.
    nota = "desplegado sin commit (imagen o `railway up`): no se puede comparar";
    problemas.push(`${servicio}: ${nota}`);
  } else if (sha === esperado) {
    nota = "al día";
  } else if (!ayudas.esAncestro(sha, esperado)) {
    nota = `el commit ${corto} NO está en la rama de referencia: nadie puede revisar qué corre`;
    problemas.push(`${servicio}: ${nota}`);
  } else {
    nota = `ATRÁS ${ayudas.contarDetras(sha, esperado)} commit(s) — falta desplegar`;
    problemas.push(`${servicio}: ${nota} (corre ${corto}, debería correr ${esperado.slice(0, 8)})`);
  }

  if (masNuevo && masNuevo !== vivo) {
    if (EN_CURSO.has(masNuevo.status)) nota += ` · hay uno EN CURSO (${masNuevo.status})`;
    else if (FALLIDO.has(masNuevo.status)) {
      const fallidoSha = String((masNuevo.meta && masNuevo.meta.commitHash) || "").slice(0, 8);
      nota += ` · el último despliegue FALLÓ (${masNuevo.status}${fallidoSha ? ` de ${fallidoSha}` : ""})`;
      problemas.push(`${servicio}: el despliegue más reciente terminó en ${masNuevo.status}`);
    }
  }

  return { fila: [servicio, corto, vivo.status, nota], problemas };
}

/**
 * Lo mismo para los servicios que se miden por su `version.json`. Con `rutas` (las del filtro de su
 * workflow), solo cuentan como atraso los commits que las tocan.
 */
export function evaluarVersionJson(servicio, sha, esperado, ayudas, rutas = []) {
  if (sha && sha === esperado) return { fila: [servicio, sha.slice(0, 8), "version.json", "al día"], problemas: [] };
  const conRutas = rutas.length > 0 && sha && ayudas.esAncestro(sha, esperado);
  const detras = !sha ? "?" : conRutas ? ayudas.contarDetras(sha, esperado, rutas) : ayudas.contarDetras(sha, esperado);
  if (conRutas && detras === "0") {
    const nota = `al día (los ${ayudas.contarDetras(sha, esperado)} commit(s) siguientes no tocan sus rutas de despliegue)`;
    return { fila: [servicio, sha.slice(0, 8), "version.json", nota], problemas: [] };
  }
  const nota = `ATRÁS ${detras} commit(s) — falta desplegar`;
  return {
    fila: [servicio, sha ? sha.slice(0, 8) : "sin sha", "version.json", nota],
    problemas: [`${servicio}: ${nota} (sirve ${sha ? sha.slice(0, 8) : "nada"}, debería servir ${esperado.slice(0, 8)})`],
  };
}

// --------------------------------------------------------------------------------------

const arg = (nombre, pordefecto = "") => {
  const hit = process.argv.find((a) => a.startsWith(`--${nombre}=`));
  return hit ? hit.slice(nombre.length + 3) : pordefecto;
};

function git(args, cwd) {
  return execFileSync("git", args, { encoding: "utf8", cwd }).trim();
}

/**
 * El trato con git, en un sitio, para poder cambiarlo por dobles en la autoprueba. `cwd` existe para
 * que la autoprueba lo corra de verdad contra un repositorio de juguete (ver `autoprueba`).
 */
function ayudasGit(cwd) {
  return {
    esAncestro(sha, ref) {
      try {
        git(["cat-file", "-e", `${sha}^{commit}`], cwd);
        git(["merge-base", "--is-ancestor", sha, ref], cwd);
        return true;
      } catch {
        return false;
      }
    },
    contarDetras(sha, ref, rutas = []) {
      try {
        // `:(glob)` para que `**` signifique lo mismo que en el filtro de rutas de GitHub.
        return git(["rev-list", "--count", `${sha}..${ref}`, ...(rutas.length ? ["--", ...rutas.map((r) => `:(glob)${r}`)] : [])], cwd);
      } catch {
        return "?"; // clon superficial: da igual, lo que importa es que es distinto
      }
    },
  };
}
const AYUDAS_GIT = ayudasGit();

/** Las rutas del filtro del workflow que despliega `servicio`, leídas del archivo del repo. */
function rutasDeDespliegue(servicio) {
  const wf = WORKFLOW_DE_DESPLIEGUE[servicio];
  if (!wf) return [];
  try {
    return rutasDelWorkflow(readFileSync(new URL(`../../${wf}`, import.meta.url), "utf8"));
  } catch {
    return []; // sin el archivo, todo commit cuenta: mejor un rojo de más que un verde falso
  }
}

function despliegues(servicio) {
  // Por shell a propósito: en Windows el CLI es `railway.exe`/`railway.cmd` y `execFileSync`
  // sin shell no resuelve ninguno de los dos (`spawnSync railway ENOENT`). Se usa `execSync`
  // con la orden ya armada en vez de `execFileSync(..., {shell:true})` porque esa combinación
  // emite DEP0190 (concatena los argumentos sin escaparlos). Aquí no hay nada que escapar: el
  // nombre del servicio se valida contra esta forma antes de llegar.
  if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(servicio)) throw new Error(`nombre de servicio no admitido: ${servicio}`);
  const salida = execSync(`railway deployment list -s ${servicio} --json`, {
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const j = JSON.parse(salida);
  return Array.isArray(j) ? j : j.deployments || [];
}

async function autoprueba() {
  const NUEVO = "6c8fda47f6b86bff4d763c4dfb679c917ffe6933";
  const VIEJO = "34c726be1a2b3c4d5e6f708192a3b4c5d6e7f809";
  const AJENO = "ffffffffffffffffffffffffffffffffffffffff";
  // Doble de git: VIEJO sí es ancestro de NUEVO, AJENO no lo es.
  const ayudas = { esAncestro: (sha) => sha === VIEJO, contarDetras: () => "4" };
  const dep = (status, commitHash) => ({ status, meta: commitHash ? { commitHash } : {} });

  const fallos = [];
  let casos = 0;
  const comprobar = (nombre, cond, detalle = "") => {
    casos++;
    if (cond) console.log(`  ✔ ${nombre}`);
    else {
      console.log(`  ✘ ${nombre}${detalle ? ` — ${detalle}` : ""}`);
      fallos.push(nombre);
    }
  };

  let r = evaluarRailway("api", [dep("SUCCESS", NUEVO)], NUEVO, ayudas);
  comprobar("al día no es problema", r.problemas.length === 0 && r.fila[3] === "al día", JSON.stringify(r.problemas));

  r = evaluarRailway("api", [dep("SUCCESS", VIEJO)], NUEVO, ayudas);
  comprobar("un commit viejo SÍ es problema", r.problemas.length === 1 && /ATRÁS 4/.test(r.fila[3]), JSON.stringify(r.problemas));

  r = evaluarRailway("api", [dep("SUCCESS", AJENO)], NUEVO, ayudas);
  comprobar("un commit que no está en la rama es problema", r.problemas.length === 1 && /NO está en la rama/.test(r.fila[3]));

  r = evaluarRailway("api", [dep("FAILED", NUEVO), dep("SUCCESS", VIEJO)], NUEVO, ayudas);
  comprobar(
    "si el último despliegue FALLÓ se dice, además de que está atrás",
    r.problemas.length === 2 && /FALLÓ/.test(r.fila[3]) && /ATRÁS/.test(r.fila[3]),
    JSON.stringify(r.problemas),
  );

  r = evaluarRailway("api", [dep("BUILDING", NUEVO), dep("SUCCESS", VIEJO)], NUEVO, ayudas);
  comprobar("uno EN CURSO se avisa pero no suma un problema aparte", r.problemas.length === 1 && /EN CURSO/.test(r.fila[3]), JSON.stringify(r.problemas));

  r = evaluarRailway("api", [dep("FAILED", NUEVO)], NUEVO, ayudas);
  comprobar("sin ningún SUCCESS es problema", r.problemas.length === 1 && /NINGÚN despliegue en SUCCESS/.test(r.problemas[0]));

  r = evaluarRailway("api", [dep("SUCCESS", "")], NUEVO, ayudas);
  comprobar("desplegado sin commit NO se da por bueno", r.problemas.length === 1 && /no se puede comparar/.test(r.fila[3]));

  r = evaluarVersionJson("conversia-web", NUEVO, NUEVO, ayudas);
  comprobar("version.json al día no es problema", r.problemas.length === 0);

  r = evaluarVersionJson("conversia-web", VIEJO, NUEVO, ayudas);
  comprobar("version.json atrás SÍ es problema", r.problemas.length === 1 && /ATRÁS 4/.test(r.fila[3]));

  r = evaluarVersionJson("conversia-web", "", NUEVO, ayudas);
  comprobar("version.json sin sha es problema", r.problemas.length === 1);

  // Con el filtro de rutas del workflow: solo es atraso lo que el workflow habría desplegado.
  const RUTAS = ["apps/conversia-web/**", "packages/**"];
  const conRutas = (tocan) => ({ ...ayudas, contarDetras: (_s, _r, rutas = []) => (rutas.length ? tocan : "4") });
  r = evaluarVersionJson("conversia-web", VIEJO, NUEVO, conRutas("0"), RUTAS);
  comprobar("atrás en commits que NO tocan sus rutas no es problema", r.problemas.length === 0 && /no tocan sus rutas/.test(r.fila[3]), JSON.stringify(r));
  r = evaluarVersionJson("conversia-web", VIEJO, NUEVO, conRutas("2"), RUTAS);
  comprobar("atrás en commits que SÍ tocan sus rutas es problema (y cuenta esos)", r.problemas.length === 1 && /ATRÁS 2/.test(r.fila[3]), JSON.stringify(r));
  r = evaluarVersionJson("conversia-web", AJENO, NUEVO, conRutas("0"), RUTAS);
  comprobar("un sha que no está en la rama no se salva por las rutas", r.problemas.length === 1, JSON.stringify(r));

  const ejemplo = 'on:\n  push:\n    branches: [main]\n    paths:\n      - "apps/web/**"\n      - packages/**   # compartidos\n      - \'.github/x.yml\'\n  workflow_dispatch: {}\n';
  comprobar("lee la lista de paths con comillas y comentarios", JSON.stringify(rutasDelWorkflow(ejemplo)) === JSON.stringify(["apps/web/**", "packages/**", ".github/x.yml"]), JSON.stringify(rutasDelWorkflow(ejemplo)));
  comprobar("un workflow sin paths no tiene filtro", rutasDelWorkflow("on:\n  push:\n    branches: [main]\n").length === 0);
  // L5 (19-dic-2026) — el caso que dejaba el humo diario en rojo, contra git DE VERDAD (los dobles de
  // arriba no prueban el filtro `-- :(glob)…`): un repositorio de juguete con un commit de la web y,
  // después, uno de la API. La web desplegada en el commit de la web está al día; un commit posterior
  // en `packages/` (que su workflow sí despliega) la deja atrás.
  const juguete = mkdtempSync(join(tmpdir(), "verificar-servicios-"));
  try {
    const g = (...a) => git(["-c", "core.autocrlf=false", "-c", "user.email=autoprueba@local", "-c", "user.name=autoprueba", "-c", "commit.gpgsign=false", ...a], juguete);
    const commit = (archivo, msj) => {
      mkdirSync(join(juguete, dirname(archivo)), { recursive: true });
      writeFileSync(join(juguete, archivo), `${msj}
`);
      g("add", "-A");
      g("commit", "-q", "-m", msj);
      return g("rev-parse", "HEAD");
    };
    g("init", "-q");
    commit("README.md", "inicio");
    const deLaWeb = commit("apps/conversia-web/src/page.tsx", "la web");
    const deLaApi = commit("apps/api/src/main.ts", "la api");
    const reales = ayudasGit(juguete);
    r = evaluarVersionJson("conversia-web", deLaWeb, deLaApi, reales, RUTAS);
    comprobar("commit de API después del último de web: la web está al día (git real)", r.problemas.length === 0 && /no tocan sus rutas/.test(r.fila[3]), JSON.stringify(r));
    const dePaquetes = commit("packages/types/src/index.ts", "un paquete");
    r = evaluarVersionJson("conversia-web", deLaWeb, dePaquetes, reales, RUTAS);
    comprobar("un commit posterior en packages/ sí la deja atrás (git real)", r.problemas.length === 1 && /ATRÁS 1/.test(r.fila[3]), JSON.stringify(r));
  } finally {
    rmSync(juguete, { recursive: true, force: true });
  }

  const reales = rutasDeDespliegue("conversia-web");
  comprobar("lee el filtro REAL de deploy-conversia-web.yml", reales.includes("apps/conversia-web/**") && reales.includes("packages/**"), JSON.stringify(reales));

  if (fallos.length) {
    console.error(`\n✖ autoprueba: ${fallos.length} fallo(s)`);
    process.exitCode = 1;
    return;
  }
  console.log(`\n✔ autoprueba: la lógica decide bien en los ${casos} casos.`);
}

async function main() {
  if (process.argv.includes("--autoprueba")) return autoprueba();

  const SERVICIOS = arg("servicios", "api,worker,web,conversia-web")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const REF = arg("ref", "HEAD");
  const esperado = git(["rev-parse", REF]);
  console.log(`Commit esperado (${REF}): ${esperado.slice(0, 8)}  «${git(["log", "-1", "--format=%s", REF]).slice(0, 70)}»\n`);

  const problemas = [];
  const filas = [];

  for (const servicio of SERVICIOS) {
    const url = POR_VERSION_JSON[servicio];
    if (url) {
      let sha = "";
      try {
        const res = await fetch(`${url}?t=${Date.now()}`, { cache: "no-store", signal: AbortSignal.timeout(20_000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        sha = String((await res.json()).sha || "");
      } catch (e) {
        problemas.push(`${servicio}: no se pudo leer ${url} (${String((e && e.message) || e).slice(0, 80)})`);
        filas.push([servicio, "?", "version.json", "no se pudo leer"]);
        continue;
      }
      const r = evaluarVersionJson(servicio, sha, esperado, AYUDAS_GIT, rutasDeDespliegue(servicio));
      filas.push(r.fila);
      problemas.push(...r.problemas);
      continue;
    }

    let lista;
    try {
      lista = despliegues(servicio);
    } catch (e) {
      problemas.push(`${servicio}: no se pudo consultar Railway (${String((e && e.message) || e).split("\n")[0].slice(0, 120)})`);
      filas.push([servicio, "?", "?", "no se pudo consultar"]);
      continue;
    }
    const r = evaluarRailway(servicio, lista, esperado, AYUDAS_GIT);
    filas.push(r.fila);
    problemas.push(...r.problemas);
  }

  const ancho = (i) => Math.max(...filas.map((f) => String(f[i]).length));
  for (const f of filas) {
    console.log(`  ${String(f[0]).padEnd(ancho(0))}  ${String(f[1]).padEnd(ancho(1))}  ${String(f[2]).padEnd(ancho(2))}  ${f[3]}`);
  }

  // Nunca `process.exit()`: en Windows, forzar la salida con el socket del `fetch` todavía en
  // el grupo de conexiones reutilizables revienta con una aserción de libuv y el proceso
  // termina en 127 DESPUÉS de imprimir «✔». Un guardián que informa bien y sale mal es peor
  // que no tenerlo. Con `exitCode` el proceso se cierra solo, con el código correcto.
  if (problemas.length === 0) {
    console.log(`\n✔ Los ${SERVICIOS.length} servicios corren ${esperado.slice(0, 8)}.`);
    process.exitCode = 0;
    return;
  }

  const titulo = "PRODUCCION NO ESTA AL DIA";
  // `::error::` para que, corriendo en GitHub Actions, el job salga ROJO y con anotación.
  if (process.env.GITHUB_ACTIONS === "true") console.log(`::error title=${titulo}::${problemas.join(" · ")} — arreglo: ${ARREGLO.join(" | ")}`);
  console.error(`\n✖ ${titulo}`);
  for (const p of problemas) console.error(`  - ${p}`);
  console.error("\nArreglo:");
  for (const a of ARREGLO) console.error(`  ${a}`);
  process.exitCode = 1;
}

await main();
