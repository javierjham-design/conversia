/**
 * Implementación REAL del BillingPort con admin prisma + withTenant. Toda escritura de
 * datos de tenant va por withTenant (RLS activa) y queda auditada. La lectura cross-tenant
 * (catálogo de subs a cobrar) usa admin, como los demás ticks de plataforma.
 */
import { getAdminPrisma, raiseException, refillMessageWallet, withTenant } from "@conversia/database";
import { planIncludedQuota } from "../annual-wallet-refill";
import { alertOwner, sendBillingEmail } from "./billing-emails";
import { getEnv } from "@conversia/config";
import { VENTANA_INTENTO_HUERFANO_MS, type BillingPort, type EngineSub } from "./engine";
import type { SubState } from "./state-machine";
import { RECHARGE_ORDER_PREFIX } from "../auto-recharge";

const HALTED = "SUSPENDED";

function billablesTotal(settings: unknown): number {
  const b = (settings as Record<string, unknown> | null)?.billables;
  if (!Array.isArray(b)) return 0;
  return b.reduce((a, x) => a + (Number((x as { amount?: unknown })?.amount) || 0), 0);
}

/** Construye un EngineSub (monto = base de la cadencia + facturables) desde la BD. */
async function buildEngineSub(admin: ReturnType<typeof getAdminPrisma>, s: { id: string; organizationId: string; status: string; interval: string; periodEnd: Date | null; nextChargeAt: Date | null; pastDueSince: Date | null; retriesDone: number; cancelAtPeriodEnd: boolean; providerCustomerRef: string | null; planId: string; lockedPriceClp: unknown; lockedPriceUsd: unknown }): Promise<EngineSub | null> {
  const planActual = await admin.plan.findUnique({ where: { id: s.planId }, select: { name: true, priceClp: true, priceUsd: true, priceClpYearly: true, priceUsdYearly: true, periodDays: true, brand: true } });
  const org = await admin.organization.findUnique({ where: { id: s.organizationId }, select: { currency: true, settings: true } });
  if (!planActual || !org) return null;

  // v3 — PLAN EFECTIVO. Si el cliente pidió otro plan para el próximo período, el cobro de la
  // renovación es el PRIMERO de ese plan: el monto, los días y el concepto de la factura salen
  // de él. Cobrarle el precio del plan viejo y entregarle el período del nuevo es cobrar una
  // cosa y dar otra, y con el catálogo v3 la diferencia es de $40.000 y dos meses.
  //
  // Se exige que esté ACTIVO y que sea de la MISMA marca: un código guardado hace semanas pudo
  // retirarse del catálogo, y un plan de otra marca no es algo que esta cuenta pueda contratar.
  const pedido = (org.settings as Record<string, unknown> | null)?.nextPlanCode;
  const planPedido =
    typeof pedido === "string" && pedido.trim()
      ? await admin.plan
          .findUnique({
            where: { code: pedido.trim() },
            select: { name: true, priceClp: true, priceUsd: true, priceClpYearly: true, priceUsdYearly: true, periodDays: true, brand: true, active: true },
          })
          .catch(() => null)
      : null;
  const cambia = Boolean(planPedido?.active && planPedido.brand === planActual.brand);
  const plan = cambia ? (planPedido as NonNullable<typeof planPedido>) : planActual;
  const currency = org.currency ?? "CLP";
  const yearly = s.interval === "yearly";
  // Grandfathering (F5/H12): si la suscripción tiene precio SELLADO, manda sobre el
  // precio actual del plan para la cadencia mensual (subir el "precio de lanzamiento"
  // no re-precia a los activos). El anual usa el precio vigente del plan (no se sella).
  // El precio SELLADO protege al que sigue en SU plan. Al cambiarse de plan el cliente elige
  // el precio vigente del plan nuevo, así que el sello no se arrastra: si lo hiciera, alguien
  // sellado en $24.990 se pasaría al Trimestral y seguiría pagando $24.990 por 1.200 créditos.
  const lockedClp = cambia || s.lockedPriceClp == null ? null : Number(s.lockedPriceClp);
  const lockedUsd = cambia || s.lockedPriceUsd == null ? null : Number(s.lockedPriceUsd);
  const base = currency === "CLP"
    ? (yearly && plan.priceClpYearly != null ? Number(plan.priceClpYearly) : lockedClp ?? Number(plan.priceClp))
    : (yearly && plan.priceUsdYearly != null ? Number(plan.priceUsdYearly) : lockedUsd ?? Number(plan.priceUsd));
  return {
    id: s.id,
    organizationId: s.organizationId,
    state: (s.status === "CANCELLED" ? "CANCELED" : s.status) as SubState,
    interval: yearly ? "yearly" : "monthly",
    amount: base + billablesTotal(org.settings),
    currency,
    subject: `Plan ${plan.name} (${yearly ? "anual" : "mensual"})`,
    providerCustomerRef: s.providerCustomerRef,
    dueAt: s.nextChargeAt ?? s.periodEnd,
    periodEnd: s.periodEnd,
    pastDueSince: s.pastDueSince,
    retriesDone: s.retriesDone,
    cancelAtPeriodEnd: s.cancelAtPeriodEnd,
    // v3 — de acá sale cuánto se extiende el período al cobrar. Sin esto el motor renovaba
    // «un mes» a todo el mundo: al bimestral y al trimestral les habría cobrado de nuevo a los
    // 30 días de un período que el cliente pagó por 60 o 90.
    periodDays: plan.periodDays,
    nextPlanCode: cambia ? (pedido as string).trim() : null,
  };
}

