import { runMetaCrmTokenHealth } from "./meta-crm-token-health.js";
import { getNotificationsQueue } from "./notifications/queue.js";

/**
 * Corre el chequeo de salud del token de Meta CRM UNA vez y sale. Para pruebas (Docker) y para
 * forzar una verificación sin esperar el intervalo de 15 min:
 *   docker exec conversia-sim-worker node apps/worker/dist/meta-crm-token-health-cli.js
 * Imprime el resumen como JSON (prefijo RESUMEN:).
 */
async function main() {
  try {
    const r = await runMetaCrmTokenHealth();
    console.log("RESUMEN:" + JSON.stringify(r));
  } finally {
    await getNotificationsQueue().close().catch(() => undefined);
  }
}

void main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error("meta-crm-token-health-cli:", (e as Error).message);
    process.exit(2);
  });
