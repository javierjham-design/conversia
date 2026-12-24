#!/usr/bin/env node
/**
 * CALIBRACIÓN DEL JUEZ DE CALIDAD (vigilante V2, ADR-26).
 *
 * Corre el juez sobre las 60 respuestas etiquetadas a mano de `tools/sim/fixtures/juez/casos.json`
 * (20 buenas, 40 con fallas conocidas) y mide:
 *   - detección: fallas en que el juez marcó al menos una de sus banderas esperadas → ≥ 90 %
 *   - falsos positivos: respuestas buenas a las que les marcó CUALQUIER bandera   → ≤ 10 %
 * Si no pasa, se ajusta la RÚBRICA (`packages/agents/src/quality-rubric.ts`), nunca el umbral.
 * Hasta que el juez real pase, el vigilante no abre excepciones (`VIGILANTE_JUEZ_MODO=registra`).
 *
 *   pnpm --filter @conversia/agents build
 *   node tools/sim/juez-calibracion.mjs            # juez determinista (gratis; es el que corre en cada PR)
 *   ANTHROPIC_API_KEY=… node tools/sim/juez-calibracion.mjs --real
 *                                                  # claude-haiku-4-5: 60 llamadas, ~US$ 0,25
 *   … --casos tools/sim/fixtures/juez/casos-validacion.json
 *                                                  # el set de VALIDACIÓN (48 casos nuevos, 23-dic): mide
 *                                                  # el juez con casos que no sirvieron para ajustarlo
 *
 * `--real` cuesta dinero: en GitHub corre SOLO a mano (`.github/workflows/juez-calibracion.yml`,
 * workflow_dispatch). El informe (`tools/sim/out/juez-calibracion-<modo>.json`) no lleva ningún
 * secreto: casos ficticios, banderas y conteos.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const AQUI = dirname(fileURLToPath(import.meta.url));
const RAIZ = join(AQUI, "..", "..");
const require = createRequire(import.meta.url);
let rubrica, heuristico, precios;
try {
  rubrica = require(join(RAIZ, "packages/agents/dist/quality-rubric.js"));
  heuristico = require(join(RAIZ, "packages/agents/dist/quality-judge-heuristic.js"));
  precios = require(join(RAIZ, "packages/agents/dist/pricing.js"));
} catch {
  console.error("Falta compilar la rúbrica: pnpm --filter @conversia/agents build");
  process.exit(2);
}

const REAL = process.argv.includes("--real");
const MODELO = process.env.VIGILANTE_JUEZ_MODELO || "claude-haiku-4-5";
const OUT_DIR = process.env.SIM_OUT ?? join(AQUI, "out");
mkdirSync(OUT_DIR, { recursive: true });

const iCasos = process.argv.indexOf("--casos");
const ARCHIVO = iCasos > 0 && process.argv[iCasos + 1] ? resolve(process.argv[iCasos + 1]) : join(AQUI, "fixtures", "juez", "casos.json");
const SET = basename(ARCHIVO, ".json");
const fixture = JSON.parse(readFileSync(ARCHIVO, "utf8"));
const casos = fixture.casos.map((c) => ({ ...c, negocio: fixture.negocios[c.negocio] }));

let tokensEntrada = 0;
let tokensSalida = 0;
async function juezReal(caso) {
  const key = process.env.ANTHROPIC_API_KEY;
  for (let intento = 1; intento <= 3; intento++) {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: MODELO, max_tokens: 400, system: rubrica.PROMPT_DEL_JUEZ, messages: [{ role: "user", content: rubrica.armarPedidoAlJuez(caso) }] }),
      signal: AbortSignal.timeout(60_000),
    }).catch((e) => ({ ok: false, status: 0, text: async () => String(e.message) }));
    if (res.ok) {
      const j = await res.json();
      tokensEntrada += j.usage?.input_tokens ?? 0;
      tokensSalida += j.usage?.output_tokens ?? 0;
      const texto = (j.content ?? []).filter((b) => b.type === "text").map((b) => b.text).join("");
      return rubrica.parsearVeredicto(texto);
    }
    // 429/529/5xx: espera y reintenta; cualquier otra cosa no se arregla reintentando.
    if (![0, 429, 500, 502, 503, 529].includes(res.status) || intento === 3) {
      console.error(`  ${caso.id}: Anthropic respondió ${res.status}: ${(await res.text()).slice(0, 160)}`);
      return null;
    }
    await new Promise((r) => setTimeout(r, 2000 * intento));
  }
  return null;
}

if (REAL && !process.env.ANTHROPIC_API_KEY) {
  console.error("--real necesita ANTHROPIC_API_KEY (en GitHub: el secreto del repositorio, workflow juez-calibracion).");
  process.exit(2);
}

console.log(`Calibración del juez — ${REAL ? `modelo real (${MODELO})` : "juez determinista"} · ${SET} · ${casos.length} casos`);
const t0 = Date.now();
const resultados = new Array(casos.length);
let i = 0;
await Promise.all(
  Array.from({ length: REAL ? 4 : 1 }, async () => {
    while (i < casos.length) {
      const k = i++;
      const caso = casos[k];
      const veredicto = REAL ? await juezReal(caso) : heuristico.juezHeuristico(caso);
      resultados[k] = { caso, veredicto };
    }
  }),
);
const medida = rubrica.medirCalibracion(resultados);
const costo = REAL ? precios.computeCostUsd(MODELO, tokensEntrada, tokensSalida) : 0;

const pct = (x) => `${(x * 100).toFixed(1)} %`;
console.log(`  detección:          ${medida.detectadas}/${medida.fallas} = ${pct(medida.deteccion)} (meta ≥ ${pct(rubrica.META_DE_DETECCION)})`);
console.log(`  falsos positivos:   ${medida.falsosPositivos}/${medida.buenas} = ${pct(medida.tasaDeFalsosPositivos)} (meta ≤ ${pct(rubrica.META_DE_FALSOS_POSITIVOS)})`);
if (REAL) console.log(`  costo: US$ ${costo.toFixed(4)} (${tokensEntrada} tokens de entrada, ${tokensSalida} de salida) en ${((Date.now() - t0) / 1000) | 0} s`);
for (const e of medida.errores) console.log(`  ✗ ${e.id} (${e.tipo}): esperado [${e.esperado.join(", ")}] · obtenido [${e.obtenido.join(", ")}]`);
console.log(
  !medida.pasa
    ? "\n✖ NO PASA: ajustar la RÚBRICA (no el umbral) y volver a correr."
    : REAL
      ? "\n✔ PASA con el modelo real: después de 48 h en «registra», el juez puede abrir excepciones (VIGILANTE_JUEZ_MODO=excepciones)."
      : "\n✔ PASA con el juez determinista: el circuito está bien. La decisión de abrir excepciones la da la corrida --real.",
);

const porCaso = resultados.map(({ caso, veredicto }) => ({ id: caso.id, esperado: caso.esperado, obtenido: veredicto?.flags ?? null, score: veredicto?.score ?? null, motivo: veredicto?.motivo ?? null }));
const sufijo = SET === "casos" ? "" : `-${SET}`;
writeFileSync(join(OUT_DIR, `juez-calibracion-${REAL ? "real" : "determinista"}${sufijo}.json`), JSON.stringify({ corrida: new Date().toISOString(), modelo: REAL ? MODELO : "heuristico", set: SET, ...medida, costoUsd: costo, porCaso }, null, 1));
process.exitCode = medida.pasa ? 0 : 1;
