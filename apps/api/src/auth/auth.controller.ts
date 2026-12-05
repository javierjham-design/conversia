import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpException,
  HttpStatus,
  Param,
  Patch,
  Post,
  Req,
  UnauthorizedException,
} from "@nestjs/common";
import type { Request } from "express";
import * as bcrypt from "bcryptjs";
import { z } from "zod";
import { getEnv, brandFromOrigin, googleSignInClientId, ACCENTS } from "@conversia/config";
import { PrismaService } from "../prisma.service";
import { RateLimitService } from "../common/rate-limit";
import { assertNotImpersonating, requireContext } from "../tenancy/context";
import { verifyAppToken, verifyInviteToken, verifyMfaToken } from "./jwt";
import { resolvePersonalization } from "../common/industries";
import { AuthService } from "./auth.service";
import { PasskeysService, LARGO_MAX_ETIQUETA } from "./passkeys.service";

/**
 * El contrato del registro. Se EXPORTA para poder probarlo: la atribución (M1) tiene que
 * tolerar claves que no conoce —una `utm_` nueva en una campaña no puede tumbar un registro— y
 * a la vez NO aceptar la IP ni el user agent del cuerpo, que son los dos campos que suben la
 * calidad de coincidencia en Meta y que el servidor saca del request.
 */
export const registerSchema = z.object({
  email: z.string().email().max(200),
  // Política por longitud (ASVS 2.1): mínimo 10, sin tope agresivo (permite passphrases)
  password: z.string().min(10, "La contraseña debe tener al menos 10 caracteres").max(200),
  name: z.string().min(2).max(80),
  organizationName: z.string().min(2).max(120),
  // País ISO-3166 alpha-2 (default CL) → deriva la moneda. NO se acepta `brand` del
  // body: la marca se deriva server-side del Origin (ver register()).
  country: z.string().trim().toUpperCase().pipe(z.string().regex(/^[A-Z]{2}$/, "País inválido (ISO-3166 alpha-2)")).default("CL"),
  // Rubro opcional (F2): si viene y hay paquete vertical activo, se instala al registrar.
  vertical: z.string().trim().min(2).max(40).optional(),
  // V2-3: token del draft del generador /crear. Si viene, se MATERIALIZA (instala rubro del
  // draft + 30 conversaciones de regalo + destruye el draft).
  draftToken: z.string().trim().min(10).max(120).optional(),
  // v3 (§6.1): token de una compra YA PAGADA sin cuenta (`/precios` o el bot vendedor). Si
  // viene y es válido, la cuenta nace con el plan pagado y SIN prueba. Son 32 bytes en hexa.
  purchaseToken: z
    .string()
    .trim()
    .regex(/^[0-9a-f]{64}$/, "Enlace de compra inválido")
    .optional(),
  /**
   * M3.3 — EL CELULAR, OBLIGATORIO EN CONVERSIA.
   *
   * Acá se acepta como texto libre y la validación de verdad la hace `telefonoDelRegistro` en el
   * servicio: ahí se sabe la marca y el país, y ahí puede devolver un motivo que la pantalla
   * muestre («necesitamos un celular con WhatsApp, no un fijo») en vez de un «teléfono
   * inválido» que no le dice a nadie qué arreglar.
   *
   * Opcional en el esquema porque TuBot no lo pide: quien lo exige es el servicio, por marca.
   */
  phone: z.string().trim().max(30).optional(),
  /** M3.3 — la casilla de WhatsApp. Se guarda el TEXTO que aceptó, no solo el sí. */
  whatsappConsent: z.boolean().optional(),
  /**
   * M1 — `event_id` que generó el navegador para su `CompleteRegistration`.
   *
   * El servidor manda el MISMO id en su evento por CAPI y Meta los une: sin él, la misma
   * conversión se cuenta dos veces y el costo por adquisición que se ve en el panel es la mitad
   * del real. Es un uuid, así que basta acotar el largo.
   */
  eventId: z.string().trim().max(80).optional(),
  /**
   * M1 — ATRIBUCIÓN: de qué anuncio viene esta cuenta, tal como la juntó la cookie `cv_attr`.
   *
   * Claves conocidas y largo acotado, **sin `.strict()`**: una clave nueva en el navegador (un
   * `utm_` que alguien agregue a la campaña) no puede hacer fallar un registro. Lo que no se
   * reconoce se descarta y el registro sigue.
   *
   * `clientIp` y `clientUserAgent` NO están acá a propósito: salen del request. Aceptarlos del
   * cuerpo dejaría que cualquiera elija la IP con que se mide su propia conversión.
   */
  attribution: z
    .object({
      firstTouch: z.record(z.unknown()).optional(),
      lastTouch: z.record(z.unknown()).optional(),
      fbc: z.string().trim().max(255).optional(),
      fbp: z.string().trim().max(255).optional(),
      ref: z.string().trim().max(120).optional(),
    })
    .optional(),
});

