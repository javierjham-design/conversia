import { afterEach, describe, expect, it } from "vitest";
import { contactoDeSoporte } from "./assistant";

/**
 * Hallazgo del dueño: con Convi caído, el mensaje decía "escríbele a soporte"… dentro de la
 * ventana que ES el soporte. Sin número, sin correo, sin botón. Un callejón sin salida en el
 * momento exacto en que algo ya había fallado.
 *
 * La regla que esto fija: SIEMPRE hay un canal, y el canal FUNCIONA.
 *
 * A4 (3-dic-2026): el respaldo sin WhatsApp era `mailto:soporte@conversia.cl`, y conversia.cl NO
 * tiene registro MX: el correo rebotaba. El dueño creía haber pedido ayuda y nadie la recibía.
 * Ahora el respaldo es el formulario de soporte DENTRO del panel, que deja un ticket con código.
 */
const original = process.env.NEXT_PUBLIC_SUPPORT_WHATSAPP;
afterEach(() => {
  if (original === undefined) delete process.env.NEXT_PUBLIC_SUPPORT_WHATSAPP;
  else process.env.NEXT_PUBLIC_SUPPORT_WHATSAPP = original;
});

describe("contactoDeSoporte", () => {
  it("sin WhatsApp configurado cae al formulario del panel, nunca a un correo que rebota", () => {
    delete process.env.NEXT_PUBLIC_SUPPORT_WHATSAPP;
    const c = contactoDeSoporte();
    expect(c.canal).toBe("ticket");
    expect(JSON.stringify(c)).not.toMatch(/mailto:|@conversia\.cl/);
    expect(c.etiqueta.length).toBeGreaterThan(0);
  });

  it("con WhatsApp configurado, ese es el canal", () => {
    process.env.NEXT_PUBLIC_SUPPORT_WHATSAPP = "56912345678";
    const c = contactoDeSoporte();
    expect(c.canal).toBe("whatsapp");
    expect(c.url).toContain("https://wa.me/56912345678");
  });

  it("un número escrito con + o espacios igual arma un enlace válido", () => {
    process.env.NEXT_PUBLIC_SUPPORT_WHATSAPP = "+56 9 1234 5678";
    expect(contactoDeSoporte().url).toContain("https://wa.me/56912345678");
  });

  it("el contexto viaja escapado en el mensaje (no rompe la URL)", () => {
    process.env.NEXT_PUBLIC_SUPPORT_WHATSAPP = "56912345678";
    const c = contactoDeSoporte("Convi no responde (estaba en /cobros)");
    expect(c.url).toContain(encodeURIComponent("Convi no responde (estaba en /cobros)"));
    expect(c.url).not.toContain(" ");
  });

  it("pase lo que pase hay un canal utilizable: WhatsApp o el formulario", () => {
    for (const wa of ["", "56912345678"]) {
      if (wa) process.env.NEXT_PUBLIC_SUPPORT_WHATSAPP = wa;
      else delete process.env.NEXT_PUBLIC_SUPPORT_WHATSAPP;
      const c = contactoDeSoporte();
      if (c.canal === "whatsapp") expect(c.url).toMatch(/^https:\/\/wa\.me\//);
      else expect(c.canal).toBe("ticket");
    }
  });
});
