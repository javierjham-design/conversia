import { getAdminPrisma } from "@conversia/database";
import { enqueueNotification } from "./notifications/queue";
import { montoLegible, type DatosDeAviso } from "./renovacion-aviso";

/**
 * AVISAR EL CAMBIO DE PRECIO QUE AGENDÓ LA MIGRACIÓN A v3.
 *
 * `packages/database/scripts/planes-v3-migrar.mjs` le quita el precio sellado a un cliente del
 * Base viejo ($24.990 / 300 créditos) para que su próxima renovación se cobre al precio vigente
 * del Mensual ($34.990 / 400). Y deja el aviso AGENDADO en `settings.v3PriceChange`, sin
 * mandarlo: el script corre con acceso a Postgres y no necesariamente a Redis, y un cliente al
 * que le sube el precio sin aviso es exactamente lo que la regla de los diez días evita.
 *
 * Este módulo es el que lo manda, en el tick del worker: por el camino normal, con reintentos y
 * por los canales que el cliente tenga configurados.
 *
 * La marca se BORRA al mandarlo. Mientras siga ahí, el aviso se reintenta en el tick siguiente:
 * de los dos errores posibles, que llegue dos veces molesta y que no llegue ninguna termina en
 * un contracargo. Acá el orden es el contrario al del aviso de renovación, y a propósito: ese
 * es informativo y se repite cada quince minutos si se marca después; este es el aviso de una
 * subida de precio que ya se aplicó en la base.
 */

/** Lo que el script dejó agendado. */
export interface CambioAgendado {
  organizationId: string;
  /** Día en que empieza a regir, en ISO corto. */
  fecha: string;
  /** Lo que pagaba antes, en CLP. */
  montoViejoClp: number;
}

/** El plan al que pasa, con lo que incluye. */
export interface PlanDelAviso {
  name: string;
  priceClp: number;
  creditos: number;
  periodDays: number;
}

export interface PuertoCambioDePrecio {
  listar(): Promise<CambioAgendado[]>;
  /** El plan en el que está hoy la organización. */
  planDe(organizationId: string): Promise<PlanDelAviso | null>;
  /** El plan destacado del catálogo, para ofrecerlo como alternativa. `null` si no hay. */
  alternativa(): Promise<PlanDelAviso | null>;
  avisar(organizationId: string, datos: DatosDeAviso): Promise<void>;
  limpiar(organizationId: string): Promise<void>;
}

