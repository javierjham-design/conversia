#!/usr/bin/env node
/**
 * Seed ACOTADO del catálogo Conversia (F2/F5): planes conversia_*, sobre de créditos,
 * pesos de bolsa por marca y plantillas verticales. SEGURO para producción: solo hace
 * upsert de catálogo GLOBAL — NO toca tenants (a diferencia de `db:seed`, que
 * re-sembraría digital-dent/demo-clinic). Idempotente.
 *
 *   railway run --service Postgres -- bash -c 'cd packages/database && \
 *     DATABASE_URL="$DATABASE_PUBLIC_URL" node scripts/seed-conversia-catalog.mjs'
 */
import { PrismaClient } from "@prisma/client";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const prisma = new PrismaClient();
const here = dirname(fileURLToPath(import.meta.url));

// RETIRADOS el 11-nov-2026 por decisión del dueño: la oferta de Conversia queda en
// **Prueba + Base** (los planes de créditos) más Custom para lo que se arma a mano. Estos dos
// eran los tramos de servicio administrado del modelo anterior y ya no se venden.
//
// Se dejan en el archivo, inactivos, a propósito: borrarlos del seeder haría que un entorno
// nuevo no los tuviera y que `plans` perdiera la fila a la que todavía apuntan suscripciones
// viejas (un `plan_id` colgado deja al tenant sin límites resolubles). Inactivo + no público
// es invisible en el catálogo y revivible con una línea si vuelve a hacer falta.
//
// OJO: este `active:false` rige para entornos NUEVOS. Más abajo el upsert se niega a apagar un
// plan que ya está vivo (`activeFinal = vivo ? true : active`), que es la salvaguarda correcta
// para un seeder que se corre muchas veces. Retirarlos en un entorno que ya los tiene vivos es
// una operación aparte y explícita: `scripts/retirar-planes-conversia.mjs`.
const PLANS = [
  {
    code: "conversia_funcionando",
    name: "Funcionando",
    brand: "conversia",
    priceClp: 149900,
    priceUsd: 159,
    order: 10,
    isPublic: false,
    active: false, // retirado 11-nov-2026
    limits: { users: 5, clinics: 2, channels: 2, agents: 5, workflows: 20, aiTokensDaily: 3000000 },
    features: { managed: false, whiteLabel: false, api: true, whatsappTemplates: true, serviceDebitsWallet: true, templateMessages: 1500, conversationsPerPeriod: -1, conversationOverageClp: 0, conversationHardCap: false },
  },
  {
    code: "conversia_gestionado",
    name: "Gestionado",
    brand: "conversia",
    priceClp: 299900,
    priceUsd: 319,
    order: 11,
    isPublic: false,
    active: false, // retirado 11-nov-2026
    limits: { users: 15, clinics: 5, channels: 3, agents: 15, workflows: 50, aiTokensDaily: 8000000 },
    features: { managed: true, whiteLabel: true, api: true, whatsappTemplates: true, serviceDebitsWallet: true, templateMessages: 4000, conversationsPerPeriod: -1, conversationOverageClp: 0, conversationHardCap: false },
  },
  {
    code: "conversia_custom",
    name: "Custom",
    brand: "conversia",
    priceClp: 0,
    priceUsd: 0,
    order: 12,
    isPublic: false,
    limits: { users: 0, clinics: 0, channels: 0, agents: 0, workflows: 0, aiTokensDaily: 0 },
    features: { managed: true, whiteLabel: true, api: true, sso: true, whatsappTemplates: true, serviceDebitsWallet: true, templateMessages: 1500, conversationsPerPeriod: -1, conversationOverageClp: 0, conversationHardCap: false },
  },
  // V2-0 — plan base del modelo "por conversación". Sembrado INACTIVO e invisible
  // (active:false, isPublic:false): nada visible al público hasta el go-live V2-9
  // (scripts/v2-golive.mjs lo activa y lo hace público). La CONVERSACIÓN absorbe
  // servicio+IA → conversationDebitsWallet:true / serviceDebitsWallet:false.
  // 100 conversaciones/mes incluidas. $18.900 CLP / USD 19.
  {
    code: "conversia_v2_base",
    name: "Base",
    brand: "conversia",
    priceClp: 18900,
    priceUsd: 19,
    order: 9,
    isPublic: false,
    active: false,
    limits: { users: 3, clinics: 1, channels: 1, agents: 3, workflows: 10, aiTokensDaily: 3000000 },
    features: { v2SelfServe: true, conversationDebitsWallet: true, serviceDebitsWallet: false, aiPlus: false, whatsappTemplates: true, api: true, managed: false, conversationsIncluded: 100, conversationsPerPeriod: -1, conversationHardCap: false, migrationCourtesyCredits: 100 },
  },
  // V2-9 — plan de PRUEBA del modelo por conversación (30 gratis, sin tarjeta). Debita
  // de la bolsa (conversationDebitsWallet:true) para que las 30 cuenten de verdad, pero
  // conversationsIncluded:0 → NO acredita créditos de plan (el único saldo es el lote
  // regalo de 30). Al ACTIVAR (pagar la Base) la suscripción pasa a conversia_v2_base y
  // recién ahí acredita 100/período. active:true pero isPublic:false (interno, se asigna
  // al registrarse en modo V2; jamás aparece en precios públicos). Precio 0.
  {
    code: "conversia_v2_trial",
    name: "Prueba",
    brand: "conversia",
    priceClp: 0,
    priceUsd: 0,
    order: 8,
    isPublic: false,
    active: true,
    limits: { users: 3, clinics: 1, channels: 1, agents: 3, workflows: 10, aiTokensDaily: 3000000 },
    features: { v2SelfServe: true, conversationDebitsWallet: true, serviceDebitsWallet: false, aiPlus: false, whatsappTemplates: true, api: true, managed: false, conversationsIncluded: 0, conversationsPerPeriod: -1, conversationHardCap: false, trial: true, signupGiftCredits: 30 },
  },
];

