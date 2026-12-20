import { BadRequestException, ConflictException, Injectable, UnauthorizedException } from "@nestjs/common";
import { randomBytes } from "node:crypto";
import * as bcryptMod from "bcryptjs";
import { DEFAULT_LEAD_STATUSES, DEFAULT_ROLES } from "@conversia/types";
import { brandOf, accentForCountry, getEnv } from "@conversia/config";
import { TEXTO_CONSENTIMIENTO_WHATSAPP, VERSION_CONSENTIMIENTO_WHATSAPP, explicarTelefonoInvalido, telefonoDelRegistro } from "@conversia/types";
import { PrismaService } from "../prisma.service";
import { QueueService } from "../queues";
import { informarHitoCapiApi } from "../common/funnel-capi";
import { VerticalService } from "../organizations/vertical.service";
import { applyDraftToOrganization, type ApplyDraftTx } from "./apply-draft";
import { signAppToken, signMfaToken, signEmailVerifyToken, verifyEmailVerifyToken, signPasswordResetToken, verifyPasswordResetToken, passwordFingerprint } from "./jwt";
import { RefreshSessionService, vidaDelAccessToken } from "./refresh-session.service";
import { PasskeysService } from "./passkeys.service";
import { sendEmail } from "../common/email";
import { encryptSecret, decryptSecret } from "../common/crypto";
import { consumeRecoveryCode, generateRecoveryCodes, generateTotpSecret, hashRecoveryCode, otpauthUri, verifyTotp } from "./totp";
import { AUTO_RECARGA_DEFAULTS, regaloDeBienvenida } from "@conversia/agents";
import { explicarCompraInvalida, puedeReclamarse } from "../public/compra-previa";
import { finDelPeriodo } from "../billing/plan-prepago";
import { adquisicionNueva, origenDelRef, type PagoAtribuido } from "../common/atribucion-origen";

const bcrypt = (bcryptMod as any).default ?? bcryptMod;
/** Costo bcrypt (ASVS 2.4): 12 es el mínimo recomendado actual. */
export const BCRYPT_COST = 12;

/** Días de prueba de TuBot y días hasta la purga (7 + 7). No se tocan. */
export const TRIAL_DAYS = 7;
export const TRIAL_PURGE_DAYS = 14;

export interface TrialWindow {
  startedAt: string;
  endsAt: string;
  purgeAt: string;
  state: "active";
  warnedDays: number[];
}

/**
 * §6.10 — Ventana de prueba de una cuenta nueva, SEGÚN SU MARCA.
 *
 * TuBot: 7 días de prueba y purga a los 14 (el "7+7" de siempre). Conversia NO usa el
 * trial de autoservicio: la cuenta nace "pendiente de implementación", sin countdown ni
 * purga, y el ciclo de cobro arranca al ENTREGAR (B6/F5).
 *
 * Está extraída de `register` para poder fijarla con un test sin levantar la base: es una
 * de las cosas que la etapa 6 promete no haberle cambiado a TuBot.
 */
export function trialWindowFor(brand: string | null | undefined, now: Date): TrialWindow | null {
  if ((brand ?? "tubot") === "conversia") return null;
  return {
    startedAt: now.toISOString(),
    endsAt: new Date(now.getTime() + TRIAL_DAYS * 86_400_000).toISOString(),
    purgeAt: new Date(now.getTime() + TRIAL_PURGE_DAYS * 86_400_000).toISOString(),
    state: "active",
    warnedDays: [],
  };
}

/** De dónde sale la sesión: la marca de la cuenta y el modo que pidió el cliente. */
export interface SessionHint {
  brand?: string | null;
  /** Cabecera `x-session-mode` del request (`sliding` = quiero sesión deslizante). */
  sessionMode?: string | null;
  /**
   * Techo de la sesión EN CURSO (ms epoch), cuando esta emisión continúa una sesión que ya
   * existía en vez de empezar una. Hoy solo `switchOrg`: cambiar de organización emite tokens
   * nuevos, y si estrenara techo bastaría cambiarse de org cada 23 h para no caducar nunca.
   */
  techoHeredado?: number | null;
  /**
   * SESIÓN DE APARATO (passkeys P3): `credentialId` del passkey que la sostiene. Si viene (y la
   * marca usa sesión deslizante, o sea Conversia), la sesión nace SIN techo de 24 h. Lo pone el
   * login por passkey; `switchOrg` lo HEREDA. Ausente en todo login normal (contraseña/Google/MFA).
   */
  credentialId?: string | null;
}

/**
 * §10.2 — ¿esta sesión lleva refresh token?
 *
 * Lo reciben: (a) una SESIÓN DE APARATO (passkey P3) — EN CUALQUIER MARCA, TuBot incluido: la
 * sostiene la biometría y por definición es deslizante y sin techo; (b) el panel de Conversia
 * (que en un 401 refresca y reintenta); (c) cualquier cliente que lo pida con `x-session-mode:
 * sliding`. Un login NORMAL de TuBot (contraseña/Google/MFA) NO trae `credentialId` → sigue sin
 * refresh, con su access de 12 h de siempre (lo encierran los tests de regresión de §5).
 */
export function wantsSlidingSession(hint?: SessionHint): boolean {
  if (hint?.credentialId) return true; // sesión de aparato: deslizante aunque la marca sea TuBot
  if ((hint?.sessionMode ?? "").trim().toLowerCase() === "sliding") return true;
  return (hint?.brand ?? "").trim().toLowerCase() === "conversia";
}

