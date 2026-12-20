import { ConflictException, Controller, Get, Header, NotFoundException, Param, Post, Req, UseGuards } from "@nestjs/common";
import { getEnv } from "@conversia/config";
import { OPS_METRICS_LAST_KEY } from "@conversia/types";
import { BATERIA_KEY, BateriaVendedorService } from "../agents/bateria-vendedor.service";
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
  estadoDeAutocorreccion,
  estadoDelResumenDiario,
  estadoDeCanarios,
  estadoDeLaBateria,
  estadoDelCanario,
  estadoDelJuez,
  peorSemaforo,
  resumirCalidad,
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
    private bateriaVendedor: BateriaVendedorService,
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

    const [checks, filas, porSeveridad, recientes, ultimaRaw, canarioRaw, github, juicios, juezRaw, canariosRaw, bateriaRaw, autoRaw, latidoRaw, acciones, resumenRaw] = await Promise.all([
      reunirChequeos(this.queues, this.prisma),
      db.opsMetricHourly.findMany({ where: { hour: { gte: desde }, OR: [{ organizationId: { in: orgIds } }, { organizationId: null }] } }),
      db.platformException.groupBy({ by: ["severity"], where: { organizationId: { in: orgIds }, status: { in: ["open", "assigned"] } }, _count: { _all: true } }),
      db.platformException.findMany({ where: { organizationId: { in: orgIds }, status: { in: ["open", "assigned"] } }, orderBy: { createdAt: "desc" }, take: 40 }),
      redis.get(OPS_METRICS_LAST_KEY).catch(() => null),
      redis.get("conversia:health:canary").catch(() => null),
      estadoDeGithub(redis, { apagado: env.VIGILANTE_GITHUB === "off", repo: env.VIGILANTE_GITHUB_REPO, token: env.GITHUB_TOKEN }),
      // V2: juicios de 7 días de la marca (la nota por tenant, las banderas y las peores respuestas).
      db.botQualityReview.findMany({
        where: { organizationId: { in: orgIds }, createdAt: { gte: new Date(ahora - 7 * 24 * HORA_MS) } },
        select: { id: true, organizationId: true, conversationId: true, score: true, flags: true, motivo: true, createdAt: true },
      }),
      redis.get("conversia:vigilante:juez:ultima").catch(() => null),
      // V3: el canario por tenant (cada 30 min) y la batería del vendedor (cada hora).
      redis.get("conversia:vigilante:canarios:ultima").catch(() => null),
      redis.get(BATERIA_KEY).catch(() => null),
      // V4: la autocorrección (worker cada minuto; el latido, en la API cada 30 s) y sus acciones.
      redis.get("conversia:selfheal:ultima").catch(() => null),
      redis.get("conversia:selfheal:latido:ultima").catch(() => null),
      db.opsAction.findMany({ where: { startedAt: { gte: new Date(ahora - 7 * 24 * HORA_MS) } }, orderBy: { startedAt: "desc" }, take: 500 }),
      // V5: el resumen diario de las 08:00.
      redis.get("conversia:vigilante:resumen:ultimo").catch(() => null),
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
    const juez = estadoDelJuez(juezRaw ? JSON.parse(juezRaw) : null, ahora);
    const canarios = estadoDeCanarios(canariosRaw ? JSON.parse(canariosRaw) : null, new Set(orgIds), ahora);
    const bateria = estadoDeLaBateria(bateriaRaw ? JSON.parse(bateriaRaw) : null, ahora);
    const resumenDiario = estadoDelResumenDiario(resumenRaw ? JSON.parse(resumenRaw) : null, ahora);
    const autocorreccion = estadoDeAutocorreccion(autoRaw ? JSON.parse(autoRaw) : null, latidoRaw ? JSON.parse(latidoRaw) : null, acciones, ahora);
    const calidad = resumirCalidad(juicios, new Set(orgIds), nombres, ahora);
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
        juez.semaforo,
        canarios.semaforo,
        bateria.semaforo,
        autocorreccion.semaforo,
        resumenDiario.semaforo,
        ...calidad.porTenant.map((t) => t.semaforo),
        ...workflows.map((w) => w.semaforo),
        abiertas.critical > 0 ? "rojo" : "verde",
      ]),
      salud,
      consolidacion,
      canario,
      canarios,
      bateria,
      autocorreccion,
      resumenDiario,
      workflows,
      githubError: github.error,
      excepciones: {
        abiertas,
        recientes: ordenarExcepciones(recientes)
          .slice(0, 8)
          .map((e) => ({ id: e.id, type: e.type, severity: e.severity, title: e.title, orgName: nombres.get(e.organizationId) ?? null, organizationId: e.organizationId, createdAt: e.createdAt })),
      },
      metricas,
      calidad: { ...calidad, juez },
    };
  }

  /**
   * V3 — corre la batería del bot vendedor AHORA (la misma que corre cada hora). Gasta IA de la
   * plataforma, con el mismo tope diario; reservada al super admin como el resto de esta pantalla.
   */
  @Post("bateria")
  async correrBateria() {
    const r = await this.bateriaVendedor.correr();
    if (!r) throw new ConflictException("La batería ya está corriendo. Espera un par de minutos y vuelve a mirar el vigilante.");
    return r;
  }

  /**
   * V2 — un juicio con su transcript: los turnos previos y la respuesta juzgada se leen de `messages`
   * al abrirlo (la tabla de juicios no copia el texto de la conversación). 404 si la organización no
   * es de la marca del super admin (D8).
   */
  @Get("revisiones/:id")
  @Header("cache-control", "no-store")
  async revision(@Param("id") id: string, @Req() req: PlatformRequest) {
    const db = this.prisma.admin;
    const r = await db.botQualityReview.findUnique({ where: { id: String(id).slice(0, 64) } });
    const org = r ? await db.organization.findUnique({ where: { id: r.organizationId }, select: { name: true, brand: true } }) : null;
    if (!r || !org || (org.brand ?? "tubot") !== platformReqBrand(req)) throw new NotFoundException("No encontramos ese juicio. Puede que sea de otra marca o que ya no exista.");
    const juzgado = await db.message.findUnique({ where: { id: r.messageId }, select: { body: true, payload: true, createdAt: true } });
    const previos = juzgado
      ? await db.message.findMany({
          where: { conversationId: r.conversationId, organizationId: r.organizationId, visibility: "PUBLIC", createdAt: { lt: juzgado.createdAt } },
          orderBy: { createdAt: "desc" },
          take: 6,
          select: { direction: true, authorType: true, body: true, createdAt: true },
        })
      : [];
    const eventos = (juzgado?.payload as { toolEvents?: Array<{ name?: string; isError?: boolean; output?: unknown }> } | null)?.toolEvents;
    return {
      id: r.id,
      organizationId: r.organizationId,
      orgName: org.name,
      conversationId: r.conversationId,
      score: r.score,
      flags: r.flags,
      motivo: r.motivo,
      sugerencia: r.sugerencia,
      judgeModel: r.judgeModel,
      createdAt: r.createdAt,
      turnos: previos.reverse().map((m) => ({ rol: m.direction === "INBOUND" ? "cliente" : m.authorType === "AGENT" ? "bot" : "equipo", texto: m.body ?? "", createdAt: m.createdAt })),
      respuesta: juzgado ? { texto: juzgado.body ?? "", createdAt: juzgado.createdAt } : null,
      herramientas: Array.isArray(eventos)
        ? eventos.map((e) => ({ nombre: String(e?.name ?? "herramienta"), ok: e?.isError !== true, resultado: (typeof e?.output === "string" ? e.output : JSON.stringify(e?.output ?? "")).slice(0, 400) }))
        : [],
    };
  }
}
