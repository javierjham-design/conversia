/**
 * COBRAR A TUS CLIENTES — lo decidible de la pantalla Caja → Cobrar a clientes.
 *
 * La vitrina promete «Cobra por WhatsApp» y la API de cobros existía entera (`/charging`),
 * pero en el panel de Conversia no había ni una pantalla para configurarla: el botón «Link de
 * pago» de la bandeja respondía «actívalo en Configuración → Cobros», una pantalla de TuBot.
 *
 * La pantalla dibuja; esto decide qué se manda, qué falta y cómo se dice. Dos trampas que
 * vienen de la API y que acá se cierran:
 *  - `PUT /charging` guarda las llaves SOLO si llegan las dos (`apiKey`+`secretKey` o
 *    `login`+`secretKey`) y si llega una sola la descarta EN SILENCIO. El dueño pegaba una,
 *    veía «Guardado» y seguía sin llaves. Por eso una sola llave es un error visible.
 *  - `POST /charging/test` prueba lo GUARDADO (proveedor, ambiente y llaves), no lo que está
 *    en pantalla. Probar con cambios sin guardar diría «correcto» de otra configuración.
 */

export const RUTA_COBRAR_CLIENTES = "/caja/cobrar";

/** El `code` con que la API avisa que el cobro no está listo (`apps/api/src/charging/charging-aviso.ts`). */
export const CODIGO_COBRO_NO_LISTO = "charging_not_configured";

/** Mismo tope que `PUT /charging` (`instructions: z.string().max(2000)`). */
export const MAX_INSTRUCCIONES = 2000;

export type Proveedor = "flow" | "getnet";

/** Lo que devuelve `GET /charging`. Las llaves NUNCA vuelven: solo si hay y su versión enmascarada. */
export interface ConfigCobro {
  enabled: boolean;
  sandbox: boolean;
  notifyTeam: boolean;
  instructions: string;
  provider: Proveedor;
  flow: { hasCredentials: boolean; apiKeyMasked: string };
  getnet: { hasCredentials: boolean; loginMasked: string };
}

/** Lo que el dueño está editando. Las llaves arrancan SIEMPRE vacías: vacío = no cambiarlas. */
export interface FormCobro {
  enabled: boolean;
  sandbox: boolean;
  notifyTeam: boolean;
  instructions: string;
  provider: Proveedor;
  /** API Key (Flow) o Login (Getnet). */
  llave: string;
  /** Secret Key (los dos proveedores). */
  secreto: string;
}

export const PROVEEDORES: Record<Proveedor, { nombre: string; llave: string; secreto: string; dondeEstan: string; metodoEnCaja: string }> = {
  flow: {
    nombre: "Flow",
    llave: "API Key",
    secreto: "Secret Key",
    dondeEstan: "Las encuentras en tu cuenta de Flow → Integración → API.",
    metodoEnCaja: "Link Flow",
  },
  getnet: {
    nombre: "Getnet",
    llave: "Login",
    secreto: "Secret Key",
    dondeEstan: "Las encuentras en tu panel de Getnet → Web Checkout → credenciales de integración.",
    metodoEnCaja: "Link Getnet",
  },
};

export function formDesde(cfg: ConfigCobro): FormCobro {
  return {
    enabled: cfg.enabled,
    sandbox: cfg.sandbox,
    notifyTeam: cfg.notifyTeam,
    instructions: cfg.instructions,
    provider: cfg.provider,
    llave: "",
    secreto: "",
  };
}

export function tieneLlaves(cfg: ConfigCobro | null | undefined, p: Proveedor): boolean {
  return p === "getnet" ? !!cfg?.getnet.hasCredentials : !!cfg?.flow.hasCredentials;
}

/** Cómo quedó guardado (no lo que está en pantalla). */
export type EstadoCobro = "activo" | "faltan_llaves" | "apagado";

export function estadoDelCobro(cfg: ConfigCobro | null | undefined): EstadoCobro {
  if (!cfg?.enabled) return "apagado";
  return tieneLlaves(cfg, cfg.provider) ? "activo" : "faltan_llaves";
}

/** El texto del estado, para la cabecera de la pantalla. */
export function textoDelEstado(cfg: ConfigCobro | null | undefined): { titulo: string; detalle: string } {
  const nombre = PROVEEDORES[cfg?.provider ?? "flow"].nombre;
  switch (estadoDelCobro(cfg)) {
    case "activo":
      return {
        titulo: "Activo",
        detalle: `Tu asistente puede mandar links de pago con ${nombre}${cfg?.sandbox ? ", en modo de prueba: no se cobra plata real" : ""}.`,
      };
    case "faltan_llaves":
      return { titulo: "Faltan tus llaves", detalle: `El cobro está encendido, pero sin las llaves de ${nombre} tu asistente no puede cobrar.` };
    default:
      return { titulo: "Apagado", detalle: "Tu asistente no manda links de pago. Configúralo abajo y actívalo." };
  }
}

function llavesEscritas(form: FormCobro): { llave: string; secreto: string } {
  return { llave: form.llave.trim(), secreto: form.secreto.trim() };
}

