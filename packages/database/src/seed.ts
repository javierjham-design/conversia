/**
 * Seed de plataforma + tenants desde archivos JSON (seeds/*.json).
 * Digital Dent es un tenant más: mismo código para cualquier cliente.
 * Ejecutar con conexión admin: pnpm db:seed
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as bcryptMod from "bcryptjs";
import { getPrisma } from "./index.js";
import { loadVerticalData } from "./vertical-loaders.js";

const bcrypt = (bcryptMod as any).default ?? bcryptMod;
const prisma = getPrisma();

const DEFAULT_ROLES = [
  { code: "owner", name: "Propietario", permissions: ["*"] },
  { code: "admin", name: "Administrador", permissions: ["*"] },
  {
    code: "supervisor",
    name: "Supervisor",
    permissions: ["inbox:*", "contacts:*", "leads:*", "reports:read", "agents:read", "workflows:read"],
  },
  {
    code: "operator",
    name: "Operador",
    permissions: ["inbox:read", "inbox:write", "contacts:read", "contacts:write", "leads:read", "leads:write"],
  },
  { code: "viewer", name: "Solo lectura", permissions: ["inbox:read", "contacts:read", "leads:read", "reports:read"] },
] as const;

type TenantSeed = any;

async function seedTenant(fileName: string, adminEmail: string) {
  const raw = readFileSync(join(__dirname, "..", "seeds", fileName), "utf-8");
  const seed: TenantSeed = JSON.parse(raw);
  const orgData = seed.organization;

  const org = await prisma.organization.upsert({
    where: { slug: orgData.slug },
    update: { name: orgData.name, settings: orgData.settings ?? {} },
    create: {
      name: orgData.name,
      slug: orgData.slug,
      status: "ACTIVE",
      country: orgData.country ?? "CL",
      timezone: orgData.timezone ?? "America/Santiago",
      locale: orgData.locale ?? "es",
      currency: orgData.currency ?? "CLP",
      settings: orgData.settings ?? {},
    },
  });
  console.log(`✔ Organización ${org.name} (${org.id})`);

  // Roles del sistema
  for (const r of DEFAULT_ROLES) {
    await prisma.role.upsert({
      where: { organizationId_code: { organizationId: org.id, code: r.code } },
      update: { permissions: r.permissions as any },
      create: {
        organizationId: org.id,
        code: r.code,
        name: r.name,
        permissions: r.permissions as any,
        system: true,
      },
    });
  }
  const ownerRole = await prisma.role.findUniqueOrThrow({
    where: { organizationId_code: { organizationId: org.id, code: "owner" } },
  });

  // Usuario administrador del tenant
  const password = seedPassword("SEED_ADMIN_PASSWORD", "conversia-dev");
  const user = await prisma.user.upsert({
    // Identidad por marca (D8): el seed base crea tenants de la marca tubot.
    where: { email_brand: { email: adminEmail, brand: "tubot" } },
    update: {},
    create: {
      email: adminEmail,
      brand: "tubot",
      passwordHash: bcrypt.hashSync(password, 10),
      name: `Admin ${org.name}`,
    },
  });
  await prisma.organizationUser.upsert({
    where: { organizationId_userId: { organizationId: org.id, userId: user.id } },
    update: { roleId: ownerRole.id },
    create: { organizationId: org.id, userId: user.id, roleId: ownerRole.id },
  });
  console.log(`✔ Usuario admin ${adminEmail} (password: SEED_ADMIN_PASSWORD${process.env.SEED_ADMIN_PASSWORD ? "" : " — sin definir, se usó el de desarrollo"})`);

  // Datos del tenant (sedes, equipos, estados, servicios, profesionales, etiquetas,
  // agentes, flujos, conocimiento, canal). Loaders compartidos con el instalador de
  // paquetes verticales (F2); en el seed se publican (publish:true).
  await loadVerticalData(
    prisma as unknown as import("./vertical-loaders.js").DbClient,
    org.id,
    { timezone: org.timezone, currency: org.currency },
    seed,
    { publish: true },
  );

  return org;
}

const PLANS = [
  {
    code: "free",
    name: "Free",
    priceClp: 0,
    priceUsd: 0,
    order: 0,
    limits: { users: 2, clinics: 1, channels: 1, agents: 2, workflows: 3, aiTokensDaily: 200_000 },
    // templateMessages = cupo de la bolsa prepagada/mes (-1 = ilimitado). El
    // excedente se compra por paquetes prepago (no hay cobro post-pago).
    // whatsappTemplates = capacidad de mensajes de plantilla: los planes básicos
    // (Free) NO la incluyen, independiente del switch por-tenant.
    // conversationsPerPeriod: cupo mensual de conversaciones (0 = solo medición, sin
    // avisos ni topes; -1 = ilimitado; N>0 = cupo). Convención PROPIA (E3), distinta
    // de templateMessages (donde 0 bloquea). Números reales los siembra el dueño con
    // la cifra del bloque 1. conversationOverageClp: CLP por conversación extra (0 =
    // no facturar overage). conversationHardCap: corta al 100% (true) vs. tope blando.
    features: { whiteLabel: false, api: false, templateMessages: 0, whatsappTemplates: false, conversationsPerPeriod: 0, conversationOverageClp: 0, conversationHardCap: true },
  },
  {
    code: "starter",
    name: "Starter",
    priceClp: 69_900,
    priceUsd: 75,
    order: 1,
    limits: { users: 5, clinics: 2, channels: 1, agents: 5, workflows: 10, aiTokensDaily: 1_000_000 },
    features: { whiteLabel: false, api: true, templateMessages: 1000, whatsappTemplates: true, conversationsPerPeriod: 0, conversationOverageClp: 0, conversationHardCap: false },
  },
  {
    code: "pro",
    name: "Pro",
    priceClp: 119_900,
    priceUsd: 129,
    order: 2,
    limits: { users: 20, clinics: 5, channels: 3, agents: 20, workflows: 50, aiTokensDaily: 5_000_000 },
    features: { whiteLabel: true, api: true, templateMessages: 1500, whatsappTemplates: true, conversationsPerPeriod: 0, conversationOverageClp: 0, conversationHardCap: false },
  },
  {
    code: "enterprise",
    name: "Enterprise",
    priceClp: 0,
    priceUsd: 0,
    order: 3,
    isPublic: false,
    limits: { users: 0, clinics: 0, channels: 0, agents: 0, workflows: 0, aiTokensDaily: 0 }, // 0 = ilimitado
    features: { whiteLabel: true, api: true, sso: true, templateMessages: 4000, whatsappTemplates: true, conversationsPerPeriod: 0, conversationOverageClp: 0, conversationHardCap: false },
  },
  // --- Planes CONVERSIA (segunda marca). isPublic:false en la web TuBot; se muestran
  // por marca (brandOf). F5-B: serviceDebitsWallet = el servicio debita CRÉDITOS.
  // templateMessages = CRÉDITOS totales/mes (H46: es la key que acredita el ciclo de
  // suscripción; para brand=conversia esa bolsa son "créditos", no solo plantillas).
  // conversationsPerPeriod:-1 = Conversia NO usa cupo de conversaciones (controla por
  // créditos, H42). trialDays 0: el ciclo arranca al ENTREGAR, no con trial. ---
  {
    code: "conversia_funcionando",
    name: "Funcionando",
    brand: "conversia",
    priceClp: 149_900,
    priceUsd: 159,
    order: 10,
    isPublic: false,
    limits: { users: 5, clinics: 2, channels: 2, agents: 5, workflows: 20, aiTokensDaily: 3_000_000 },
    features: { managed: false, whiteLabel: false, api: true, whatsappTemplates: true, serviceDebitsWallet: true, templateMessages: 1500, conversationsPerPeriod: -1, conversationOverageClp: 0, conversationHardCap: false },
  },
  {
    code: "conversia_gestionado",
    name: "Gestionado",
    brand: "conversia",
    priceClp: 299_900,
    priceUsd: 319,
    order: 11,
    isPublic: false,
    limits: { users: 15, clinics: 5, channels: 3, agents: 15, workflows: 50, aiTokensDaily: 8_000_000 },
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
    limits: { users: 0, clinics: 0, channels: 0, agents: 0, workflows: 0, aiTokensDaily: 0 }, // 0 = a medida
    features: { managed: true, whiteLabel: true, api: true, sso: true, whatsappTemplates: true, serviceDebitsWallet: true, templateMessages: 1500, conversationsPerPeriod: -1, conversationOverageClp: 0, conversationHardCap: false },
  },
  // --- Planes CONVERSIA V2 (modelo por conversación; V2-0/V2-9). INACTIVOS por
  // defecto: los enciende scripts/v2-golive.mjs con OK del dueño. Hallazgo de la
  // simulación 2026-10-16: sin estos seeds, un entorno nuevo (o un restore de DR)
  // quedaba SIN catálogo V2 y el registro autoservicio fallaba en silencio. ---
  {
    code: "conversia_v2_trial",
    name: "Prueba Conversia",
    brand: "conversia",
    priceClp: 0,
    priceUsd: 0,
    order: 20,
    isPublic: false,
    active: false,
    limits: { users: 3, clinics: 1, channels: 1, agents: 2, workflows: 5, aiTokensDaily: 500_000 },
    // M3.1/M3.2 — EL REGALO Y EL PLAZO DE LA PRUEBA, EN EL CATÁLOGO.
    //
    // `signupGiftCredits` faltaba acá, y el código lo tapaba con un `|| 30` escrito a mano. Eso
    // es lo que el encargo pide quitar: con el respaldo fuera, la pantalla se quedaba SIN barra
    // de prueba (lo cazó una prueba real contra el stack). El 30 es el número que de verdad
    // regala este plan, así que su lugar es el catálogo y no el controlador.
    //
    // `trialDays: 7` es el plazo: la prueba termina por lo que ocurra primero, los mensajes o
    // los días. Antes solo terminaba al gastarlos, así que una cuenta tranquila no vencía nunca.
    trialDays: 7,
    features: { v2SelfServe: true, conversationDebitsWallet: true, serviceDebitsWallet: false, conversationsIncluded: 0, signupGiftCredits: 30, aiPlus: false, conversationsPerPeriod: -1, conversationOverageClp: 0, conversationHardCap: false },
  },
  {
    code: "conversia_v2_base",
    name: "Conversia Base",
    brand: "conversia",
    priceClp: 18_900,
    priceUsd: 19,
    order: 21,
    isPublic: false,
    active: false,
    limits: { users: 5, clinics: 1, channels: 2, agents: 3, workflows: 10, aiTokensDaily: 1_000_000 },
    features: { v2SelfServe: true, conversationDebitsWallet: true, serviceDebitsWallet: false, conversationsIncluded: 100, aiPlus: false, conversationsPerPeriod: -1, conversationOverageClp: 0, conversationHardCap: false },
  },
];

// Packs de CONVERSACIONES V2 (type "conversation", brand conversia). Inactivos por
// defecto; los enciende v2-golive.mjs. Precios CONVERSIA_V2.md §2 (corregidos §2.1).
const V2_CONVERSATION_PACKS = [
  { code: "conv-recarga-100", name: "Recarga 100 conversaciones", credits: 100, priceClp: 21_900, priceUsd: 23, order: 20 },
  { code: "conv-pack-400", name: "Pack 400 conversaciones", credits: 400, priceClp: 84_900, priceUsd: 89, order: 21 },
  { code: "conv-pack-1000", name: "Pack 1.000 conversaciones", credits: 1000, priceClp: 199_900, priceUsd: 209, order: 22 },
];

/**
 * §1.3 — El seed NO corre en producción salvo que alguien lo pida a propósito.
 *
 * Este archivo crea un tenant de demostración, un usuario admin y un super admin de
 * plataforma, y hace `upsert` del catálogo de planes. Contra la base de producción eso
 * significa, en el mejor caso, pisar precios y planes reales; en el peor, dejar cuentas
 * con contraseña conocida. Un `pnpm db:seed` con el `DATABASE_URL` de producción en la
 * terminal equivocada alcanzaba para hacerlo, sin preguntar nada.
 *
 * Ahora aborta, y además exige contraseñas EXPLÍCITAS: sin `SEED_ADMIN_PASSWORD` /
 * `PLATFORM_ADMIN_PASSWORD` no hay default que adivinar.
 *
 * Para sembrar datos acotados en producción están los scripts dedicados (ver
 * `docs/RUNBOOK_GOLIVE_V2.md`), no este seed completo.
 */
