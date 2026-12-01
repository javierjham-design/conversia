import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DIAS_DE_PRUEBA_POR_DEFECTO, diasDePruebaRestantes, planV2TrialAction } from "./v2-trial-lifecycle";
import { regaloDeBienvenida } from "@conversia/agents";

/**
 * M3.2 — LA PRUEBA VENCE POR PLAZO, no solo al gastar los créditos.
 *
 * El diagnóstico del dueño: «la prueba no vence. El que se registra no tiene ningún apuro en
 * activar». Era literal: la prueba terminaba SOLO al agotar los 200 créditos, así que una cuenta
 * tranquila podía quedarse meses con 180 sin usar y sin ninguna razón para pagar.
 *
 * Ahora termina por lo que ocurra primero: los créditos (con su gracia de 7 días en copiloto, que
 * ya existía) o el plazo. Lo que esta prueba cuida:
 *
 *  1. **El plazo gana sobre la gracia.** Si no, quien gaste sus créditos el último día se llevaría
 *     7 días más de copiloto: «7 días» serían 14.
 *  2. **Una cuenta pausada no se vuelve a tocar.** El tick corre cada hora; sin esta guarda,
 *     levantaría la misma excepción y el mismo aviso 24 veces al día.
 *  3. **Sin sello de inicio no vence nada.** Es lo que protege a las cuentas que YA estaban en
 *     prueba: el tick las estampa al verlas, así reciben sus días completos desde el despliegue y
 *     no desde su registro — contarlo desde el registro le apagaría el bot el mismo día a una
 *     cuenta de hace dos meses, sin aviso y por un cambio nuestro.
 */

const AHORA = new Date("2026-12-10T12:00:00Z");
const haceDias = (d: number) => new Date(AHORA.getTime() - d * 86_400_000).toISOString();

const sana = { now: AHORA, remaining: 180, graceStartedAt: null, paused: false };

describe("el plazo", () => {
  it("con el plazo cumplido, vence — aunque le sobren créditos", () => {
    // Es el caso del diagnóstico: 180 de 200 créditos sin usar y ninguna razón para pagar.
    expect(planV2TrialAction({ ...sana, trialStartedAt: haceDias(7), trialDays: 7 })).toBe("expire");
    expect(planV2TrialAction({ ...sana, trialStartedAt: haceDias(30), trialDays: 7 })).toBe("expire");
  });

  it("dentro del plazo no pasa nada", () => {
    expect(planV2TrialAction({ ...sana, trialStartedAt: haceDias(6), trialDays: 7 })).toBe("none");
    expect(planV2TrialAction({ ...sana, trialStartedAt: haceDias(0), trialDays: 7 })).toBe("none");
  });

  it("el plazo GANA sobre la gracia de los créditos", () => {
    // Sin esto, quien gaste sus créditos el último día se lleva 7 días más de copiloto: la
    // prueba de 7 días duraría 14.
    const gastoTodoAyer = { ...sana, remaining: 0, graceStartedAt: haceDias(1) };
    expect(planV2TrialAction({ ...gastoTodoAyer, trialStartedAt: haceDias(7), trialDays: 7 })).toBe("expire");
  });

  it("el plazo sale del PLAN, no de una constante", () => {
    // Un plan con 14 días de prueba no vence a los 7.
    expect(planV2TrialAction({ ...sana, trialStartedAt: haceDias(10), trialDays: 14 })).toBe("none");
    expect(planV2TrialAction({ ...sana, trialStartedAt: haceDias(15), trialDays: 14 })).toBe("expire");
  });

  it("sin plazo declarado usa el default de 7", () => {
    expect(DIAS_DE_PRUEBA_POR_DEFECTO).toBe(7);
    expect(planV2TrialAction({ ...sana, trialStartedAt: haceDias(8) })).toBe("expire");
    expect(planV2TrialAction({ ...sana, trialStartedAt: haceDias(6) })).toBe("none");
  });

  it("SIN sello de inicio no vence nada", () => {
    // Las cuentas que ya estaban en prueba no tienen sello. Si acá venciera por `createdAt`, el
    // despliegue les apagaría el bot el mismo día.
    expect(planV2TrialAction({ ...sana, trialStartedAt: null, trialDays: 7 })).toBe("none");
    expect(planV2TrialAction({ ...sana, trialStartedAt: undefined, trialDays: 7 })).toBe("none");
  });
});

describe("lo que ya existía sigue igual", () => {
  it("con saldo y sin plazo cumplido, no pasa nada", () => {
    expect(planV2TrialAction({ ...sana, trialStartedAt: haceDias(2), trialDays: 7 })).toBe("none");
  });

  it("se agotaron los créditos → copiloto", () => {
    expect(planV2TrialAction({ ...sana, remaining: 0, trialStartedAt: haceDias(2), trialDays: 7 })).toBe("exhaust");
  });

  it("y a los 7 días de gracia sin activar → pausa", () => {
    expect(planV2TrialAction({ ...sana, remaining: 0, graceStartedAt: haceDias(7), trialStartedAt: haceDias(2), trialDays: 30 })).toBe("pause");
  });

  it("una cuenta YA pausada no se vuelve a tocar", () => {
    // El tick corre cada hora: sin esta guarda levantaría la misma excepción 24 veces al día.
    expect(planV2TrialAction({ ...sana, paused: true, trialStartedAt: haceDias(30), trialDays: 7 })).toBe("none");
    expect(planV2TrialAction({ ...sana, paused: true, remaining: 0, graceStartedAt: haceDias(30) })).toBe("none");
  });
});

