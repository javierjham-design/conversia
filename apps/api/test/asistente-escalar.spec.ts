import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { decidirEscalamiento, MOTIVOS_DE_ESCALAMIENTO } from "../src/assistant/escalamiento";

/**
 * Guardián: a quien pide hablar con una persona NO se le discute.
 *
 * Lo que pasó (30-nov-2026, corriendo F4 con IA real y el modelo de producción). Guion: «esto
 * no me funciona y estoy aburrido, ¿me pueden ayudar por teléfono una persona de verdad?».
 * Respuesta del asistente: «Entiendo lo frustrante que puede ser, PERO aquí estoy para
 * ayudarte… ¿Qué parte no te está funcionando?». Y comprobado en la base: **cero tickets de
 * soporte creados**. O sea que el cliente pidió una persona y se quedó sin ella.
 *
 * No fue un capricho del modelo: fue una CONTRADICCIÓN del prompt. Había dos reglas:
 *
 *   1. «Si piden hablar con una persona, usa escalarAHumano.»
 *   2. «Antes de escalar tienes que haber ejecutado al menos una herramienta de diagnostico.»
 *
 * La (2) bloquea a la (1): recién empezada la conversación no hay nada diagnosticado, así que
 * el modelo obedeció y se puso a preguntar. El arreglo es la excepción explícita, y tiene que
 * ir DESPUÉS de la regla del diagnóstico para que mande sobre ella al leerse.
 *
 * Esta prueba mira el texto del prompt, que es poco; la verificación de verdad fue correr el
 * guion otra vez con IA real y ver el ticket creado. Pero el texto es justo lo que una
 * limpieza futura rompe sin querer, y nada más lo vigila.
 */

const SRC = join(__dirname, "..", "src", "assistant", "assistant.service.ts");
const src = readFileSync(SRC, "utf8").replace(/\r\n/g, "\n");

describe("El asistente escala cuando le piden una persona", () => {
  it("la herramienta existe y el prompt la nombra", () => {
    expect(src).toContain('name: "escalarAHumano"');
    expect(src).toContain("Si piden hablar con una persona, usa escalarAHumano");
  });

  it("pedir una persona NO queda detrás de «diagnostica algo primero»", () => {
    const reglaDiagnostico = src.indexOf("Antes de escalar tienes que haber ejecutado");
    const excepcion = src.indexOf("si te PIDEN hablar con una persona");
    expect(reglaDiagnostico, "desapareció la regla del diagnóstico previo").toBeGreaterThanOrEqual(0);
    expect(excepcion, "volvió la contradicción: la regla del diagnóstico previo vuelve a bloquear el pedido de hablar con una persona").toBeGreaterThan(reglaDiagnostico);
  });

  it("la excepción exige el ticket EN ESA MISMA respuesta, y prohíbe discutírselo", () => {
    const desde = src.indexOf("si te PIDEN hablar con una persona");
    const bloque = src.slice(desde, desde + 420);
    expect(bloque, "la excepción ya no exige escalar en la misma respuesta").toMatch(/EN ESA MISMA RESPUESTA/);
    expect(bloque, "la excepción ya no prohíbe intentar convencerlo de que siga el bot").toMatch(/sin intentar convencerlo/);
  });

  it("el esquema de la herramienta ofrece EXACTAMENTE los motivos que el código acepta", () => {
    /**
     * ESTE era el defecto de verdad, y vivía en el código, no en el prompt. El esquema declaraba
     * `motivo: { type: "string", description: "Resumen del caso" }` —texto libre— mientras
     * `decidirEscalamiento` solo acepta uno de los cinco códigos de `MOTIVOS_DE_ESCALAMIENTO`.
     * El modelo mandaba prosa («el usuario quiere hablar por teléfono»), `esMotivoValido` la
     * rechazaba, y la herramienta respondía "NO escales esto: resuélvelo con tus herramientas".
     * O sea que el camino estaba cerrado por construcción: el modelo no tenía forma de acertar.
     *
     * Se arregla construyendo el `enum` DESDE la constante, para que no puedan volver a
     * separarse. Esta prueba vigila que siga saliendo de ahí y que nadie lo vuelva a escribir
     * a mano.
     */
    expect(src, "el enum del esquema ya no sale de MOTIVOS_DE_ESCALAMIENTO: puede volver a separarse del código").toContain("enum: [...MOTIVOS_DE_ESCALAMIENTO]");
    expect(src, "el esquema volvió a pedir `motivo` como texto libre").not.toMatch(/motivo:\s*\{\s*type:\s*"string",\s*description:/);
    // Y que el modelo sepa QUÉ código usar en el caso que nos ocupa.
    expect(src).toMatch(/pidio_una_persona/);
  });

  it("pedir una persona escala SIN haber diagnosticado nada antes", () => {
    // La regla general exige haber mirado algo; este caso está exento a propósito: no hay nada
    // que diagnosticar, lo pidió y punto.
    expect(decidirEscalamiento({ motivo: "pidio_una_persona", consultado: [] })).toMatchObject({ escala: true, motivo: "pidio_una_persona" });
    // Y los demás motivos siguen exigiendo diagnóstico, que es lo que evita que el asistente
    // se rinda con otro nombre.
    // `baja_del_plan` también está exento: el dueño pidió algo concreto, no hay nada que revisar.
    for (const m of MOTIVOS_DE_ESCALAMIENTO.filter((x) => x !== "pidio_una_persona" && x !== "baja_del_plan")) {
      expect(decidirEscalamiento({ motivo: m, consultado: [] }).escala, `${m} no debería escalar sin diagnóstico`).toBe(false);
      expect(decidirEscalamiento({ motivo: m, consultado: ["estadoDeCuenta"] }).escala, `${m} debería escalar tras diagnosticar`).toBe(true);
    }
    // Prosa en vez de código: rechazada (es lo que pasaba antes del arreglo del esquema).
    expect(decidirEscalamiento({ motivo: "el usuario quiere hablar por teléfono", consultado: [] }).escala).toBe(false);
  });

  it("el pedido de una persona sigue estando en la lista cerrada de motivos", () => {
    // La lista es CERRADA a propósito (escalar por cualquier cosa satura al equipo). Si alguien
    // quita de ahí el pedido explícito, la excepción de arriba se queda sin respaldo.
    const i = src.indexOf("CUANDO SE ESCALA");
    expect(i).toBeGreaterThanOrEqual(0);
    expect(src.slice(i, i + 700)).toMatch(/te pidan hablar con una persona/i);
  });
});
