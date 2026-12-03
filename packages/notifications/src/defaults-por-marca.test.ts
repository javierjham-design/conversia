import { describe, expect, it } from "vitest";
import { getEvent, NOTIF_EVENTS } from "./catalog.js";
import { defaultChannelsFor, resolveEnabledChannels } from "./prefs.js";

/**
 * A5 — LOS AVISOS QUE IMPORTAN LE LLEGAN A UN DUEÑO DE CONVERSIA SIN QUE TENGA QUE ACTIVAR NADA.
 *
 * `credits.low`, `credits.grace`, `ai.escalation` y `conversation.unanswered` iban por panel y
 * push. El panel de Conversia no tenía dónde mostrar los avisos, y el push es un paso OPCIONAL del
 * montaje: en la práctica, a un dueño de Conversia le llegaban solo si había activado el push en
 * algún aparato. Quedarse sin saldo apaga el bot; un cliente pasado a una persona espera.
 */

const IMPORTANTES = ["credits.low", "credits.grace", "ai.escalation", "conversation.unanswered"];

describe("Conversia — los avisos importantes salen por defecto", () => {
  it("van al panel (que ahora tiene su campana) y por correo donde el catálogo lo admite", () => {
    for (const key of IMPORTANTES) {
      const ev = getEvent(key)!;
      const canales = resolveEnabledChannels(ev, {}, "conversia");
      expect(canales, `${key}: sin panel`).toContain("in_app");
      if (ev.channels.includes("email")) expect(canales, `${key}: el catálogo admite correo y no sale por correo`).toContain("email");
    }
  });

  it("TuBot queda EXACTAMENTE como estaba", () => {
    for (const ev of NOTIF_EVENTS) {
      expect(defaultChannelsFor(ev, "tubot"), ev.key).toEqual(ev.defaultChannels);
      expect(defaultChannelsFor(ev, null), ev.key).toEqual(ev.defaultChannels);
    }
  });

  it("lo que el dueño apagó a mano se respeta también en Conversia", () => {
    const ev = getEvent("credits.low")!;
    expect(resolveEnabledChannels(ev, { matrix: { "credits.low": { email: false } } }, "conversia")).not.toContain("email");
  });

  it("ninguna marca enciende por defecto un canal que el evento no admite", () => {
    for (const ev of NOTIF_EVENTS) {
      for (const lista of Object.values(ev.defaultChannelsPorMarca ?? {})) {
        for (const c of lista ?? []) expect(ev.channels, `${ev.key}: ${c}`).toContain(c);
      }
    }
  });
});
