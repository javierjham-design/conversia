import { describe, expect, it } from "vitest";
import { leerRetorno, pagoConfirmado } from "./cobros-retorno";

/**
 * Lectura del retorno de la pasarela en /cobros. Los URLs los arma la API por marca
 * (`billingReturnUrls`); acá se fija que la pantalla entienda TODAS las formas en que el
 * cliente puede volver, incluidas las marcas que agregan las pasarelas encima.
 */
describe("leerRetorno", () => {
  it("sin query (o con query ajena) no muestra nada", () => {
    expect(leerRetorno("")).toBeNull();
    expect(leerRetorno("?")).toBeNull();
    expect(leerRetorno("?utm_source=mail")).toBeNull();
  });

  it("los retornos que arma la API para Conversia", () => {
    expect(leerRetorno("?pago=ok")).toBe("pago-ok");
    expect(leerRetorno("?pago=cancelado")).toBe("pago-cancelado");
    expect(leerRetorno("?card=1")).toBe("tarjeta");
  });

  it("tolera la marca que agrega la pasarela sobre el retorno de la marca", () => {
    // Flow/Stripe/Lemon pegan ?paid=1 y el mock ?mock_session=… al successUrl.
    expect(leerRetorno("?pago=ok&paid=1")).toBe("pago-ok");
    expect(leerRetorno("?pago=ok&mock_session=mock_cs_1")).toBe("pago-ok");
    expect(leerRetorno("?pago=cancelado&paid=1")).toBe("pago-cancelado");
  });

  it("reconoce el pago aunque solo venga la marca de la pasarela (retorno de TuBot o manual)", () => {
    expect(leerRetorno("?paid=1")).toBe("pago-ok");
    expect(leerRetorno("?mock_session=mock_cs_1")).toBe("pago-ok");
  });

  it("la tarjeta tiene prioridad: ese retorno hay que confirmarlo contra la API", () => {
    expect(leerRetorno("?card=1&pago=ok")).toBe("tarjeta");
    expect(leerRetorno("?card=1&paid=1")).toBe("tarjeta");
  });

  it("valores inesperados no se interpretan como pago", () => {
    expect(leerRetorno("?pago=")).toBeNull();
    expect(leerRetorno("?pago=rechazado")).toBeNull();
    expect(leerRetorno("?card=0")).toBeNull();
    expect(leerRetorno("?paid=0")).toBeNull();
  });
});

describe("pagoConfirmado — el botón de recarga aparece solo al confirmarse el pago (dueño, 7-dic)", () => {
  const ahora = new Date("2026-12-07T15:00:00Z");
  const hace = (min: number) => ({ id: `f-${min}`, createdAt: new Date(ahora.getTime() - min * 60_000).toISOString() });

  it("sin ninguna factura todavía → esperar", () => {
    expect(pagoConfirmado(null, null, ahora)).toBe(false);
  });
  it("aparece la primera factura mientras espera → confirmado", () => {
    expect(pagoConfirmado(null, hace(0), ahora)).toBe(true);
  });
  it("aparece una factura NUEVA (ya tenía otras) → confirmado", () => {
    expect(pagoConfirmado(hace(40_000), hace(0), ahora)).toBe(true);
  });
  it("el webhook llegó ANTES que el cliente: la factura de hace 1 minuto → confirmado", () => {
    expect(pagoConfirmado(hace(1), hace(1), ahora)).toBe(true);
  });
  it("la última factura es VIEJA (otro pago, otro día) → seguir esperando", () => {
    expect(pagoConfirmado(hace(60 * 24 * 30), hace(60 * 24 * 30), ahora)).toBe(false);
  });
  it("una fecha ilegible no cuenta como reciente", () => {
    expect(pagoConfirmado({ id: "x", createdAt: "?" }, { id: "x", createdAt: "?" }, ahora)).toBe(false);
  });
});
