import { describe, expect, it } from "vitest";
import {
  DIAS_PARA_RECLAMAR,
  PREFIJO_ORDEN_PRECOMPRA,
  enmascararCorreo,
  explicarCompraInvalida,
  nuevoTokenDeCompra,
  ordenDeCompra,
  puedeReclamarse,
  recordatorioQueToca,
  vencimientoDeLaCompra,
} from "../src/public/compra-previa";

/**
 * PAGAR ANTES DE TENER CUENTA.
 *
 * Alguien paga $74.990 en `/precios` y vuelve después con un token a crear su cuenta. Las dos
 * formas de equivocarse acá cuestan plata de verdad, y en direcciones opuestas:
 *
 *   - **Dejar pasar un token ya usado** regala un plan trimestral completo, y se puede repetir.
 *   - **Rechazar uno válido** deja a alguien que PAGÓ sin cuenta, sin saber si perdió su plata, y
 *     escribiendo a soporte con razón.
 *
 * Por eso la regla es pura y se prueba con fixtures, en vez de confiar en que el camino de
 * registro la aplique bien.
 */

const AHORA = new Date("2026-12-15T12:00:00.000Z");
const enDias = (d: number) => new Date(AHORA.getTime() + d * 86_400_000);

const pagada = { status: "PAID", expiresAt: enDias(20), registeredOrgId: null as string | null };

describe("¿se puede crear una cuenta con este token?", () => {
  it("pagada, vigente y sin usar: sí", () => {
    expect(puedeReclamarse(pagada, AHORA)).toEqual({ ok: true });
  });

  it("un token que no existe: no", () => {
    expect(puedeReclamarse(null, AHORA)).toEqual({ ok: false, motivo: "no_existe" });
    expect(puedeReclamarse(undefined, AHORA)).toEqual({ ok: false, motivo: "no_existe" });
  });

  it("todavía sin pagar: no", () => {
    // El pago puede tardar unos minutos en confirmarse; el mensaje tiene que decirlo así.
    expect(puedeReclamarse({ ...pagada, status: "PENDING" }, AHORA)).toEqual({ ok: false, motivo: "sin_pagar" });
    expect(puedeReclamarse({ ...pagada, status: "REFUND_REQUESTED" }, AHORA)).toEqual({ ok: false, motivo: "sin_pagar" });
  });

  it("YA USADA: no, ni por estado ni por la organización ya creada", () => {
    // Las dos señales se miran: si el estado quedara desincronizado por un fallo a mitad de
    // camino, `registeredOrgId` sigue siendo la prueba de que esa compra ya dio una cuenta.
    expect(puedeReclamarse({ ...pagada, status: "REGISTERED" }, AHORA)).toEqual({ ok: false, motivo: "ya_usada" });
    expect(puedeReclamarse({ ...pagada, registeredOrgId: "org1" }, AHORA)).toEqual({ ok: false, motivo: "ya_usada" });
  });

  it("«ya usada» gana sobre «vencida»", () => {
    // Una compra usada también termina venciendo. Decirle «venció» a quien ya tiene su cuenta lo
    // manda a pedir la devolución de algo que sí recibió.
    const usadaYvencida = { status: "REGISTERED", expiresAt: enDias(-1), registeredOrgId: "org1" };
    expect(puedeReclamarse(usadaYvencida, AHORA)).toEqual({ ok: false, motivo: "ya_usada" });
  });

  it("vencida: no, y el mensaje dice que NO perdió su plata", () => {
    const r = puedeReclamarse({ ...pagada, expiresAt: enDias(-1) }, AHORA);
    expect(r).toEqual({ ok: false, motivo: "vencida" });
    expect(explicarCompraInvalida("vencida")).toMatch(/No perdiste tu plata/i);
  });

  it("el borde exacto del vencimiento no deja pasar", () => {
    // Igual al instante de vencimiento ya es tarde: un `<` dejaría una ventana de un tick.
    expect(puedeReclamarse({ ...pagada, expiresAt: AHORA }, AHORA).ok).toBe(false);
    expect(puedeReclamarse({ ...pagada, expiresAt: new Date(AHORA.getTime() + 1) }, AHORA).ok).toBe(true);
  });

  it("cada mensaje dice si su plata está en juego", () => {
    // Es lo primero que piensa alguien que pagó y se encuentra con un error.
    for (const m of ["no_existe", "sin_pagar", "ya_usada", "vencida"] as const) {
      const msg = explicarCompraInvalida(m);
      expect(msg.length, m).toBeGreaterThan(40);
      expect(msg, m).toMatch(/escríbenos|entra con tu correo/i);
    }
  });
});

