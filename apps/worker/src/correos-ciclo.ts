import { randomBytes } from "node:crypto";
import { getAdminPrisma } from "@conversia/database";
import { brandOf, getEnv, INDUSTRIES } from "@conversia/config";
import {
  PALABRAS_POR_DEFECTO,
  decidirCorreo,
  diasDePruebaRestantes,
  esTransaccional,
  pieDelCorreo,
  recordatorioDelBorrador,
  redactarCorreo,
  redactarCorreoDelBorrador,
  type CorreoDelCiclo,
  type PalabrasDelRubro,
} from "@conversia/agents";

/**
 * M5 — LOS CORREOS DEL CICLO DE VIDA.
 *
 * Alguien llega de un anuncio, crea su cuenta, arma su bot… y se queda a mitad de camino. No
 * porque el producto no sirva: porque conectar WhatsApp es el paso difícil y nadie le volvió a
 * hablar. Este ciclo es lo único que acompaña ese tramo.
 *
 * La DECISIÓN de qué correo toca es pura y vive en `@conversia/agents` con sus pruebas; acá está
 * solo el efecto: leer el estado de cada cuenta, mandar uno, sellarlo.
 *
 * ## Las cuatro cosas que este archivo cuida
 *
 * **Uno por cuenta y por pasada.** La regla ya devuelve uno solo, pero además el sello se escribe
 * ANTES de mandar: si el proceso muere entre medio preferimos perder un correo a mandar el mismo
 * dos veces. Un correo repetido es la forma más rápida de que alguien marque «spam», y eso
 * arrastra la reputación del dominio — con ella, los correos de cobro de todos los demás.
 *
 * **El texto habla del rubro.** Las palabras salen del catálogo de rubros (`INDUSTRIES[].vocab`),
 * no escritas en el correo. A una clínica se le habla de pacientes y citas; a una barbería, de
 * clientes y reservas. Un correo que le dice «sus pacientes» a un barbero anuncia que esto no fue
 * escrito para él.
 *
 * **Sin link de baja no se manda.** `pieDelCorreo` devuelve `null` cuando falta, y acá eso corta
 * el envío en vez de mandarlo «esta vez» sin él.
 *
 * **Solo marca Conversia.** TuBot está en producción y no recibe nada de esto.
 */

const UNA_HORA = 3_600_000;
/** Proveedor con que se sella en `integration_events` que un correo del ciclo ya salió. */
export const PROVEEDOR_DEL_SELLO = "lifecycle_email";

/** Las palabras del rubro, del catálogo. Sin rubro, las de un negocio cualquiera. */
export function palabrasDelRubro(codigo: string | null | undefined): PalabrasDelRubro {
  const ind = INDUSTRIES.find((i) => i.code === (codigo ?? ""));
  if (!ind) return PALABRAS_POR_DEFECTO;
  const v = ind.vocab ?? {};
  // El catálogo las trae capitalizadas («Paciente»); el correo las usa en minúscula dentro de la
  // frase y en mayúscula al empezar, así que se guardan tal cual y el texto decide.
  return {
    contacto: v.contact ?? PALABRAS_POR_DEFECTO.contacto,
    contactos: v.contacts ?? PALABRAS_POR_DEFECTO.contactos,
    cita: v.appointment ?? PALABRAS_POR_DEFECTO.cita,
    citas: v.appointments ?? PALABRAS_POR_DEFECTO.citas,
  };
}

/**
 * Manda el correo por el remitente de la MARCA.
 *
 * No usa `sendBillingEmail`: ese resuelve los destinatarios desde la organización y manda a todos
 * los administradores. Estos correos son para EL DUEÑO, la persona que se registró, y la baja es
 * suya: mandarlos a todo el equipo haría que la baja de uno no sirviera para los otros.
 */
async function enviar(to: string, subject: string, html: string): Promise<boolean> {
  const brand = brandOf({ brand: "conversia" });
  if (!brand.resendApiKey) return false;
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: `Bearer ${brand.resendApiKey}`, "content-type": "application/json" },
    body: JSON.stringify({ from: brand.mailFrom, to, subject, html }),
  }).catch(() => null);
  return !!res?.ok;
}

