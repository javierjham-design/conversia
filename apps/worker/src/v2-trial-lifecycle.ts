/**
 * V2-9 — Ciclo de vida de la PRUEBA del modelo por conversación (30 conversaciones
 * gratis, sin tarjeta). Lógica PURA + tick. SOLO orgs conversia cuyo plan vigente es
 * `conversia_v2_trial`. Jamás toca TuBot ni purga datos (B6: retention-purge excluye
 * conversia).
 *
 * Ciclo:
 *   30 gratis → (se agotan) → GRACIA 7 días en COPILOTO (aiMode="suggest": el bot
 *   sugiere, un humano aprueba; no se calla ni gasta de más) + se pide ACTIVAR con el
 *   resumen de valor → (7 días sin activar) → PAUSA (aiKillSwitch; NADA se borra) →
 *   (paga la Base en cualquier momento) → se limpian los flags y vuelve a operar.
 *
 * El estado vive en `org.settings.conversia` (graceStartedAt / paused), sin migración.
 */
export const V2_TRIAL_GRACE_DAYS = 7;
const DAY_MS = 86_400_000;

// M3.2 — el plazo y la cuenta de días restantes viven en `@conversia/agents`: los usan este tick
// (para vencer la prueba) y el API (para decir «te quedan X días»). Con una copia en cada lado,
// uno vence a los 7 y el otro muestra 8.
import { DIAS_DE_PRUEBA_POR_DEFECTO, diasDePruebaRestantes } from "@conversia/agents";
export { DIAS_DE_PRUEBA_POR_DEFECTO, diasDePruebaRestantes };

export type V2TrialAction = "none" | "exhaust" | "pause" | "expire";

export interface V2TrialInput {
  now: Date;
  remaining: number; // saldo de la bolsa (lotes vigentes − gracia)
  graceStartedAt: string | null; // settings.conversia.graceStartedAt
  paused: boolean; // settings.conversia.paused
  graceDays?: number;
  /**
   * M3.2 — cuándo empezó la prueba (`settings.conversia.trialStartedAt`).
   *
   * Para las cuentas que YA estaban en prueba al desplegar esto, el tick lo estampa la primera
   * vez que las ve: así reciben sus 7 días desde el despliegue y no desde su registro —que para
   * una cuenta de hace dos meses sería vencerla de golpe, sin aviso, por un cambio nuestro.
   */
  trialStartedAt?: string | null;
  /** Días de prueba del PLAN (`features.trialDays`). */
  trialDays?: number;
}

/**
 * Decide la transición de la prueba V2. Pura y determinista.
 * - `exhaust`: se agotaron las gratis y aún no arrancó la gracia → iniciar copiloto + pedir activación.
 * - `pause`: pasaron los 7 días de gracia sin activar → pausar (reversible, sin purga).
 * - `expire`: se cumplió el PLAZO de la prueba → pausar y vencer lo que quedaba (M3.2).
 * - `none`: aún tiene saldo / en gracia / ya pausada.
 *
 * ## M3.2 — por qué hay DOS finales
 *
 * Hasta acá la prueba terminaba solo al gastar los créditos. Una cuenta tranquila podía quedarse
 * meses con 180 de 200 créditos sin ningún apuro en activar, y es exactamente lo que el dueño
 * nombró en su diagnóstico: «la prueba no vence». Ahora termina por lo que ocurra primero: los
 * créditos (que ya existía, con su gracia de 7 días en copiloto) o el PLAZO.
 *
 * El plazo gana sobre la gracia: si se cumplen los días de prueba, no se regala una ventana de
 * copiloto encima. Lo contrario convertiría «7 días» en 14 para quien gastara sus créditos el
 * último día.
 */
