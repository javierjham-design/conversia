import IORedis from "ioredis";
import { getEnv } from "@conversia/config";
import { runSelfHeal } from "./self-heal.js";

/**
 * Corre UNA pasada de la autocorrección y sale. Para la prueba de carga (Docker) y para forzarla sin
 * esperar el minuto:
 *   docker exec conversia-sim-worker node apps/worker/dist/self-heal-cli.js
 * Imprime el resumen como JSON (prefijo RESUMEN:). `null` = otra pasada tenía el cerrojo.
 */
async function main() {
  const redis = new IORedis(getEnv().REDIS_URL, { maxRetriesPerRequest: null });
  try {
    const r = await runSelfHeal(redis);
    console.log("RESUMEN:" + JSON.stringify(r));
  } finally {
    redis.disconnect();
  }
}

void main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error("self-heal-cli:", (e as Error).message);
    process.exit(2);
  });
