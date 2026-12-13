import { createHash, randomBytes } from "node:crypto";
import IORedis from "ioredis";
import { getEnv } from "@conversia/config";

/**
 * EL OAUTH DE META QUEDA LIGADO AL NAVEGADOR QUE LO PIDIÓ (prelanzamiento, 12-dic-2026).
 *
 * El `state` firmado decía de qué organización era, pero nada impedía que lo completara OTRA
 * persona: alguien con cuenta podía generar su URL de autorización y hacer que un tercero la
 * abriera y aceptara, y el token de ese tercero quedaba guardado en la organización del primero.
 *
 * Ahora `authorize` genera un NONCE aleatorio de un solo uso: se lo entrega SOLO al panel que lo
 * pidió (con la sesión de ese usuario) y en el `state` viaja su sha256. Al volver de Meta, el
 * panel completa la conexión mandando el nonce con SU sesión; el servidor exige que el hash calce
 * con el del `state`, que la clave exista en Redis y que sea de esa misma organización y usuario,
 * y la BORRA antes de canjear el código. Un enlace de autorización ajeno no sirve: el navegador de
 * quien lo abre no tiene el nonce.
 *
 * POR QUÉ NO UNA COOKIE (como pedía el documento): el panel (`app.conversia.cl`) y la API
 * (`*.up.railway.app`) son sitios distintos, así que una cookie puesta desde un `fetch` del panel es
 * de TERCEROS. Safari —todos los iPhone— y Firefox la bloquean o la parten, y Chrome la bloquea en
 * incógnito: el OAuth habría quedado roto para buena parte de los clientes. El nonce en el panel no
 * depende de cookies de terceros.
 */
export const VIGENCIA_NONCE_SEGUNDOS = 600;

export interface ClaveOAuth {
  orgId: string;
  userId: string;
  brand: string;
}

export function nuevoNonce(): string {
  return randomBytes(32).toString("base64url");
}

export function hashDelNonce(nonce: string): string {
  return createHash("sha256").update(String(nonce)).digest("hex");
}

/**
 * Con `REDIS_URL`, Redis es la ÚNICA fuente: guardar y tomar pasan por ahí (con varias instancias, una
 * copia en memoria permitiría usar el mismo nonce dos veces). Si Redis no guarda, `guardar` FALLA y
 * `authorize` le pide al cliente reintentar: seguir con un nonce que no quedó guardado solo serviría
 * para que la vuelta terminara «vencida». Sin `REDIS_URL` (desarrollo y tests), memoria.
 *
 * El cliente conecta al crearse y encola mientras conecta: con `lazyConnect` y la cola apagada, las
 * peticiones que llegaban mientras se abría la conexión se rechazaban, y la primera conexión con Meta
 * después de cada reinicio de la API terminaba «inválida» (lo destapó la prueba de carga e4).
 */
class AlmacenDeNonces {
  private redis: IORedis | null = null;
  private memoria = new Map<string, { clave: ClaveOAuth; vence: number }>();
  private soloMemoria = false;

  private cliente(): IORedis | null {
    if (this.soloMemoria) return null;
    if (this.redis) return this.redis;
    const url = getEnv().REDIS_URL;
    if (!url) return null;
    this.redis = new IORedis(url, { maxRetriesPerRequest: 2 });
    this.redis.on("error", () => undefined);
    return this.redis;
  }

  private clave(hash: string): string {
    return `oauth:meta:${hash}`;
  }

  async guardar(hash: string, valor: ClaveOAuth): Promise<void> {
    const r = this.cliente();
    if (!r) {
      this.memoria.set(hash, { clave: valor, vence: Date.now() + VIGENCIA_NONCE_SEGUNDOS * 1000 });
      return;
    }
    await r.set(this.clave(hash), JSON.stringify(valor), "EX", VIGENCIA_NONCE_SEGUNDOS);
  }

  /** Lee y BORRA en una sola operación (GETDEL): dos vueltas con el mismo nonce, solo una sirve. */
  async tomar(hash: string): Promise<ClaveOAuth | null> {
    const r = this.cliente();
    if (!r) {
      const enMemoria = this.memoria.get(hash);
      this.memoria.delete(hash);
      return enMemoria && enMemoria.vence > Date.now() ? enMemoria.clave : null;
    }
    const crudo = await r.getdel(this.clave(hash)).catch(() => null);
    return crudo ? (JSON.parse(crudo) as ClaveOAuth) : null;
  }

  /** Solo para tests. */
  _limpiar(): void {
    this.memoria.clear();
  }

  /** Solo para tests: sin Redis (en CI no hay, y `REDIS_URL` tiene un valor por omisión). */
  _soloEnMemoria(): void {
    this.soloMemoria = true;
  }
}

export const noncesOAuth = new AlmacenDeNonces();

/**
 * ¿Este nonce completa este `state`, para esta organización y este usuario? PURA sobre lo ya leído.
 * Devuelve el motivo del rechazo (para el registro, nunca para el cliente) o `null` si vale.
 */
export function motivoDeRechazo(input: {
  hashDelState: string | undefined;
  nonce: string;
  clave: ClaveOAuth | null;
  orgDelState: string;
  orgDeLaSesion: string;
  userDeLaSesion: string;
}): string | null {
  if (!input.hashDelState) return "state sin nonce";
  if (hashDelNonce(input.nonce) !== input.hashDelState) return "el nonce no calza con el state";
  if (!input.clave) return "nonce vencido, ya usado o inexistente";
  if (input.orgDelState !== input.orgDeLaSesion || input.clave.orgId !== input.orgDeLaSesion) return "otra organización";
  if (input.clave.userId !== input.userDeLaSesion) return "otro usuario";
  return null;
}