// CRE 2 — catálogo de CRÉDITOS IA. Los precios aprobados por el dueño (§5 opción B, §8.2)
// viven en `seeds/creditos-catalogo.json`, NO acá: así hay una sola fuente de verdad que el
// test `apps/api/test/creditos-catalogo.spec.ts` puede verificar contra la regla de ganancia
// mínima de 300%. Si alguien edita un precio y deja de cumplirla, ese test se cae.
//
// Meta la paga el cliente con SU tarjeta → serviceDebitsWallet:false. La unidad es el crédito
// de IA, así que conversationDebitsWallet:false (nunca las dos: sería cobrar dos veces el
// mismo trabajo, y el worker lo bloquea aparte).
//
// TODO NACE INACTIVO: se activa con scripts/creditos-golive.mjs, con el OK del dueño.
const CRED = JSON.parse(readFileSync(join(here, "..", "seeds", "creditos-catalogo.json"), "utf-8"));

const CREDIT_LIMITS = { users: 3, clinics: 1, channels: 1, agents: 3, workflows: 10, aiTokensDaily: 3000000 };
const CREDIT_PLANS = CRED.planes.map((p) => ({
  code: p.code,
  name: p.name,
  brand: "conversia",
  priceClp: p.priceClp,
  priceUsd: p.priceUsd,
  order: p.order,
  isPublic: false,
  active: false,
  // v3 — el período sale del catálogo (30/60/90). La prueba no tiene `periodoDias`: se queda
  // en el default de 30, que es lo que dura su regalo.
  periodDays: p.periodoDias ?? 30,
  // M3.2 — el PLAZO de la prueba (7 días), del catálogo y no escrito en el worker. Los planes
  // de pago llevan 0: no son una prueba y un plazo ahí les apagaría el bot al cliente que paga.
  trialDays: p.diasDePrueba ?? 0,
  highlight: p.destacado === true,
  limits: CREDIT_LIMITS,
  features: {
    v2SelfServe: true,
    aiCreditsWallet: true,
    aiCreditsIncluded: p.creditos,
    conversationDebitsWallet: false,
    serviceDebitsWallet: false,
    aiPlus: false,
    whatsappTemplates: true,
    api: true,
    managed: false,
    conversationsPerPeriod: -1,
    conversationHardCap: false,
    ...(p.trial ? { trial: true } : {}),
    ...(p.regaloBienvenida ? { signupGiftCredits: p.regaloBienvenida } : {}),
    // Cortesía del primer mes al migrar desde un plan V1: 100 conversaciones × 10 (§8.4).
    ...(p.esPlanBase ? { migrationCourtesyCredits: 1000 } : {}),
  },
}));
PLANS.push(...CREDIT_PLANS);