/** ¿Se puede guardar? `null` = sí; si no, el porqué en palabras del dueño. */
export function validarCobro(form: FormCobro, cfg: ConfigCobro | null | undefined): string | null {
  const p = PROVEEDORES[form.provider];
  const { llave, secreto } = llavesEscritas(form);
  if ((llave && !secreto) || (!llave && secreto)) {
    return `Pega las dos llaves de ${p.nombre} (${p.llave} y ${p.secreto}), o deja las dos en blanco para no cambiarlas.`;
  }
  if (form.enabled && !(llave && secreto) && !tieneLlaves(cfg, form.provider)) {
    return `Para activar el cobro, primero pega tus llaves de ${p.nombre}.`;
  }
  if (form.instructions.length > MAX_INSTRUCCIONES) {
    return `Las indicaciones pueden tener hasta ${MAX_INSTRUCCIONES.toLocaleString("es-CL")} caracteres.`;
  }
  return null;
}

/** Cuerpo de `PUT /charging`: solo las llaves del proveedor ELEGIDO, y solo si vienen las dos. */
export function cuerpoDelGuardado(form: FormCobro): Record<string, unknown> {
  const { llave, secreto } = llavesEscritas(form);
  const llaves = llave && secreto ? (form.provider === "getnet" ? { login: llave, secretKey: secreto } : { apiKey: llave, secretKey: secreto }) : {};
  return {
    enabled: form.enabled,
    sandbox: form.sandbox,
    notifyTeam: form.notifyTeam,
    instructions: form.instructions,
    provider: form.provider,
    ...llaves,
  };
}

/** ¿Hay algo en pantalla que todavía no se guardó? */
export function hayCambios(form: FormCobro, cfg: ConfigCobro | null | undefined): boolean {
  if (!cfg) return false;
  const { llave, secreto } = llavesEscritas(form);
  return (
    !!llave ||
    !!secreto ||
    form.enabled !== cfg.enabled ||
    form.sandbox !== cfg.sandbox ||
    form.notifyTeam !== cfg.notifyTeam ||
    form.instructions !== cfg.instructions ||
    form.provider !== cfg.provider
  );
}

/**
 * ¿Se puede probar la conexión ahora? La prueba usa lo GUARDADO: con el proveedor, el ambiente
 * o las llaves cambiados en pantalla, probaría otra cosa y el resultado engañaría.
 */
export function pruebaDisponible(form: FormCobro, cfg: ConfigCobro | null | undefined): { puede: boolean; motivo: string | null } {
  if (!cfg) return { puede: false, motivo: null };
  if (!tieneLlaves(cfg, cfg.provider)) return { puede: false, motivo: `Guarda tus llaves de ${PROVEEDORES[cfg.provider].nombre} para probar la conexión.` };
  const { llave, secreto } = llavesEscritas(form);
  if (form.provider !== cfg.provider || form.sandbox !== cfg.sandbox || llave || secreto) {
    return { puede: false, motivo: "Guarda los cambios para probar la conexión." };
  }
  return { puede: true, motivo: null };
}

/** El resultado de `POST /charging/test`, dicho para el dueño (el detalle técnico va aparte). */
export function resultadoDePrueba(cfg: Pick<ConfigCobro, "provider" | "sandbox">, r: { ok: boolean; detail?: string }): { ok: boolean; titulo: string; detalle: string } {
  const nombre = PROVEEDORES[cfg.provider].nombre;
  if (r.ok) {
    return {
      ok: true,
      titulo: `Conexión correcta: ${nombre} aceptó tus llaves${cfg.sandbox ? " (modo de prueba)" : ""}.`,
      detalle: r.detail ?? "",
    };
  }
  return {
    ok: false,
    titulo: `${nombre} no aceptó la conexión. Revisa que copiaste las llaves completas y que son las de ${cfg.sandbox ? "PRUEBA (sandbox)" : "PRODUCCIÓN"}.`,
    detalle: r.detail ?? "",
  };
}

/** Lo que se le dice al dueño cuando terminó de guardar. */
export function textoGuardado(cfg: ConfigCobro): string {
  switch (estadoDelCobro(cfg)) {
    case "activo":
      return `Listo. Tu asistente ya puede cobrar con ${PROVEEDORES[cfg.provider].nombre}.`;
    case "faltan_llaves":
      return `Guardado, pero faltan tus llaves de ${PROVEEDORES[cfg.provider].nombre}: todavía no se cobra.`;
    default:
      return "Guardado. El cobro está apagado: tu asistente no manda links de pago.";
  }
}

/** ¿Este error de la API es «el cobro no está listo»? Se decide por el `code`, no por el texto. */
export function esCobroNoListo(e: unknown): boolean {
  return (e as { code?: unknown } | null)?.code === CODIGO_COBRO_NO_LISTO;
}

/** El error de la API, sin jerga: un 403 trae «Tu rol no tiene el permiso settings:write». */
export function mensajeDeError(e: unknown): string {
  if ((e as { status?: unknown } | null)?.status === 403) {
    return "Solo el dueño o un administrador puede cambiar cómo cobras a tus clientes.";
  }
  return (e as Error | null)?.message || "No se pudo completar. Inténtalo de nuevo.";
}
