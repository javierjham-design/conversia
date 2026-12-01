#!/usr/bin/env node
/**
 * PASAR A LOS CLIENTES ACTUALES AL CATÁLOGO v3.
 *
 * Los que ya estaban suscritos al plan Base tienen el precio SELLADO en $24.990 por 300
 * créditos (`Subscription.lockedPriceClp`, el grandfathering de F5/H12). Con el catálogo v3 ese
 * plan pasa a llamarse Mensual y cuesta $34.990 por 400 créditos. La decisión del dueño (§8 D3)
 * es cobrarles el precio nuevo **desde su próxima renovación**, nunca dentro de un período que
 * ya pagaron.
 *
 * Lo que hace, por cliente:
 *
 *   • Si le faltan 10 días o más para renovar → quita el sello (el próximo cobro será el precio
 *     vigente del plan, con sus 400 créditos) y AGENDA el aviso `plan.price_change`.
 *   • Si le faltan menos de 10 días → NO lo toca. Se queda un período más con su precio viejo y
 *     este script lo recoge en la próxima corrida, cuando ya tenga margen para avisarle con
 *     diez días. Subir un precio con menos aviso que eso es lo que termina en un contracargo.
 *   • Si ya no tiene sello → nada que hacer (ya está en el precio nuevo).
 *
 * **El aviso lo MANDA EL WORKER, no este script.** Acá solo se agenda, en
 * `settings.v3PriceChange`. Así el aviso sale por el camino normal —con reintentos, por correo
 * y WhatsApp— y este script necesita únicamente Postgres: si tuviera que encolar en Redis y no
 * lo alcanzara, habría clientes con el precio ya cambiado y sin aviso, que es justo el caso que
 * la regla de los diez días viene a evitar.
 *
 * ES IDEMPOTENTE y está pensado para correrse varias veces: la primera deja listos a los que
 * tienen margen, y las siguientes recogen a los que les faltaba poco.
 *
 * Ensayo por defecto; escribe solo con `--aplicar`:
 *
 *   railway run -s Postgres -- bash -c 'cd packages/database && DATABASE_URL="$DATABASE_PUBLIC_URL" node scripts/planes-v3-migrar.mjs'
 *   railway run -s Postgres -- bash -c 'cd packages/database && DATABASE_URL="$DATABASE_PUBLIC_URL" node scripts/planes-v3-migrar.mjs --aplicar'
 *
 * Opciones:
 *   --aplicar        escribe de verdad (sin esto solo informa qué haría).
 *   --dias=<n>       margen mínimo de aviso. Por defecto 10, el mismo del aviso de renovación.
 *   --plan=<code>    otro plan de origen (por defecto `conversia_creditos_base`).
 */
import { PrismaClient } from "@prisma/client";

const APLICAR = process.argv.includes("--aplicar") || process.argv.includes("--apply");
const arg = (nombre, pordefecto) => {
  const hit = process.argv.find((a) => a.startsWith(`--${nombre}=`));
  return hit ? hit.slice(nombre.length + 3) : pordefecto;
};

/** El mismo margen que usa el aviso de renovación del worker (`DIAS_DE_AVISO_DE_RENOVACION`). */
const DIAS_DE_AVISO = Number(arg("dias", "10"));
const PLAN_ORIGEN = arg("plan", "conversia_creditos_base");
const DIA_MS = 86_400_000;

const prisma = new PrismaClient();
const clp = (n) => `$${Math.round(Number(n ?? 0)).toLocaleString("es-CL")}`;

