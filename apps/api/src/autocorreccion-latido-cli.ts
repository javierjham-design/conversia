import IORedis from "ioredis";
import { getEnv } from "@conversia/config";
import { runLatido } from "./platform/autocorreccion-latido";

/**
 * Corre UNA pasada de la regla «worker sin latido» y sale. Para la prueba de carga (Docker):
 *   docker exec conversia-sim-api node apps/api/dist/autocorreccion-latido-cli.js
 * Imprime el resumen como JSON (prefijo RESUMEN:). `null` = otra pasada tenía el cerrojo.
 */
async function main() {
  const redis = new IORedis(getEnv().REDIS_URL, { maxRetriesPerRequest: null });
  try {
    console.log("RESUMEN:" + JSON.stringify(await runLatido(redis)));
  } finally {
    redis.disconnect();
  }
}

void main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error("autocorreccion-latido-cli:", (e as Error).message);
    process.exit(2);
  });