// La derivación de marca por Origin vive en @conversia/config (compartida con el super
// admin, D8). Se re-exporta aquí por compatibilidad con los imports/tests existentes.
export { brandFromOrigin };

/** Paleta curada de acentos de UI. Incluye los genéricos (TuBot) + los 6 curados de
 *  Conversia (Nocturna): el acento del usuario se persiste por marca sin romper TuBot. */
const ACCENT_PALETTE = ["indigo", "violet", "blue", "teal", "emerald", "amber", "rose", "slate", "menta", "artico", "lima", "oro", "coral"] as const;

const loginSchema = z.object({
  email: z.string().email().max(200),
  password: z.string().min(1).max(200),
});

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success) {
    throw new BadRequestException(result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  }
  return result.data;
}

/**
 * §3.7 — IP real del cliente.
 *
 * Express ya la calcula con `trust proxy` (ver main.ts): toma el salto de
 * `X-Forwarded-For` que agregó NUESTRO proxy. Leer a mano el primer valor de la
 * cabecera —como se hacía antes— deja que el cliente escriba el que quiera: bastaba
 * mandar un `X-Forwarded-For` distinto en cada intento para saltarse cualquier límite
 * por IP. `req.ip` no se puede falsificar desde afuera.
 */
export function clientIp(req: Request): string {
  return req.ip || req.socket?.remoteAddress || "unknown";
}

/**
 * §10.2 — modo de sesión que pide el cliente. `x-session-mode: sliding` = quiero refresh
 * token (sesión deslizante). Sin la cabecera, decide la marca de la cuenta.
 */
export function sessionMode(req: Request): string | undefined {
  const v = req.headers["x-session-mode"];
  return typeof v === "string" ? v : undefined;
}

@Controller("auth")
export class AuthController {
  constructor(
    private auth: AuthService,
    private prisma: PrismaService,
    private rateLimit: RateLimitService,
    private passkeys: PasskeysService,
  ) {}

  @Post("register")
  async register(@Body() body: unknown, @Req() req: Request) {
    const input = parse(registerSchema, body);
    const rl = await this.rateLimit.register(clientIp(req));
    if (!rl.allowed) {
      throw new HttpException("Demasiados registros desde este origen. Intenta más tarde.", HttpStatus.TOO_MANY_REQUESTS);
    }
    // La marca la fija el servidor por el Origin, no el body (no se puede forzar).
    const brand = brandFromOrigin(req.headers.origin as string | undefined);
    // M1 — la IP y el user agent salen DEL REQUEST, nunca del cuerpo: son los dos datos que más
    // suben la calidad de coincidencia en Meta, y aceptarlos del cliente sería dejar que cada
    // quien elija con qué IP se mide su propia conversión.
    return this.auth.register({
      ...input,
      brand,
      sessionMode: sessionMode(req),
      clientIp: clientIp(req),
      clientUserAgent: typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"].slice(0, 400) : undefined,
    });
  }

  /** Verificación de correo (D6): confirma el correo con el token del link (público). */
  @Post("verify-email")
  async verifyEmail(@Body() body: unknown) {
    const parsed = z.object({ token: z.string().min(10) }).safeParse(body);
    if (!parsed.success) throw new BadRequestException("Token requerido");
    return this.auth.verifyEmail(parsed.data.token);
  }

  /** Reenvía el correo de verificación al usuario autenticado. */
  @Post("resend-verification")
  async resendVerification() {
    const ctx = requireContext();
    return this.auth.resendVerification(ctx.userId!);
  }

