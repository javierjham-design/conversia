import IORedis from "ioredis";
import { getEnv } from "@conversia/config";
import { runBotQualityJudge } from "./bot-quality-judge.js";

/**
 * Corre el juez de calidad UNA vez y sale. Para la prueba de carga (Docker), que juzga horas
 * simuladas del pasado, y para forzar una pasada sin esperar la hora:
 *   docker exec conversia-sim-worker node apps/worker/dist/bot-quality-judge-cli.js [desde] [hasta]
 * Sin fechas, juzga desde la última pasada (como el worker). Con fechas ISO, esa ventana, y no
 * mueve la marca de la última pasada. Imprime el resumen como JSON (prefijo RESUMEN:).
 */
async function main() {
  const [desde, hasta] = process.argv.slice(2);
  const redis = new IORedis(getEnv().REDIS_URL, { maxRetriesPerRequest: null });
  try {
    const ventana = desde && hasta ? { desde: new Date(desde), hasta: new Date(hasta) } : undefined;
    if (ventana && (Number.isNaN(ventana.desde.getTime()) || Number.isNaN(ventana.hasta.getTime()))) throw new Error("fechas inválidas: usa ISO 8601");
    const r = await runBotQualityJudge(redis, { ventana });
    console.log("RESUMEN:" + JSON.stringify(r));
  } finally {
    redis.disconnect();
  }
}

void main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error("bot-quality-judge-cli:", (e as Error).message);
    process.exit(2);
  });