export function planV2TrialAction(input: V2TrialInput): V2TrialAction {
  if (input.paused) return "none"; // ya pausada: nada que hacer, ni por saldo ni por plazo
  // EL PLAZO, PRIMERO. Vale incluso con saldo de sobra: es lo que hace que la prueba termine.
  // La cuenta la hace la MISMA función que usa el panel para decir «te quedan X días»: si una
  // redondeara distinto, el cliente vería «te queda 1 día» con la prueba ya vencida.
  if (input.trialStartedAt) {
    const quedan = diasDePruebaRestantes({ trialStartedAt: input.trialStartedAt, trialDays: input.trialDays, ahora: input.now });
    if (quedan === 0) return "expire";
  }
  const graceDays = input.graceDays ?? V2_TRIAL_GRACE_DAYS;
  if (input.remaining > 0) return "none"; // todavía tiene conversaciones gratis
  if (!input.graceStartedAt) return "exhaust"; // se acaban de agotar
  const graceEnds = new Date(input.graceStartedAt).getTime() + graceDays * DAY_MS;
  if (input.now.getTime() >= graceEnds) return "pause";
  return "none"; // dentro de la ventana de gracia (copiloto)
}



// --------------------------- Tick de aplicación ---------------------------

const ONE_HOUR = 60 * 60 * 1000;

