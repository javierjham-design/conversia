#!/usr/bin/env node
/**
 * CRE 2 — ENCENDER (o apagar) el cobro por Créditos IA de Conversia.
 *
 * Es la ÚNICA acción que pone el modelo nuevo a la venta, y requiere **OK explícito del
 * dueño sobre los precios** (§8.2). Idempotente y reversible. NO toca TuBot.
 *
 * Qué hace al ENCENDER:
 *   1. Los TRES planes de pago del catálogo v3 (`..._base` mensual, `..._bimestral`,
 *      `..._trimestral`) y `conversia_creditos_trial` → active:true
 *      (base también isPublic:true, para que aparezca en precios y se pueda contratar).
 *   2. Packs de Créditos IA (type "credit") → active:true.
 *   3. Plan y packs POR CONVERSACIÓN → active:false, isPublic:false: se dejan de vender,
 *      pero NO se borran (§Etapa 2). Los clientes que ya los tienen siguen operando: su
 *      suscripción apunta al plan por id, y un plan inactivo sigue sirviendo a quien ya lo
 *      contrató — solo deja de ofrecerse.
 *
 * El plan de prueba de las cuentas nuevas se elige por el plan que está ACTIVO
 * (`resolveTrialPlan` en la API), así que este script también cambia a qué modelo entran
 * los registros nuevos. No hay un segundo interruptor que pueda quedar desfasado.
 *
 * ANTES DE ENCENDER, el saldo de los clientes actuales tiene que estar convertido:
 *   node scripts/creditos-migrar-saldos.mjs            # dry-run
 *   node scripts/creditos-migrar-saldos.mjs --aplicar  # con tu OK
 *
 *   # encender:
 *   railway run -s Postgres -- bash -c 'cd packages/database && DATABASE_URL="$DATABASE_PUBLIC_URL" node scripts/creditos-golive.mjs'
 *   # apagar (rollback):
 *   railway run -s Postgres -- bash -c 'cd packages/database && OFF=1 DATABASE_URL="$DATABASE_PUBLIC_URL" node scripts/creditos-golive.mjs'
 */
import { PrismaClient } from "@prisma/client";
import { CLAVE_GOLIVE, decidirOrg, fechaDelGoLive } from "./_creditos-frontera.mjs";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const prisma = new PrismaClient();
const ON = process.env.OFF !== "1";
/** El catálogo manda qué se vende: lo que no está acá no se enciende. */
const CATALOGO = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "seeds", "creditos-catalogo.json"), "utf-8"),
);