function assertSeedPermitido(): void {
  const env = process.env.NODE_ENV ?? "development";
  if (env !== "production") return;
  if (process.env.ALLOW_PROD_SEED === "true") {
    console.warn("⚠ Sembrando con NODE_ENV=production porque ALLOW_PROD_SEED=true. Esto hace upsert del catálogo de planes y crea cuentas.");
    return;
  }
  console.error(
    "✖ `db:seed` ABORTADO: NODE_ENV=production.\n" +
      "  Este seed crea un tenant de demo + un super admin y pisa el catálogo de planes.\n" +
      "  Para producción usa los scripts acotados (docs/RUNBOOK_GOLIVE_V2.md).\n" +
      "  Si de verdad es lo que quieres: ALLOW_PROD_SEED=true (y define SEED_ADMIN_PASSWORD y PLATFORM_ADMIN_PASSWORD).",
  );
  process.exit(1);
}

/** Contraseña del seed: sin default en producción (nada de claves conocidas). */
function seedPassword(nombreVariable: string, defaultDev: string): string {
  const v = process.env[nombreVariable];
  if (v) return v;
  if ((process.env.NODE_ENV ?? "development") === "production") {
    console.error(`✖ Falta ${nombreVariable}. En producción el seed NO usa contraseñas por defecto.`);
    process.exit(1);
  }
  return defaultDev;
}