/** Lee lo agendado de `settings`, o `null` si no hay nada pendiente o el dato no se sostiene. */
export function leerAgendado(organizationId: string, settings: unknown): CambioAgendado | null {
  const v = (settings as Record<string, unknown> | null)?.v3PriceChange as Record<string, unknown> | undefined;
  if (!v || v.pendiente !== true) return null;
  const monto = Number(v.montoViejoClp);
  const fecha = typeof v.fecha === "string" ? v.fecha : "";
  // Sin monto viejo o sin fecha el mensaje quedaría a medias; mejor no mandarlo y que quede el
  // pendiente a la vista en la base que mandarle al cliente un aviso con huecos.
  if (!Number.isFinite(monto) || monto <= 0 || !/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return null;
  return { organizationId, fecha, montoViejoClp: monto };
}

/**
 * Arma los datos del aviso. Pura.
 *
 * Devuelve `null` cuando falta lo esencial (el plan al que pasa): un aviso de cambio de precio
 * sin el precio nuevo no sirve de nada y sí asusta.
 *
 * La `alternativa` es UNA frase ya armada, o cadena vacía. La plantilla tiene un solo hueco para
 * ella precisamente porque repartida en cuatro, el día que no haya plan destacado el cliente
 * leería los nombres de los huecos en pantalla.
 */
export function componerAviso(input: {
  agendado: CambioAgendado;
  plan: PlanDelAviso | null;
  alternativa: PlanDelAviso | null;
}): DatosDeAviso | null {
  const { agendado, plan, alternativa } = input;
  if (!plan || !(plan.priceClp > 0) || !(plan.creditos > 0)) return null;
  // No se ofrece como alternativa algo que cuesta más por crédito: sería mandarlo a lo peor.
  const mejor =
    alternativa && alternativa.creditos > 0 && alternativa.priceClp > 0 && alternativa.priceClp / alternativa.creditos < plan.priceClp / plan.creditos
      ? alternativa
      : null;
  const frase = mejor
    ? `Si prefieres, puedes pasarte al ${mejor.name} por ${montoLegible(mejor.priceClp, "CLP")}: son ${mejor.creditos.toLocaleString("es-CL")} créditos para ${mejor.periodDays} días. `
    : "";
  return {
    fecha: agendado.fecha,
    plan: plan.name,
    montoNuevo: montoLegible(plan.priceClp, "CLP"),
    montoViejo: montoLegible(agendado.montoViejoClp, "CLP"),
    creditos: plan.creditos,
    alternativa: frase,
  };
}

/** Un ciclo: manda los avisos agendados y limpia la marca. */
export async function avisarCambioDePrecio(
  port: PuertoCambioDePrecio,
): Promise<{ avisadas: number; sinDatos: number }> {
  let avisadas = 0;
  let sinDatos = 0;
  const pendientes = await port.listar();
  if (pendientes.length === 0) return { avisadas: 0, sinDatos: 0 };
  const alternativa = await port.alternativa().catch(() => null);
  for (const agendado of pendientes) {
    const plan = await port.planDe(agendado.organizationId).catch(() => null);
    const datos = componerAviso({ agendado, plan, alternativa });
    if (!datos) {
      // La marca NO se limpia: queda pendiente y a la vista en vez de desaparecer en silencio.
      sinDatos++;
      continue;
    }
    await port.avisar(agendado.organizationId, datos);
    await port.limpiar(agendado.organizationId).catch(() => undefined);
    avisadas++;
  }
  return { avisadas, sinDatos };
}

/** Puerto real. */
export function crearPuertoCambioDePrecio(): PuertoCambioDePrecio {
  const admin = getAdminPrisma();
  const delPlan = (p: { name: string; priceClp: unknown; periodDays: number; features: unknown } | null): PlanDelAviso | null =>
    p
      ? {
          name: p.name,
          priceClp: Number(p.priceClp),
          creditos: Number(((p.features ?? {}) as Record<string, unknown>).aiCreditsIncluded ?? 0),
          periodDays: p.periodDays,
        }
      : null;
  return {
    async listar() {
      // Las organizaciones con algo agendado son unas pocas y por una sola vez, así que se
      // filtra en memoria: un `path` sobre JSON en Prisma complica el índice y no hace falta.
      const orgs = await admin.organization.findMany({
        where: { brand: "conversia", deletedAt: null },
        select: { id: true, settings: true },
        take: 5000,
      });
      return orgs.map((o) => leerAgendado(o.id, o.settings)).filter((x): x is CambioAgendado => x !== null);
    },
    async planDe(organizationId) {
      const sub = await admin.subscription.findFirst({
        where: { organizationId, status: { in: ["ACTIVE", "TRIALING"] } },
        orderBy: { createdAt: "desc" },
        select: { planId: true },
      });
      if (!sub) return null;
      const p = await admin.plan.findUnique({
        where: { id: sub.planId },
        select: { name: true, priceClp: true, periodDays: true, features: true },
      });
      return delPlan(p);
    },
    async alternativa() {
      const p = await admin.plan.findFirst({
        where: { brand: "conversia", active: true, highlight: true },
        select: { name: true, priceClp: true, periodDays: true, features: true },
      });
      return delPlan(p);
    },
    async avisar(organizationId, datos) {
      await enqueueNotification({ eventKey: "plan.price_change", organizationId, data: datos });
    },
    async limpiar(organizationId) {
      const org = await admin.organization.findUnique({ where: { id: organizationId }, select: { settings: true } });
      const prev = { ...(((org?.settings as Record<string, unknown> | null) ?? {}) as Record<string, unknown>) };
      delete prev.v3PriceChange;
      await admin.organization.update({ where: { id: organizationId }, data: { settings: prev as object } });
    },
  };
}

const SEIS_HORAS = 6 * 3600 * 1000;

/**
 * Ciclo propio, cada seis horas, y NO gateado por `RECURRING_BILLING_ENABLED`.
 *
 * El cobro recurrente puede estar apagado y el dueño cobrando a mano: el precio nuevo rige
 * igual en ese cobro, así que el aviso tiene que salir igual. Gatearlo con el motor habría
 * dejado al cliente con el precio cambiado en la base y sin que nadie se lo dijera.
 *
 * Seis horas y no quince minutos porque es un aviso por una sola vez por cuenta, y la lista
 * que recorre son todas las organizaciones de la marca.
 */
export function startCambioPrecioAviso(): () => void {
  const run = async () => {
    try {
      const { avisadas, sinDatos } = await avisarCambioDePrecio(crearPuertoCambioDePrecio());
      if (avisadas) console.log(`• cambio de precio v3: avisé a ${avisadas} org(s)`);
      if (sinDatos) console.log(`⚠ cambio de precio v3: ${sinDatos} org(s) agendadas sin datos suficientes para el aviso (quedan pendientes)`);
    } catch (err) {
      console.error('✖ cambio-precio-aviso tick:', (err as Error).message);
    }
  };
  void run();
  const interval = setInterval(run, SEIS_HORAS);
  interval.unref?.();
  return () => clearInterval(interval);
}