async function main() {
  // FRENO: sin la fila `platform_settings.aiCredits` el cobro igual funciona —el código cae
  // a la semilla calibrada, a propósito, para que una fila borrada no deje a nadie sin
  // servicio— pero quedaríamos cobrando con una tabla de precios que vive SOLO en un
  // artefacto desplegado: el dueño no podría cambiar un peso sin un deploy, y no habría en
  // la base ningún registro de con qué se cobró. Encender la venta en esas condiciones es
  // justo lo que no se puede hacer. Se arregla con un comando, así que frena en vez de avisar.
  if (ON) {
    const pol = await prisma.platformSetting.findUnique({ where: { key: "aiCredits" } });
    if (!pol) {
      console.error(
        "✖ Falta platform_settings.aiCredits (la política de pesos, bloque de tokens y gracia).\n" +
          "  Sembrala primero:  node scripts/seed-ai-credits-policy.mjs\n" +
          "  (para encender igual, aun sabiendo que el dueño no podrá tocar los pesos sin desplegar: IGNORAR_POLITICA=1)",
      );
      if (process.env.IGNORAR_POLITICA !== "1") process.exit(1);
      console.error("  ⚠ IGNORAR_POLITICA=1: se enciende sin la fila de política.\n");
    } else {
      const p = JSON.parse(pol.value);
      console.log(
        `✔ política vigente: bloque ${p.tokensPerCredit} tokens · gracia ${p.graceCredits} · estándar ${p.defaultModel} · ${Object.keys(p.models ?? {}).length} modelos con peso`,
      );
    }
  }

  // Aviso (no bloquea): si hay saldo sin convertir, al encender quedaría gente con lotes
  // en "conversaciones" gastándose como créditos, o sea 10 veces más rápido.
  if (ON) {
    // La frontera se deja ESCRITA la primera vez, para que no haya que deducirla nunca mas. Se
    // escribe la fecha deducida y no `now`: en produccion el cobro se encendio el 9-nov y
    // escribir hoy correria la frontera, volviendo a marcar como «sin convertir» a todas las
    // cuentas creadas en el medio.
    const yaEscrita = await prisma.platformSetting.findUnique({ where: { key: CLAVE_GOLIVE } }).catch(() => null);
    const frontera = (await fechaDelGoLive(prisma)) ?? new Date();
    if (!yaEscrita) {
      await prisma.platformSetting.upsert({
        where: { key: CLAVE_GOLIVE },
        update: {},
        create: { key: CLAVE_GOLIVE, value: JSON.stringify({ at: frontera.toISOString() }) },
      });
      console.log(`✔ frontera del go-live anotada: ${frontera.toISOString().slice(0, 10)}`);
    }

    const orgs = await prisma.organization.findMany({
      where: { brand: "conversia", deletedAt: null },
      select: { id: true, createdAt: true },
    });
    let sinMigrar = 0;
    for (const o of orgs) {
      const saldo = await prisma.conversationCreditLot.aggregate({
        _sum: { remaining: true },
        where: { organizationId: o.id, remaining: { gt: 0 }, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
      });
      const sello = await prisma.conversationCreditLedger.findFirst({
        where: { organizationId: o.id, refType: "unit_migration", refId: `org:${o.id}` },
        select: { createdAt: true },
      });
      // MISMA regla que `creditos-migrar-saldos.mjs`, del mismo modulo. Con dos copias, este
      // aviso llego a recomendar una conversion que a una cuenta nacida en creditos le
      // habria multiplicado el saldo por 10.
      const quehacer = decidirOrg({
        creadaEn: o.createdAt,
        frontera,
        selladaEn: sello?.createdAt ?? null,
        saldoVigente: saldo._sum.remaining ?? 0,
        graciaUsada: 0,
      });
      if (quehacer === "convertir") sinMigrar++;
    }
    if (sinMigrar > 0) {
      console.log(
        `⚠ ATENCIÓN: ${sinMigrar} organización(es) con saldo SIN convertir a créditos.\n` +
          `  Su saldo se gastaría 10 veces más rápido de lo que les corresponde.\n` +
          `  Corré primero: node scripts/creditos-migrar-saldos.mjs --aplicar\n`,
      );
    } else {
      console.log("✔ Todas las organizaciones con saldo están ya convertidas a créditos.\n");
    }
  }

  // v3 (30-nov-2026) — SE ENCIENDEN LOS TRES PLANES, no solo el mensual. Los códigos salen del
  // catálogo: escribirlos acá a mano significaba que agregar el bimestral y el trimestral al
  // JSON los dejaba sembrados pero invisibles, y el día del go-live la página habría mostrado
  // un solo plan mientras los anuncios prometían «3 meses por $74.990».
  const codigosDePago = CATALOGO.planes.filter((x) => x.priceClp > 0).map((x) => x.code);
  const base = await prisma.plan.updateMany({ where: { code: { in: codigosDePago } }, data: { active: ON, isPublic: ON } });
  console.log(`✔ ${codigosDePago.join(", ")} active/isPublic = ${ON} (${base.count} fila(s))`);
  if (ON && base.count !== codigosDePago.length) {
    console.log(
      `  ⚠ el catálogo tiene ${codigosDePago.length} planes de pago y se actualizaron ${base.count}: falta sembrar (pnpm db:seed) antes del go-live.`,
    );
  }

  // La prueba es interna: se asigna al registrarse, nunca aparece en precios públicos.
  const trial = await prisma.plan.updateMany({ where: { code: "conversia_creditos_trial" }, data: { active: ON, isPublic: false } });
  console.log(`✔ conversia_creditos_trial active = ${ON} (${trial.count} fila)`);

  // SOLO los packs que están en el catálogo. Antes se encendía todo `type: "credit"` de la
  // marca, y eso incluye los packs que el dueño SACÓ del catálogo: los de la primera
  // calibración costaban $12,5–$19 por crédito contra los $59,5 aprobados, así que
  // encender el modelo nuevo los habría puesto a la venta con hasta 79% de descuento,
  // justo para los clientes que más gastan. Lo encontró el ensayo del go-live: el catálogo
  // ofrece UNA recarga y la pantalla pública listaba seis.
  // v3 — las recargas viven DENTRO de cada plan, no en `packs` (que quedó vacío a propósito).
  // Leerlo de `packs` dejaba `delCatalogo` vacío y el `notIn: []` de más abajo habría apagado
  // TODAS las recargas: el go-live habría encendido los planes y dejado al cliente sin nada
  // que comprar cuando se le acabaran los créditos.
  const delCatalogo = CATALOGO.planes.filter((x) => x.recarga).map((x) => x.recarga.code);
  if (delCatalogo.length === 0) throw new Error("el catálogo no declara ninguna recarga: revisá seeds/creditos-catalogo.json");
  const packs = await prisma.messagePackage.updateMany({
    where: { brand: "conversia", type: "credit", code: { in: delCatalogo } },
    data: { active: ON },
  });
  // Y los sobres de PLANTILLAS (`message`) también: el catálogo v3 está cerrado, y el «Sobre
  // 500 créditos» de $21.900 sobrevivía a cada go-live porque acá solo se miraba `credit`
  // (6-dic-2026). Los de conversaciones tienen su propio interruptor, más abajo.
  const fuera = await prisma.messagePackage.updateMany({
    where: { brand: "conversia", type: { in: ["credit", "message"] }, code: { notIn: delCatalogo } },
    data: { active: false },
  });
  console.log(`✔ packs de Créditos IA del catálogo active = ${ON} (${packs.count} fila(s): ${delCatalogo.join(", ")})`);
  if (fuera.count > 0) console.log(`✔ ${fuera.count} pack(s) que YA NO están en el catálogo quedaron apagados`);

  // El modelo por conversación deja de venderse (o vuelve, en rollback). No se borra nada.
  // El rollback tiene que dejarlo EXACTAMENTE como estaba: el plan base vuelve a aparecer
  // en los precios públicos (isPublic) y la prueba sigue siendo interna. Si el rollback
  // dejara el base activo pero oculto, nadie podría contratar nada hasta correr otro script.
  const convBase = await prisma.plan.updateMany({ where: { code: "conversia_v2_base" }, data: { active: !ON, isPublic: !ON } });
  const convTrial = await prisma.plan.updateMany({ where: { code: "conversia_v2_trial" }, data: { active: !ON, isPublic: false } });
  const convPacks = await prisma.messagePackage.updateMany({ where: { brand: "conversia", type: "conversation" }, data: { active: !ON } });
  console.log(`✔ modelo por conversación active = ${!ON} (planes: ${convBase.count + convTrial.count} · packs: ${convPacks.count})`);

  console.log(
    ON
      ? "\n🟢 CRÉDITOS IA ENCENDIDO. Las cuentas nuevas entran con 200 créditos de prueba y el cobro es por respuesta del bot."
      : "\n⚪ CRÉDITOS IA APAGADO (rollback). Vuelve el cobro por conversación; el catálogo de créditos queda oculto.",
  );
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
