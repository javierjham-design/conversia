import { getAdminPrisma } from "@conversia/database";
import { elegirRecarga, normalizarRecarga, planHabilitaRecarga, type FilaDeRecarga, type Recarga } from "@conversia/agents";

/**
 * QUÉ RECARGA LE TOCA A CADA CLIENTE — una sola respuesta, en un solo lugar.
 *
 * Con el catálogo v3 (30-nov-2026) **cada plan tiene SU recarga de 400 créditos a SU precio**:
 * $34.990 en el Mensual y el Bimestral, $24.990 en el Trimestral. Eso significa que «el precio
 * de la recarga» dejó de ser un dato del catálogo y pasó a ser una pregunta sobre el cliente.
 *
 * Y es una pregunta que hay que contestar IGUAL en cinco sitios: la compra manual, el webhook
 * que acredita, la pantalla de cobros, la configuración de la recarga automática y el worker que
 * la cobra. Si uno de los cinco contesta distinto, el agujero es el mismo que el de los packs
 * viejos: un cliente del Mensual comprando la recarga del Trimestral se lleva los mismos 400
 * créditos por $10.000 menos, y le basta con escribir el código a mano en la API.
 *
 * La elección es PURA (`elegirRecarga`) y la consulta a la base es lo único que la envuelve, así
 * que la regla se puede probar sin levantar nada.
 */

// La regla vive en `@conversia/agents` (la comparte con el worker). Se re-exporta para que
// quien ya importaba de acá no tenga que cambiar, y para que haya UN solo lugar donde buscarla.
export { elegirRecarga, esLaRecargaDelCliente, explicarRecargaInvalida } from "@conversia/agents";
export type { FilaDeRecarga, Recarga } from "@conversia/agents";

/** Todas las recargas de créditos activas de la marca, como salen de la base. */
async function filasActivas(brand = "conversia"): Promise<FilaDeRecarga[]> {
  const db = getAdminPrisma();
  const filas = await db.messagePackage
    .findMany({
      where: { brand, type: "credit", active: true, planCode: { not: null } },
      select: { code: true, name: true, credits: true, priceClp: true, priceUsd: true, planCode: true, active: true, type: true },
      orderBy: { order: "asc" },
    })
    .catch(() => []);
  return filas as FilaDeRecarga[];
}

/**
 * El código del plan vigente de una organización, o `null` si no tiene. Vigente = suscripción
 * viva Y período que cubre hoy (`planHabilitaRecarga`): un plan vencido no habilita la recarga.
 */
async function planVigente(organizationId: string): Promise<string | null> {
  try {
    const db = getAdminPrisma();
    const sub = await db.subscription.findFirst({
      where: { organizationId, status: { in: ["ACTIVE", "TRIALING"] } },
      orderBy: { createdAt: "desc" },
      select: { planId: true, status: true, periodEnd: true },
    });
    if (!sub?.planId || !planHabilitaRecarga(sub)) return null;
    const plan = await db.plan.findUnique({ where: { id: sub.planId }, select: { code: true } });
    return plan?.code ?? null;
  } catch {
    return null;
  }
}

/**
 * La recarga de UN PLAN concreto, por código.
 *
 * Hace falta en el pago: ahí el cliente está contratando un plan que TODAVÍA no es el suyo, así
 * que preguntar «cuál es la recarga de esta organización» devolvería la del plan viejo (o
 * ninguna, si viene de la prueba) y el tope por defecto se calcularía con el precio equivocado.
 */
export async function recargaDeUnPlan(planCode: string, brand = "conversia"): Promise<Recarga | null> {
  return elegirRecarga(planCode, await filasActivas(brand));
}

/**
 * LA RECARGA DE ESTA ORGANIZACIÓN. `null` si está en la prueba o su plan no tiene recarga.
 *
 * Se resuelve siempre desde el PLAN y no desde `settings.autoRecharge.packCode`: ese campo es
 * una preferencia guardada que puede quedar vieja cuando el cliente cambia de plan, y cobrar por
 * un código viejo significa cobrarle el precio de un plan que ya no tiene.
 */
export async function recargaDelPlan(organizationId: string, brand = "conversia"): Promise<Recarga | null> {
  const [planCode, filas] = await Promise.all([planVigente(organizationId), filasActivas(brand)]);
  return elegirRecarga(planCode, filas);
}

/**
 * La recarga MÁS BARATA del catálogo, para poder decirle a un cliente del Mensual «con el
 * Trimestral tu recarga costaría $24.990». `null` si no hay ninguna o si la suya ya es la mejor.
 *
 * Se devuelve junto con su plan porque el mensaje tiene que nombrar el plan al que cambiarse,
 * no solo el precio: «te saldría más barato» sin decir cómo no sirve de nada.
 */
export async function recargaMasBarata(
  brand = "conversia",
): Promise<{ recarga: Recarga; planName: string } | null> {
  const filas = await filasActivas(brand);
  const barata = filas
    .filter((f) => Number(f.priceClp) > 0 && f.credits > 0)
    .map(normalizarRecarga)
    .sort((a, b) => a.priceClp / a.credits - b.priceClp / b.credits)[0];
  if (!barata) return null;
  const plan = await getAdminPrisma()
    .plan.findUnique({ where: { code: barata.planCode }, select: { name: true } })
    .catch(() => null);
  return { recarga: barata, planName: plan?.name ?? barata.planCode };
}