// v3 (30-nov-2026) — LAS RECARGAS VIVEN DENTRO DE CADA PLAN, no en una lista aparte. Cada
// plan tiene exactamente una recarga de 400 créditos a su propio precio ($34.990 el mensual y
// el bimestral, $24.990 el trimestral), así que el catálogo no puede tener una recarga sin
// plan ni un plan sin recarga. `CRED.packs` quedó vacío a propósito: los cuatro packs de
// volumen se eliminaron, y el barrido de más abajo los apaga en la base por no estar acá.
//
// El orden de presentación sigue al período del plan, no al orden del plan: así las tres
// recargas se muestran en la misma secuencia que los planes sin depender de que nadie
// renumere los `order` del JSON a mano.
const CREDIT_PACKS = CRED.planes
  .filter((p) => p.recarga)
  .sort((a, b) => (a.periodoDias ?? 0) - (b.periodoDias ?? 0))
  .map((p, i) => ({
    code: p.recarga.code,
    name: p.recarga.name,
    credits: p.recarga.creditos,
    priceClp: p.recarga.priceClp,
    priceUsd: p.recarga.priceUsd,
    order: 30 + i,
    planCode: p.code,
  }));
if (CREDIT_PACKS.length !== CRED.planes.filter((p) => p.priceClp > 0).length) {
  throw new Error(
    `El catálogo tiene ${CRED.planes.filter((p) => p.priceClp > 0).length} planes de pago y ${CREDIT_PACKS.length} recargas. ` +
      "Cada plan de pago necesita SU recarga: sin ella, su cliente no tiene nada que comprar cuando se le acaban los créditos.",
  );
}

// V2-0 — packs de CONVERSACIONES (type "conversation"), por marca conversia. Precios
// corregidos por el cálculo a máximo uso (CONVERSIA_V2.md §2.1): ≥ ~$200/conv para no
// quedar bajo el costo Meta. Sembrados INACTIVOS (active:false) hasta el go-live V2-9.
const CONV_PACKS = [
  { code: "conversia-conv-400", name: "Pack 400 conversaciones", credits: 400, priceClp: 84900, priceUsd: 89, order: 20 },
  { code: "conversia-conv-1000", name: "Pack 1.000 conversaciones", credits: 1000, priceClp: 199900, priceUsd: 209, order: 21 },
  { code: "conversia-conv-100", name: "Recarga 100 conversaciones", credits: 100, priceClp: 21900, priceUsd: 23, order: 22 },
];