/** Una pasada: revisa las cuentas de Conversia y manda a lo más un correo a cada una. */
export async function revisarCorreosDelCiclo(ahora: Date = new Date()): Promise<{ enviados: number }> {
  const admin = getAdminPrisma();
  let enviados = 0;

  const web = getEnv().WEB_URL_CONVERSIA ?? getEnv().WEB_URL;
  const api = getEnv().API_URL;

  // Las cuentas de Conversia creadas en los últimos 60 días: pasado eso, el ciclo de alta ya no
  // aplica y seguir mirándolas es trabajo por nada en cada pasada.
  const desde = new Date(ahora.getTime() - 60 * 86_400_000);
  const orgs = await admin.organization
    .findMany({
      where: { brand: "conversia", deletedAt: null, createdAt: { gte: desde } },
      select: { id: true, name: true, createdAt: true, settings: true },
      take: 500,
    })
    .catch(() => []);

  for (const org of orgs) {
    try {
      const settings = ((org.settings as Record<string, unknown> | null) ?? {}) as Record<string, unknown>;
      const conversia = ((settings.conversia ?? {}) as Record<string, unknown>);
      const vertical = ((settings.vertical ?? {}) as Record<string, unknown>).key as string | undefined;

      // El DUEÑO: el primer miembro activo. Es a quien se le escribe y de quien es la baja.
      const miembro = await admin.organizationUser.findFirst({
        where: { organizationId: org.id, active: true },
        orderBy: { createdAt: "asc" },
        select: { userId: true },
      });
      if (!miembro) continue;
      const dueno = await admin.user.findUnique({
        where: { id: miembro.userId },
        select: { id: true, email: true, settings: true },
      });
      if (!dueno?.email) continue;

      const [canales, respuesta, suscripcion, sellos] = await Promise.all([
        admin.channelConnection.count({ where: { organizationId: org.id, type: "WHATSAPP_CLOUD", status: "active" } }),
        admin.message.findFirst({ where: { organizationId: org.id, direction: "OUTBOUND", authorType: "AGENT" }, select: { id: true } }),
        admin.subscription.findFirst({
          where: { organizationId: org.id, status: "ACTIVE" },
          orderBy: { createdAt: "desc" },
          select: { planId: true },
        }),
        admin.integrationEvent.findMany({
          where: { organizationId: org.id, provider: PROVEEDOR_DEL_SELLO },
          select: { type: true },
        }),
      ]);

      // `Subscription` NO tiene relación `plan` hacia arriba: se resuelve en dos pasos. Con el
      // `select: { plan: ... }` el cliente de Prisma ni compila.
      const planVigente = suscripcion?.planId
        ? await admin.plan.findUnique({ where: { id: suscripcion.planId }, select: { priceClp: true } }).catch(() => null)
        : null;
      // «Plan activo» es una suscripción ACTIVE con precio: la de prueba también está ACTIVE en
      // algunos caminos, y contarla como plan pagado dejaría a esa cuenta sin ningún correo.
      const planActivo = Number(planVigente?.priceClp ?? 0) > 0;
      const planDePrueba = await admin.plan
        .findFirst({ where: { code: "conversia_creditos_trial" }, select: { trialDays: true } })
        .catch(() => null);
      const diasDePrueba = (planDePrueba?.trialDays ?? 0) > 0 ? planDePrueba!.trialDays : 7;
      const pruebaDesde = typeof conversia.trialStartedAt === "string" ? new Date(conversia.trialStartedAt) : null;

      const cual = decidirCorreo({
        creadaEn: org.createdAt,
        pruebaDesde,
        diasDePrueba,
        whatsappConectado: canales > 0,
        botRespondio: !!respuesta,
        planActivo,
        pausada: conversia.paused === true,
        yaEnviados: sellos.map((s) => s.type),
        dadoDeBaja: ((dueno.settings as Record<string, unknown> | null) ?? {}).correosDelCiclo === false,
        ahora,
      });
      if (!cual) continue;

      const enviado = await mandarUno(cual, {
        orgId: org.id,
        nombreDelNegocio: org.name,
        to: dueno.email,
        userId: dueno.id,
        vertical,
        pruebaDesde,
        diasDePrueba,
        web,
        api,
        ahora,
      });
      if (enviado) enviados++;
    } catch (e) {
      // Un correo que falla no puede detener el ciclo de las demás cuentas.
      console.error(`✖ correos-ciclo (${org.id}):`, (e as Error).message?.slice(0, 160));
    }
  }
  return { enviados };
}

