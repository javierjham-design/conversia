import { DIAS_DE_AVISO_DE_RENOVACION } from "@conversia/agents";
import { getAdminPrisma } from "@conversia/database";
import { enqueueNotification } from "./notifications/queue";
import { createDbBillingPort } from "./subscription-billing/db-port";

/**
 * AVISAR ANTES DE COBRAR LA RENOVACIÓN.
 *
 * Con el catálogo v3 el cliente paga por adelantado 30, 60 o 90 días y la renovación automática
 * queda activada al pagar. Un cargo de $74.990 que aparece en la tarjeta tres meses después, sin
 * que nadie lo haya anunciado, es un cargo que el cliente desconoce: lo reclama al banco, y un
 * contracargo cuesta más que el cobro. El aviso a diez días no es cortesía, es lo que convierte
 * el cobro en algo que el cliente esperaba.
 *
 * Diez días, no tres: tiene que alcanzar para cambiarse de plan para el período siguiente, o
 * para desactivar la renovación, sin apuro y sin escribir a soporte.
 *
 * ## Dos cosas que este archivo cuida
 *
 * **El monto que se anuncia es el que se va a cobrar.** No se recalcula acá: sale del MISMO
 * puerto que usa el motor de cobro (`listActionable`), que ya aplica el precio sellado del
 * grandfathering y le suma los facturables a medida. Recalcularlo por separado es exactamente
 * como se termina anunciando $34.990 y cobrando $24.990 — o al revés — a un cliente con precio
 * sellado, que con el catálogo v3 son casi todos los que ya estaban.
 *
 * **Se avisa UNA vez por período.** La marca que lo recuerda es la FECHA de fin de período que
 * se avisó, no un booleano: así el período siguiente —con otra fecha— vuelve a avisar solo, sin
 * que nadie tenga que limpiar nada, y un reintento del mismo tick no manda dos avisos.
 */

/**
 * Con cuántos días de antelación se avisa la renovación. Vive en `@conversia/agents` porque la
 * pantalla de Cobros también lo promete; se reexporta para no cambiar a quien lo importa de acá.
 */
export { DIAS_DE_AVISO_DE_RENOVACION };

const DIA_MS = 86_400_000;

/** Por qué NO se avisó, o `avisar` si corresponde. Sirve para el log y para las pruebas. */
export type DecisionDeAviso =
  | "avisar"
  /** No está vigente: PAST_DUE ya tiene su propio camino de impago, y los demás no renuevan. */
  | "no_vigente"
  /** El cliente ya pidió no renovar: anunciarle un cobro sería falso. */
  | "cancelada"
  /** Sin fecha de fin de período no hay nada que anunciar. */
  | "sin_periodo"
  /** Todavía falta demasiado: avisar con 60 días de antelación se olvida. */
  | "muy_pronto"
  /** El período ya terminó: lo que corresponde es el cobro, no el aviso. */
  | "ya_vencio"
  /** Ya se avisó para ESTA fecha de renovación. */
  | "ya_avisado";

/**
 * ¿Hay que avisar la renovación de esta suscripción? Pura.
 *
 * `avisadoPara` es la fecha de fin de período que ya se anunció, en ISO, o `null`.
 */
export function decidirAvisoDeRenovacion(input: {
  estado: string;
  cancelAtPeriodEnd: boolean;
  periodEnd: Date | null;
  now: Date;
  avisadoPara: string | null;
}): { decision: DecisionDeAviso; diasRestantes: number | null } {
  const { periodEnd, now } = input;
  if (input.estado !== "ACTIVE") return { decision: "no_vigente", diasRestantes: null };
  if (input.cancelAtPeriodEnd) return { decision: "cancelada", diasRestantes: null };
  if (!periodEnd) return { decision: "sin_periodo", diasRestantes: null };

  const faltanMs = periodEnd.getTime() - now.getTime();
  if (faltanMs <= 0) return { decision: "ya_vencio", diasRestantes: 0 };
  // Hacia ARRIBA: a 9 días y medio de la renovación faltan «10 días», no 9. Hacia abajo, el
  // aviso del último día diría «faltan 0 días».
  const diasRestantes = Math.ceil(faltanMs / DIA_MS);
  if (diasRestantes > DIAS_DE_AVISO_DE_RENOVACION) return { decision: "muy_pronto", diasRestantes };
  if (input.avisadoPara === periodEnd.toISOString()) return { decision: "ya_avisado", diasRestantes };
  return { decision: "avisar", diasRestantes };
}

/** El monto como lo lee una persona, en la moneda de la cuenta. */
export function montoLegible(amount: number, currency: string): string {
  const n = Math.round(amount);
  if (currency === "CLP") return `$${n.toLocaleString("es-CL")}`;
  return `${n.toLocaleString("es-CL")} ${currency}`;
}

/**
 * Datos de un aviso. Valores PLANOS, como los exige la cola de notificaciones: una plantilla
 * rellena huecos con texto, y un objeto anidado saldría como «[object Object]» en la pantalla
 * del cliente.
 */