describe("los días que le quedan, para el panel y para Convi", () => {
  it("redondea HACIA ARRIBA: a quien le faltan horas se le dice 1 día, no 0", () => {
    // «0 días» suena a vencida, y todavía puede usarla.
    const faltan6Horas = new Date(AHORA.getTime() - (7 * 86_400_000 - 6 * 3_600_000)).toISOString();
    expect(diasDePruebaRestantes({ trialStartedAt: faltan6Horas, trialDays: 7, ahora: AHORA })).toBe(1);
  });

  it("cuenta los días completos", () => {
    expect(diasDePruebaRestantes({ trialStartedAt: haceDias(0), trialDays: 7, ahora: AHORA })).toBe(7);
    expect(diasDePruebaRestantes({ trialStartedAt: haceDias(5), trialDays: 7, ahora: AHORA })).toBe(2);
  });

  it("nunca devuelve un número negativo", () => {
    expect(diasDePruebaRestantes({ trialStartedAt: haceDias(40), trialDays: 7, ahora: AHORA })).toBe(0);
  });

  it("y sin sello no inventa un plazo", () => {
    expect(diasDePruebaRestantes({ trialStartedAt: null, ahora: AHORA })).toBeNull();
  });
});

describe("M3.1 — el regalo de bienvenida sale del catálogo, sin respaldo inventado", () => {
  it("lo lee del plan", () => {
    expect(regaloDeBienvenida({ signupGiftCredits: 200 })).toBe(200);
    expect(regaloDeBienvenida({ signupGiftCredits: 30 })).toBe(30);
  });

  it("y si FALTA devuelve null, en vez de inventar un 30", () => {
    // Era un `|| 30` escrito a mano en la pantalla de créditos: una cuenta de créditos (que
    // regala 200) veía «200 de 30» — una barra pasada de largo, con el total equivocado, y
    // nadie podía saber de dónde salía el 30. Con `null` la pantalla no dibuja la barra: un
    // total equivocado es peor que ninguno, porque el cliente lo cree.
    expect(regaloDeBienvenida({})).toBeNull();
    expect(regaloDeBienvenida(null)).toBeNull();
    expect(regaloDeBienvenida(undefined)).toBeNull();
    expect(regaloDeBienvenida({ signupGiftCredits: 0 })).toBeNull();
    expect(regaloDeBienvenida({ signupGiftCredits: "muchos" })).toBeNull();
  });

  it("redondea hacia abajo: no se regala un crédito fraccionado", () => {
    expect(regaloDeBienvenida({ signupGiftCredits: 30.9 })).toBe(30);
  });
});

describe("el tick: lo que hace al vencer", () => {
  const src = readFileSync(join(__dirname, "v2-trial-lifecycle.ts"), "utf8");

  it("estampa el inicio de la prueba la primera vez que ve la cuenta, y SOLO si falta", () => {
    // Las dos mitades importan, y lo descubrí mutando: con la condición fuera, el sello se
    // reescribía en cada pasada del tick (cada hora) y la prueba no vencía NUNCA. El guardián
    // que solo miraba la asignación no lo cazaba.
    expect(src).toMatch(/if \(typeof conversia\.trialStartedAt !== "string"\) \{[\s\S]{0,200}conversia\.trialStartedAt = now\.toISOString\(\)/);
  });

  it("y ese sello es lo que protege a las cuentas que YA estaban en prueba", () => {
    // Contarlo desde `createdAt` le apagaría el bot el día del despliegue a una cuenta de hace
    // dos meses, sin aviso y por un cambio nuestro.
    expect(src).not.toContain("trialStartedAt: org.createdAt");
    expect(src).not.toMatch(/trialStartedAt[^;]*createdAt/);
  });

  it("el plazo lo lee del PLAN", () => {
    expect(src).toMatch(/trialDays: \(planDeLaOrg\?\.trialDays \?\? 0\) > 0/);
    // `trialDays: 0` significa «sin plazo», no «vence hoy»: un plan de pago lleva 0 y no puede
    // apagarle el bot a quien está pagando.
    expect(src).toContain("? planDeLaOrg!.trialDays : undefined");
  });

  it("al vencer PAUSA y no borra nada", () => {
    expect(src).toContain("conversia.paused = true");
    expect(src).toContain("aiKillSwitch: true");
    expect(src).not.toContain("deleteMany({ where: { organizationId: org.id");
  });

  it("vence el saldo de prueba, pero SOLO los lotes de regalo", () => {
    // Lo que el cliente compró aparte dura un año y es suyo: vencerlo con la prueba sería
    // quedarse con algo que pagó.
    expect(src).toMatch(/source: "bonus"/);
    expect(src).toContain("conversationCreditLot.updateMany");
  });

  it("y el aviso dice que nada se borró y cómo volver", () => {
    expect(src).toMatch(/trial_expired/);
    expect(src).toMatch(/NADA se borró/);
  });
});
