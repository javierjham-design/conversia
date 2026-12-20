import IORedis from "ioredis";
import { getEnv } from "@conversia/config";
import { correrConviProactivo } from "./convi-proactivo.js";

/**
 * Corre UNA pasada de Convi proactivo y sale. Para la prueba de carga (que simula 48 h con un reloj
 * propio) y para forzarla sin esperar los 15 min:
 *   docker exec conversia-sim-worker node apps/worker/dist/convi-proactivo-cli.js --ahora=2026-12-21T12:00:00Z --orgs=a,b
 * Imprime el resumen como JSON (prefijo CONVI:). `--sin-aviso` no encola el aviso (la carga no prueba la cola).
 */
async function main() {
  const arg = (n: string) => process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
  const ahora = arg("ahora") ? new Date(arg("ahora")!) : new Date();
  if (Number.isNaN(ahora.getTime())) throw new Error("--ahora inválido");
  const soloOrgs = arg("orgs")?.split(",").filter(Boolean);
  const redis = new IORedis(getEnv().REDIS_URL, { maxRetriesPerRequest: null });
  try {
    const r = await correrConviProactivo({ ahora, soloOrgs, redis, avisar: !process.argv.includes("--sin-aviso") });
    console.log("CONVI:" + JSON.stringify(r));
  } finally {
    redis.disconnect();
  }
}

void main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error("convi-proactivo-cli:", (e as Error).message);
    process.exit(2);
  });
