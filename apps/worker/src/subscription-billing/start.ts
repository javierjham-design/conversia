/**
 * Tick del cobro recurrente. Corre cada hora SOLO si RECURRING_BILLING_ENABLED=true
 * (apagado por defecto: se enciende tras aplicar la migración 20260818000000 y configurar
 * Flow). Al encenderlo, el dunning legacy de 7 días se apaga (guard en billing-dunning).
 */
import { getEnv } from "@conversia/config";
import { reconcilePending, runBillingCycle } from "./engine";
import { createDbBillingPort } from "./db-port";
import { resolveSubscriptionProvider } from "./resolve-provider";
import { runAutoRecharge } from "../auto-recharge";
import { createDbAutoRechargePort } from "../auto-recharge-port";
import { avisarRenovacionProxima, crearPuertoDeAviso, DIAS_DE_AVISO_DE_RENOVACION } from "../renovacion-aviso";

const TICK_MS = 15 * 60 * 1000; // cada 15 min: cobros/reintentos por hora + reconciliación ágil

export function startSubscriptionBilling(): () => void {
  if (!getEnv().RECURRING_BILLING_ENABLED) {
    console.log("• Cobro recurrente APAGADO (RECURRING_BILLING_ENABLED != true).");
    return () => undefined;
  }
  const run = async () => {
    try {
      const env = getEnv();
      const port = createDbBillingPort();
      const urls = { confirmation: `${env.API_URL}/billing/webhooks/flow`, ret: `${env.WEB_URL}/billing` };
      const now = new Date();
      const r = await runBillingCycle(port, resolveSubscriptionProvider, now, urls);
      const rec = await reconcilePending(port, resolveSubscriptionProvider, now);
      if (r.charged || r.suspended || rec.reconciled) console.log(`• Cobro recurrente: ${r.charged} cobros, ${r.suspended} suspensiones, ${rec.reconciled} reconciliados.`);
      // CRE 2 — recarga automática de Créditos IA, en el mismo tick: usa la misma tarjeta
      // guardada y la misma pasarela, y conviene que no corran en paralelo sobre la misma
      // org. Sus cobros llevan prefijo "rec-" y el motor de arriba los ignora.
      const ar = await runAutoRecharge(createDbAutoRechargePort(), resolveSubscriptionProvider, now, urls);
      // Se loguea SIEMPRE el detalle de motivos, no solo cuando hubo cobros: un tick en el
      // que todas las cuentas salen por el mismo motivo raro (p. ej. "en_vuelo") no dejaba
      // ni una línea, y así un cobro que dejó de dispararse es invisible.
      if (ar.cobradas || Object.keys(ar.motivos ?? {}).length > 0) {
        console.log(`• Recarga automática: ${ar.cobradas} cobros (${JSON.stringify(ar.motivos)}).`);
      }
      // v3 — AVISO DE RENOVACIÓN, en este mismo tick y gateado por la misma bandera: si el
      // cobro recurrente está apagado, nada se va a renovar solo y anunciar un cargo que no va
      // a ocurrir es peor que no decir nada. Lee del mismo puerto que el motor, así que el
      // monto anunciado es exactamente el que se cobraría.
      const av = await avisarRenovacionProxima(crearPuertoDeAviso(), now);
      if (av.avisadas) {
        console.log(`• Renovación: avisé a ${av.avisadas} org(s) con ${DIAS_DE_AVISO_DE_RENOVACION} días de antelación.`);
      }
    } catch (err) {
      console.error("✖ subscription-billing tick:", (err as Error).message);
    }
  };
  void run();
  const interval = setInterval(run, TICK_MS);
  interval.unref?.();
  return () => clearInterval(interval);
}
