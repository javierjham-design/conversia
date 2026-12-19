import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * L3 (19-dic-2026) — ANTIABUSO DEL GENERADOR `/crear` QUE NO LE CIERRA LA PUERTA A UNA CAMPAÑA.
 *
 * Antes: 3 borradores por IP por hora. En una oficina, una universidad o un edificio que salen a
 * internet con UNA sola IP pública, el cuarto prospecto de la hora se quedaba fuera, justo cuando
 * un anuncio los manda a todos al mismo tiempo.
 *
 * Ahora se cuenta por NAVEGADOR cuando se lo puede reconocer, y por IP solo cuando no:
 *   - Con huella (un identificador firmado por la API que el navegador guarda en una cookie de su
 *     dominio y manda en el cuerpo): 3 por huella+navegador por hora. Y un techo de 60 por IP por
 *     hora que solo existe contra scripts: emitir huellas no cuesta nada, así que sin techo un
 *     script las pediría de a una.
 *   - Sin huella (cookies bloqueadas, script, la llamada para obtenerla falló): 10 por IP y 6 por
 *     IP+navegador por hora.
 * Decisión del dueño (19-dic): con huella manda la huella; el techo de 10 por IP no le aplica.
 *
 * El navegador se reconoce por el User-Agent: no es un secreto ni una identidad, solo separa a dos
 * personas detrás de la misma IP que traen el mismo identificador copiado.
 */

export const VENTANA_GENERADOR_SEG = 3600;
export const LIMITES_GENERADOR = {
  porHuella: 3,
  techoIpConHuella: 60,
  porIpSinHuella: 10,
  porIpYNavegadorSinHuella: 6,
} as const;

const corto = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 32);
const claveDeFirma = (secreto: string) => createHash("sha256").update(`huella-generador|${secreto}`).digest();

/** Emite una huella nueva: `<id>.<firma>`, ambas en base64url. PURA salvo el azar. */
export function emitirHuella(secreto: string): string {
  const id = randomBytes(12).toString("base64url");
  return `${id}.${firmar(id, secreto)}`;
}

function firmar(id: string, secreto: string): string {
  return createHmac("sha256", claveDeFirma(secreto)).update(id).digest("base64url").slice(0, 22);
}

/** El id de una huella bien firmada, o null (ausente, mal formada o firma que no cuadra). PURA. */
export function idDeHuellaValida(huella: string | null | undefined, secreto: string): string | null {
  if (!huella || huella.length > 80) return null;
  const m = /^([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]{22})$/.exec(huella);
  if (!m) return null;
  const esperada = Buffer.from(firmar(m[1], secreto));
  const recibida = Buffer.from(m[2]);
  return esperada.length === recibida.length && timingSafeEqual(esperada, recibida) ? m[1] : null;
}

export interface Contador {
  llave: string;
  max: number;
  /** Para el registro y las pruebas: qué regla es. */
  regla: "huella" | "techo_ip" | "ip" | "ip_navegador";
}

/** Los contadores que gastan un borrador, según haya o no huella válida. PURA. */
export function contadoresDelGenerador(ipHash: string, idHuella: string | null, userAgent: string): Contador[] {
  const navegador = (userAgent || "").slice(0, 400);
  if (idHuella) {
    return [
      { llave: `rl:draft:huella:${corto(`${idHuella}|${navegador}`)}`, max: LIMITES_GENERADOR.porHuella, regla: "huella" },
      { llave: `rl:draft:techo:${ipHash}`, max: LIMITES_GENERADOR.techoIpConHuella, regla: "techo_ip" },
    ];
  }
  return [
    { llave: `rl:draft:ip:${ipHash}`, max: LIMITES_GENERADOR.porIpSinHuella, regla: "ip" },
    { llave: `rl:draft:ipnav:${corto(`${ipHash}|${navegador}`)}`, max: LIMITES_GENERADOR.porIpYNavegadorSinHuella, regla: "ip_navegador" },
  ];
}

export interface Limitador {
  custom(llave: string, max: number, ventanaSeg: number): Promise<{ allowed: boolean; retryAfterSeconds: number }>;
}

/**
 * ¿Puede crear este borrador? Gasta TODOS sus contadores (un intento rechazado también cuenta, como
 * en el resto de los límites) y, si alguno topó, devuelve el mensaje con la espera más larga.
 */
export async function evaluarBorrador(
  rl: Limitador,
  ipHash: string,
  idHuella: string | null,
  userAgent: string,
): Promise<{ permitido: true } | { permitido: false; regla: Contador["regla"]; esperaSeg: number; mensaje: string }> {
  const contadores = contadoresDelGenerador(ipHash, idHuella, userAgent);
  const resultados = await Promise.all(contadores.map((c) => rl.custom(c.llave, c.max, VENTANA_GENERADOR_SEG)));
  let peor: { c: Contador; espera: number } | null = null;
  contadores.forEach((c, i) => {
    const r = resultados[i];
    if (!r.allowed && (!peor || r.retryAfterSeconds > peor.espera)) peor = { c, espera: r.retryAfterSeconds };
  });
  if (!peor) return { permitido: true };
  const { c, espera } = peor as { c: Contador; espera: number };
  return { permitido: false, regla: c.regla, esperaSeg: espera, mensaje: mensajeDeEspera(espera, c.regla) };
}

/**
 * Lo que lee la persona cuando topó: cuánto esperar, en minutos redondeados hacia arriba. Por IP no
 * se le dice «creaste»: detrás de la misma conexión pueden haber sido otros. PURA.
 */
export function mensajeDeEspera(segundos: number, regla: Contador["regla"]): string {
  const min = Math.max(1, Math.ceil(segundos / 60));
  const cuando = min >= 60 ? "en una hora" : min === 1 ? "en un minuto" : `en ${min} minutos`;
  const quien = regla === "huella" ? "Ya creaste varios asistentes de prueba desde este navegador en la última hora." : "Desde esta conexión ya se crearon varios asistentes de prueba en la última hora.";
  return `${quien} Puedes crear otro ${cuando}.`;
}