const SUB_SELECT = { id: true, organizationId: true, status: true, interval: true, periodEnd: true, nextChargeAt: true, pastDueSince: true, retriesDone: true, cancelAtPeriodEnd: true, providerCustomerRef: true, planId: true, lockedPriceClp: true, lockedPriceUsd: true } as const;

export function createDbBillingPort(): BillingPort {
  const admin = getAdminPrisma();
  return {
    async listActionable() {
      const subs = await admin.subscription.findMany({ where: { status: { in: ["ACTIVE", "PAST_DUE"] } }, select: SUB_SELECT });
      const out: EngineSub[] = [];
      for (const s of subs) {
        const es = await buildEngineSub(admin, s);
        if (es) out.push(es);
      }
      return out;
    },

    async listPending(now) {
      // Intentos que llevan pendientes ≥ 2 min (dar tiempo al webhook antes de reconsultar).
      const cutoff = new Date(now.getTime() - 2 * 60 * 1000);
      const rows = await admin.paymentAttempt.findMany({
        // CRE 2 — los cobros de RECARGA de créditos (prefijo "rec-") se excluyen: no son
        // cobros de suscripción. Si entraran, al confirmarse una recarga la reconciliación
        // llamaría a applyOutcome y le RENOVARÍA EL PERÍODO GRATIS a ese cliente.
        where: { status: "pending", createdAt: { lte: cutoff }, NOT: { commerceOrder: { startsWith: RECHARGE_ORDER_PREFIX } } },
        select: { commerceOrder: true, providerRef: true, subscriptionId: true, createdAt: true },
        take: 200,
      });
      return rows.map((r) => ({ commerceOrder: r.commerceOrder, providerRef: r.providerRef ?? "", subscriptionId: r.subscriptionId, createdAt: r.createdAt }));
    },

    async pendingSubscriptionIds() {
      // Intentos pendientes DENTRO DE UNA VENTANA: mientras uno esté en vuelo no se re-cobra
      // esa suscripción, pero un intento que se quedó colgado no puede apagarle el cobro al
      // cliente para siempre. Sin la ventana, un `collect` cuya llamada HTTP murió antes de
      // devolver el token dejaba a esa cuenta con el servicio GRATIS, en silencio: nadie la
      // volvía a cobrar y nadie se enteraba. La reconciliación cierra esos huérfanos y avisa;
      // la ventana es el segundo cerrojo, para que ningún otro motivo reproduzca el mismo
      // silencio.
      // CRE 2 — una RECARGA de créditos en vuelo no debe frenar la mensualidad: son cobros
      // distintos a la misma tarjeta. Se excluyen por prefijo.
      const desde = new Date(Date.now() - VENTANA_INTENTO_HUERFANO_MS);
      const rows = await admin.paymentAttempt.findMany({ where: { status: "pending", createdAt: { gte: desde }, NOT: { commerceOrder: { startsWith: RECHARGE_ORDER_PREFIX } } }, select: { subscriptionId: true }, distinct: ["subscriptionId"], take: 1000 });
      return new Set(rows.map((r) => r.subscriptionId));
    },

    async abandonAttempt(commerceOrder, reason) {
      // Solo si sigue pendiente: si el webhook o una reconsulta lo cerraron entremedio, su
      // resultado manda. Y NO se toca la suscripción: no sabemos si el cobro entró.
      await admin.paymentAttempt.updateMany({ where: { commerceOrder, status: "pending" }, data: { status: "failed", reason } });
    },

    async raiseOps(organizationId, input) {
      await raiseException(admin, { organizationId, ...input });
    },

    async getSub(subscriptionId) {
      const s = await admin.subscription.findUnique({ where: { id: subscriptionId }, select: SUB_SELECT });
      return s ? buildEngineSub(admin, s) : null;
    },

    async createAttempt(sub, kind, attemptNumber, commerceOrder) {
      await admin.paymentAttempt.upsert({
        where: { commerceOrder },
        update: {},
        create: { organizationId: sub.organizationId, subscriptionId: sub.id, commerceOrder, amount: sub.amount, currency: sub.currency, kind, attemptNumber, status: "pending", provider: "flow" },
      });
    },

    async markAttempt(commerceOrder, status, providerRef, reason) {
      await admin.paymentAttempt.updateMany({ where: { commerceOrder }, data: { status, providerRef: providerRef ?? undefined, reason: reason ?? undefined } });
    },

    async applySuccess(sub, periodEnd, dueAt) {
      const actual = await admin.subscription.findUnique({ where: { id: sub.id }, select: { planId: true } });
      // v3 — EL CAMBIO DE PLAN SE COMPROMETE ACÁ, o sea solo si el cobro entró. El monto y los
      // días que trae `sub` ya son los del plan nuevo (`buildEngineSub`), así que lo que falta
      // es mover la suscripción y volver a sellar el precio. Si el cobro hubiera fallado, nada
      // de esto corre y el cliente se queda en su plan de siempre.
      const nuevo = sub.nextPlanCode
        ? await admin.plan
            .findUnique({ where: { code: sub.nextPlanCode }, select: { id: true, features: true, name: true, priceClp: true, priceUsd: true } })
            .catch(() => null)
        : null;
      const plan = nuevo
        ? { features: nuevo.features, name: nuevo.name }
        : await admin.plan.findUnique({ where: { id: actual?.planId ?? "" }, select: { features: true, name: true } });
      await withTenant(sub.organizationId, async (tx) => {
        await tx.subscription.update({
          where: { id: sub.id },
          data: {
            status: "ACTIVE",
            periodStart: new Date(),
            periodEnd,
            nextChargeAt: dueAt,
            pastDueSince: null,
            retriesDone: 0,
            // El sello se rehace con el precio del plan nuevo: es el que el cliente acaba de
            // aceptar, y es el que lo protege de aquí en adelante si ese plan sube.
            ...(nuevo ? { planId: nuevo.id, lockedPriceClp: nuevo.priceClp, lockedPriceUsd: nuevo.priceUsd } : {}),
          },
        });
        // Limpia la marca de deuda (settings.billing): sin esto el panel seguía
        // mostrando "en deuda"/suspendido aunque el pago ya había entrado.
        const orgRow = await tx.organization.findUnique({ where: { id: sub.organizationId }, select: { settings: true } });
        const cleanSettings = { ...((orgRow?.settings as Record<string, unknown>) ?? {}) };
        delete cleanSettings.billing;
        // El plan pedido ya se aplicó: se borra para que la renovación siguiente no vuelva a
        // «cambiarlo» al mismo plan en el que ya está. Y se borra la marca del aviso de
        // renovación, que era de la fecha vieja.
        if (nuevo) delete cleanSettings.nextPlanCode;
        delete cleanSettings.renewalNoticeAt;
        await tx.organization.update({ where: { id: sub.organizationId }, data: { status: "ACTIVE", settings: cleanSettings as object } });
        if (nuevo) {
          await tx.auditLog.create({
            data: {
              organizationId: sub.organizationId,
              actorType: "system",
              actorId: "billing",
              action: "billing.plan_changed",
              entityType: "subscription",
              entityId: sub.id,
              before: { planId: actual?.planId ?? null },
              after: { planId: nuevo.id, planCode: sub.nextPlanCode, amount: sub.amount } as object,
            },
          });
        }
        // Acreditar la bolsa del mes (mismo cálculo que el pago único / recarga anual).
        // §9.3/§9.5: una sola implementación compartida, y ATÓMICA (un UPDATE con LEAST)
        // para no pisar los débitos concurrentes del worker. Deja el asiento plan_renewal.
        const included = planIncludedQuota(plan?.features ?? {}, getEnv().WALLET_DEFAULT_QUOTA);
        await refillMessageWallet(tx, { organizationId: sub.organizationId, included });
        // Comprobante interno (no es DTE — la boleta/factura del SII va fuera).
        const count = await tx.invoice.count();
        await tx.invoice.create({
          data: { organizationId: sub.organizationId, number: `CONV-${new Date().getFullYear()}-${String(count + 1).padStart(6, "0")}`, status: "PAID", currency: sub.currency, amountDue: sub.amount, lines: [{ concept: sub.subject, amount: sub.amount }], paidAt: new Date(), provider: "flow" },
        });
        await tx.auditLog.create({ data: { organizationId: sub.organizationId, actorType: "system", actorId: "billing", action: "billing.charge_succeeded", entityType: "subscription", entityId: sub.id, after: { periodEnd } } });
      });
    },

    async applyFailure(sub, pastDueSince, retriesDone) {
      await withTenant(sub.organizationId, async (tx) => {
        const org = await tx.organization.findUnique({ where: { id: sub.organizationId }, select: { settings: true } });
        const settings = { ...((org?.settings as Record<string, unknown>) ?? {}) };
        settings.billing = { state: "past_due", pastDueSince: pastDueSince.toISOString(), suspendAt: new Date(pastDueSince.getTime() + 48 * 3_600_000).toISOString() };
        await tx.subscription.update({ where: { id: sub.id }, data: { status: "PAST_DUE", pastDueSince, retriesDone } });
        await tx.organization.update({ where: { id: sub.organizationId }, data: { settings: settings as object } });
        await tx.auditLog.create({ data: { organizationId: sub.organizationId, actorType: "system", actorId: "billing", action: "billing.charge_failed", entityType: "subscription", entityId: sub.id, after: { retriesDone } } });
      });
    },

    async suspend(sub) {
      await withTenant(sub.organizationId, async (tx) => {
        const org = await tx.organization.findUnique({ where: { id: sub.organizationId }, select: { settings: true } });
        const settings = { ...((org?.settings as Record<string, unknown>) ?? {}) };
        settings.billing = { state: "suspended", suspendedAt: new Date().toISOString() };
        await tx.subscription.update({ where: { id: sub.id }, data: { status: HALTED } });
        await tx.organization.update({ where: { id: sub.organizationId }, data: { status: HALTED, settings: settings as object } });
        await tx.auditLog.create({ data: { organizationId: sub.organizationId, actorType: "system", actorId: "billing", action: "billing.suspend", entityType: "organization", entityId: sub.organizationId } });
      });
    },

    async notify(orgId, kind, data) {
      // Panel (integration_event) siempre; correo/WhatsApp se cablean en el bloque de avisos.
      const map: Record<string, { type: string; status: string; message: string }> = {
        payment_failed: { type: "billing.payment_failed", status: "warning", message: `No pudimos procesar tu pago. Tu servicio sigue activo por 48 h. Paga para no perderlo.` },
        payment_succeeded: { type: "billing.payment_succeeded", status: "ok", message: `Pago recibido. Tu plan quedó renovado.` },
        suspended: { type: "billing.suspended", status: "error", message: `Servicio suspendido por falta de pago. Paga para reactivar — tus datos siguen intactos.` },
        reactivated: { type: "billing.reactivated", status: "ok", message: `¡Listo! Recibimos tu pago y tu plan quedó activo de nuevo.` },
      };
      const e = map[kind];
      if (!e) return;
      // Panel (integration_event) siempre.
      await withTenant(orgId, (tx) => tx.integrationEvent.create({ data: { organizationId: orgId, provider: "billing", type: e.type, status: e.status, message: e.message } })).catch(() => undefined);
      // Correo (canal principal de cobranza, irrenunciable) + alerta al owner en los hitos críticos.
      await sendBillingEmail(orgId, kind, data).catch(() => undefined);
      if (kind === "payment_failed" || kind === "suspended") {
        await alertOwner(`${kind === "suspended" ? "Suspensión" : "Cobro rechazado"} — tenant ${orgId}`).catch(() => undefined);
      }
    },
  };
}
