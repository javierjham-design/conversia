import IORedis from "ioredis";
import { getEnv } from "@conversia/config";
import { getAdminPrisma } from "@conversia/database";
import { correrConviProactivo, type ResumenDeLaPasada } from "./convi-proactivo.js";

/**
 * Corre Convi proactivo y sale. Para la prueba de carga (que simula 48 h con un reloj propio) y para
 * forzarlo sin esperar los 15 min:
 *   docker exec conversia-sim-worker node apps/worker/dist/convi-proactivo-cli.js --ahora=2026-12-21T12:00:00Z --orgs=a,b
 * Con `--hasta=ISO` corre una pasada cada `--paso-min` (15) desde `--ahora` hasta `--hasta`, y después de
 * cada una mide el máximo de propuestas abiertas por tenant (el tope de 2 tiene que valer EN TODO momento,
 * no solo al final). Imprime el resumen como JSON (prefijo CONVI:). `--sin-aviso` no encola el aviso.
 */
async function main() {
  const arg = (n: string) => process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
  const desde = arg("ahora") ? new Date(arg("ahora")!) : new Date();
  const hasta = arg("hasta") ? new Date(arg("hasta")!) : desde;
  const pasoMs = Math.max(1, Number(arg("paso-min") ?? 15)) * 60_000;
  if (Number.isNaN(desde.getTime()) || Number.isNaN(hasta.getTime())) throw new Error("--ahora/--hasta inválido");
  const soloOrgs = arg("orgs")?.split(",").filter(Boolean);
  const avisar = !process.argv.includes("--sin-aviso");
  const redis = new IORedis(getEnv().REDIS_URL, { maxRetriesPerRequest: null });
  const admin = getAdminPrisma();
  const total = { pasadas: 0, tenants: 0, propuestas: 0, porTipo: {} as Record<string, number>, vencidas: 0, errores: 0, msMax: 0, maxAbiertasPorTenant: 0 };
  try {
    for (let t = desde.getTime(); t <= hasta.getTime(); t += pasoMs) {
      const r: ResumenDeLaPasada = await correrConviProactivo({ ahora: new Date(t), soloOrgs, redis, avisar });
      total.pasadas++;
      total.tenants = r.tenants;
      total.propuestas += r.propuestas;
      total.vencidas += r.vencidas;
      total.errores += r.errores;
      total.msMax = Math.max(total.msMax, r.ms);
      for (const [k, v] of Object.entries(r.porTipo)) total.porTipo[k] = (total.porTipo[k] ?? 0) + (v ?? 0);
      const abiertas = await admin.conviNudge.groupBy({ by: ["organizationId"], where: { status: "open", ...(soloOrgs ? { organizationId: { in: soloOrgs } } : {}) }, _count: { _all: true } });
      total.maxAbiertasPorTenant = Math.max(total.maxAbiertasPorTenant, ...abiertas.map((a) => a._count._all), 0);
    }
    console.log("CONVI:" + JSON.stringify(total));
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
