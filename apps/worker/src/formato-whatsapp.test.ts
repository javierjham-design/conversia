import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { formatoWhatsapp } from "./formato-whatsapp";

/** 28 mensajes con `**` literales en 12 de 15 negocios (prueba funcional del 3-dic-2026). */
describe("formatoWhatsapp", () => {
  it.each([
    ["Tu cita quedó para el **martes 8 a las 10:30**.", "Tu cita quedó para el *martes 8 a las 10:30*."],
    ["Aquí tienes el link: [Pagar Membresía](https://sandbox.flow.cl/app/web/pay.php?token=abc).", "Aquí tienes el link: Pagar Membresía: https://sandbox.flow.cl/app/web/pay.php?token=abc"],
    ["[https://conversia.cl](https://conversia.cl)", "https://conversia.cl"],
    ["### Horarios\n- 09:00", "*Horarios*\n- 09:00"],
    ["__importante__", "_importante_"],
  ])("%j", (entra, sale) => {
    expect(formatoWhatsapp(entra)).toBe(sale);
  });

  it.each([
    ["Paga aquí: https://www.flow.cl/app/web/pay.php?token=A1B2.", "Paga aquí: https://www.flow.cl/app/web/pay.php?token=A1B2"],
    ["Link: https://www.flow.cl/x?token=A1B2, y me avisas", "Link: https://www.flow.cl/x?token=A1B2 y me avisas"],
    ["Link: https://www.flow.cl/x?token=A1B2!\nGracias", "Link: https://www.flow.cl/x?token=A1B2\nGracias"],
  ])("el link de pago nunca queda con puntuación pegada: %j", (entra, sale) => {
    expect(formatoWhatsapp(entra)).toBe(sale);
  });

  it("la puntuación DENTRO de la URL no se toca", () => {
    for (const t of ["https://www.flow.cl/app/web/pay.php?token=a.b-c", "ver https://conversia.cl/precios?plan=x&y=1 hoy"]) {
      expect(formatoWhatsapp(t)).toBe(t);
    }
  });

  it("lo que ya es de WhatsApp o no es Markdown queda igual", () => {
    for (const t of ["*ya en negrita*", "precio: $35.000", "Paga en https://sandbox.flow.cl/x?token=a_b-c", "2 * 3 = 6", ""]) {
      expect(formatoWhatsapp(t)).toBe(t);
    }
  });

  it("el turno lo aplica antes de guardar la respuesta (después de fijar el link exacto)", () => {
    const src = readFileSync(join(__dirname, "agent-turn.ts"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
    const link = src.indexOf("result.reply = conLinksDePagoExactos(");
    const formato = src.indexOf("result.reply = formatoWhatsapp(result.reply)");
    expect(link).toBeGreaterThan(-1);
    expect(formato).toBeGreaterThan(link);
  });
});
