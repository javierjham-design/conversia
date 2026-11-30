import IORedis from "ioredis";
import { getAdminPrisma } from "@conversia/database";
import { getEnv } from "@conversia/config";
import { DIAS_PARA_VENCER_PRONTO, horizonteDeVencimiento } from "@conversia/agents";
import { enqueueNotification } from "./notifications/queue";
import { expireConversationLots } from "./conversation-credits";

/**
 * AVISAR ANTES DE QUE VENZAN, Y DEJAR ASENTADO LO QUE VENCIÓ.
 *
 * Desde el 30-nov-2026 el cupo incluido en el plan **vence a los 30 días** de acreditarse: lo
 * que no se usa no se acumula para el mes siguiente (ver `creditos-vigencia.ts`). Esa regla, sin
 * este ciclo, es una resta invisible — el cliente ve caer su saldo sin haber consumido nada.
 *
 * Y había un segundo agujero, más viejo: **`expireConversationLots` no la llamaba nadie.** Estaba
 * escrita y exportada desde la serie V2, y ningún ciclo del worker la ejecutaba. El saldo ya
 * excluye los lotes vencidos por fecha, así que no se le cobraba de más a nadie; lo que faltaba
 * era el ASIENTO de `expiry` en el libro. Con el rollover de dos meses casi no se notaba; con 30
 * días pasa a ocurrir cada mes y a cada cliente, y `auditar-creditos.mjs` compara el libro contra
 * la realidad: sin el asiento, el saldo bajaba sin una fila que lo explicara.
 *
 * El orden importa: primero se AVISA (mirando los lotes que todavía están vivos) y después se
 * barre. Al revés, el barrido pondría `remaining = 0` y el aviso no encontraría nada que contar.
 */

const SEIS_HORAS = 6 * 3600 * 1000;

let redis: IORedis | null = null;
function conn(): IORedis {
  if (!redis) redis = new IORedis(getEnv().REDIS_URL, { maxRetriesPerRequest: null });
  return redis;
}

/**
 * SETNX con expiración: `true` si este aviso aún no se había mandado.
 *
 * La clave lleva la FECHA DE VENCIMIENTO, no solo la organización: así el mes siguiente —con un
 * lote nuevo y otra fecha— vuelve a avisar, sin necesidad de borrar nada. Y si Redis no
 * responde, devuelve `false` (no se avisa) en vez de arriesgar un aviso repetido: este mensaje
 * no es urgente, y repetirlo cada seis horas enseña a ignorarlo.
 */
async function primeraVez(clave: string): Promise<boolean> {
  try {
    return (await conn().set(clave, "1", "EX", 45 * 24 * 3600, "NX")) === "OK";
  } catch {
    return false;
  }
}

const soloFecha = (d: Date) => d.toISOString().slice(0, 10);

/** Avisa a las orgs que tienen créditos venciendo dentro de la ventana. Devuelve cuántas avisó. */
export async function avisarCreditosPorVencer(now: Date = new Date()): Promise<number> {
  const prisma = getAdminPrisma();
  const lotes = await prisma.conversationCreditLot
    .findMany({
      where: { remaining: { gt: 0 }, expiresAt: { gt: now, lt: horizonteDeVencimiento(now) } },
      select: { organizationId: true, remaining: true, expiresAt: true },
      take: 5000,
    })
    .catch(() => []);

  // Por organización: cuánto vence y cuál es la fecha MÁS PRÓXIMA (la que hay que decirle).
  const porOrg = new Map<string, { creditos: number; primera: Date }>();
  for (const l of lotes) {
    if (!l.expiresAt) continue;
    const acc = porOrg.get(l.organizationId);
    if (!acc) porOrg.set(l.organizationId, { creditos: l.remaining, primera: l.expiresAt });
    else {
      acc.creditos += l.remaining;
      if (l.expiresAt < acc.primera) acc.primera = l.expiresAt;
    }
  }

  let avisadas = 0;
  for (const [organizationId, { creditos, primera }] of porOrg) {
    if (creditos <= 0) continue;
    if (!(await primeraVez(`creditos:porvencer:${organizationId}:${soloFecha(primera)}`))) continue;
    // Días hacia ARRIBA: con 0,4 días por delante, "vence en 0 días" no se entiende.
    const dias = Math.max(1, Math.ceil((primera.getTime() - now.getTime()) / 86_400_000));
    await enqueueNotification({
      eventKey: "credits.expiring",
      organizationId,
      data: { credits: creditos, dias, fecha: soloFecha(primera) },
    }).catch(() => undefined);
    avisadas++;
  }
  return avisadas;
}

/** Un ciclo: avisa a los que están por vencer y después asienta los que ya vencieron. */
export async function tickDeVencimientos(now: Date = new Date()): Promise<{ avisadas: number; vencidos: number }> {
  const avisadas = await avisarCreditosPorVencer(now);
  const vencidos = await expireConversationLots().catch(() => 0);
  return { avisadas, vencidos };
}

export function startCreditosVencimiento(): () => void {
  const run = async () => {
    try {
      const { avisadas, vencidos } = await tickDeVencimientos();
      if (avisadas || vencidos) {
        console.log(`• créditos: avisé a ${avisadas} org(s) por vencimiento próximo (${DIAS_PARA_VENCER_PRONTO} días) y asenté ${vencidos} crédito(s) vencidos`);
      }
    } catch (err) {
      console.error("✖ creditos-vencimiento tick:", (err as Error).message);
    }
  };
  void run();
  const interval = setInterval(run, SEIS_HORAS);
  interval.unref?.();
  return () => clearInterval(interval);
}