describe("el token y la orden", () => {
  it("el token son 32 bytes en hexa, y no se repite", () => {
    const a = nuevoTokenDeCompra();
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(new Set(Array.from({ length: 50 }, nuevoTokenDeCompra)).size).toBe(50);
  });

  it("la orden lleva el prefijo que el webhook reconoce", () => {
    expect(ordenDeCompra(nuevoTokenDeCompra()).startsWith(PREFIJO_ORDEN_PRECOMPRA)).toBe(true);
  });

  it("y NO lleva el token completo", () => {
    // El `commerceOrder` viaja por la pasarela, aparece en sus paneles y en los correos que ella
    // manda. El token entero es la llave para reclamar un plan pagado.
    const t = nuevoTokenDeCompra();
    const orden = ordenDeCompra(t);
    expect(orden).not.toContain(t);
    expect(orden).toContain(t.slice(0, 12));
  });

  it("la orden no choca con los otros prefijos del sistema", () => {
    // `rec-` son las recargas y `sub-`/`tubot-` las suscripciones. Un prefijo compartido haría
    // que el webhook tomara el camino equivocado.
    const orden = ordenDeCompra(nuevoTokenDeCompra());
    expect(orden.startsWith("rec-")).toBe(false);
    expect(orden.startsWith("tubot-")).toBe(false);
  });

  it("vence a los 30 días", () => {
    expect(DIAS_PARA_RECLAMAR).toBe(30);
    expect(vencimientoDeLaCompra(AHORA).getTime() - AHORA.getTime()).toBe(30 * 86_400_000);
  });
});

describe("el correo enmascarado", () => {
  it("deja reconocer el propio sin exponerlo", () => {
    expect(enmascararCorreo("juan.perez@gmail.com")).toBe("j••••••••z@gmail.com");
    expect(enmascararCorreo("ana@clinica.cl")).toBe("a•a@clinica.cl");
  });

  it("no revela el largo exacto de un usuario largo", () => {
    // Si los puntos fueran uno por letra, el largo del usuario quedaría a la vista. Se topan en
    // ocho: un usuario de 10 letras y otro de 26 se enmascaran con la misma cantidad.
    const puntos = (s: string) => (s.match(/•/g) ?? []).length;
    expect(puntos(enmascararCorreo("abcdefghij@x.cl"))).toBe(8);
    expect(puntos(enmascararCorreo("abcdefghijklmnopqrstuvwxyz@x.cl"))).toBe(8);
    // Y el usuario corto sí usa menos, porque ahí no hay largo que esconder.
    expect(puntos(enmascararCorreo("abcd@x.cl"))).toBe(2);
  });

  it("aguanta basura sin filtrar nada", () => {
    expect(enmascararCorreo("sinarroba")).toBe("•••");
    expect(enmascararCorreo("")).toBe("•••");
    expect(enmascararCorreo("a@b.cl")).toBe("a•@b.cl");
  });
});

describe("los recordatorios de «pagaste y no creaste la cuenta»", () => {
  const pagadaEn = new Date("2026-12-01T00:00:00.000Z");
  const horasDespues = (h: number) => new Date(pagadaEn.getTime() + h * 3_600_000);

  it("a las 24 h, el de 24 h", () => {
    expect(recordatorioQueToca({ pagadaEn, ahora: horasDespues(24), yaEnviados: [] })).toBe("24h");
    expect(recordatorioQueToca({ pagadaEn, ahora: horasDespues(23), yaEnviados: [] })).toBeNull();
  });

  it("a los 7 días, el de 7 días", () => {
    expect(recordatorioQueToca({ pagadaEn, ahora: horasDespues(7 * 24), yaEnviados: ["24h"] })).toBe("7d");
  });

  it("no repite uno ya enviado", () => {
    // El job corre todos los días: sin esto, el mismo recordatorio sale cada día.
    expect(recordatorioQueToca({ pagadaEn, ahora: horasDespues(48), yaEnviados: ["24h"] })).toBeNull();
    expect(recordatorioQueToca({ pagadaEn, ahora: horasDespues(10 * 24), yaEnviados: ["24h", "7d"] })).toBeNull();
  });

  it("si se pasaron los dos hitos sin avisar, manda el ÚLTIMO, no los dos", () => {
    // Una cuenta que estuvo diez días sin mirarse no tiene que recibir dos correos seguidos.
    expect(recordatorioQueToca({ pagadaEn, ahora: horasDespues(10 * 24), yaEnviados: [] })).toBe("7d");
  });

  it("sin fecha de pago no hay recordatorio que mandar", () => {
    expect(recordatorioQueToca({ pagadaEn: null, ahora: horasDespues(48), yaEnviados: [] })).toBeNull();
    expect(recordatorioQueToca({ pagadaEn: undefined, ahora: horasDespues(48), yaEnviados: [] })).toBeNull();
  });
});
