import IORedis from "ioredis";
import { getEnv } from "@conversia/config";
import { armarResumen, reunirDatos, runResumenDiario } from "./resumen-diario.js";

/**
 * Manda el resumen diario del vigilante AHORA (sin esperar las 08:00 ni mirar si ya salió hoy), para
 * probarlo después de un despliegue:
 *   docker exec conversia-sim-worker node apps/worker/dist/resumen-diario-cli.js
 * Imprime el resultado como JSON (prefijo RESUMEN:). Con `--texto`, solo lo arma y lo imprime.
 */
async function main() {
  const redis = new IORedis(getEnv().REDIS_URL, { maxRetriesPerRequest: null });
  try {
    // `--texto`: solo arma el resumen con los datos reales y lo imprime (no manda nada).
    if (process.argv.includes("--texto")) {
      const r = armarResumen(await reunirDatos(redis));
      console.log(`${r.asunto}\n\n${r.texto}`);
      return;
    }
    console.log("RESUMEN:" + JSON.stringify(await runResumenDiario(redis, { forzar: true })));
  } finally {
    redis.disconnect();
  }
}

void main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error("resumen-diario-cli:", (e as Error).message);
    process.exit(2);
  });