async function main() {
  for (const p of PLANS) {
    const active = p.active ?? true; // V2-0: el plan base V2 nace inactivo
    // Un plan que YA está activo en producción no se apaga desde un seed. Antes, volver a
    // correr este script dejaba `conversia_v2_base` en active:false —el valor del repo— y
    // con eso los registros nuevos se quedaban sin plan que contratar. Apagar un plan es
    // una decisión comercial: la toma el dueño con el script de go-live, no una siembra.
    const existente = await prisma.plan.findUnique({ where: { code: p.code }, select: { active: true, isPublic: true } }).catch(() => null);
    const vivo = existente?.active === true;
    // Si el plan ya está VIVO, no se toca ni su `active` ni su `isPublic`: apagarlo o
    // sacarlo de los precios públicos es una decisión comercial del dueño (la toma el
    // script de go-live), no un efecto de volver a sembrar el catálogo.
    const activeFinal = vivo ? true : active;
    const isPublicFinal = vivo ? existente.isPublic : p.isPublic;
    await prisma.plan.upsert({
      where: { code: p.code },
      update: {
        name: p.name,
        priceClp: p.priceClp,
        priceUsd: p.priceUsd,
        order: p.order,
        limits: p.limits,
        features: p.features,
        isPublic: isPublicFinal,
        brand: p.brand,
        active: activeFinal,
        // Solo se escriben si ESTE plan los define. Un `?? 30` acá le borraría los 365 días a
        // un plan anual legado —los rellena la migración— y el motor recurrente le empezaría a
        // cobrar doce veces al año.
        ...(p.periodDays === undefined ? {} : { periodDays: p.periodDays }),
        ...(p.highlight === undefined ? {} : { highlight: p.highlight }),
      },
      create: { ...p, active },
    });
  }
  console.log(`✔ ${PLANS.length} planes conversia_* (los nuevos INACTIVOS; los ya activos no se apagan)`);

  // RETIRADO el 6-dic-2026 por decisión del dueño («es un valor que ya no existe»). El
  // catálogo v3 son tres planes, cada uno con SU recarga de 400 créditos; este sobre de $21.900
  // quedó fuera, pero la siembra lo volvía a ENCENDER cada vez que corría (`active: true` en el
  // `update`) y el panel se lo ofrecía a las cuentas con planes viejos justo encima de los tres
  // planes, como si fuera la recarga del Mensual. La fila se conserva (un pago en vuelo la
  // necesita para acreditar) pero nace APAGADA, y volver a sembrar no toca su `active`:
  // venderlo o no es decisión del dueño, no de una siembra. Lo vigila `auditar-creditos.mjs`.
  await prisma.messagePackage.upsert({
    where: { code: "conversia-sobre-500" },
    update: { name: "Sobre 500 créditos", credits: 500, priceClp: 21900, priceUsd: 25, order: 10, brand: "conversia" },
    create: { code: "conversia-sobre-500", name: "Sobre 500 créditos", credits: 500, priceClp: 21900, priceUsd: 25, active: false, order: 10, brand: "conversia", type: "message" },
  });
  console.log("✔ sobre de 500 créditos (RETIRADO: no se enciende)");

  // V2-0 — packs de conversaciones (type "conversation"), INACTIVOS hasta el go-live V2-9.
  for (const p of CONV_PACKS) {
    // Mismo cuidado que los planes: un pack ya activo en producción no se apaga desde acá
    // (el go-live V2 los encendió; volver a sembrar dejaba al cliente sin nada que comprar).
    const existente = await prisma.messagePackage.findUnique({ where: { code: p.code }, select: { active: true } }).catch(() => null);
    await prisma.messagePackage.upsert({
      where: { code: p.code },
      update: { name: p.name, credits: p.credits, priceClp: p.priceClp, priceUsd: p.priceUsd, order: p.order, active: existente?.active === true, brand: "conversia", type: "conversation" },
      create: { code: p.code, name: p.name, credits: p.credits, priceClp: p.priceClp, priceUsd: p.priceUsd, order: p.order, active: false, brand: "conversia", type: "conversation" },
    });
  }
  console.log(`✔ ${CONV_PACKS.length} packs de conversaciones V2 (INACTIVOS)`);

  // CRE 2 — packs de Créditos IA. Un pack ya activo no se apaga desde la siembra (misma
  // razón que los planes); activarlos o desactivarlos es decisión del dueño.
  for (const p of CREDIT_PACKS) {
    const existente = await prisma.messagePackage.findUnique({ where: { code: p.code }, select: { active: true } }).catch(() => null);
    await prisma.messagePackage.upsert({
      where: { code: p.code },
      update: { name: p.name, credits: p.credits, priceClp: p.priceClp, priceUsd: p.priceUsd, order: p.order, active: existente?.active === true, brand: "conversia", type: "credit", planCode: p.planCode },
      create: { code: p.code, name: p.name, credits: p.credits, priceClp: p.priceClp, priceUsd: p.priceUsd, order: p.order, active: false, brand: "conversia", type: "credit", planCode: p.planCode },
    });
  }
  console.log(`✔ ${CREDIT_PACKS.length} packs de Créditos IA (INACTIVOS — opción B del §5, IVA incluido)`);

  // Un pack que YA NO está en el catálogo se apaga. Es la excepción a "un seed no apaga lo
  // que está vivo": sacar un pack del catálogo es una decisión comercial explícita del
  // dueño (los de la primera calibración daban descuento por volumen, que premia justo al
  // cliente que más cuesta), y el catálogo es la única fuente de verdad de qué se vende.
  // Si no se apagara, seguiría vendiéndose a $12,5–$19 por crédito contra los $59,5
  // aprobados — hasta 79% de descuento. Lo encontró el ensayo del go-live.
  const vigentes = CREDIT_PACKS.map((p) => p.code);
  const apagados = await prisma.messagePackage.updateMany({
    where: { brand: "conversia", type: "credit", code: { notIn: vigentes }, active: true },
    data: { active: false },
  });
  if (apagados.count > 0) console.log(`✔ ${apagados.count} pack(s) de créditos fuera del catálogo: APAGADOS`);

  await prisma.platformSetting.upsert({
    where: { key: "walletWeights:conversia" },
    update: { value: JSON.stringify({ utility: 1, authentication: 1, marketing: 4, service: 1 }) },
    create: { key: "walletWeights:conversia", value: JSON.stringify({ utility: 1, authentication: 1, marketing: 4, service: 1 }) },
  });
  console.log("✔ walletWeights:conversia (1/1/1·marketing 4)");

  // V2-4 — pool de "Pruébalo en TU WhatsApp": OFF hasta que el dueño cargue número(s) reales (P1).
  // NO pisa el valor si ya existe (para no apagar un pool ya encendido por el dueño).
  const existingTrialPool = await prisma.platformSetting.findUnique({ where: { key: "trialPool" } }).catch(() => null);
  if (!existingTrialPool) {
    await prisma.platformSetting.create({ data: { key: "trialPool", value: JSON.stringify({ enabled: false, maxConvPerDay: 20 }) } });
    console.log("✔ trialPool (OFF — P1: cargar número real para encender)");
  } else console.log("• trialPool ya existe (no se toca)");

  // V2-9 — switch de autoservicio V2 por marca: OFF por defecto. Al encenderlo
  // (scripts/v2-golive.mjs → {conversia:true}), /registro y /crear de conversia
  // enrolan al flujo V2 (plan prueba + 30 conversaciones gratis sin tarjeta). NO pisa
  // el valor si ya existe (para no apagar un go-live ya hecho por el dueño).
  const existingSelfServe = await prisma.platformSetting.findUnique({ where: { key: "selfServeV2" } }).catch(() => null);
  if (!existingSelfServe) {
    await prisma.platformSetting.create({ data: { key: "selfServeV2", value: JSON.stringify({ conversia: false }) } });
    console.log("✔ selfServeV2 (OFF — V2-9: v2-golive.mjs lo enciende)");
  } else console.log("• selfServeV2 ya existe (no se toca)");

  const verticals = JSON.parse(readFileSync(join(here, "..", "seeds", "vertical-templates.json"), "utf-8"));
  for (const v of verticals) {
    const meta = { wave: v.wave ?? 1, status: v.status ?? "active", variant: v.variant ?? "citas", requiresFeature: v.requiresFeature ?? [] };
    await prisma.verticalTemplate.upsert({
      where: { key_version: { key: v.key, version: v.version } },
      update: { name: v.name, definition: v.definition, active: true, ...meta },
      create: { key: v.key, version: v.version, name: v.name, definition: v.definition, active: true, ...meta },
    });
  }
  console.log(`✔ ${verticals.length} paquetes verticales`);
  console.log("Catálogo Conversia sembrado (sin tocar tenants).");
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
