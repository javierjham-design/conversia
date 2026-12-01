import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CONVERSIONES_POR_DEFECTO,
  ORIGENES_DE_CONVERSIA,
  puedeEnviarAlgo,
  reglasAlGuardar,
} from "@conversia/agents";

/* ¿LA MEDICIÓN DEL CLIENTE DE VERDAD ENVÍA ALGO?
 *
 * El cliente conecta su conjunto de datos y su token (tarjeta «Medición de anuncios»), pero el
 * envío lo decide una lista de reglas `origen → evento`: `emitPlatformEvent` solo encola si
 * alguna regla ACTIVA coincide con el hecho que pasó.
 *
 * El 1-dic-2026 esas reglas eran las del mundo CRM (`lead.created`,
 * `lead.status_changed:schedule`), que en una cuenta de Conversia —donde el cliente llega por
 * WhatsApp— no ocurren nunca; la única que sí ocurre, `appointment.created`, venía APAGADA. El
 * cliente pegaba sus datos, marcaba la casilla, la tarjeta decía «midiendo», el botón de prueba
 * respondía OK (va en modo directo y se saltea las reglas) y no salía una sola conversión.
 *
 * Lo que estas pruebas sostienen no es la fórmula sino la propiedad: encendido ⇒ puede enviar. */

const RAIZ = join(__dirname, "..", "..", "..");
const leer = (...p: string[]) => readFileSync(join(RAIZ, ...p), "utf8");

describe("qué conversiones son las del chat", () => {
  it("las que se activan solas son hechos que esta plataforma produce", () => {
    // El defecto entero fue una lista por defecto de hechos que nunca pasan. Si alguien agrega
    // una conversión que la plataforma no emite, vuelve el silencio con sello verde.
    for (const r of CONVERSIONES_POR_DEFECTO) {
      expect(ORIGENES_DE_CONVERSIA as readonly string[]).toContain(r.source);
    }
  });

  it("y nacen ENCENDIDAS: una regla apagada es lo mismo que no tenerla", () => {
    expect(CONVERSIONES_POR_DEFECTO.length).toBeGreaterThan(0);
    for (const r of CONVERSIONES_POR_DEFECTO) expect(r.active).toBe(true);
  });

  it("están el primer mensaje y la reserva, con los nombres que Meta espera", () => {
    const porOrigen = new Map(CONVERSIONES_POR_DEFECTO.map((r) => [r.source, r.dest]));
    expect(porOrigen.get("conversation.started")).toBe("Lead");
    expect(porOrigen.get("appointment.created")).toBe("Schedule");
  });

  it("NINGUNA regla del CRM entra por defecto: en conversia no se dispara jamás", () => {
    const origenes = CONVERSIONES_POR_DEFECTO.map((r) => r.source);
    expect(origenes).not.toContain("lead.created");
    expect(origenes.some((s) => s.startsWith("lead.status_changed"))).toBe(false);
  });
});

describe("¿puede enviar algo?", () => {
  it("una lista vacía no puede: es el caso del cliente que solo pegó su token", () => {
    expect(puedeEnviarAlgo([])).toBe(false);
    expect(puedeEnviarAlgo(null)).toBe(false);
    expect(puedeEnviarAlgo(undefined)).toBe(false);
  });

  it("las reglas del CRM tampoco: existen, están activas y no ocurren nunca", () => {
    // Es EXACTAMENTE lo que devolvía la pantalla y lo que el cliente guardaba sin tocar.
    expect(
      puedeEnviarAlgo([
        { source: "lead.created", dest: "Lead", active: true },
        { source: "lead.status_changed:schedule", dest: "Schedule", active: true },
      ]),
    ).toBe(false);
  });

  it("una regla del chat APAGADA no cuenta", () => {
    expect(puedeEnviarAlgo([{ source: "conversation.started", dest: "Lead", active: false }])).toBe(false);
  });

  it("basta UNA del chat activa", () => {
    expect(puedeEnviarAlgo([{ source: "appointment.created", dest: "Schedule", active: true }])).toBe(true);
  });
});