function slugify(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

/** Códigos de los planes de prueba de Conversia, del modelo NUEVO al viejo. */
export const TRIAL_PLAN_CODES = ["conversia_creditos_trial", "conversia_v2_trial"] as const;

/**
 * CRE 2 — plan de prueba para una cuenta nueva: el de Créditos IA si el dueño ya activó
 * ese catálogo, y si no el de conversaciones (lo de hoy).
 *
 * Se decide por el plan que está ACTIVO, no por un flag aparte: "activar el catálogo
 * nuevo" y "las cuentas nuevas entran al modelo nuevo" tienen que ser la misma acción. Con
 * dos interruptores, el día que se encienda uno y no el otro quedarían clientes nuevos
 * contratando un modelo que ya no vendemos, o al revés, sin saldo con que operar.
 */
/**
 * EL REGISTRO NO SE CAE POR LENTITUD.
 *
 * Su transacción es corta (organización, suscripción, roles, usuario, estados), pero corre en el
 * cliente `admin`, que tiene 3 conexiones. Con la base cargada, el tope de 5 s por defecto de
 * Prisma se cumplió dos veces en la prueba funcional del 3-dic-2026 (9 y 11 s): el visitante
 * recibió «Error interno del servidor» en la puerta de entrada, justo el día que más gente
 * llega (una campaña). Todo se revierte, pero esa persona no vuelve a intentarlo.
 */
export const TX_DEL_REGISTRO = { timeout: 20_000, maxWait: 10_000 } as const;

export async function resolveTrialPlan(
  db: { plan: { findUnique: (args: { where: { code: string } }) => Promise<{ id: string; active: boolean; features: unknown } | null> } },
): Promise<{ id: string; active: boolean; features: unknown } | null> {
  let fallback: { id: string; active: boolean; features: unknown } | null = null;
  for (const code of TRIAL_PLAN_CODES) {
    const plan = await db.plan.findUnique({ where: { code } }).catch(() => null);
    if (plan?.active) return plan;
    if (plan && !fallback) fallback = plan;
  }
  // Ninguno activo: se devuelve el primero que exista para no dejar el registro sin plan
  // (quedaría en el plan free y sin bolsa, que es peor que un plan inactivo asignado).
  return fallback;
}

@Injectable()
export class AuthService {
  constructor(
    private prisma: PrismaService,
    private vertical: VerticalService,
    private refreshSessions: RefreshSessionService,
    // COP 4 — cola para la señal "cuenta creada" hacia Meta Ads (apagada por bandera).
    private queues: QueueService,
    // P3 — el portón del refresh de una sesión de aparato exige una aserción de passkey.
    private passkeys: PasskeysService,
  ) {}

  /**
   * V2-9 — ¿está encendido el autoservicio V2 para la marca? Lee el platformSetting
   * `selfServeV2` (lo enciende scripts/v2-golive.mjs con OK del dueño). OFF por defecto:
   * ante cualquier duda (setting ausente/ilegible) devuelve false → comportamiento previo.
   */
  async selfServeV2Enabled(brand: string): Promise<boolean> {
    try {
      const row = await this.prisma.admin.platformSetting.findUnique({ where: { key: "selfServeV2" } });
      if (!row) return false;
      const val = JSON.parse(row.value) as Record<string, boolean>;
      return val[brand.toLowerCase()] === true;
    } catch {
      return false;
    }
  }

  /**
   * CRE 2 — regalo de bienvenida de la cuenta nueva, leído del PLAN
   * (`features.signupGiftCredits`), no de una constante: el plan por conversación trae 30
   * y el de Créditos IA, 200. Así el regalo cambia al activar el catálogo nuevo, sin
   * desplegar y sin que queden dos números peleando en el código.
   *
   * M3.1 — la regla vive en `@conversia/agents` (`regaloDeBienvenida`) y la comparten las dos
   * puntas: acá, que ACREDITA el lote, y la pantalla de créditos, que muestra el total. Con una
   * copia en cada lado, el día que falte el dato una acredita 30 y la otra dibuja 200.
   *
   * Acá SÍ hay respaldo —30— porque una cuenta sin ningún crédito no puede ni probar el bot, y
   * el plan por conversación (que es el que podría venir sin el campo) regala justamente 30.
   */
  private signupGift(plan: { features: unknown } | null): number {
    return regaloDeBienvenida(plan?.features) ?? 30;
  }

  /**
   * Registro self-service: crea usuario + organización + roles del sistema +
   * estados de lead por defecto. Corre con la conexión admin (crear una
   * organización es una operación de plataforma, fuera del RLS del tenant).
   */
  async register(input: {
    email: string;
    password: string;
    name: string;
    organizationName: string;
    brand?: string;
    country?: string;
    vertical?: string;
    draftToken?: string;
    sessionMode?: string;
    purchaseToken?: string;
    /** M3.3 — celular con WhatsApp. OBLIGATORIO en Conversia; TuBot no lo pide. */
    phone?: string;
    /** M3.3 — marcó la casilla de contacto por WhatsApp. */
    whatsappConsent?: boolean;
    /** M1 — `event_id` del `CompleteRegistration` que disparó el navegador. */
    eventId?: string;
    /** M1 — atribución juntada por la cookie `cv_attr`. */
    attribution?: { firstTouch?: Record<string, unknown>; lastTouch?: Record<string, unknown>; fbc?: string; fbp?: string; ref?: string };
    /** M1 — del REQUEST, nunca del cuerpo. */
    clientIp?: string;
    clientUserAgent?: string;
  }) {
    const db = this.prisma.admin;
    const brand = input.brand ?? "tubot";
    // V2-3 — si viene draftToken, cargamos el draft del generador /crear para materializarlo
    // (su rubro manda si no vino `vertical`; al final se acreditan 30 conversaciones + se destruye).
    const draft = input.draftToken
      ? await db.draftSession.findUnique({ where: { token: input.draftToken } }).catch(() => null)
      : null;
    const draftValid = draft && draft.status === "draft" && draft.expiresAt > new Date();
    const effectiveVertical = input.vertical ?? (draftValid ? draft!.vertical : undefined);
    /**
     * M3.3 — EL CELULAR, OBLIGATORIO EN CONVERSIA.
     *
     * Se valida ANTES de crear nada: un registro que se cae a mitad de camino deja una
     * organización a medias y el correo ocupado, así que la persona no puede reintentar con el
     * mismo correo ni entrar.
     *
     * Solo Conversia. TuBot está en producción sin este campo y no se toca.
     */
    const exigeTelefono = brand === "conversia";
    let telefonoE164: string | null = null;
    if (exigeTelefono) {
      const t = telefonoDelRegistro(input.phone, input.country ?? "CL");
      if ("error" in t) throw new BadRequestException(explicarTelefonoInvalido(t.error));
      telefonoE164 = t.e164;
      // La casilla es OBLIGATORIA: sin ella no hay base para escribirle, y el rescate por
      // WhatsApp (M4) es justamente lo que este campo viene a habilitar.
      if (input.whatsappConsent !== true) {
        throw new BadRequestException("Necesitamos tu permiso para escribirte por WhatsApp y ayudarte a activar tu asistente.");
      }
    }

    // Cuentas POR MARCA (D8): el mismo correo puede existir en otra marca; se valida la
    // unicidad SOLO dentro de esta marca.
    const existing = await db.user.findUnique({ where: { email_brand: { email: input.email, brand } } });
    // Anti-enumeración (ASVS 2.2 / OWASP): mensaje genérico + rate limit en el
    // controlador. No confirmamos si el correo ya existe.
    if (existing) throw new ConflictException("No se pudo completar el registro con esos datos");

    let slug = slugify(input.organizationName) || "organizacion";
    if (await db.organization.findUnique({ where: { slug } })) {
      slug = `${slug}-${Math.random().toString(36).slice(2, 6)}`;
    }

    // La PRUEBA de 7 días queda fijada DESDE el registro (no espera el tick del
    // worker): el banner de días restantes y el corte del día 7 valen desde ya.
    // B6/F5 — Conversia NO usa el trial autoservicio: la cuenta NACE "pendiente de
    // implementación" (sin countdown ni purga) y el ciclo de cobro arranca al ENTREGAR.
    const isConversia = brand === "conversia";
    const now = new Date();
    const trial = trialWindowFor(brand, now);
    const endsAt = trial?.endsAt ?? new Date(now.getTime() + TRIAL_DAYS * 86_400_000).toISOString();

    // La cuenta nace ASIGNADA al plan Free (no "sin plan / todo en 0"): se crea una
    // suscripción TRIALING al plan gratuito para que la plataforma quede OPERATIVA
    // (los límites del plan Free aplican y el asistente de montaje puede trabajar) y
    // el plan se vea asignado en billing. `validUntil` = fin de la prueba: la
    // "Vigencia del servicio" queda visible y el corte del día 7 se hace cumplir por
    // vigencia además del ciclo de prueba (ambos apuntan al mismo día → sin conflicto).
    const freePlan = await db.plan.findUnique({ where: { code: "free" } });

    // V2-9 — switch de autoservicio por conversación (OFF por defecto; lo enciende
    // scripts/v2-golive.mjs con OK del dueño). Con el switch ON (o si el registro viene
    // del generador /crear, que ya es flujo V2) la cuenta conversia NACE en modo V2:
    // plan de PRUEBA (debita de la bolsa, incluye 0) + 30 conversaciones gratis sin
    // tarjeta. TuBot y los planes conversia V1 (grandfathered) no se tocan.
    const selfServeV2On = isConversia && (await this.selfServeV2Enabled("conversia"));
    const v2Mode = isConversia && (selfServeV2On || !!draftValid);
    // CRE 2 — qué plan de prueba recibe la cuenta nueva. Mientras el catálogo de Créditos
    // IA esté inactivo, el de siempre (`conversia_v2_trial`, por conversación). Cuando el
    // dueño active el catálogo nuevo, el de créditos. Se elige por el plan que está ACTIVO
    // en el catálogo, no por un flag aparte: así "activar el catálogo" y "los clientes
    // nuevos entran al modelo nuevo" son la misma acción y no pueden quedar desfasados.
    const v2TrialPlan = v2Mode ? await resolveTrialPlan(db) : null;

    // v3 (§6.1) — ¿VIENE DE UNA COMPRA YA PAGADA?
    //
    // El visitante pagó en `/precios` sin tener cuenta y vuelve con un token. Si es válido, la
    // cuenta NO nace en prueba: nace con el plan que pagó, su período completo contado desde el
    // REGISTRO (no desde el pago: el tiempo que tardó en crear la cuenta no se le descuenta de
    // lo que compró) y su consentimiento de recarga automática tal como lo aceptó.
    //
    // Se valida acá, antes de crear nada, para poder decirle el motivo exacto. Y se CONSUME
    // dentro de la transacción, con un `updateMany` condicional, porque leer-y-después-escribir
    // deja una ventana en la que dos registros simultáneos reclaman el mismo plan pagado.
    const compra = input.purchaseToken
      ? await db.pendingPurchase.findUnique({ where: { token: input.purchaseToken.trim() } }).catch(() => null)
      : null;
    if (input.purchaseToken) {
      const v = puedeReclamarse(compra, now);
      if (!v.ok) throw new BadRequestException(explicarCompraInvalida(v.motivo));
    }
    const planComprado = compra
      ? await db.plan.findUnique({ where: { code: compra.planCode } }).catch(() => null)
      : null;
    if (compra && (!planComprado || !planComprado.active)) {
      // Pagó un plan que ya no existe o se retiró entre el pago y el registro. No se le puede
      // activar algo que no está, y tampoco se le puede dejar la plata: lo resuelve una persona.
      throw new BadRequestException(
        "El plan que pagaste ya no está disponible. Escríbenos: tenemos tu pago registrado y lo resolvemos contigo hoy.",
      );
    }
    const finDelPeriodoComprado = planComprado ? finDelPeriodo(now, planComprado as never, "monthly") : null;

    const result = await db.$transaction(async (tx) => {
      // Marca derivada server-side (nunca del body); país del registro → moneda (CL=CLP,
      // resto=USD, misma estrategia que facturación). Default: tubot/CL/CLP = como hoy.
      const country = (input.country ?? "CL").toUpperCase();
      const currency = country === "CL" ? "CLP" : "USD";
      const org = await tx.organization.create({
        data: {
          name: input.organizationName,
          slug,
          brand: input.brand ?? "tubot",
          country,
          currency,
          // v3 — si viene de una compra pagada, el plan es ESE. V2: plan de prueba por
          // conversación. V1 conversia: Free (pendiente). TuBot: Free.
          planId: planComprado?.id ?? (v2Mode ? v2TrialPlan?.id : freePlan?.id) ?? freePlan?.id ?? null,
          // V2: lifecycle "v2_trial" (30 gratis, el ciclo arranca al activar/pagar).
          // V1 conversia: pendiente de implementación. TuBot: prueba 7 días + vigencia.
          settings: (planComprado && finDelPeriodoComprado
            ? {
                // SIN `trial`: ya pagó. Dejarle el ciclo de prueba encima significaría que a
                // los 7 días se le avisa que «se termina su prueba» con el período pagado
                // corriendo, y que el tick de prueba podría pausarle el bot.
                conversia: { lifecycle: "v2", accent: accentForCountry(country) },
                validUntil: finDelPeriodoComprado.toISOString(),
                ...(compra?.autoRecharge
                  ? {
                      autoRecharge: {
                        enabled: true,
                        thresholdRemaining: AUTO_RECARGA_DEFAULTS.umbralCreditos,
                        monthlyCapClp: null as number | null,
                        consentAt: (compra.paidAt ?? now).toISOString(),
                        consentBy: "checkout-publico",
                        consentText: compra.consentText ?? null,
                      },
                    }
                  : {}),
                // Atribución (M1): de qué anuncio o conversación vino la venta. Se copia acá
                // para que la org la lleve consigo y el origen no se pierda con la compra.
                ...(compra?.ref || compra?.fbclid || compra?.ctwaClid || compra?.utm
                  ? { atribucion: { ref: compra.ref, fbclid: compra.fbclid, ctwaClid: compra.ctwaClid, utm: compra.utm ?? null, compra: compra.commerceOrder } }
                  : {}),
              }
            : v2Mode
              ? {
                  conversia: {
                    lifecycle: "v2_trial",
                    accent: accentForCountry(country),
                    // M3.2 — el reloj de la prueba arranca ACÁ. El tick del worker también lo
                    // estampa si falta (para las cuentas que ya estaban en prueba), pero
                    // dejarlo desde el registro significa que el panel puede decir "te quedan
                    // 7 días" desde el primer segundo, sin esperar a que pase el tick.
                    trialStartedAt: now.toISOString(),
                  },
                }
              : isConversia
                ? { conversia: { lifecycle: "pending" } }
                : { trial, validUntil: endsAt }) as object,
        },
      });
      // Habilita las políticas RLS para los inserts hijos de esta transacción.
      // (El INSERT en organizations requiere rol admin — ver docs/MULTITENANCY.md.)
      await tx.$queryRaw`SELECT set_config('app.org_id', ${org.id}, true)`;
      // TuBot nace TRIALING (prueba). Conversia V1 NO crea suscripción al registrarse: el
      // ciclo arranca al marcar ENTREGADO (markDelivered). Conversia V2 nace TRIALING al
      // plan de PRUEBA (debita de la bolsa para que las 30 gratis cuenten; incluye 0 → no
      // acredita créditos de plan). Al activar/pagar, la suscripción pasa a conversia_v2_base.
      if (planComprado && finDelPeriodoComprado) {
        // v3 — suscripción ACTIVE desde ya, con el precio SELLADO al que pagó: si el plan sube
        // después, su renovación sigue al precio que contrató.
        await tx.subscription.create({
          data: {
            organizationId: org.id,
            planId: planComprado.id,
            status: "ACTIVE",
            interval: "monthly",
            periodStart: now,
            periodEnd: finDelPeriodoComprado,
            lockedPriceClp: planComprado.priceClp,
            lockedPriceUsd: planComprado.priceUsd,
          },
        });
        // CONSUMO ATÓMICO DEL TOKEN. El `where` exige que siga PAID y sin organización: si dos
        // registros entran a la vez, solo uno actualiza una fila y el otro ve `count === 0` y se
        // cae antes de crear nada más. Un read-then-write dejaría a los dos pasar.
        const reclamada = await tx.pendingPurchase.updateMany({
          where: { token: compra!.token, status: "PAID", registeredOrgId: null },
          data: { status: "REGISTERED", registeredOrgId: org.id },
        });
        if (reclamada.count !== 1) {
          throw new BadRequestException(explicarCompraInvalida("ya_usada"));
        }
      } else if (v2Mode && v2TrialPlan) {
        await tx.subscription.create({
          data: {
            organizationId: org.id,
            planId: v2TrialPlan.id,
            status: "TRIALING",
            interval: "monthly",
            periodStart: now,
            periodEnd: new Date(now.getTime() + 60 * 86_400_000),
          },
        });
      } else if (freePlan && !isConversia) {
        await tx.subscription.create({
          data: {
            organizationId: org.id,
            planId: freePlan.id,
            status: "TRIALING",
            interval: "monthly",
            periodStart: now,
            periodEnd: new Date(endsAt),
          },
        });
      }
      // V2-9 — evento de funnel: registro (etapa 1). Best-effort, dentro de la tx con RLS.
      if (v2Mode) {
        await tx.integrationEvent
          .create({ data: { organizationId: org.id, provider: "funnel", type: "registered", payload: { vertical: effectiveVertical ?? null, fromDraft: !!draftValid } as object } })
          .catch(() => undefined);
      }
      const roles = await Promise.all(
        DEFAULT_ROLES.map((r) =>
          tx.role.create({
            data: {
              organizationId: org.id,
              code: r.code,
              name: r.name,
              permissions: [...r.permissions],
              system: true,
            },
          }),
        ),
      );
      const ownerRole = roles.find((r) => r.code === "owner")!;
      const user = await tx.user.create({
        data: {
          email: input.email,
          brand, // cuenta de ESTA marca (D8)
          passwordHash: bcrypt.hashSync(input.password, BCRYPT_COST),
          name: input.name,
          // F3/A13 — acento de UI por defecto según el país (solo Conversia; el usuario
          // puede cambiarlo luego vía PATCH /me/preferences). TuBot no usa acento.
          //
          // M3.3 — el celular va en `User.phone`, en E.164, y el consentimiento de WhatsApp en
          // sus ajustes CON el texto que leyó y su versión: ante un reclamo lo que vale es qué
          // decía la casilla, no un `true`.
          ...(telefonoE164 ? { phone: telefonoE164 } : {}),
          ...(brand === "conversia"
            ? {
                settings: {
                  accent: accentForCountry(country),
                  ...(telefonoE164
                    ? {
                        whatsappConsent: {
                          at: now.toISOString(),
                          text: TEXTO_CONSENTIMIENTO_WHATSAPP,
                          version: VERSION_CONSENTIMIENTO_WHATSAPP,
                        },
                      }
                    : {}),
                } as object,
              }
            : {}),
        },
      });
      await tx.organizationUser.create({
        data: { organizationId: org.id, userId: user.id, roleId: ownerRole.id },
      });
      await tx.leadStatus.createMany({
        data: DEFAULT_LEAD_STATUSES.map((s) => ({
          organizationId: org.id,
          code: s.code,
          name: s.name,
          emoji: s.emoji,
          category: s.category as any,
          order: s.order,
          system: true,
        })),
      });
      await tx.auditLog.create({
        data: {
          organizationId: org.id,
          actorType: "user",
          actorId: user.id,
          action: "organization.create",
          entityType: "organization",
          entityId: org.id,
        },
      });
      return { org, user, role: ownerRole };
    }, TX_DEL_REGISTRO);

    // Paquete vertical (F2): si el registro trae rubro y hay plantilla activa, se
    // instala tras crear la org (post-commit; tiene su propia transacción con RLS).
    // Best-effort: si falla, el usuario queda creado y puede instalarlo desde onboarding.
    // SOLO marca conversia (auditoría frontera de marcas 17-oct-2026): el endpoint es
    // público y un register TuBot con `vertical` en el body inyectaba contenido de
    // plantillas Conversia (servicios/agentes/etapas) en una org TuBot.
    if (effectiveVertical && isConversia) {
      try {
        await this.vertical.install(result.org.id, effectiveVertical, { source: "registration" });
      } catch (e) {
        console.error(`✖ No se pudo instalar el paquete vertical "${effectiveVertical}" en ${result.org.id}:`, (e as Error).message);
      }
    }

    // COP Etapa 0 — aplicar lo que el cliente ya cargó en `/crear` (hallazgo 5): web y
    // texto leído de su sitio quedan en la organización, y ese texto se ANEXA al prompt de
    // los agentes que acaba de instalar el paquete del rubro. Sin esto, el cliente prueba
    // un bot que habla de SU negocio y al registrarse recibe uno genérico.
    // Va DESPUÉS del vertical a propósito (anexa sobre lo que el paquete dejó) y es
    // best-effort: si falla, la cuenta queda igual de usable.
    if (draftValid && isConversia) {
      try {
        await this.prisma.withTenant(result.org.id, (tx) =>
          applyDraftToOrganization(tx as unknown as ApplyDraftTx, result.org.id, {
            businessName: draft!.businessName,
            website: draft!.website,
            config: draft!.config,
          }),
        );
      } catch (e) {
        console.error(`✖ No se pudo aplicar el borrador de /crear en ${result.org.id}:`, (e as Error).message);
      }
    }

    // V2-3/V2-9 — regalo de bienvenida (sin tarjeta) a TODA cuenta conversia en modo V2
    // (venga o no del generador /crear). El plan de prueba debita de la bolsa, así que
    // este saldo cuenta de verdad. Si vino de un draft, además se marca materializado.
    // CRE 2: el monto sale del plan (30 por conversación · 200 en Créditos IA).
    if (v2Mode) {
      const regalo = this.signupGift(v2TrialPlan);
      try {
        const expiresAt = new Date(Date.now() + 60 * 24 * 3600 * 1000); // regalo: 60 días
        const refId = draftValid ? draft!.token : `signup:${result.org.id}`;
        await this.prisma.withTenant(result.org.id, async (tx) => {
          // periodStart = época: la wallet nace "nunca acreditada" para que el PRIMER período
          // del plan acredite sus créditos (el default now() del schema marcaba el período
          // actual como ya acreditado y el primer lote del plan jamás se creaba).
          await tx.conversationWallet.upsert({ where: { organizationId: result.org.id }, create: { organizationId: result.org.id, periodStart: new Date(0) }, update: {} });
          // Idempotente por refId (no duplica el regalo si se reintenta).
          const dup = await tx.conversationCreditLedger.findFirst({ where: { organizationId: result.org.id, refType: "signup_gift", refId }, select: { id: true } });
          if (!dup) {
            await tx.conversationCreditLot.create({ data: { organizationId: result.org.id, source: "bonus", amount: regalo, remaining: regalo, expiresAt, refType: "signup_gift", refId } });
            await tx.conversationCreditLedger.create({ data: { organizationId: result.org.id, delta: regalo, reason: "admin_adjust", balanceAfter: regalo, refType: "signup_gift", refId } });
          }
        });
        if (draftValid) await db.draftSession.update({ where: { id: draft!.id }, data: { status: "materialized", materializedOrgId: result.org.id } });
      } catch (e) {
        console.error(`✖ No se pudo acreditar el regalo de bienvenida (${regalo}) en ${result.org.id}:`, (e as Error).message);
      }
    }

    // M1 — DE DÓNDE VINO ESTA CUENTA. Se guarda antes de informar el hito porque es el dato que
    // se pierde: la cookie vive en ese navegador y en esa visita, y acá es la única vez que
    // viaja al servidor. El evento de Meta se puede reintentar; esto no.
    //
    // Best-effort y aparte de la transacción del registro: una fila de marketing que no se
    // puede escribir no puede impedir que alguien cree su cuenta.
    const atribucion = await this.guardarAtribucion(result.org.id, result.user.id, input, effectiveVertical).catch((e) => {
      console.error(`✖ No se pudo guardar la atribución de ${result.org.id}:`, (e as Error).message?.slice(0, 160));
      return null;
    });
    // L2 — el `ref` del bot vendedor (el de la compra previa manda; si no, el del enlace por el que
    // llegó): la cuenta guarda en `acquisition` de qué conversación y de qué campaña vino. Si ya pagó
    // antes de registrarse, el pago va con ella (la conversación se etiquetó al pagar).
    const refDelRegistro = compra?.ref ?? input.attribution?.ref ?? null;
    if (refDelRegistro) {
      await this.registrarAdquisicion(
        result.org.id,
        refDelRegistro,
        compra ? { referencia: compra.commerceOrder, montoClp: compra.amountClp, pagadoEn: (compra.paidAt ?? new Date()).toISOString() } : undefined,
      ).catch((e) => console.error(`✖ No se pudo guardar el origen de ${result.org.id}:`, (e as Error).message?.slice(0, 160)));
    }

    // SEÑAL "cuenta creada" hacia Meta Ads. Idempotente por organización y APAGADA
    // por bandera (`FUNNEL_CAPI_ENABLED` nace en false): mandarle eventos a Meta es
    // irreversible, entrenan el modelo del conjunto de anuncios. Nunca lanza: una señal de
    // marketing no puede hacer fallar un registro.
    //
    // M1 — va con el `event_id` del navegador, para que Meta una los dos eventos y no cuente la
    // conversión dos veces, y con el `fbc`/`fbp` y la IP, que son lo que de verdad sube la
    // calidad de coincidencia.
    await informarHitoCapiApi(this.prisma, this.queues, result.org.id, "registro", {
      extras: {
        eventId: input.eventId ?? null,
        eventSourceUrl: `${brandOf(result.org).webUrl}/registro`,
        vertical: effectiveVertical ?? null,
        fbc: atribucion?.fbc ?? input.attribution?.fbc ?? null,
        fbp: atribucion?.fbp ?? input.attribution?.fbp ?? null,
        clientIp: input.clientIp ?? null,
        clientUserAgent: input.clientUserAgent ?? null,
      },
    }).catch(() => undefined);

    // Verificación de correo (D6): solo marca conversia envía el link al registrarse.
    // Best-effort: si el correo no sale, la cuenta igual queda creada (verificación blanda).
    if (brand === "conversia") {
      await this.sendVerificationEmail(result.user.id, input.email, result.org).catch(() => {});
    }

    return this.issueTokens(result.user.id, result.org.id, result.role.code, ["*"], { brand, sessionMode: input.sessionMode });
  }

  /**
   * M1 — GUARDA DE DÓNDE VINO LA CUENTA (`signup_attributions`).
   *
   * Una fila por organización, escrita una sola vez: la atribución de una venta no se edita
   * después (por eso el rol de la aplicación tiene INSERT y SELECT sobre esta tabla, y no
   * UPDATE ni DELETE). Si ya existe, se deja la que está — la primera es la buena.
   *
   * La IP y el user agent vienen del request, no del cuerpo. El `fbc` que se devuelve es el que
   * se le adjunta al evento de Meta: si no vino armado, se reconstruye del `fbclid` del primer
   * toque, porque un `fbc` mal armado Meta lo descarta en silencio.
   */
  /** L2 — guarda en `organizations.acquisition` el origen de la cuenta si su `ref` vale. */
  private async registrarAdquisicion(organizationId: string, ref: string, pago?: PagoAtribuido): Promise<void> {
    const admin = this.prisma.admin;
    const origen = await origenDelRef(admin, ref);
    if (!origen) return;
    const org = await admin.organization.findUnique({ where: { id: organizationId }, select: { acquisition: true } });
    await admin.organization.update({
      where: { id: organizationId },
      data: { acquisition: adquisicionNueva(org?.acquisition, origen, { registradoEn: new Date().toISOString(), pago }) as object },
    });
  }

  private async guardarAtribucion(
    organizationId: string,
    userId: string,
    input: { attribution?: { firstTouch?: Record<string, unknown>; lastTouch?: Record<string, unknown>; fbc?: string; fbp?: string; ref?: string }; clientIp?: string; clientUserAgent?: string },
    vertical?: string,
  ): Promise<{ fbc: string | null; fbp: string | null } | null> {
    const a = input.attribution;
    // Sin una sola señal no se escribe nada: una fila vacía en esta tabla parece que la cuenta
    // vino de una campaña, y después nadie sabe distinguirla de las que sí vinieron.
    const hayAlgo = Boolean(a && (a.fbc || a.fbp || a.ref || a.firstTouch || a.lastTouch));
    if (!hayAlgo) return null;
    const fbc = a?.fbc ?? null;
    const fbp = a?.fbp ?? null;
    await this.prisma.withTenant(organizationId, async (tx) => {
      const ya = await tx.signupAttribution.findFirst({ where: { organizationId }, select: { id: true } });
      if (ya) return;
      await tx.signupAttribution.create({
        data: {
          organizationId,
          userId,
          firstTouch: (a?.firstTouch ?? undefined) as object | undefined,
          lastTouch: (a?.lastTouch ?? undefined) as object | undefined,
          fbc,
          fbp,
          ref: a?.ref ?? null,
          clientIp: input.clientIp ?? null,
          clientUserAgent: input.clientUserAgent ?? null,
          vertical: vertical ?? null,
        },
      });
    });
    return { fbc, fbp };
  }

  /** Envía (o reenvía) el correo de verificación con un link de 2 días. Best-effort. */
  async sendVerificationEmail(userId: string, email: string, org: { brand?: string | null } | null): Promise<boolean> {
    const token = signEmailVerifyToken(userId);
    const brand = brandOf(org);
    const link = `${brand.webUrl}/verify?token=${encodeURIComponent(token)}`;
    const html = `<div style="font-family:Inter,system-ui,sans-serif;max-width:520px">
<h2 style="margin:0 0 12px">Confirma tu correo</h2>
<p>¡Bienvenido a ${brand.name}! Confirma tu correo para asegurar tu cuenta.</p>
<p style="margin:22px 0"><a href="${link}" style="background:#0f9e8e;color:#fff;padding:12px 22px;border-radius:10px;text-decoration:none;font-weight:600">Confirmar mi correo</a></p>
<p style="color:#64748b;font-size:13px">O copia este enlace: <br/>${link}</p>
<p style="color:#64748b;font-size:13px">El enlace vence en 2 días. Si no creaste esta cuenta, ignora este mensaje.</p>
</div>`;
    return sendEmail({ to: email, subject: `Confirma tu correo · ${brand.name}`, html, from: brand.mailFrom, replyTo: brand.replyTo ?? undefined, apiKey: brand.resendApiKey });
  }

  /**
   * §10.5 — Pide un enlace de recuperación. Respuesta UNIFORME siempre.
   *
   * Devuelve lo mismo exista o no la cuenta, y sin tardar distinto: si contestara
   * "ese correo no existe", cualquiera podría usar este endpoint público para averiguar
   * quién es cliente de la plataforma (enumeración de cuentas). El correo se manda
   * best-effort y en segundo plano por el mismo motivo.
   */
  async requestPasswordReset(email: string, brand: string): Promise<{ ok: true }> {
    const normalizado = (email ?? "").trim().toLowerCase();
    try {
      const user = await this.prisma.admin.user.findUnique({
        where: { email_brand: { email: normalizado, brand } },
        select: { id: true, email: true, passwordHash: true, memberships: { where: { active: true }, select: { organizationId: true } } },
      });
      // Sin cuenta, o sin contraseña (invitado que nunca la fijó): no se manda nada, pero
      // la respuesta es idéntica.
      if (user?.passwordHash && user.memberships.length) {
        const org = await this.prisma.admin.organization.findUnique({
          where: { id: user.memberships[0].organizationId },
          select: { brand: true },
        });
        const token = signPasswordResetToken(user.id, passwordFingerprint(user.passwordHash));
        await this.sendPasswordResetEmail(user.email, org, token).catch(() => undefined);
      }
    } catch {
      /* ni un fallo de BD cambia la respuesta: sería otra forma de filtrar */
    }
    return { ok: true as const };
  }

  private async sendPasswordResetEmail(email: string, org: { brand?: string | null } | null, token: string): Promise<boolean> {
    const brand = brandOf(org);
    const link = `${brand.webUrl}/recuperar?token=${encodeURIComponent(token)}`;
    const html = `<div style="font-family:Inter,system-ui,sans-serif;max-width:520px">
<h2 style="margin:0 0 12px">Recupera tu acceso</h2>
<p>Pediste cambiar la contraseña de tu cuenta de ${brand.name}. El enlace sirve <b>una sola vez</b> y vence en 1 hora.</p>
<p style="margin:22px 0"><a href="${link}" style="background:#0f9e8e;color:#fff;padding:12px 22px;border-radius:10px;text-decoration:none;font-weight:600">Crear una contraseña nueva</a></p>
<p style="color:#64748b;font-size:13px">O copia este enlace: <br/>${link}</p>
<p style="color:#64748b;font-size:13px"><b>Si no fuiste tú</b>, puedes ignorar este mensaje: tu contraseña no cambia hasta que uses el enlace, y nadie más recibió este correo.</p>
</div>`;
    return sendEmail({
      to: email,
      subject: `Recupera tu acceso · ${brand.name}`,
      html,
      from: brand.mailFrom,
      replyTo: brand.replyTo ?? undefined,
      apiKey: brand.resendApiKey,
    });
  }

  /**
   * §10.5 — Fija la contraseña nueva con el token del enlace.
   *
   * El token es de UN SOLO USO porque lleva la huella de la contraseña vigente: al
   * cambiarla, el enlace usado y cualquier otro pedido antes dejan de valer. Y se revocan
   * TODAS las sesiones deslizantes: quien haya entrado con la contraseña vieja (el motivo
   * más probable de estar recuperando el acceso) queda fuera.
   */
  async resetPassword(token: string, newPassword: string): Promise<{ ok: true }> {
    let claims: { sub: string; pwd: string };
    try {
      claims = verifyPasswordResetToken(token);
    } catch {
      throw new BadRequestException("El enlace no es válido o venció. Pide uno nuevo.");
    }
    const user = await this.prisma.admin.user.findUnique({ where: { id: claims.sub }, select: { id: true, passwordHash: true } });
    if (!user?.passwordHash || passwordFingerprint(user.passwordHash) !== claims.pwd) {
      // La huella no calza: el enlace ya se usó, o la contraseña cambió por otra vía.
      throw new BadRequestException("Este enlace ya se usó o la contraseña cambió. Pide uno nuevo.");
    }
    await this.prisma.admin.user.update({
      where: { id: user.id },
      data: { passwordHash: bcrypt.hashSync(newPassword, BCRYPT_COST) },
    });
    await this.revokeAllSessions(user.id).catch(() => undefined);
    return { ok: true as const };
  }

  /** Marca el correo del usuario como verificado a partir del token del link. */
  async verifyEmail(token: string): Promise<{ ok: true }> {
    let sub: string;
    try {
      ({ sub } = verifyEmailVerifyToken(token));
    } catch {
      throw new BadRequestException("El enlace no es válido o venció. Pide uno nuevo.");
    }
    await this.prisma.admin.user.update({ where: { id: sub }, data: { emailVerifiedAt: new Date() } });
    return { ok: true };
  }

  /** Reenvía el correo de verificación al usuario actual (si aún no está verificado). */
  async resendVerification(userId: string): Promise<{ sent: boolean; alreadyVerified: boolean }> {
    const user = await this.prisma.admin.user.findUnique({ where: { id: userId }, select: { email: true, emailVerifiedAt: true } });
    if (!user) throw new BadRequestException("Usuario no encontrado");
    if (user.emailVerifiedAt) return { sent: false, alreadyVerified: true };
    // La marca sale de alguna org del usuario (por el Origin ya se resolvió su cuenta).
    const membership = await this.prisma.admin.organizationUser.findFirst({ where: { userId }, select: { organizationId: true } });
    const org = membership ? await this.prisma.admin.organization.findUnique({ where: { id: membership.organizationId }, select: { brand: true } }) : null;
    const sent = await this.sendVerificationEmail(userId, user.email, org);
    return { sent, alreadyVerified: false };
  }

  /**
   * Provisiona un DEMO: organización + usuario owner con IA PAUSADA
   * (aiKillSwitch) para que NO gaste tokens hasta que el super admin la habilite,
   * con vigencia limitada. Devuelve las credenciales (contraseña temporal una vez).
   */
  async provisionDemo(input: { email: string; name: string; company: string; demoDays?: number }) {
    const db = this.prisma.admin;
    let slug = slugify(input.company) || "demo";
    if (await db.organization.findUnique({ where: { slug } })) {
      slug = `${slug}-${Math.random().toString(36).slice(2, 6)}`;
    }
    const validUntil = new Date(Date.now() + (input.demoDays ?? 14) * 24 * 3600 * 1000).toISOString();
    const tempPassword = randomBytes(6).toString("base64url");
    return db.$transaction(async (tx) => {
      const org = await tx.organization.create({
        data: {
          name: input.company,
          slug,
          // Demo: IA pausada (no gasta tokens) + tope 0 + vigencia, hasta habilitar.
          settings: { demo: true, aiKillSwitch: true, validUntil, limits: { aiTokensDaily: 0 } },
        },
      });
      await tx.$queryRaw`SELECT set_config('app.org_id', ${org.id}, true)`;
      const roles = await Promise.all(
        DEFAULT_ROLES.map((r) =>
          tx.role.create({ data: { organizationId: org.id, code: r.code, name: r.name, permissions: [...r.permissions], system: true } }),
        ),
      );
      const ownerRole = roles.find((r) => r.code === "owner")!;
      // Demo del Super Admin TuBot: la cuenta demo es de marca tubot (D8).
      let user = await tx.user.findUnique({ where: { email_brand: { email: input.email, brand: "tubot" } } });
      let revealPassword: string | null = tempPassword;
      if (!user) {
        user = await tx.user.create({
          data: { email: input.email, brand: "tubot", passwordHash: bcrypt.hashSync(tempPassword, BCRYPT_COST), name: input.name },
        });
      } else {
        revealPassword = null; // ya tenía cuenta: usa su contraseña existente
      }
      await tx.organizationUser.create({ data: { organizationId: org.id, userId: user.id, roleId: ownerRole.id } });
      await tx.leadStatus.createMany({
        data: DEFAULT_LEAD_STATUSES.map((s) => ({ organizationId: org.id, code: s.code, name: s.name, emoji: s.emoji, category: s.category as any, order: s.order, system: true })),
      });
      return { organizationId: org.id, email: input.email, tempPassword: revealPassword, validUntil };
    });
  }

  /** Usuario administrador (owner, o primer miembro activo) de una organización. */
  private async orgAdminUser(orgId: string) {
    const memberships = await this.prisma.admin.organizationUser.findMany({
      where: { organizationId: orgId, active: true },
      include: { user: true },
    });
    if (!memberships.length) return null;
    const roles = await this.prisma.admin.role.findMany({ where: { organizationId: orgId } });
    const roleById = new Map(roles.map((r) => [r.id, r]));
    const chosen = memberships.find((m) => roleById.get(m.roleId)?.code === "owner") ?? memberships[0];
    return chosen.user;
  }

  /** Restablece la contraseña del admin del tenant: genera una temporal y actualiza el hash. */
  async resetOrgAdminPassword(orgId: string): Promise<{ userId: string; email: string; tempPassword: string } | null> {
    const user = await this.orgAdminUser(orgId);
    if (!user) return null;
    const tempPassword = randomBytes(6).toString("base64url");
    await this.prisma.admin.user.update({ where: { id: user.id }, data: { passwordHash: bcrypt.hashSync(tempPassword, BCRYPT_COST) } });
    return { userId: user.id, email: user.email, tempPassword };
  }

  /** Cambia el correo del admin del tenant (valida unicidad global). */
  async setOrgAdminEmail(orgId: string, email: string): Promise<{ userId: string; email: string }> {
    const user = await this.orgAdminUser(orgId);
    if (!user) throw new BadRequestException("La organización no tiene usuarios activos");
    // Unicidad DENTRO de la marca del usuario (D8): el mismo correo puede existir en otra marca.
    const existing = await this.prisma.admin.user.findFirst({ where: { email, brand: user.brand } });
    if (existing && existing.id !== user.id) throw new ConflictException("Ese correo ya está en uso");
    await this.prisma.admin.user.update({ where: { id: user.id }, data: { email } });
    return { userId: user.id, email };
  }

  async login(input: { email: string; password: string; brand?: string; sessionMode?: string }) {
    // Cuentas POR MARCA (D8): el correo se resuelve dentro de su marca (la del dominio
    // de origen). El mismo email en TuBot y Conversia son cuentas distintas.
    const brand = input.brand ?? "tubot";
    const user = await this.prisma.admin.user.findUnique({
      where: { email_brand: { email: input.email, brand } },
      include: { memberships: { where: { active: true } } },
    });
    if (!user || !bcrypt.compareSync(input.password, user.passwordHash)) {
      throw new UnauthorizedException("Credenciales inválidas");
    }
    const membership = user.memberships[0];
    if (!membership) throw new UnauthorizedException("El usuario no pertenece a ninguna organización");

    // §3.9 — la organización puede haber sido dada de baja DESPUÉS del último login. Se
    // revisa antes de cualquier cosa (incluso antes del desafío MFA): no tiene sentido pedir
    // el 2.º factor para entrar a una cuenta que ya no existe.
    const org = await this.prisma.admin.organization.findUnique({
      where: { id: membership.organizationId },
      select: { settings: true, deletedAt: true },
    });
    if (!org || org.deletedAt) throw new UnauthorizedException("Esta cuenta ya no está disponible");

    // 2.º factor activo → desafío (no se emite sesión hasta verificar el código).
    if (user.mfaEnabled) {
      return { mfaRequired: true as const, mfaToken: signMfaToken(user.id, "verify") };
    }
    // La organización exige MFA a owner/admin y este no está enrolado → forzar enrolamiento.
    const role = await this.prisma.admin.role.findUnique({ where: { id: membership.roleId } });
    const roleCode = role?.code ?? "viewer";
    if ((org.settings as any)?.security?.requireMfaForAdmins === true && (roleCode === "owner" || roleCode === "admin")) {
      return { mfaSetupRequired: true as const, mfaToken: signMfaToken(user.id, "setup") };
    }
    const perms = Array.isArray(role?.permissions) ? (role.permissions as string[]) : [];
    await this.touchLastLogin(user.id);
    return this.issueTokens(user.id, membership.organizationId, roleCode, perms, { brand, sessionMode: input.sessionMode });
  }

  /**
   * Emite la sesión completa de un usuario ya validado (2.º factor o Google o passkey).
   * `credentialId` → SESIÓN DE APARATO (passkey P3): solo lo pasa `emitirSesionDePasskey`; MFA y
   * Google lo dejan `undefined` (sesión normal con techo). Solo surte efecto en una marca con
   * sesión deslizante (Conversia); en TuBot `issueTokens` corta antes (no hay refresh).
   */
  private async issueForUser(userId: string, sessionMode?: string | null, credentialId?: string | null) {
    const user = await this.prisma.admin.user.findUnique({ where: { id: userId }, include: { memberships: { where: { active: true } } } });
    const membership = user?.memberships[0];
    if (!user || !membership) throw new UnauthorizedException("Sesión inválida");
    const role = await this.prisma.admin.role.findUnique({ where: { id: membership.roleId } });
    const perms = Array.isArray(role?.permissions) ? (role.permissions as string[]) : [];
    await this.touchLastLogin(user.id);
    return this.issueTokens(user.id, membership.organizationId, role?.code ?? "viewer", perms, { brand: user.brand, sessionMode, credentialId });
  }

  /**
   * P2 — emite la sesión de un usuario YA autenticado por un passkey. El caller
   * (`AuthController.passkeyLogin`) DEBE haber verificado la firma del aparato con
   * `PasskeysService.verificarLogin` ANTES de llamar acá: este método NO valida identidad, solo
   * emite. Reusa el MISMO `issueForUser` que el 2.º factor y Google, así que hereda la sesión por
   * marca (TuBot sin refresh / Conversia deslizante) sin ningún camino de emisión paralelo. Un
   * passkey con `userVerification: required` ya es 2FA, por eso este login no pide además TOTP.
   *
   * P3 — `credentialId` hace que, en Conversia, la sesión nazca SIN techo de 24 h (sesión de
   * aparato): se renueva con una aserción fresca del passkey en cada refresh, no con la contraseña.
   */
  async emitirSesionDePasskey(userId: string, sessionMode?: string | null, credentialId?: string | null) {
    return this.issueForUser(userId, sessionMode, credentialId);
  }

  /** Verifica el 2.º factor (TOTP o código de recuperación) y emite la sesión. */
  async verifyMfaLogin(userId: string, code: string, sessionMode?: string | null) {
    const user = await this.prisma.admin.user.findUnique({ where: { id: userId } });
    if (!user?.mfaEnabled || !user.mfaSecret) throw new UnauthorizedException("MFA no está activo");
    if (verifyTotp(decryptSecret(user.mfaSecret), code)) return this.issueForUser(userId, sessionMode);
    const remaining = consumeRecoveryCode(code, Array.isArray(user.mfaRecoveryCodes) ? (user.mfaRecoveryCodes as string[]) : []);
    if (remaining) {
      await this.prisma.admin.user.update({ where: { id: userId }, data: { mfaRecoveryCodes: remaining } });
      return this.issueForUser(userId, sessionMode);
    }
    throw new UnauthorizedException("Código de verificación inválido");
  }

  /**
   * Genera un secreto TOTP (aún NO activo) y devuelve el URI para el QR.
   *
   * §3.3 — Si el usuario YA tiene MFA activo, esto es un RE-enrolamiento: cambiar de
   * teléfono. Antes bastaba una sesión robada para pedir un QR nuevo y, con
   * `mfa/enable`, dejar el 2.º factor en manos del atacante sin saber nunca el código
   * actual ni la contraseña. Ahora el re-enrolamiento exige las dos cosas: la
   * contraseña (algo que sabe) y el 2.º factor vigente —TOTP o código de
   * recuperación— (algo que tiene). El primer enrolamiento no pide nada extra: no hay
   * nada que proteger todavía.
   */
  async beginMfaSetup(userId: string, confirm?: { password?: string; code?: string }) {
    const user = await this.prisma.admin.user.findUnique({ where: { id: userId } });
    if (!user) throw new UnauthorizedException("Usuario inválido");
    if (user.mfaEnabled) {
      const password = (confirm?.password ?? "").trim();
      const code = (confirm?.code ?? "").trim();
      if (!password || !code) {
        throw new BadRequestException(
          "Para cambiar tu autenticación en dos pasos necesitamos tu contraseña y un código vigente (del teléfono actual o uno de recuperación).",
        );
      }
      if (!bcrypt.compareSync(password, user.passwordHash)) throw new UnauthorizedException("La contraseña no es correcta.");
      const totpOk = user.mfaSecret ? verifyTotp(decryptSecret(user.mfaSecret), code) : false;
      // Un código de recuperación se CONSUME aunque el resultado sea solo "autorizado":
      // es de un solo uso, igual que al iniciar sesión.
      const remaining = totpOk ? null : consumeRecoveryCode(code, Array.isArray(user.mfaRecoveryCodes) ? (user.mfaRecoveryCodes as string[]) : []);
      if (!totpOk && !remaining) throw new UnauthorizedException("El código no es correcto.");
      if (remaining) await this.prisma.admin.user.update({ where: { id: userId }, data: { mfaRecoveryCodes: remaining } });
    }
    const secret = generateTotpSecret();
    await this.prisma.admin.user.update({ where: { id: userId }, data: { mfaSecret: encryptSecret(secret) } });
    return { secret, otpauthUri: otpauthUri(secret, user.email) };
  }

  /** Confirma el código y ACTIVA MFA; devuelve los códigos de recuperación (una vez) + sesión. */
  async enableMfa(userId: string, code: string, sessionMode?: string | null) {
    const user = await this.prisma.admin.user.findUnique({ where: { id: userId } });
    if (!user?.mfaSecret) throw new BadRequestException("Primero genera el código QR de configuración.");
    if (!verifyTotp(decryptSecret(user.mfaSecret), code)) throw new BadRequestException("El código no es correcto. Revisa la hora de tu teléfono e inténtalo de nuevo.");
    const recoveryCodes = generateRecoveryCodes(8);
    await this.prisma.admin.user.update({
      where: { id: userId },
      data: { mfaEnabled: true, mfaEnrolledAt: new Date(), mfaRecoveryCodes: recoveryCodes.map(hashRecoveryCode) },
    });
    const session = await this.issueForUser(userId, sessionMode);
    return { recoveryCodes, ...session };
  }

  /** Desactiva MFA tras validar un código (TOTP o de recuperación). */
  async disableMfa(userId: string, code: string) {
    const user = await this.prisma.admin.user.findUnique({ where: { id: userId } });
    if (!user?.mfaEnabled) return { ok: true };
    const totpOk = user.mfaSecret ? verifyTotp(decryptSecret(user.mfaSecret), code) : false;
    const recoveryOk = consumeRecoveryCode(code, Array.isArray(user.mfaRecoveryCodes) ? (user.mfaRecoveryCodes as string[]) : []) !== null;
    if (!totpOk && !recoveryOk) throw new BadRequestException("Código incorrecto.");
    await this.prisma.admin.user.update({ where: { id: userId }, data: { mfaEnabled: false, mfaSecret: null, mfaRecoveryCodes: [], mfaEnrolledAt: null } });
    return { ok: true };
  }

  /**
   * Login con Google: el email ya viene verificado (ID token validado con Google
   * en el controlador). Solo permitimos cuentas que YA existen como miembros —
   * no es auto-registro. Mensaje genérico para no filtrar qué correos existen.
   */
  async loginWithGoogle(email: string, brand = "tubot", sessionMode?: string | null) {
    const user = await this.prisma.admin.user.findUnique({
      where: { email_brand: { email, brand } },
      include: { memberships: { where: { active: true } } },
    });
    const membership = user?.memberships[0];
    if (!user || !membership) {
      throw new UnauthorizedException("Tu cuenta de Google no está autorizada en la plataforma");
    }

    // §3.4 — el 2.º factor vale para TODA puerta de entrada. Google prueba el correo, no
    // el segundo factor: sin esto, quien tuviera la cuenta de Google del dueño entraba sin
    // TOTP y el MFA del panel era decorativo. Mismas dos bifurcaciones que `login()`.
    const org = await this.prisma.admin.organization.findUnique({
      where: { id: membership.organizationId },
      select: { settings: true, deletedAt: true },
    });
    if (!org || org.deletedAt) throw new UnauthorizedException("Esta cuenta ya no está disponible");

    if (user.mfaEnabled) {
      return { mfaRequired: true as const, mfaToken: signMfaToken(user.id, "verify") };
    }
    const role = await this.prisma.admin.role.findUnique({ where: { id: membership.roleId } });
    const roleCode = role?.code ?? "viewer";
    if ((org.settings as any)?.security?.requireMfaForAdmins === true && (roleCode === "owner" || roleCode === "admin")) {
      return { mfaSetupRequired: true as const, mfaToken: signMfaToken(user.id, "setup") };
    }
    const perms = Array.isArray(role?.permissions) ? (role!.permissions as string[]) : [];
    await this.touchLastLogin(user.id);
    return this.issueTokens(user.id, membership.organizationId, roleCode, perms, { brand, sessionMode });
  }

  /** Organizaciones a las que pertenece el usuario (para el selector de tenant). */
  async listOrganizations(userId: string) {
    const memberships = await this.prisma.admin.organizationUser.findMany({ where: { userId, active: true } });
    if (!memberships.length) return [];
    const [orgs, roles] = await Promise.all([
      this.prisma.admin.organization.findMany({ where: { id: { in: memberships.map((m) => m.organizationId) }, deletedAt: null }, select: { id: true, name: true, slug: true, status: true } }),
      this.prisma.admin.role.findMany({ where: { id: { in: memberships.map((m) => m.roleId) } }, select: { id: true, code: true } }),
    ]);
    const orgById = new Map(orgs.map((o) => [o.id, o]));
    const roleById = new Map(roles.map((r) => [r.id, r.code]));
    return memberships
      .map((m) => {
        const org = orgById.get(m.organizationId);
        return org ? { id: org.id, name: org.name, slug: org.slug, status: org.status, roleCode: roleById.get(m.roleId) ?? "viewer" } : null;
      })
      .filter((x): x is NonNullable<typeof x> => x !== null)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Cambia la organización activa: valida la membresía y emite un token nuevo.
   *
   * `techoHeredado` es el techo de la sesión con la que viene (el claim `sxp` de su token).
   * Se hereda a propósito: esta emisión CONTINÚA la sesión, no empieza otra.
   */
  async switchOrg(userId: string, organizationId: string, sessionMode?: string | null, techoHeredado?: number | null, credentialId?: string | null) {
    const membership = await this.prisma.admin.organizationUser.findUnique({
      where: { organizationId_userId: { organizationId, userId } },
    });
    if (!membership || !membership.active) throw new UnauthorizedException("No perteneces a esa organización");
    const org = await this.prisma.admin.organization.findUnique({ where: { id: organizationId }, select: { deletedAt: true } });
    if (!org || org.deletedAt) throw new UnauthorizedException("Organización no disponible");
    const role = await this.prisma.admin.role.findUnique({ where: { id: membership.roleId } });
    const perms = Array.isArray(role?.permissions) ? (role.permissions as string[]) : [];
    // La marca sale de la CUENTA (no del org destino): define si la sesión es deslizante (§10.2).
    const user = await this.prisma.admin.user.findUnique({ where: { id: userId }, select: { brand: true } });
    // Hereda el `credentialId` (sesión de aparato): sin esto, cambiar de org convertiría una
    // sesión sin techo en una normal de 24 h. Solo lo trae una sesión nacida de un login por passkey.
    return this.issueTokens(userId, organizationId, role?.code ?? "viewer", perms, { brand: user?.brand, sessionMode, techoHeredado, credentialId });
  }

  /** Marca la última conexión — best-effort, jamás bloquea el login. */
  private async touchLastLogin(userId: string) {
    try {
      await this.prisma.admin.user.update({ where: { id: userId }, data: { lastLoginAt: new Date() } });
    } catch {
      /* ignore */
    }
  }

  private async issueTokens(userId: string, orgId: string, roleCode: string, perms: string[], session?: SessionHint) {
    // §10.2 — el refresh token solo se EMITE a quien lo usa. Antes se creaba una sesión
    // deslizante de 30 días en Redis en cada login de cualquier marca: el panel de TuBot
    // nunca la lee, así que eran credenciales de larga vida acumulándose sin dueño.
    // Sin sesión deslizante no hay techo que recortar: el token sale como siempre (TuBot).
    if (!wantsSlidingSession(session)) {
      return { token: signAppToken({ sub: userId, orgId, role: roleCode, perms }), organizationId: orgId, role: roleCode };
    }
    // `techoHeredado` llega desde switchOrg: cambiar de organización no estrena sesión.
    // `credentialId` → SESIÓN DE APARATO (passkey P3): sin techo. `techo` queda `undefined` y
    // entonces el access sale SIN `sxp` y con sus 12 h limpias; el claim `dev` hace que switchOrg
    // conserve la vida larga, y `sessionExpiresAt` se omite (el cliente lo trata como "sin plazo").
    const refresh = await this.refreshSessions.create(userId, orgId, session?.techoHeredado ?? undefined, session?.credentialId ?? undefined);
    const techo = refresh.absoluteExpiresAt; // number | undefined (undefined = sesión de aparato)
    const token = signAppToken(
      {
        sub: userId,
        orgId,
        role: roleCode,
        perms,
        ...(techo !== undefined ? { sxp: Math.floor(techo / 1000) } : {}),
        ...(session?.credentialId ? { dev: session.credentialId } : {}),
      },
      { expiresIn: vidaDelAccessToken(getEnv().JWT_EXPIRES_IN, techo) },
    );
    // `sessionExpiresAt` va al cliente para que el panel sepa cuándo deja de servir la sesión
    // sin tener que descubrirlo con un 401 (y para no ofrecer "Ir a mi panel" en la landing a
    // quien ya no entra). Es informativo: quien manda es el servidor. Sin techo → se omite.
    return {
      token,
      refreshToken: refresh.token,
      ...(techo !== undefined ? { sessionExpiresAt: new Date(techo).toISOString() } : {}),
      organizationId: orgId,
      role: roleCode,
    };
  }

  /**
   * Bloque 3 — renueva la sesión a partir de un refresh token válido: valida que siga vivo en
   * Redis, RE-RESUELVE la membresía (si fue revocada, 401), emite un access token nuevo y ROTA el
   * refresh (revoca el usado, entrega uno nuevo). Cada uso corre la ventana deslizante, pero NO el
   * techo absoluto (`JWT_REFRESH_ABSOLUTE_MAX`): pasado el techo hay que volver a entrar con la
   * contraseña, por muy seguido que se use el panel. 401 = re-login.
   */
  async refresh(refreshToken: string, opts?: { brand?: string | null; assertion?: unknown; loginId?: string | null }) {
    const session = await this.refreshSessions.resolve(refreshToken);
    if (!session) throw new UnauthorizedException("Sesión expirada o revocada");
    const membership = await this.prisma.admin.organizationUser.findUnique({
      where: { organizationId_userId: { organizationId: session.orgId, userId: session.userId } },
    });
    if (!membership || !membership.active) {
      await this.refreshSessions.revoke(refreshToken); // la membresía ya no existe → el refresh no sirve
      throw new UnauthorizedException("La sesión ya no es válida");
    }
    // PORTÓN DE APARATO (P3): una sesión con `credentialId` SOLO se renueva con una aserción
    // FRESCA de ese passkey. Sin firma, el servidor entrega un desafío (fase 1) y NO rota todavía;
    // con la firma válida, la verifica y recién entonces rota (fase 2). Es lo que hace que un
    // refresh token robado no sirva de nada sin la cara/dedo del dueño en el aparato, y que un
    // script inyectado pueda usar el access vivo pero no RENOVARLO (no sabe firmar).
    if (session.credentialId) {
      if (!opts?.assertion || !opts?.loginId) {
        return this.passkeys.opcionesDeRefresh(opts?.brand, session.credentialId);
      }
      await this.passkeys.verificarRefreshAssertion(opts.brand, session.credentialId, opts.assertion, opts.loginId);
    }
    const role = await this.prisma.admin.role.findUnique({ where: { id: membership.roleId } });
    const perms = Array.isArray(role?.permissions) ? (role.permissions as string[]) : [];
    // Rotación: el token usado deja de valer y entregamos uno nuevo (anti-replay). `rotate`
    // conserva el TECHO ABSOLUTO y el `credentialId` de la sesión: renovar corre la ventana
    // deslizante, nunca el techo, o la sesión no caducaría jamás mientras se la siga usando.
    const nextRefresh = await this.refreshSessions.rotate(refreshToken, session);
    const techo = nextRefresh.absoluteExpiresAt; // number | undefined (undefined = sesión de aparato)
    // Y el access token se RECORTA al techo. Sin esto el techo era de mentira: un refresh pedido
    // 10 minutos antes del techo entregaba un token de 12 h, y el access no se puede revocar (es
    // stateless, sin denylist) → la sesión real llegaba a 36 h con techo de 24. Sin techo (aparato):
    // 12 h limpias, sin `sxp`, con el claim `dev` para que `switchOrg` conserve la vida larga.
    const token = signAppToken(
      {
        sub: session.userId,
        orgId: session.orgId,
        role: role?.code ?? "viewer",
        perms,
        ...(techo !== undefined ? { sxp: Math.floor(techo / 1000) } : {}),
        ...(session.credentialId ? { dev: session.credentialId } : {}),
      },
      { expiresIn: vidaDelAccessToken(getEnv().JWT_EXPIRES_IN, techo) },
    );
    return {
      token,
      refreshToken: nextRefresh.token,
      ...(techo !== undefined ? { sessionExpiresAt: new Date(techo).toISOString() } : {}),
      organizationId: session.orgId,
      role: role?.code ?? "viewer",
    };
  }

  /** Bloque 2 — cierra la sesión revocando el refresh token (best-effort; el logout del cliente igual sale). */
  async logout(refreshToken?: string) {
    if (refreshToken) await this.refreshSessions.revoke(refreshToken);
    return { ok: true as const };
  }

  /** Revoca TODAS las sesiones deslizantes del usuario (p. ej. tras cambiar la contraseña). Best-effort. */
  async revokeAllSessions(userId: string): Promise<void> {
    await this.refreshSessions.revokeAllForUser(userId);
  }
}