/** Arma, sella y manda UN correo. El sello va primero, a propósito. */
async function mandarUno(
  cual: CorreoDelCiclo,
  ctx: {
    orgId: string;
    nombreDelNegocio: string;
    to: string;
    userId: string;
    vertical?: string;
    pruebaDesde: Date | null;
    diasDePrueba: number;
    web: string;
    api: string;
    ahora: Date;
  },
): Promise<boolean> {
  const admin = getAdminPrisma();

  // El enlace de baja lleva un token PROPIO del usuario, que no caduca y se puede revocar.
  const urlBaja = esTransaccional(cual) ? null : `${ctx.api}/public/baja/${await tokenDeBaja(ctx.userId)}`;
  const pie = pieDelCorreo(cual, urlBaja);
  if (pie === null) {
    // Sin link de baja NO se manda. Mandarlo «esta vez» es cómo se termina en una lista de
    // bloqueo, y con el dominio se van también los correos de cobro.
    console.error(`✖ correos-ciclo: ${cual} sin enlace de baja (¿falta JWT_SECRET o API_URL?). No se envía.`);
    return false;
  }

  const diasRestantes = diasDePruebaRestantes({
    trialStartedAt: ctx.pruebaDesde?.toISOString() ?? null,
    trialDays: ctx.diasDePrueba,
    ahora: ctx.ahora,
  });

  // Lo que hizo su asistente, solo para el correo del día 5. `null` si no hay nada: «0 mensajes
  // respondidos» como logro es peor que no mostrar la lista.
  let respondidos: number | null = null;
  let agendadas: number | null = null;
  if (cual === "dia_5") {
    const [m, c] = await Promise.all([
      admin.message.count({ where: { organizationId: ctx.orgId, direction: "OUTBOUND", authorType: "AGENT" } }),
      admin.appointment.count({ where: { organizationId: ctx.orgId } }).catch(() => 0),
    ]);
    respondidos = m > 0 ? m : null;
    agendadas = c > 0 ? c : null;
  }

  const { asunto, cuerpo } = redactarCorreo(cual, {
    nombreDelNegocio: ctx.nombreDelNegocio,
    palabras: palabrasDelRubro(ctx.vertical),
    diasRestantes,
    respondidos,
    agendadas,
    urlCanales: `${ctx.web}/canales`,
    urlCobros: `${ctx.web}/cobros`,
    urlBaja,
  });

  // EL SELLO VA ANTES DE MANDAR. Si el proceso muere entre medio preferimos perder un correo a
  // mandar el mismo dos veces: lo primero no se nota, lo segundo hace que marquen «spam».
  const sello = await admin.integrationEvent
    .create({ data: { organizationId: ctx.orgId, provider: PROVEEDOR_DEL_SELLO, type: cual, payload: { to: ctx.to } as object } })
    .catch(() => null);
  if (!sello) return false;

  const ok = await enviar(ctx.to, asunto, cuerpo + pie);
  if (!ok) {
    // Resend falló o la marca no tiene remitente: se deja constancia en el propio sello para que
    // se pueda ver por qué esa cuenta no recibió nada, sin reintentar (y sin duplicar).
    await admin.integrationEvent
      .update({ where: { id: sello.id }, data: { status: "error", message: "Resend no aceptó el envío" } })
      .catch(() => undefined);
    return false;
  }
  console.log(`• correo del ciclo: ${cual} → ${ctx.to} (${ctx.nombreDelNegocio})`);
  return true;
}

/**
 * El token de baja del usuario. Se crea la primera vez que hace falta.
 *
 * Perezoso a propósito: la mayoría de las cuentas nunca recibe un correo no transaccional, así
 * que crearlo en el registro sería escribir una columna para nadie. Y si dos pasadas del ciclo
 * coincidieran, el `update` deja uno solo — el enlace del otro correo seguiría sirviendo igual
 * porque se lee en el momento de armar el correo.
 */