  @Post("login")
  async login(@Body() body: unknown, @Req() req: Request) {
    const input = parse(loginSchema, body);
    // Dos límites que se complementan (§3.8): por EMAIL frena el credential stuffing
    // contra una cuenta; por IP frena el password spraying (una contraseña común contra
    // miles de correos, que nunca golpea dos veces la misma llave de email).
    const [porEmail, porIp] = await Promise.all([
      this.rateLimit.login(input.email),
      this.rateLimit.loginByIp(clientIp(req)),
    ]);
    if (!porEmail.allowed || !porIp.allowed) {
      throw new HttpException(
        "Demasiados intentos de inicio de sesión. Espera unos minutos e intenta de nuevo.",
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    // La cuenta se resuelve en la marca del dominio de origen (D8): mismo correo, cuentas distintas.
    const brand = brandFromOrigin(req.headers.origin as string | undefined);
    return this.auth.login({ ...input, brand, sessionMode: sessionMode(req) });
  }

  /**
   * Bloque 3 — renueva la sesión (deslizante) con el refresh token. PÚBLICO: se autentica por el
   * refresh del body, no por el access token (que justamente puede estar vencido). Rota el refresh.
   * 401 → el frontend cae al flujo de "sesión expirada" (Bloque 1). Rate-limit por el refresh.
   */
  @Post("refresh")
  async refresh(@Req() req: Request, @Body() body: unknown) {
    // P3 — una sesión de APARATO exige una aserción fresca del passkey para renovar. `loginId` +
    // `assertion` llegan solo en la 2.ª fase (tras firmar el desafío que devolvió la 1.ª); un
    // refresh normal (sin credentialId en la sesión) los ignora y rota como siempre.
    const input = parse(
      z.object({
        refreshToken: z.string().min(10).max(400),
        loginId: z.string().min(1).max(200).optional(),
        assertion: z.object({ id: z.string().min(1).max(3000) }).passthrough().optional(),
      }),
      body,
    );
    const rl = await this.rateLimit.login(`refresh:${input.refreshToken.slice(0, 24)}`);
    if (!rl.allowed) throw new HttpException("Demasiados intentos. Espera unos segundos.", HttpStatus.TOO_MANY_REQUESTS);
    const brand = brandFromOrigin(req.headers.origin as string | undefined);
    return this.auth.refresh(input.refreshToken, { brand, assertion: input.assertion, loginId: input.loginId });
  }

  /**
   * Bloque 2 — cierra sesión: revoca el refresh token en el servidor (best-effort). PÚBLICO: debe
   * funcionar aunque el access token ya esté vencido. El cliente borra sus tokens igual.
   */
  @Post("logout")
  async logout(@Body() body: unknown) {
    const input = parse(z.object({ refreshToken: z.string().max(400).optional() }), body ?? {});
    return this.auth.logout(input.refreshToken);
  }

  // ------------------- Recuperación de contraseña (§10.5) -------------------

  /**
   * Pide el enlace de recuperación. PÚBLICO y de respuesta UNIFORME: contesta lo mismo
   * exista o no la cuenta, porque contestar distinto convertiría este endpoint en una
   * forma de averiguar quién es cliente de la plataforma.
   *
   * Doble límite: por CORREO (frena pedir mil enlaces para una cuenta, que además llena
   * de correo a esa persona) y por IP (frena el barrido de miles de correos).
   */
  @Post("forgot")
  async forgot(@Body() body: unknown, @Req() req: Request) {
    const input = parse(z.object({ email: z.string().email().max(200) }), body);
    const [porEmail, porIp] = await Promise.all([
      this.rateLimit.login(`forgot:${input.email.trim().toLowerCase()}`),
      this.rateLimit.register(`forgot-ip:${clientIp(req)}`),
    ]);
    if (!porEmail.allowed || !porIp.allowed) {
      throw new HttpException("Demasiados intentos. Espera unos minutos.", HttpStatus.TOO_MANY_REQUESTS);
    }
    const brand = brandFromOrigin(req.headers.origin as string | undefined);
    return this.auth.requestPasswordReset(input.email, brand);
  }

  /**
   * Fija la contraseña nueva con el token del enlace. PÚBLICO (quien lo usa justamente no
   * puede iniciar sesión). El token vale 1 hora y UNA sola vez; al cambiarla se revocan
   * todas las sesiones abiertas.
   */
  @Post("reset")
  async reset(@Body() body: unknown, @Req() req: Request) {
    const input = parse(
      z.object({
        token: z.string().min(10).max(2000),
        // Misma política que el registro (ASVS 2.1): largo mínimo, sin tope agresivo.
        password: z.string().min(10, "La contraseña debe tener al menos 10 caracteres").max(200),
      }),
      body,
    );
    // Límite por IP y por token: el token es secreto, así que la llave usa un prefijo.
    const [porIp, porToken] = await Promise.all([
      this.rateLimit.register(`reset-ip:${clientIp(req)}`),
      this.rateLimit.login(`reset:${input.token.slice(0, 24)}`),
    ]);
    if (!porIp.allowed || !porToken.allowed) {
      throw new HttpException("Demasiados intentos. Espera unos minutos.", HttpStatus.TOO_MANY_REQUESTS);
    }
    return this.auth.resetPassword(input.token, input.password);
  }

  // --------------------------- Invitaciones ---------------------------

  /** Datos del invitado a partir del token del link (público). */
  @Get("invite/:token")
  async inviteInfo(@Req() req: Request) {
    const token = (req.params as { token: string }).token;
    let claims: { sub: string; fresh: boolean };
    try {
      claims = verifyInviteToken(token);
    } catch {
      throw new BadRequestException("El enlace de invitación no es válido o expiró.");
    }
    const user = await this.prisma.admin.user.findUnique({
      where: { id: claims.sub },
      select: { email: true, name: true },
    });
    if (!user) throw new BadRequestException("La invitación ya no está disponible.");
    return { email: user.email, name: user.name, needsPassword: claims.fresh };
  }

  /** Acepta la invitación fijando la contraseña (público, solo para cuentas nuevas). */
  @Post("accept-invite")
  async acceptInvite(@Body() body: unknown, @Req() req: Request) {
    const input = parse(
      z.object({
        token: z.string().min(10),
        password: z.string().min(10, "La contraseña debe tener al menos 10 caracteres").max(200),
      }),
      body,
    );
    const rl = await this.rateLimit.register(clientIp(req));
    if (!rl.allowed) throw new HttpException("Demasiados intentos. Intenta más tarde.", HttpStatus.TOO_MANY_REQUESTS);
    let claims: { sub: string; fresh: boolean };
    try {
      claims = verifyInviteToken(input.token);
    } catch {
      throw new BadRequestException("El enlace de invitación no es válido o expiró.");
    }
    if (!claims.fresh) {
      throw new BadRequestException("Ya tienes una cuenta. Inicia sesión con tu contraseña.");
    }
    const user = await this.prisma.admin.user.findUnique({ where: { id: claims.sub } });
    if (!user) throw new BadRequestException("La invitación ya no está disponible.");
    // El link solo sirve para el primer ingreso: si la cuenta ya inició sesión,
    // no puede reusarse para resetear la contraseña.
    if (user.lastLoginAt) {
      throw new BadRequestException("Esta invitación ya fue usada. Inicia sesión con tu contraseña.");
    }
    await this.prisma.admin.user.update({
      where: { id: user.id },
      // B7 — un usuario INVITADO por el equipo/dueño es de confianza: su correo queda verificado
      // al aceptar (recibió el enlace en su bandeja). No se le exige el flujo de verificación.
      data: { passwordHash: bcrypt.hashSync(input.password, 12), emailVerifiedAt: user.emailVerifiedAt ?? new Date() },
    });
    return { ok: true, email: user.email };
  }

  // --------------------------- MFA (TOTP) ---------------------------
  // Rutas públicas (/auth/mfa): la identidad se resuelve por token explícito
  // (Bearer de sesión para autoservicio, o mfaToken corto para el 2.º factor /
  // enrolamiento forzado). Nunca dan acceso a la app por sí solas.

  /**
   * Resuelve el usuario actor: sesión (Bearer) o mfaToken de propósito `setup`.
   *
   * Devuelve también `impersonatedBy` (claim `imp`): estas rutas son públicas para el
   * middleware de tenancy, así que no hay contexto del request y el dato hay que sacarlo
   * del token aquí mismo.
   */
  private actor(req: Request, mfaToken?: string): { userId: string; impersonatedBy?: string } {
    const h = req.headers.authorization;
    if (h?.startsWith("Bearer ")) {
      try {
        const claims = verifyAppToken(h.slice(7));
        return { userId: claims.sub, ...(claims.imp ? { impersonatedBy: claims.imp } : {}) };
      } catch {
        /* cae al mfaToken */
      }
    }
    if (mfaToken) {
      try {
        return { userId: verifyMfaToken(mfaToken, "setup").sub };
      } catch {
        /* no válido */
      }
    }
    throw new UnauthorizedException("No autenticado");
  }

  /**
   * §3.2 — actor para una acción de CUENTA: la rechaza si la sesión es de impersonación.
   * Un super admin ayudando al cliente no puede quedarse con su 2.º factor.
   */
  private actorPropio(req: Request, mfaToken: string | undefined, accion: string): string {
    const actor = this.actor(req, mfaToken);
    assertNotImpersonating(actor, accion);
    return actor.userId;
  }

  /** 2.º factor en el login: verifica el código y emite la sesión completa. */
  @Post("mfa/verify")
  async mfaVerify(@Body() body: unknown, @Req() req: Request) {
    const input = parse(z.object({ mfaToken: z.string(), code: z.string().min(6).max(20) }), body);
    let userId: string;
    try {
      userId = verifyMfaToken(input.mfaToken, "verify").sub;
    } catch {
      throw new UnauthorizedException("La sesión de verificación expiró. Inicia sesión de nuevo.");
    }
    const rl = await this.rateLimit.login(`mfa:${userId}`);
    if (!rl.allowed) throw new HttpException("Demasiados intentos. Espera unos minutos.", HttpStatus.TOO_MANY_REQUESTS);
    return this.auth.verifyMfaLogin(userId, input.code.trim(), sessionMode(req));
  }

  /**
   * Genera el secreto TOTP y devuelve el URI para el QR (autoservicio o forzado).
   * §3.3 — si ya hay MFA activo es un RE-enrolamiento: exige contraseña + código vigente.
   */
  @Post("mfa/setup")
  async mfaSetup(@Req() req: Request, @Body() body: unknown) {
    const input = parse(
      z.object({
        mfaToken: z.string().optional(),
        password: z.string().max(200).optional(),
        code: z.string().max(20).optional(),
      }),
      body ?? {},
    );
    const userId = this.actorPropio(req, input.mfaToken, "cambiar la autenticación en dos pasos de este usuario");
    return this.auth.beginMfaSetup(userId, { password: input.password, code: input.code });
  }

  /** Confirma el código, activa MFA y devuelve los códigos de recuperación (una vez) + sesión. */
  @Post("mfa/enable")
  async mfaEnable(@Req() req: Request, @Body() body: unknown) {
    const input = parse(z.object({ code: z.string().min(6).max(10), mfaToken: z.string().optional() }), body);
    const userId = this.actorPropio(req, input.mfaToken, "activar la autenticación en dos pasos de este usuario");
    return this.auth.enableMfa(userId, input.code.trim(), sessionMode(req));
  }

  /** Desactiva MFA (requiere sesión + un código válido). */
  @Post("mfa/disable")
  async mfaDisable(@Req() req: Request, @Body() body: unknown) {
    const input = parse(z.object({ code: z.string().min(6).max(20) }), body);
    const userId = this.actorPropio(req, undefined, "desactivar la autenticación en dos pasos de este usuario");
    return this.auth.disableMfa(userId, input.code.trim());
  }

  /** Estado MFA del usuario + si la organización lo exige a admins. */
  @Get("mfa/status")
  async mfaStatus(@Req() req: Request) {
    const claims = this.claimsFromBearer(req);
    const [user, org] = await Promise.all([
      this.prisma.admin.user.findUnique({ where: { id: claims.sub }, select: { mfaEnabled: true } }),
      this.prisma.admin.organization.findUnique({ where: { id: claims.orgId }, select: { settings: true } }),
    ]);
    return {
      enabled: user?.mfaEnabled ?? false,
      role: claims.role,
      requireMfaForAdmins: (org?.settings as any)?.security?.requireMfaForAdmins === true,
    };
  }

  /** Owner: exigir MFA a owner/admin de la organización (org.settings.security). */
  @Post("mfa/org-require")
  async mfaOrgRequire(@Req() req: Request, @Body() body: unknown) {
    const claims = this.claimsFromBearer(req);
    assertNotImpersonating({ impersonatedBy: claims.imp }, "cambiar la política de MFA de esta organización");
    if (claims.role !== "owner") throw new UnauthorizedException("Solo el propietario puede cambiar esta política.");
    const input = parse(z.object({ enabled: z.boolean() }), body);
    const org = await this.prisma.admin.organization.findUnique({ where: { id: claims.orgId }, select: { settings: true } });
    const settings = { ...((org?.settings as Record<string, any>) ?? {}) };
    settings.security = { ...(settings.security ?? {}), requireMfaForAdmins: input.enabled };
    await this.prisma.admin.organization.update({ where: { id: claims.orgId }, data: { settings: settings as object } });
    return { ok: true, requireMfaForAdmins: input.enabled };
  }

  // ───────────────── Passkeys: entrar con Face ID / huella / Hello ─────────────────
  //
  // P1 — inscribir, listar, renombrar y quitar aparatos. **TODAS autenticadas**: para sumar
  // un aparato hay que estar DENTRO (contraseña + 2.º factor), y ninguna puede quedar pública.
  //
  // Entrar CON el passkey es P2 y vive bajo `/auth/passkey-login` (abajo), un prefijo distinto a
  // propósito: `PUBLIC_PREFIXES` (tenancy.middleware) compara con `startsWith`, así que un
  // prefijo público `/auth/passkey` abriría de regalo TODAS las rutas de gestión. Por eso el
  // login va con sufijo `-login`. El test `passkeys-rutas.spec.ts` se pone rojo si algún día
  // una ruta de gestión queda pública.
  //
  // La marca sale del Origin y de ahí el dominio dueño de la llave sale de NUESTRA config
  // (ver `rpDeLaMarca`): un passkey de tubot.cl no sirve en conversia.cl y al revés.

  // ── P2: ENTRAR con el passkey (PÚBLICO — el usuario todavía no tiene sesión) ──
  // La sesión la emite `this.auth.emitirSesionDePasskey` → el MISMO `issueForUser` que usan el
  // 2.º factor y Google, así que hereda TuBot (sin refresh) / Conversia (deslizante). NO pide
  // TOTP: un passkey con userVerification=required ya es dos factores (aparato + cara/dedo/PIN).
  // Rate-limit por IP, como el login por contraseña.

  /**
   * Paso 1 de ENTRAR: el desafío para `navigator.credentials.get()` (sin teclear el correo).
   *
   * Cupo PROPIO (`passkeyChallengeByIp`), no el del login: desde P4 la pantalla pide este
   * desafío SOLA al cargar, para ofrecer el passkey dentro del campo de correo. Con el cupo
   * del login compartido, una oficina detrás de un NAT recargando /login se quedaba sin poder
   * entrar por «demasiados intentos» que nunca hizo. Acuñar un desafío no comprueba ninguna
   * credencial; el freno al spraying sigue íntegro en `/auth/login` y en `/auth/passkey-login`.
   */
  @Post("passkey-login/options")
  async passkeyLoginOptions(@Req() req: Request) {
    const porIp = await this.rateLimit.passkeyChallengeByIp(clientIp(req));
    if (!porIp.allowed) {
      throw new HttpException("Demasiados intentos de inicio de sesión. Espera unos minutos.", HttpStatus.TOO_MANY_REQUESTS);
    }
    return this.passkeys.opcionesDeLogin(brandFromOrigin(req.headers.origin as string | undefined));
  }

  /** Paso 2 de ENTRAR: verifica la firma del aparato y emite la sesión. */
  @Post("passkey-login")
  async passkeyLogin(@Req() req: Request, @Body() body: unknown) {
    const porIp = await this.rateLimit.loginByIp(clientIp(req));
    if (!porIp.allowed) {
      throw new HttpException("Demasiados intentos de inicio de sesión. Espera unos minutos.", HttpStatus.TOO_MANY_REQUESTS);
    }
    const input = parse(
      z.object({
        loginId: z.string().min(1).max(200),
        // La forma profunda de `response` la valida la librería de WebAuthn; acá solo se exige su `id`.
        response: z.object({ id: z.string().min(1).max(3000) }).passthrough(),
      }),
      body,
    );
    const brand = brandFromOrigin(req.headers.origin as string | undefined);
    const { userId, credentialId } = await this.passkeys.verificarLogin(brand, input.response, input.loginId);
    // El `credentialId` ata la sesión a ESTE passkey: en Conversia nace SIN techo de 24 h (P3) y su
    // refresh exigirá la firma; en TuBot no cambia nada (no hay refresh).
    return this.auth.emitirSesionDePasskey(userId, sessionMode(req), credentialId);
  }

  /** Paso 1 de sumar este aparato: las opciones para `navigator.credentials.create()`. */
  @Post("passkeys/options")
  async passkeysOptions(@Req() req: Request) {
    const userId = this.actorPropio(req, undefined, "registrar un aparato en esta cuenta");
    return this.passkeys.opcionesDeRegistro(userId, brandFromOrigin(req.headers.origin as string | undefined));
  }

  /** Paso 2: verifica lo que firmó el aparato y guarda su llave pública. */
  @Post("passkeys")
  async passkeysRegistrar(@Req() req: Request, @Body() body: unknown) {
    // La forma profunda de `response` la valida la librería de WebAuthn (es su trabajo y lo
    // hace criptográficamente); acá solo se exige que venga un objeto con su `id`.
    const input = parse(
      z.object({
        response: z.object({ id: z.string().min(1).max(3000) }).passthrough(),
        label: z.string().max(LARGO_MAX_ETIQUETA * 4).optional(),
      }),
      body,
    );
    const userId = this.actorPropio(req, undefined, "registrar un aparato en esta cuenta");
    return this.passkeys.confirmarRegistro(
      userId,
      brandFromOrigin(req.headers.origin as string | undefined),
      input.response,
      input.label,
    );
  }

  /** «Aparatos con acceso» de la cuenta, en esta marca. */
  @Get("passkeys")
  async passkeysListar(@Req() req: Request) {
    const claims = this.claimsFromBearer(req);
    return this.passkeys.listar(claims.sub, brandFromOrigin(req.headers.origin as string | undefined));
  }

  /** Renombra un aparato ("iPhone del mostrador"). */
  @Patch("passkeys/:id")
  async passkeysRenombrar(@Req() req: Request, @Param("id") id: string, @Body() body: unknown) {
    const input = parse(z.object({ label: z.string().min(1).max(LARGO_MAX_ETIQUETA * 4) }), body);
    const userId = this.actorPropio(req, undefined, "renombrar un aparato de esta cuenta");
    return this.passkeys.renombrar(userId, id, input.label);
  }

  /**
   * Quita un aparato (teléfono perdido, aparato que ya no se usa).
   *
   * Lo bloquea `actorPropio`: un super admin impersonando NO puede sacarle a un cliente el
   * aparato con el que entra —eso sería dejarlo afuera de su propia cuenta—, igual que no
   * puede tocarle el 2.º factor.
   */
  @Delete("passkeys/:id")
  async passkeysQuitar(@Req() req: Request, @Param("id") id: string) {
    const userId = this.actorPropio(req, undefined, "quitar un aparato de esta cuenta");
    return this.passkeys.quitar(userId, id);
  }

  private claimsFromBearer(req: Request) {
    const h = req.headers.authorization;
    if (!h?.startsWith("Bearer ")) throw new UnauthorizedException("No autenticado");
    try {
      return verifyAppToken(h.slice(7));
    } catch {
      throw new UnauthorizedException("Token inválido o expirado");
    }
  }

  /**
   * Config pública para el botón de Google en el login (client id no es secreto). La app
   * depende de la marca del Origin: el panel de Conversia usa la suya si existe y si no la de
   * siempre (ver google-signin.ts). `?para=consola` es el login del super admin: la de siempre.
   */
  @Get("google-config")
  googleConfig(@Req() req: Request) {
    const para = req.query?.para === "consola" ? "consola" : "panel";
    return { clientId: googleSignInClientId(getEnv(), brandFromOrigin(req.headers.origin as string | undefined), para) };
  }

  /** Login con Google: valida el ID token con Google y emite nuestro JWT. */
  @Post("google")
  async google(@Body() body: unknown, @Req() req: Request) {
    const { credential } = parse(z.object({ credential: z.string().min(10) }), body);
    // D8 — la cuenta de Google se resuelve dentro de la marca del Origin (TuBot vs Conversia),
    // y el token tiene que venir de la app de ESA marca.
    const brand = brandFromOrigin(req.headers.origin as string | undefined);
    const clientId = googleSignInClientId(getEnv(), brand, "panel");
    if (!clientId) throw new BadRequestException("El inicio con Google no está configurado.");
    const res = await fetch(
      `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`,
    );
    const info: any = await res.json().catch(() => ({}));
    const emailVerified = info?.email_verified === true || info?.email_verified === "true";
    if (!res.ok || info?.aud !== clientId || !info?.email || !emailVerified) {
      throw new UnauthorizedException("No se pudo validar tu cuenta de Google.");
    }
    return this.auth.loginWithGoogle(String(info.email).toLowerCase(), brand, sessionMode(req));
  }

  /** Organizaciones del usuario actual + cuál está activa (selector de tenant). */
  @Get("organizations")
  async organizations() {
    const ctx = requireContext();
    const organizations = await this.auth.listOrganizations(ctx.userId!);
    return { organizations, current: ctx.organizationId };
  }

  /** Cambia la organización activa y devuelve un token nuevo para ese tenant. */
  @Post("switch")
  async switch(@Body() body: unknown, @Req() req: Request) {
    const ctx = requireContext();
    // §3.2 — el token de impersonación se emite para UNA organización (la que el super
    // admin abrió, con auditoría). Permitir el cambio lo convertiría en una llave para
    // pasearse por el resto de las orgs del cliente fuera de ese registro.
    assertNotImpersonating(ctx, "cambiar de organización");
    const parsed = z.object({ organizationId: z.string().min(1) }).safeParse(body);
    if (!parsed.success) throw new BadRequestException("organizationId requerido");
    // El techo de la sesión en curso viaja al token nuevo: cambiar de organización CONTINÚA
    // la sesión. Si estrenara techo, cambiarse de org (aun a la misma) cada 23 h daría una
    // sesión eterna y el máximo de 24 h sería de mentira.
    // El `credentialId` (sesión de aparato) también viaja: sin él, cambiar de org degradaría una
    // sesión sin techo a una normal de 24 h (3.er agujero de #609, ahora al revés).
    return this.auth.switchOrg(ctx.userId!, parsed.data.organizationId, sessionMode(req), ctx.sessionExpiresAt, ctx.deviceCredentialId);
  }

  @Get("me")
  async me() {
    const ctx = requireContext();
    const [user, org] = await Promise.all([
      this.prisma.admin.user.findUnique({
        where: { id: ctx.userId },
        select: { id: true, email: true, name: true, mfaEnabled: true, emailVerifiedAt: true, settings: true },
      }),
      this.prisma.withTenant(ctx.organizationId, (tx) =>
        tx.organization.findUnique({
          where: { id: ctx.organizationId },
          select: { id: true, name: true, slug: true, timezone: true, currency: true, brand: true, country: true, settings: true },
        }),
      ),
    ]);
    const { settings, ...organization } = (org ?? {}) as Record<string, any>;
    const personalization = resolvePersonalization(settings);
    // emailVerified (D6) como booleano para el frontend; no exponemos la fecha cruda.
    const { emailVerifiedAt, ...userRest } = (user ?? {}) as Record<string, any>;
    const userOut = user ? { ...userRest, emailVerified: !!emailVerifiedAt } : user;
    return { user: userOut, organization, role: ctx.roleCode, permissions: ctx.permissions, personalization };
  }

  /** Mi perfil: actualizar el nombre propio (cualquier rol). */
  @Patch("me")
  async updateMe(@Body() body: unknown) {
    const ctx = requireContext();
    assertNotImpersonating(ctx, "editar el perfil de este usuario");
    const parsed = z.object({ name: z.string().min(2).max(80) }).safeParse(body);
    if (!parsed.success) throw new BadRequestException("Nombre inválido (2-80)");
    await this.prisma.admin.user.update({ where: { id: ctx.userId }, data: { name: parsed.data.name.trim() } });
    await this.prisma.withTenant(ctx.organizationId, (tx) =>
      tx.auditLog.create({
        data: { organizationId: ctx.organizationId, actorType: "user", actorId: ctx.userId, action: "profile.name_update", entityType: "user", entityId: ctx.userId },
      }),
    );
    return { ok: true };
  }

  /**
   * Preferencias de UI del usuario (F1). De partida el acento de la paleta curada de
   * F3. Merge con las settings existentes (no pisa otras claves). F3 lo consume.
   */
  @Patch("me/preferences")
  async updatePreferences(@Body() body: unknown) {
    const ctx = requireContext();
    const parsed = z
      .object({ accent: z.enum(ACCENT_PALETTE).optional() })
      .safeParse(body);
    if (!parsed.success) throw new BadRequestException("Preferencias inválidas");
    const user = await this.prisma.admin.user.findUnique({ where: { id: ctx.userId }, select: { settings: true, brand: true } });
    // M6 — Conversia solo acepta los 6 acentos curados (Nocturna); el resto no tiene tokens de color.
    if (parsed.data.accent && user?.brand === "conversia" && !ACCENTS.includes(parsed.data.accent as (typeof ACCENTS)[number])) {
      throw new BadRequestException("Acento no disponible para esta marca");
    }
    const current = (user?.settings as Record<string, unknown>) ?? {};
    const next = { ...current, ...(parsed.data.accent ? { accent: parsed.data.accent } : {}) };
    await this.prisma.admin.user.update({ where: { id: ctx.userId }, data: { settings: next as object } });
    return { ok: true, preferences: next };
  }

  /**
   * M1 (PWA) — el usuario instaló la app en su dispositivo (evento `appinstalled`).
   * Se registra en auditoría para medir adopción. Best-effort; no afecta el flujo.
   */
  @Post("pwa-installed")
  async pwaInstalled(@Body() body: unknown) {
    const ctx = requireContext();
    const parsed = z.object({ platform: z.string().max(120).optional() }).safeParse(body);
    const platform = parsed.success ? parsed.data.platform ?? null : null;
    await this.prisma
      .withTenant(ctx.organizationId, (tx) =>
        tx.auditLog.create({
          data: {
            organizationId: ctx.organizationId,
            actorType: "user",
            actorId: ctx.userId,
            action: "pwa.installed",
            entityType: "user",
            entityId: ctx.userId,
            after: { platform },
          },
        }),
      )
      .catch(() => undefined);
    return { ok: true };
  }

  /**
   * Cambio de contraseña propio: exige la contraseña ACTUAL. Requisitos de la
   * nueva: mínimo 8 caracteres con al menos una letra y un número.
   */
  @Post("change-password")
  async changePassword(@Body() body: unknown) {
    const ctx = requireContext();
    // §3.2 — cambiar la contraseña con una sesión prestada deja al cliente FUERA de su
    // propia cuenta. El super admin tiene `POST /platform/organizations/:id/admin/reset-password`,
    // que avisa al dueño de la cuenta y queda auditado.
    assertNotImpersonating(ctx, "cambiar la contraseña de este usuario");
    const parsed = z
      .object({
        current: z.string().min(1),
        next: z.string().min(8).max(100).regex(/[a-zA-Z]/, "Debe incluir letras").regex(/[0-9]/, "Debe incluir un número"),
      })
      .safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues[0]?.message ?? "Contraseña inválida (mín. 8, letras y números)");
    const user = await this.prisma.admin.user.findUnique({ where: { id: ctx.userId } });
    if (!user?.passwordHash || !bcrypt.compareSync(parsed.data.current, user.passwordHash)) {
      throw new BadRequestException("La contraseña actual no es correcta");
    }
    await this.prisma.admin.user.update({
      where: { id: ctx.userId },
      data: { passwordHash: bcrypt.hashSync(parsed.data.next, 12) },
    });
    // Seguridad: al cambiar la contraseña, invalida TODAS las sesiones deslizantes abiertas
    // (otros dispositivos/robos) — la sesión actual seguirá con su access token hasta expirar.
    await this.auth.revokeAllSessions(ctx.userId!);
    await this.prisma.withTenant(ctx.organizationId, (tx) =>
      tx.auditLog.create({
        data: { organizationId: ctx.organizationId, actorType: "user", actorId: ctx.userId, action: "profile.password_change", entityType: "user", entityId: ctx.userId },
      }),
    );
    return { ok: true };
  }
}