async function main() {
  if (!Number.isFinite(DIAS_DE_AVISO) || DIAS_DE_AVISO < 1) {
    throw new Error(`--dias tiene que ser un número de días mayor que 0 (llegó "${arg("dias", "")}")`);
  }
  console.log(APLICAR ? "MODO APLICAR — esto escribe en la base.\n" : "ENSAYO (sin --aplicar no se escribe nada).\n");

  const plan = await prisma.plan.findUnique({
    where: { code: PLAN_ORIGEN },
    select: { id: true, code: true, name: true, priceClp: true, priceUsd: true, periodDays: true, features: true, active: true },
  });
  if (!plan) {
    console.log(`✖ No existe el plan ${PLAN_ORIGEN}. ¿Se sembró el catálogo v3 (pnpm db:seed)?`);
    process.exitCode = 1;
    return;
  }
  const creditosNuevos = Number((plan.features ?? {}).aiCreditsIncluded ?? 0);
  console.log(`Plan de origen: ${plan.code} — ahora «${plan.name}», ${clp(plan.priceClp)} por ${creditosNuevos} créditos / ${plan.periodDays} días`);

  // La alternativa que se le ofrece: el plan DESTACADO del catálogo, que es el que al dueño le
  // conviene vender y al cliente le sale más barato por crédito. Sale del dato, no escrito acá.
  const alternativa = await prisma.plan.findFirst({
    where: { brand: "conversia", active: true, highlight: true, code: { not: plan.code } },
    select: { code: true, name: true, priceClp: true, periodDays: true, features: true },
  });
  if (alternativa) {
    console.log(
      `Alternativa a ofrecer: ${alternativa.name} — ${clp(alternativa.priceClp)} por ${Number((alternativa.features ?? {}).aiCreditsIncluded ?? 0)} créditos / ${alternativa.periodDays} días`,
    );
  } else {
    console.log("⚠ Ningún plan destacado y activo: el aviso saldrá sin alternativa que ofrecer.");
  }
  console.log("");

  const subs = await prisma.subscription.findMany({
    where: { planId: plan.id, status: "ACTIVE" },
    select: { id: true, organizationId: true, periodEnd: true, lockedPriceClp: true, lockedPriceUsd: true },
    orderBy: { periodEnd: "asc" },
  });
  if (subs.length === 0) {
    console.log("✔ Ninguna suscripción ACTIVE en ese plan: no hay nada que migrar.");
    return;
  }

  const orgs = new Map(
    (
      await prisma.organization.findMany({
        where: { id: { in: [...new Set(subs.map((s) => s.organizationId))] } },
        select: { id: true, name: true, slug: true, settings: true, currency: true },
      })
    ).map((o) => [o.id, o]),
  );

  const ahora = new Date();
  const resumen = { sinSello: 0, migradas: 0, esperan: 0, sinFecha: 0 };

  for (const sub of subs) {
    const org = orgs.get(sub.organizationId);
    const quien = `${org?.name ?? sub.organizationId} (${org?.slug ?? "?"})`;
    const sello = sub.lockedPriceClp == null ? null : Number(sub.lockedPriceClp);

    if (sello == null) {
      resumen.sinSello++;
      console.log(`· ${quien} — ya está en el precio vigente, nada que hacer`);
      continue;
    }
    if (!sub.periodEnd) {
      // Sin fecha de fin no se puede avisar con diez días: se deja para que lo mire una persona.
      resumen.sinFecha++;
      console.log(`⚠ ${quien} — sello ${clp(sello)} pero SIN fecha de fin de período: revisar a mano`);
      continue;
    }

    const dias = Math.ceil((sub.periodEnd.getTime() - ahora.getTime()) / DIA_MS);
    if (dias < DIAS_DE_AVISO) {
      resumen.esperan++;
      console.log(
        `· ${quien} — sello ${clp(sello)}, renueva en ${dias} día(s): se queda un período más (hace falta avisar con ${DIAS_DE_AVISO})`,
      );
      continue;
    }

    resumen.migradas++;
    console.log(`→ ${quien} — sello ${clp(sello)} → ${clp(plan.priceClp)} desde el ${sub.periodEnd.toISOString().slice(0, 10)} (en ${dias} días)`);
    if (!APLICAR) continue;

    // El sello se quita y el aviso se agenda EN LA MISMA transacción: si se quitara el precio
    // viejo y fallara el agendado, al cliente le subiría el precio sin que nadie se lo diga.
    await prisma.$transaction([
      prisma.subscription.update({ where: { id: sub.id }, data: { lockedPriceClp: null, lockedPriceUsd: null } }),
      prisma.organization.update({
        where: { id: sub.organizationId },
        data: {
          settings: {
            ...((org?.settings ?? {})),
            v3PriceChange: {
              pendiente: true,
              agendadoEn: ahora.toISOString(),
              fecha: sub.periodEnd.toISOString().slice(0, 10),
              montoViejoClp: sello,
            },
          },
        },
      }),
      prisma.auditLog.create({
        data: {
          organizationId: sub.organizationId,
          actorType: "script",
          actorId: "planes-v3-migrar",
          action: "billing.v3_price_change_scheduled",
          entityType: "subscription",
          entityId: sub.id,
          before: { lockedPriceClp: sello, lockedPriceUsd: sub.lockedPriceUsd == null ? null : Number(sub.lockedPriceUsd) },
          after: { priceClp: Number(plan.priceClp), creditos: creditosNuevos, desde: sub.periodEnd.toISOString() },
        },
      }),
    ]);
  }

  console.log("\n──────── RESUMEN ────────");
  console.log(`Suscripciones ACTIVE en ${plan.code}: ${subs.length}`);
  console.log(`  ya en el precio vigente: ${resumen.sinSello}`);
  console.log(`  ${APLICAR ? "migradas" : "a migrar"} (aviso agendado): ${resumen.migradas}`);
  console.log(`  esperan un período (renuevan en menos de ${DIAS_DE_AVISO} días): ${resumen.esperan}`);
  if (resumen.sinFecha) console.log(`  SIN fecha de fin de período, a revisar a mano: ${resumen.sinFecha}`);
  if (!APLICAR) console.log("\nNada de esto se escribió. Con --aplicar se hace de verdad.");
  else if (resumen.esperan > 0) console.log(`\nVolvé a correrlo en unos días para recoger a los ${resumen.esperan} que esperan.`);
  if (APLICAR && resumen.migradas > 0) {
    console.log("El aviso `plan.price_change` lo manda el worker en su tick; acá solo quedó agendado.");
  }
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
