import { Controller, Get, Header, Req, UseGuards } from "@nestjs/common";
import { getEnv } from "@conversia/config";
import { OPS_METRICS_LAST_KEY } from "@conversia/types";
import { reunirChequeos } from "../health.controller";
import { PrismaService } from "../prisma.service";
import { QueueService } from "../queues";
import { ordenarExcepciones } from "./orden-excepciones";
import { PlatformGuard, platformReqBrand, type PlatformRequest } from "./platform.guard";
import { estadoDeGithub } from "./vigilante-github";
import {
  WORKFLOWS_VIGILADOS,
  chequeosParaPantalla,
  estadoDeConsolidacion,
  estadoDeWorkflow,
  estadoDelCanario,
  peorSemaforo,
  resumirMetricas,
} from "./vigilante-resumen";

const HORA_MS = 3_600_000;

/**
 * VIGILANTE V1 (ADR-26) — la pantalla única `/admin/vigilante`: el estado de `/health/status` con
 * su detalle, la consolidación de métricas, los workflows de GitHub que vigilan producción, las
 * excepciones abiertas, las métricas de la hora en curso y de 24 h por tenant, y el canario.
 *
 * Solo lectura. Reservada al super admin (`OPERATOR_DENY_PREFIXES`): muestra infraestructura y
 * números por tenant, como `/platform/infra` y `/platform/quality`. Lo que es por tenant se acota
 * a la marca del super admin (D8); la salud, los 5xx y los jobs son de la plataforma entera.
 */
@Controller("platform/vigilante")
@UseGuards(PlatformGuard)
export class VigilanteController {
  constructor(
    private prisma: PrismaService,
    private queues: QueueService,
  ) {}

  @Get()
  @Header("cache-control", "no-store")
  async resumen(@Req() req: PlatformRequest) {
    const ahora = Date.now();
    const db = this.prisma.admin;
    const redis = this.queues.connection;
    const env = getEnv();
    const horaActual = new Date(Math.floor(ahora / HORA_MS) * HORA_MS);
    const desde = new Date(horaActual.getTime() - 23 * HORA_MS);

    const orgs = await db.organization.findMany({ where: { brand: platformReqBrand(req) }, select: { id: true, name: true } });
    const orgIds = orgs.map((o) => o.id);

    const [checks, filas, porSeveridad, recientes, ultimaRaw, canarioRaw, github] = await Promise.all([
      reunirChequeos(this.queues, this.prisma),
      db.opsMetricHourly.findMany({ where: { hour: { gte: desde }, OR: [{ organizationId: { in: orgIds } }, { organizationId: null }] } }),
      db.platformException.groupBy({ by: ["severity"], where: { organizationId: { in: orgIds }, status: { in: ["open", "assigned"] } }, _count: { _all: true } }),
      db.platformException.findMany({ where: { organizationId: { in: orgIds }, status: { in: ["open", "assigned"] } }, orderBy: { createdAt: "desc" }, take: 40 }),
      redis.get(OPS_METRICS_LAST_KEY).catch(() => null),
      redis.get("conversia:health:canary").catch(() => null),
      estadoDeGithub(redis, { apagado: env.VIGILANTE_GITHUB === "off", repo: env.VIGILANTE_GITHUB_REPO, token: env.GITHUB_TOKEN }),
    ]);

    const nombres = new Map(orgs.map((o) => [o.id, o.name]));
    const metricas = resumirMetricas(
      filas.map((f) => ({ ...f, aiCostUsd: Number(f.aiCostUsd) })),
      new Set(orgIds),
      horaActual,
      nombres,
    );

    const salud = chequeosParaPantalla(checks);
    const ultima = ultimaRaw ? (JSON.parse(ultimaRaw) as { ts: number }) : null;
    const consolidacion = estadoDeConsolidacion(ultima?.ts ?? null, ahora);
    const canario = estadoDelCanario(canarioRaw ? JSON.parse(canarioRaw) : null, ahora);
    const workflows = WORKFLOWS_VIGILADOS.map((w) => {
      const corrida = github.corridas[w.archivo] ?? null;
      const estado = github.apagado
        ? { semaforo: "gris" as const, texto: "Desactivado en este entorno", haceHoras: null }
        : github.ts === null
          ? { semaforo: "gris" as const, texto: "Consultando a GitHub…", haceHoras: null }
          : estadoDeWorkflow(w, corrida, ahora);
      return { archivo: w.archivo, nombre: w.nombre, ...estado, url: corrida?.url ?? null };
    });

    const abiertas = { critical: 0, warning: 0, info: 0 } as Record<string, number>;
    for (const g of porSeveridad) abiertas[g.severity] = (abiertas[g.severity] ?? 0) + g._count._all;

    return {
      generadoEn: new Date(ahora).toISOString(),
      general: peorSemaforo([
        ...salud.map((s) => s.semaforo),
        consolidacion.semaforo,
        canario.semaforo,
        ...workflows.map((w) => w.semaforo),
        abiertas.critical > 0 ? "rojo" : "verde",
      ]),
      salud,
      consolidacion,
      canario,
      // V3 la llena (batería horaria del bot vendedor contra «Conversia Ventas»).
      bateria: { semaforo: "gris" as const, texto: "Llega con la etapa V3 del vigilante", ts: null },
      workflows,
      githubError: github.error,
      excepciones: {
        abiertas,
        recientes: ordenarExcepciones(recientes)
          .slice(0, 8)
          .map((e) => ({ id: e.id, type: e.type, severity: e.severity, title: e.title, orgName: nombres.get(e.organizationId) ?? null, organizationId: e.organizationId, createdAt: e.createdAt })),
      },
      metricas,
    };
  }
}
