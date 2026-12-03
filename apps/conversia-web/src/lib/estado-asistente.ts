/**
 * ¿RESPONDE ALGUIEN SOLO? — el estado REAL del asistente, para no decir «al día» cuando nadie
 * está contestando.
 *
 * El defecto (3-dic-2026): con tres clientes escribiendo y NINGÚN asistente publicado, «Hoy»
 * decía «Tu asistente está al día. Nada pendiente» (contaba solo las conversaciones en estado
 * PENDING) y el chat decía «IA activa» al lado de «Agente: Sin agente». Las dos cosas a la vez
 * no pueden ser ciertas: el bot solo contesta si hay un agente ACTIVO con una versión
 * PUBLICADA, sea el de la conversación o el que el canal tiene por defecto (así lo resuelve el
 * worker en `agent-turn.ts`). Todo lo de acá es puro y se prueba con tablas.
 */

export type AgenteResumen = { id?: string; name?: string; active?: boolean; publishedVersion?: unknown };
export type CanalResumen = { id?: string; status?: string; defaultAgentId?: string | null };

export type EstadoAsistente = "comprobando" | "sin_publicar" | "sin_canal" | "activo";

/** `null` en cualquiera de las dos = todavía no llegó la respuesta. */
export function estadoDelAsistente(agentes: AgenteResumen[] | null, canales: CanalResumen[] | null): EstadoAsistente {
  if (agentes === null || canales === null) return "comprobando";
  const publicado = agentes.some((a) => a.active === true && a.publishedVersion != null && a.publishedVersion !== false);
  if (!publicado) return "sin_publicar";
  const canal = canales.some((c) => (c.status ?? "").toLowerCase() === "active");
  if (!canal) return "sin_canal";
  return "activo";
}

export type Tono = "ok" | "warn" | "dim";

/** Lo que dice «Hoy» según el estado y cuántos clientes esperan respuesta. */
export function textosDeHoy(
  estado: EstadoAsistente,
  esperando: number,
): { pastilla: string; tono: Tono; vacio: string; aviso: string | null } {
  switch (estado) {
    case "comprobando":
      return { pastilla: "Comprobando asistente…", tono: "dim", vacio: "Revisando tus conversaciones…", aviso: null };
    case "activo":
      return {
        pastilla: "Asistente activo",
        tono: "ok",
        vacio: "Tu asistente está al día. Nada pendiente.",
        aviso: null,
      };
    case "sin_publicar":
      return {
        pastilla: "Tu asistente no está publicado",
        tono: "warn",
        vacio: "Nadie espera respuesta. Ojo: tu asistente todavía no está publicado, así que no contesta solo.",
        aviso:
          esperando > 0
            ? "Tu asistente todavía no está publicado: nadie les contesta solo. Respóndeles tú."
            : null,
      };
    case "sin_canal":
      return {
        pastilla: "Falta conectar tu WhatsApp",
        tono: "warn",
        vacio: "Nadie espera respuesta. Conecta tu WhatsApp para que tu asistente empiece a contestar.",
        aviso: esperando > 0 ? "Tu asistente no tiene un canal conectado: respóndeles tú." : null,
      };
  }
}

/**
 * El estado de la IA EN UN CHAT. «IA activa» solo si de verdad hay un agente que va a
 * contestar: el de la conversación o, si no tiene, el del canal — y publicado.
 */
export function estadoIADelChat(input: {
  aiEnabled: boolean;
  activeAgentId: string | null;
  /** Agente por defecto del canal por el que entró la conversación. */
  agenteDelCanal: string | null;
  /** Ids de los agentes ACTIVOS y PUBLICADOS de la cuenta. `null` = aún no se sabe. */
  publicados: Set<string> | null;
}): { texto: string; tono: "acento" | "warn" | "dim"; agenteEfectivo: string | null } {
  if (!input.aiEnabled) return { texto: "Manual", tono: "dim", agenteEfectivo: null };
  const efectivo = input.activeAgentId ?? input.agenteDelCanal;
  // Mientras no se sabe, no se afirma nada que pueda ser falso.
  if (input.publicados === null) return { texto: "IA", tono: "dim", agenteEfectivo: efectivo };
  if (efectivo && input.publicados.has(efectivo)) return { texto: "IA activa", tono: "acento", agenteEfectivo: efectivo };
  return { texto: "Nadie responde solo", tono: "warn", agenteEfectivo: null };
}