export type DatosDeAviso = Record<string, string | number | null>;

/** Lo que el aviso necesita de cada suscripción. Lo llena el puerto del motor de cobro. */
export interface SuscripcionPorRenovar {
  organizationId: string;
  estado: string;
  cancelAtPeriodEnd: boolean;
  periodEnd: Date | null;
  /** Monto que se va a cobrar, con el precio sellado y los facturables ya aplicados. */
  amount: number;
  currency: string;
  subject: string;
}

export interface PuertoDeAviso {
  listar(now: Date): Promise<SuscripcionPorRenovar[]>;
  /** Fecha de renovación que ya se avisó a esta org, en ISO, o null. */
  avisadoPara(organizationId: string): Promise<string | null>;
  marcarAvisado(organizationId: string, periodEndIso: string): Promise<void>;
  avisar(organizationId: string, datos: DatosDeAviso): Promise<void>;
}

/** Un ciclo de avisos. Devuelve cuántos se mandaron y por qué se saltó el resto. */
export async function avisarRenovacionProxima(
  port: PuertoDeAviso,
  now: Date = new Date(),
): Promise<{ avisadas: number; motivos: Partial<Record<DecisionDeAviso, number>> }> {
  const motivos: Partial<Record<DecisionDeAviso, number>> = {};
  let avisadas = 0;
  const subs = await port.listar(now);
  for (const s of subs) {
    // La marca se lee solo cuando ya pasó todo lo demás: es una consulta por organización y
    // la gran mayoría de los períodos no están ni cerca de renovar.
    const previa = decidirAvisoDeRenovacion({ ...s, now, avisadoPara: null });
    if (previa.decision !== "avisar") {
      motivos[previa.decision] = (motivos[previa.decision] ?? 0) + 1;
      continue;
    }
    const avisadoPara = await port.avisadoPara(s.organizationId).catch(() => null);
    const { decision, diasRestantes } = decidirAvisoDeRenovacion({ ...s, now, avisadoPara });
    motivos[decision] = (motivos[decision] ?? 0) + 1;
    if (decision !== "avisar" || !s.periodEnd) continue;

    // Se MARCA antes de avisar. Si el aviso falla, el cliente se queda sin él una vez; si se
    // marcara después y fallara la marca, el aviso se repetiría cada quince minutos hasta la
    // renovación. De los dos errores posibles, el silencioso es el menos dañino.
    await port.marcarAvisado(s.organizationId, s.periodEnd.toISOString()).catch(() => undefined);
    await port
      .avisar(s.organizationId, {
        dias: diasRestantes,
        fecha: s.periodEnd.toISOString().slice(0, 10),
        // Preformateado: la plantilla no puede decidir entre pesos y dólares, y un hueco sin
        // valor sale LITERAL en la pantalla del cliente.
        monto: montoLegible(s.amount, s.currency),
        amount: Math.round(s.amount),
        currency: s.currency,
        plan: s.subject,
      })
      .catch(() => undefined);
    avisadas++;
  }
  return { avisadas, motivos };
}

/**
 * Puerto real. `listar` sale del MISMO `listActionable` del motor de cobro para que el monto
 * anunciado y el cobrado no puedan diferir.
 */
export function crearPuertoDeAviso(): PuertoDeAviso {
  const admin = getAdminPrisma();
  const billing = createDbBillingPort();
  return {
    async listar(now) {
      const subs = await billing.listActionable(now);
      return subs.map((s) => ({
        organizationId: s.organizationId,
        estado: s.state,
        cancelAtPeriodEnd: s.cancelAtPeriodEnd,
        periodEnd: s.periodEnd,
        amount: s.amount,
        currency: s.currency,
        subject: s.subject,
      }));
    },
    async avisadoPara(organizationId) {
      const org = await admin.organization
        .findUnique({ where: { id: organizationId }, select: { settings: true } })
        .catch(() => null);
      const v = ((org?.settings as Record<string, unknown> | null) ?? {}).renewalNoticeAt;
      return typeof v === "string" ? v : null;
    },
    async marcarAvisado(organizationId, periodEndIso) {
      const org = await admin.organization.findUnique({ where: { id: organizationId }, select: { settings: true } });
      const prev = (org?.settings as Record<string, unknown> | null) ?? {};
      // Al NIVEL SUPERIOR de settings, no dentro de `billing`: `applySuccess` borra la clave
      // `billing` entera al cobrar bien (limpia la marca de deuda), así que ahí la marca
      // desaparecería en cada renovación. No es que molestara —la fecha nueva ya la invalida
      // sola— pero dejaría el guardado dependiendo de un efecto de otro módulo.
      await admin.organization.update({
        where: { id: organizationId },
        data: { settings: { ...prev, renewalNoticeAt: periodEndIso } as object },
      });
    },
    async avisar(organizationId, datos) {
      await enqueueNotification({ eventKey: "subscription.renewal_soon", organizationId, data: datos });
    },
  };
}