async function tokenDeBaja(userId: string): Promise<string> {
  const admin = getAdminPrisma();
  const u = await admin.user.findUnique({ where: { id: userId }, select: { unsubscribeToken: true } });
  if (u?.unsubscribeToken) return u.unsubscribeToken;
  const token = randomBytes(24).toString("hex");
  await admin.user.update({ where: { id: userId }, data: { unsubscribeToken: token } });
  return token;
}

/**
 * M5 — EL GENERADOR ABANDONADO: armó su bot en `/crear` y no se registró.
 *
 * Es la fuga más grande del embudo y la que menos se ve: esa persona ya entendió el producto —vio
 * su propio asistente contestando en el simulador— y se fue sin dejar cuenta. Lo único que queda
 * es el correo que haya dejado, y este ciclo es lo único que lo usa.
 *
 * El enlace lleva al BORRADOR, no al registro: lo que hace volver es ver su asistente andando,
 * no un formulario.
 */
export async function revisarBorradoresAbandonados(ahora: Date = new Date()): Promise<{ enviados: number }> {
  const admin = getAdminPrisma();
  const web = getEnv().WEB_URL_CONVERSIA ?? getEnv().WEB_URL;
  const api = getEnv().API_URL;
  let enviados = 0;

  // Solo los que dejaron correo y todavía no vencieron. El índice parcial de `email` es el que
  // hace que esto no recorra la tabla entera, que crece con cada visita al generador.
  const borradores = await admin.draftSession
    .findMany({
      where: { email: { not: null }, status: "draft", expiresAt: { gt: ahora } },
      select: { id: true, token: true, email: true, businessName: true, vertical: true, createdAt: true, expiresAt: true, recordatorios: true },
      take: 300,
    })
    .catch(() => []);

  for (const b of borradores) {
    try {
      const enviadosYa = Array.isArray(b.recordatorios) ? (b.recordatorios as unknown[]).filter((x): x is string => typeof x === "string") : [];
      const hito = recordatorioDelBorrador({
        creadoEn: b.createdAt,
        ahora,
        enviados: enviadosYa,
        materializado: false, // el `where` ya filtra por `status: "draft"`
        tieneCorreo: !!b.email,
        vencido: b.expiresAt.getTime() <= ahora.getTime(),
      });
      if (!hito) continue;

      // El enlace de baja de un borrador NO puede ser el token del usuario: no hay usuario. Se
      // usa el token del propio borrador, que es lo que identifica a ese correo — y dar de baja
      // ahí significa no recibir los recordatorios de ESE borrador, que es todo lo que hay.
      const urlBaja = `${api}/public/baja-borrador/${b.token}`;
      const { asunto, cuerpo } = redactarCorreoDelBorrador(hito, {
        nombreDelNegocio: b.businessName,
        palabras: palabrasDelRubro(b.vertical),
        urlBorrador: `${web}/crear?t=${b.token}`,
        urlBaja,
      });
      const pie =
        `<hr style="border:none;border-top:1px solid #e5e7eb;margin:24px 0">` +
        `<p style="font-size:12px;color:#64748b">Si no quieres que te escribamos más por este ` +
        `asistente, <a href="${urlBaja}" style="color:#64748b">dilo acá</a>.</p>`;

      // El sello va ANTES de mandar, igual que en el ciclo de las cuentas.
      const marcado = await admin.draftSession
        .updateMany({ where: { id: b.id, status: "draft" }, data: { recordatorios: [...enviadosYa, hito] as object } })
        .catch(() => ({ count: 0 }));
      if (marcado.count !== 1) continue;

      if (await enviar(b.email!, asunto, cuerpo + pie)) {
        enviados++;
        console.log(`• recordatorio del borrador (${hito}) → ${b.email} (${b.businessName})`);
      }
    } catch (e) {
      console.error(`✖ correos-ciclo borrador (${b.id}):`, (e as Error).message?.slice(0, 160));
    }
  }
  return { enviados };
}

/** Arranca el ciclo: una pasada por hora. */
export function startCorreosDelCiclo(): () => void {
  const run = async () => {
    try {
      await revisarCorreosDelCiclo(new Date());
      await revisarBorradoresAbandonados(new Date());
    } catch (err) {
      console.error("✖ correos-ciclo tick:", (err as Error).message);
    }
  };
  void run();
  const interval = setInterval(run, UNA_HORA);
  interval.unref?.();
  return () => clearInterval(interval);
}