async function main() {
  assertSeedPermitido();
  // Catálogo de planes de la plataforma
  for (const p of PLANS) {
    await prisma.plan.upsert({
      where: { code: p.code },
      update: { name: p.name, priceClp: p.priceClp, priceUsd: p.priceUsd, order: p.order, limits: p.limits, features: p.features, isPublic: p.isPublic ?? true, brand: (p as any).brand ?? "tubot" },
      create: p as any,
    });
  }

  // Packs de conversaciones V2 (inactivos; v2-golive los enciende). No pisa `active`
  // en update para respetar el estado que haya fijado el go-live.
  for (const pk of V2_CONVERSATION_PACKS) {
    await prisma.messagePackage.upsert({
      where: { code: pk.code },
      update: { name: pk.name, credits: pk.credits, priceClp: pk.priceClp, priceUsd: pk.priceUsd, order: pk.order, type: "conversation", brand: "conversia" },
      create: { ...pk, type: "conversation", brand: "conversia", active: false },
    });
  }

  // Sobre de créditos Conversia (comprable por API, patrón pkg:). F5 TAREA 3.
  // brand EXPLÍCITA (auditoría sim 250): sin ella el default del schema lo dejaba
  // como pack TuBot → el catálogo por marca lo mostraba al tenant equivocado y el
  // check de marca de buy-package se lo negaba a las orgs Conversia V1.
  // RETIRADO el 6-dic-2026 por decisión del dueño («es un valor que ya no existe»). El
  // catálogo v3 son tres planes, cada uno con SU recarga de 400 créditos; este sobre de $21.900
  // quedó fuera, pero la siembra lo volvía a ENCENDER cada vez que corría (`active: true` en el
  // `update`) y el panel se lo ofrecía a las cuentas con planes viejos justo encima de los tres
  // planes, como si fuera la recarga del Mensual. La fila se conserva (un pago en vuelo la
  // necesita para acreditar) pero nace APAGADA, y volver a sembrar no toca su `active`:
  // venderlo o no es decisión del dueño, no de una siembra. Lo vigila `auditar-creditos.mjs`.
  await prisma.messagePackage.upsert({
    where: { code: "conversia-sobre-500" },
    update: { name: "Sobre 500 créditos", credits: 500, priceClp: 21_900, priceUsd: 25, order: 10, brand: "conversia" },
    create: { code: "conversia-sobre-500", name: "Sobre 500 créditos", credits: 500, priceClp: 21_900, priceUsd: 25, active: false, order: 10, brand: "conversia" },
  });

  // Pesos de bolsa POR MARCA para Conversia (H2): key SEPARADA para NO cambiar los
  // débitos de TuBot. utilidad/servicio/auth = 1, marketing = 4 (COSTOS §0). En prod,
  // el dueño la siembra con OK tras verificar el valor actual.
  await prisma.platformSetting.upsert({
    where: { key: "walletWeights:conversia" },
    update: { value: JSON.stringify({ utility: 1, authentication: 1, marketing: 4, service: 1 }) },
    create: { key: "walletWeights:conversia", value: JSON.stringify({ utility: 1, authentication: 1, marketing: 4, service: 1 }) },
  });

  // Catálogo de PAQUETES VERTICALES (globales, organizationId NULL). Idempotente por
  // (key, version). Los instala el motor de F2 en cada tenant (borrador editable).
  const verticalsRaw = readFileSync(join(__dirname, "..", "seeds", "vertical-templates.json"), "utf-8");
  const verticals = JSON.parse(verticalsRaw) as Array<{ key: string; version: number; name: string; definition: any; wave?: number; status?: string; variant?: string; requiresFeature?: string[] }>;
  for (const v of verticals) {
    const meta = { wave: v.wave ?? 1, status: v.status ?? "active", variant: v.variant ?? "citas", requiresFeature: (v.requiresFeature ?? []) as unknown as object };
    await prisma.verticalTemplate.upsert({
      where: { key_version: { key: v.key, version: v.version } },
      update: { name: v.name, definition: v.definition, active: true, ...meta },
      create: { key: v.key, version: v.version, name: v.name, definition: v.definition, active: true, ...meta },
    });
  }
  console.log(`✔ ${verticals.length} paquetes verticales del catálogo.`);

  // Administrador de PLATAFORMA (super-admin). Identidad separada de los tenants.
  const platformPassword = seedPassword("PLATFORM_ADMIN_PASSWORD", "conversia-platform-dev");
  const platformEmail = process.env.PLATFORM_ADMIN_EMAIL ?? "superadmin@conversia.local";
  await prisma.platformAdmin.upsert({
    // Super admin por marca (D8): el seed base crea el super admin de tubot.
    where: { email_brand: { email: platformEmail, brand: "tubot" } },
    update: {},
    create: { email: platformEmail, brand: "tubot", name: "Super Admin", passwordHash: bcrypt.hashSync(platformPassword, 12) },
  });
  console.log(`✔ Admin de plataforma ${platformEmail} (password: PLATFORM_ADMIN_PASSWORD${process.env.PLATFORM_ADMIN_PASSWORD ? "" : " — sin definir, se usó el de desarrollo"})`);

  await seedTenant("digital-dent.json", "admin@digital-dent.local");
  await seedTenant("demo-clinic.json", "admin@clinica-demo.local");

  console.log("✔ Seed completo (4 planes + super-admin + 2 tenants).");
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