/** Escanea las pruebas V2 agotadas y aplica copiloto/pausa. Cross-tenant (admin). */
export function startV2TrialLifecycle(): () => void {
  const run = async () => {
    try {
      const { getAdminPrisma, withTenant, raiseException } = await import("@conversia/database");
      const prisma = getAdminPrisma();
      const now = new Date();
      // M0 — LOS DOS PLANES DE PRUEBA. Este tick miraba SOLO `conversia_v2_trial`, así que el
      // día que el dueño encienda los Créditos IA las cuentas nuevas (que nacen en
      // `conversia_creditos_trial`) se quedaban sin ciclo de vida: nunca entraban en copiloto
      // ni en pausa. O sea prueba infinita y gratis, en silencio y justo con los clientes que
      // traigan las campañas.
      const trialPlans = await prisma.plan.findMany({
        where: { code: { in: ["conversia_v2_trial", "conversia_creditos_trial"] } },
        select: { id: true, code: true, features: true, trialDays: true },
      });
      if (!trialPlans.length) return; // catálogo no sembrado → nada que hacer
      // El precio y el regalo de los avisos salen del CATÁLOGO, no escritos a mano: con el
      // mensaje fijo, una cuenta de créditos recibía "tus 30 conversaciones / Base $18.900",
      // que es el modelo que ya no tiene.
      const basePlans = await prisma.plan.findMany({
        where: { code: { in: ["conversia_v2_base", "conversia_creditos_base"] } },
        select: { code: true, priceClp: true },
      });
      const infoPorPlan = new Map(
        trialPlans.map((p) => {
          const esCreditos = p.code === "conversia_creditos_trial";
          const regaloRaw = Number(((p.features ?? {}) as Record<string, unknown>).signupGiftCredits);
          const base = basePlans.find((b) => b.code === (esCreditos ? "conversia_creditos_base" : "conversia_v2_base"));
          return [p.id, {
            unidad: esCreditos ? "créditos" : "conversaciones",
            regalo: Number.isFinite(regaloRaw) && regaloRaw > 0 ? Math.floor(regaloRaw) : null,
            // `priceClp` llega como Decimal de Prisma, no como number.
            basePrecio: base ? `$${Math.round(Number(base.priceClp)).toLocaleString("es-CL")}` : null,
          }];
        }),
      );
      // Orgs conversia con suscripción vigente a CUALQUIERA de los dos planes de prueba.
      const subs = await prisma.subscription.findMany({
        where: { planId: { in: trialPlans.map((p) => p.id) }, status: { in: ["ACTIVE", "TRIALING"] } },
        select: { organizationId: true, planId: true },
      });
      if (!subs.length) return;
      const planPorOrg = new Map(subs.map((s) => [s.organizationId, s.planId]));
      const orgs = await prisma.organization.findMany({
        where: { id: { in: subs.map((s) => s.organizationId) }, brand: "conversia", deletedAt: null },
        select: { id: true, name: true, settings: true },
      });
      for (const org of orgs) {
        const settings = { ...((org.settings as Record<string, unknown>) ?? {}) };
        const conversia = { ...((settings.conversia as Record<string, unknown>) ?? {}) };
        // Saldo de la bolsa (lotes vigentes − gracia usada).
        const [lotsAgg, wallet] = await Promise.all([
          prisma.conversationCreditLot.aggregate({ _sum: { remaining: true }, where: { organizationId: org.id, remaining: { gt: 0 }, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] } }),
          prisma.conversationWallet.findUnique({ where: { organizationId: org.id }, select: { graceUsed: true } }),
        ]);
        const remaining = (lotsAgg._sum.remaining ?? 0) - (wallet?.graceUsed ?? 0);

        /**
         * M3.2 — EL RELOJ DE LA PRUEBA EMPIEZA CUANDO SE LA VE POR PRIMERA VEZ.
         *
         * Las cuentas nuevas lo traen del registro. Las que YA estaban en prueba al desplegar
         * esto no tienen el sello, y contarlo desde su `createdAt` las vencería de golpe, sin
         * aviso y por un cambio nuestro — a una cuenta de hace dos meses le apagaría el bot el
         * mismo día del despliegue. Estampándolo acá reciben sus días COMPLETOS desde el
         * despliegue, que es lo que el encargo pide.
         */
        if (typeof conversia.trialStartedAt !== "string") {
          conversia.trialStartedAt = now.toISOString();
          settings.conversia = conversia;
          await withTenant(org.id, async (tx) => {
            await tx.organization.update({ where: { id: org.id }, data: { settings: settings as object } });
          }).catch(() => undefined);
        }

        const planDeLaOrg = trialPlans.find((pl) => pl.id === planPorOrg.get(org.id));
        const action = planV2TrialAction({
          now,
          remaining,
          graceStartedAt: typeof conversia.graceStartedAt === "string" ? (conversia.graceStartedAt as string) : null,
          paused: conversia.paused === true,
          trialStartedAt: typeof conversia.trialStartedAt === "string" ? (conversia.trialStartedAt as string) : null,
          // El plazo sale del PLAN. `trialDays` en 0 significa «sin plazo», no «vence hoy»: con
          // `|| undefined` el 0 cae al default de 7 en vez de dejar la prueba sin vencimiento.
          trialDays: (planDeLaOrg?.trialDays ?? 0) > 0 ? planDeLaOrg!.trialDays : undefined,
        });
        if (action === "none") continue;

        if (action === "exhaust") {
          // Arranca la gracia en COPILOTO: el bot sugiere, un humano aprueba (no se calla).
          conversia.graceStartedAt = now.toISOString();
          conversia.aiMode = "suggest";
          settings.conversia = conversia;
          // M0 — regalo, unidad y precio del catálogo. El `30` y el `$18.900` estaban escritos
          // a mano acá: con los Créditos IA encendidos el aviso le hablaba a la cuenta del
          // modelo que no tiene, y nombraba un precio que ya no existe.
          const info = infoPorPlan.get(planPorOrg.get(org.id) ?? "");
          const regalo = info?.regalo ?? null;
          const unidad = info?.unidad ?? "conversaciones";
          const handled = regalo !== null ? Math.max(0, regalo - Math.max(0, remaining)) : null;
          const cuanto = regalo !== null ? `tus ${regalo.toLocaleString("es-CL")} ${unidad} de prueba` : `tu prueba`;
          const activar = info?.basePrecio ? ` (Base ${info.basePrecio}/mes)` : "";
          await withTenant(org.id, async (tx) => {
            await tx.organization.update({ where: { id: org.id }, data: { settings: settings as object } });
            await tx.integrationEvent.create({
              data: { organizationId: org.id, provider: "funnel", type: "trial_exhausted", status: "warning", message: `Tu asistente usó ${cuanto}. Actívalo${activar} para seguir atendiendo sin cortes. Estos 7 días queda en modo copiloto: te sugiere las respuestas y tú apruebas.` },
            });
          });
          await raiseException(prisma, { organizationId: org.id, type: "v2_trial_agotado", title: `Prueba agotada — ${org.name}`, severity: "info", detail: `${handled !== null ? `Usó ~${handled} ${unidad} gratis.` : "Prueba agotada."} En copiloto 7 días; luego pausa si no activa.`, dedupeKey: org.id });
        } else if (action === "pause") {
          // Pausa reversible: IA detenida (aiKillSwitch). NADA se borra. Se revierte al activar.
          conversia.paused = true;
          const prevAi = (settings.ai as Record<string, unknown>) ?? {};
          settings.ai = { ...prevAi, aiKillSwitch: true };
          settings.conversia = conversia;
          await withTenant(org.id, async (tx) => {
            await tx.organization.update({ where: { id: org.id }, data: { settings: settings as object } });
            await tx.integrationEvent.create({
              data: { organizationId: org.id, provider: "funnel", type: "trial_paused", status: "error", message: `Tu asistente quedó en pausa porque no se activó tras la prueba. NADA se borró: actívalo cuando quieras y retoma al instante.` },
            });
          });
          await raiseException(prisma, { organizationId: org.id, type: "v2_trial_pausado", title: `Prueba pausada — ${org.name}`, severity: "warning", detail: "7 días de gracia sin activar. Pausada (sin purga).", dedupeKey: org.id });
        } else if (action === "expire") {
          /**
           * M3.2 — SE CUMPLIÓ EL PLAZO DE LA PRUEBA.
           *
           * Pasa lo mismo que al agotarse los créditos —el asistente se PAUSA y nada se borra—,
           * más una cosa: los créditos de prueba que sobraron vencen junto con la prueba. Si
           * quedaran vivos, al activar un plan se sumarían a los del plan y el cliente tendría
           * más de lo que compró; y el aviso de «te quedan X créditos» seguiría contando un
           * saldo que su bot no puede usar.
           */
          conversia.paused = true;
          conversia.trialExpiredAt = now.toISOString();
          const prevAi2 = (settings.ai as Record<string, unknown>) ?? {};
          settings.ai = { ...prevAi2, aiKillSwitch: true };
          settings.conversia = conversia;
          const dias = (planDeLaOrg?.trialDays ?? 0) > 0 ? planDeLaOrg!.trialDays : DIAS_DE_PRUEBA_POR_DEFECTO;
          const info2 = infoPorPlan.get(planPorOrg.get(org.id) ?? "");
          const activar2 = info2?.basePrecio ? ` desde ${info2.basePrecio}` : "";
          await withTenant(org.id, async (tx) => {
            await tx.organization.update({ where: { id: org.id }, data: { settings: settings as object } });
            // El saldo de prueba vence CON la prueba: solo los lotes de regalo (`bonus`), nunca
            // lo que el cliente haya comprado aparte — eso dura un año y es suyo.
            await tx.conversationCreditLot.updateMany({
              where: { organizationId: org.id, source: "bonus", remaining: { gt: 0 }, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
              data: { expiresAt: now },
            });
            await tx.integrationEvent.create({
              data: {
                organizationId: org.id,
                provider: "funnel",
                type: "trial_expired",
                status: "error",
                message: `Se cumplieron tus ${dias} días de prueba y tu asistente quedó en pausa. NADA se borró: todo lo que configuraste sigue ahí y vuelve a atender en cuanto actives un plan${activar2}.`,
              },
            });
          });
          await raiseException(prisma, {
            organizationId: org.id,
            type: "v2_trial_vencido",
            title: `Prueba vencida por plazo — ${org.name}`,
            severity: "warning",
            detail: `Se cumplieron los ${dias} días. Pausada (sin purga) y el saldo de prueba vencido. Le quedaban ${Math.max(0, remaining)} créditos sin usar.`,
            dedupeKey: org.id,
          });
        }
      }
    } catch (err) {
      console.error("✖ v2-trial-lifecycle tick:", (err as Error).message);
    }
  };
  void run();
  const interval = setInterval(run, ONE_HOUR);
  interval.unref?.();
  return () => clearInterval(interval);
}