describe("qué se guarda al encender", () => {
  it("encendida y muda: se COMPLETA con las conversiones del chat", () => {
    const r = reglasAlGuardar({ reglas: [], activa: true });
    expect(puedeEnviarAlgo(r)).toBe(true);
    expect(r.map((x) => x.source).sort()).toEqual(["appointment.created", "conversation.started"]);
  });

  it("apagada: NO se agrega nada (dos casillas marcadas que no hacen nada es peor)", () => {
    expect(reglasAlGuardar({ reglas: [], activa: false })).toEqual([]);
  });

  it("no PISA lo que el cliente ya tenía: las del CRM siguen ahí", () => {
    const previas = [{ source: "lead.created", dest: "Lead", active: true }];
    const r = reglasAlGuardar({ reglas: previas, activa: true });
    expect(r).toContainEqual(previas[0]);
    expect(puedeEnviarAlgo(r)).toBe(true);
  });

  it("y lo que el cliente APAGÓ a propósito se queda apagado", () => {
    const previas = [
      { source: "conversation.started", dest: "Lead", active: false },
      { source: "appointment.created", dest: "Schedule", active: true },
    ];
    const r = reglasAlGuardar({ reglas: previas, activa: true });
    expect(r.find((x) => x.source === "conversation.started")?.active).toBe(false);
    expect(r).toHaveLength(2);
  });

  it("apagada a mano Y muda: se completa lo que falta SIN reencender la que apagó", () => {
    // El caso que de verdad distingue «¿existe la regla?» de «¿está activa?». Arriba la cuenta
    // ya podía enviar (la reserva estaba encendida), así que el completado ni corría y la
    // diferencia quedaba tapada: una mutación que construía la lista de origenes ya presentes
    // mirando solo los ACTIVOS pasaba las pruebas igual.
    //
    // Acá la medición está encendida y muda, o sea el completado SÍ corre, y el cliente había
    // apagado el primer mensaje a propósito. Reencendérselo es discutirle su decisión en
    // silencio — y encima en cada guardado, así que no podría apagarlo nunca.
    const r = reglasAlGuardar({
      reglas: [{ source: "conversation.started", dest: "Lead", active: false }],
      activa: true,
    });
    expect(r.filter((x) => x.source === "conversation.started")).toHaveLength(1);
    expect(r.find((x) => x.source === "conversation.started")?.active).toBe(false);
    // Y la medición deja de estar muda por la OTRA, que sí faltaba.
    expect(r.find((x) => x.source === "appointment.created")?.active).toBe(true);
    expect(puedeEnviarAlgo(r)).toBe(true);
  });

  it("no duplica: guardar dos veces deja una sola regla por origen", () => {
    const una = reglasAlGuardar({ reglas: [], activa: true });
    const dos = reglasAlGuardar({ reglas: una, activa: true });
    expect(dos).toHaveLength(una.length);
    expect(new Set(dos.map((r) => r.source)).size).toBe(dos.length);
  });

  it("ignora basura sin reventar (una fila vieja sin `source`)", () => {
    const r = reglasAlGuardar({ reglas: [{ dest: "Lead" } as never, null as never], activa: true });
    expect(puedeEnviarAlgo(r)).toBe(true);
  });
});

describe("el identificador del clic viaja hasta Meta", () => {
  const capi = leer("apps", "worker", "src", "capi.ts");
  const payload = leer("apps", "worker", "src", "capi-payload.ts");

  it("el contacto se lee CON su ctwaClid", () => {
    // Sin esto el evento sale con el teléfono hasheado y nada más: Meta reconoce a la persona
    // pero no el clic que la trajo, así que la conversión no se atribuye a ninguna campaña y el
    // anuncio del cliente nunca aprende de ella.
    const select = capi.match(/tx\.contact\.findUnique\(\{[\s\S]*?\}\)/);
    expect(select, "no se encontró la lectura del contacto").toBeTruthy();
    expect(select![0]).toContain("ctwaClid: true");
  });

  it("y se usa como respaldo del que trae el job, sin pisarlo", () => {
    expect(capi).toMatch(/identity\.ctwaClid\s*=\s*identity\.ctwaClid\s*\?\?\s*contact\.ctwaClid/);
  });

  it("el payload lo manda como `ctwa_clid`", () => {
    expect(payload).toMatch(/ctwa_clid:\s*id\.ctwaClid/);
  });
});

describe("el servidor completa las reglas, no la pantalla", () => {
  const ctrl = leer("apps", "api", "src", "integrations", "meta.controller.ts");

  it("el upsert guarda las reglas COMPLETADAS, no las que llegaron", () => {
    // Las dos ramas del upsert (update y create). Si una sola siguiera con `input.rules`, el
    // cliente que configura por primera vez —justo el caso— quedaría mudo.
    expect(ctrl.match(/rules: reglas,/g) ?? []).toHaveLength(2);
    expect(ctrl).not.toContain("rules: input.rules,");
  });

  it("solo para conversia: TuBot está en producción con su embudo de formularios", () => {
    const bloque = ctrl.match(/const reglas =[\s\S]*?: input\.rules;/);
    expect(bloque, "no se encontró la decisión de las reglas").toBeTruthy();
    expect(bloque![0]).toContain('brandOf(org).key === "conversia"');
    expect(bloque![0]).toContain("reglasAlGuardar");
  });

  it("y el GET dice si de verdad puede enviar, para que el sello no mienta", () => {
    expect(ctrl).toContain("puedeEnviar");
    expect(ctrl.match(/puedeEnviar:/g) ?? []).toHaveLength(3);
  });
});

describe("la tarjeta no pone el sello sobre un silencio", () => {
  const card = leer("apps", "conversia-web", "src", "components", "MedicionSettings.tsx");

  it("«midiendo» exige una conversión que pueda disparar", () => {
    // Antes era `activo && tieneToken`: las dos señales que el cliente puede dejar listas sin que
    // salga nada.
    expect(card).toMatch(/const midiendo = activo && tieneToken && alguna;/);
    expect(card).toContain("{midiendo ? (");
  });

  it("y se ven las dos conversiones, con el hecho y no con el nombre de Meta", () => {
    expect(card).toContain('source: "conversation.started"');
    expect(card).toContain('source: "appointment.created"');
    expect(card).toMatch(/Alguien te escribe por primera vez/);
    expect(card).toMatch(/Reserva una hora/);
  });

  it("alternar una conversión conserva las demás reglas", () => {
    // Un `setReglas([{…}])` suelto borraría las del CRM de una cuenta que las tenga.
    const fn = card.match(/const alternar =[\s\S]*?\);\s*\n/);
    expect(fn, "no se encontró `alternar`").toBeTruthy();
    expect(fn![0]).toContain("previas.map");
    expect(fn![0]).toContain("...previas");
  });
});
