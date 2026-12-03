import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { conLinksDePagoExactos, linksDePagoDelTurno } from "./link-de-pago-exacto";

/**
 * Visto con IA real el 3-dic-2026: el modelo reescribió el link de Flow con UNA letra cambiada en
 * el token y el pago del cliente nunca se registró.
 */

const REAL = "https://sandbox.flow.cl/app/web/pay.php?token=simtok.eyJjb21tZXJjZU9yZGVyIjoiY3AtMThyZDQ1LW14NzVnbDNqLWRpbmMiLCJhbW91bnQiOjM1MDAwLCJzdGF0dXMiOjJ9";
const CORRUPTO = "https://sandbox.flow.cl/app/web/pay.php?token=simtok.eyJjb21tZXJjZU9yZGVyIjoiY3AtMThyZDQ1LW14NzVnbHNqLWRpbmMiLCJhbW91bnQiOjM1MDAwLCJzdGF0dXMiOjJ9";

const evento = (out: unknown, isError = false) => ({ name: "enviarLinkDePago", output: JSON.stringify(out), isError });

describe("los links del turno salen de la herramienta", () => {
  it("toma la url de un cobro exitoso", () => {
    expect(linksDePagoDelTurno([evento({ ok: true, url: REAL })])).toEqual([REAL]);
  });

  it("ignora cobros rechazados, errores y otras herramientas", () => {
    expect(
      linksDePagoDelTurno([
        evento({ ok: false, error: "El monto no coincide" }),
        evento({ ok: true, url: REAL }, true),
        { name: "getServices", output: JSON.stringify({ ok: true, url: REAL }) },
      ]),
    ).toEqual([]);
  });
});

describe("la respuesta lleva el link EXACTO", () => {
  it("EL DEFECTO: un link reescrito con una letra cambiada se reemplaza por el real", () => {
    const r = conLinksDePagoExactos(`Aquí tienes el link: [Pagar](${CORRUPTO}). ¡Gracias!`, [REAL]);
    expect(r).toContain(REAL);
    expect(r).not.toContain(CORRUPTO);
    expect(r).toBe(`Aquí tienes el link: [Pagar](${REAL}). ¡Gracias!`);
  });

  it("si el modelo no escribió el link, se agrega al final", () => {
    expect(conLinksDePagoExactos("Listo, te envío el link para pagar.", [REAL])).toBe(`Listo, te envío el link para pagar.\n\nLink de pago: ${REAL}`);
  });

  it("también corrige links de Getnet y de Flow de producción", () => {
    expect(conLinksDePagoExactos("Paga en https://checkout.getnet.cl/session/123abc", ["https://checkout.getnet.cl/session/999zzz"])).toBe(
      "Paga en https://checkout.getnet.cl/session/999zzz",
    );
    expect(conLinksDePagoExactos("Paga en https://www.flow.cl/app/web/pay.php?token=x", ["https://www.flow.cl/app/web/pay.php?token=y"])).toBe(
      "Paga en https://www.flow.cl/app/web/pay.php?token=y",
    );
  });

  it("sin cobro en el turno no toca nada (ni los links de otros sitios)", () => {
    const t = "Mira nuestra web https://conversia.cl/precios";
    expect(conLinksDePagoExactos(t, [])).toBe(t);
    expect(conLinksDePagoExactos(t, [REAL])).toBe(`${t}\n\nLink de pago: ${REAL}`);
  });
});

describe("el turno lo usa antes de guardar la respuesta", () => {
  it("agent-turn corrige el texto con los links de la herramienta", () => {
    const src = readFileSync(join(__dirname, "agent-turn.ts"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
    expect(src).toMatch(/result\.reply = conLinksDePagoExactos\(result\.reply, linksDePagoDelTurno\(result\.toolEvents\)\)/);
  });
});
