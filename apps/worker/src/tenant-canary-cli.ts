import IORedis from "ioredis";
import { getEnv } from "@conversia/config";
import { runTenantCanaries } from "./tenant-canary.js";

/**
 * Corre UNA pasada del canario por tenant y sale. Para la prueba de carga (Docker) y para forzar una
 * revisión sin esperar los 30 min:
 *   docker exec conversia-sim-worker node apps/worker/dist/tenant-canary-cli.js
 * Imprime el resumen como JSON (prefijo RESUMEN:). `null` = otra pasada tenía el cerrojo.
 */
async function main() {
  const redis = new IORedis(getEnv().REDIS_URL, { maxRetriesPerRequest: null });
  try {
    const r = await runTenantCanaries(redis);
    console.log("RESUMEN:" + JSON.stringify(r));
  } finally {
    redis.disconnect();
  }
}

void main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error("tenant-canary-cli:", (e as Error).message);
    process.exit(2);
  });
