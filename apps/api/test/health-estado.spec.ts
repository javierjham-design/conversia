import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { cuerpoDeEstado, detalleAutorizado, type ChequeosDeEstado } from "../src/health-estado";

/**
 * Guardián: `/health/status` no le cuenta las tripas a cualquiera.
 *
 * El defecto que vino a cerrar: la protección era CONDICIONAL —«si hay `MONITOR_TOKEN`
 * configurado, exígelo»— y en producción esa variable no está puesta (tiene `""` por
 * defecto), así que no exigía nada. Comprobado el 30-nov-2026 contra producción: el
 * endpoint respondía 200, sin credencial, con el estado de la base y de Redis, la
 * antigüedad del latido del worker, cuántos trabajos iban fallidos, cuántos canales de
 * WhatsApp hay conectados y —cuando algo se cae— el mensaje de error del motor.
 *
 * Lo que NO puede romperse al cerrarlo: el monitor externo y el humo diario leen `ok` y
 * los booleanos por área POR SU NOMBRE. Si al redactar el detalle se fueran también esos,
 * el monitoreo se queda ciego y nadie se enteraría.
 */

/** Chequeos de ejemplo con el mismo detalle que producción estaba publicando. */
const CHEQUEOS: ChequeosDeEstado = {
  database: { ok: false, detail: 'password authentication failed for user "conversia_app"' },
  redis: { ok: true },
  worker: { ok: true, detail: "3s" },
  queues: { ok: true, detail: "esperando 0 · fallidas 21" },
  whatsappToken: { ok: true, detail: "7 canal(es) OK" },
  dbRole: { ok: true, detail: "rol restringido" },
  ai: { ok: true },
  convi: { ok: true },
};

/** Todo lo que es detalle interno y no puede salir sin credencial. */
const SECRETOS_DE_CASA = ['password authentication failed for user "conversia_app"', "fallidas 21", "7 canal(es) OK", "rol restringido", "3s"];

describe("/health/status — el detalle solo para quien se identifica", () => {
  it("sin MONITOR_TOKEN configurado NO lo ve nadie (la defensa falla cerrada)", () => {
    expect(detalleAutorizado("", undefined)).toBe(false);
    // Y no se abre por adivinar: sin token configurado, da igual lo que mandes.
    expect(detalleAutorizado("", "cualquier-cosa")).toBe(false);
    expect(detalleAutorizado("", "")).toBe(false);
  });

  it("con MONITOR_TOKEN configurado, solo el que coincide", () => {
    expect(detalleAutorizado("s3creto", "s3creto")).toBe(true);
    expect(detalleAutorizado("s3creto", "otro")).toBe(false);
    expect(detalleAutorizado("s3creto", undefined)).toBe(false);
  });

  it("el cuerpo público trae el agregado y los booleanos, pero NO `checks`", () => {
    const publico = cuerpoDeEstado(CHEQUEOS, false);
    expect(publico).not.toHaveProperty("checks");
    // Lo que el monitor externo y smoke-prod leen por su nombre: tiene que seguir ahí.
    for (const campo of ["ok", "whatsappTokenOk", "dbRoleOk", "aiOk", "conviOk"]) {
      expect(publico, `falta ${campo} en el cuerpo público`).toHaveProperty(campo);
    }
  });

  it("el cuerpo público no filtra NI UNA cadena del detalle", () => {
    // La prueba de verdad: serializar lo que viaja por el cable y buscar las tripas.
    const serializado = JSON.stringify(cuerpoDeEstado(CHEQUEOS, false));
    for (const secreto of SECRETOS_DE_CASA) {
      expect(serializado, `se escapó «${secreto}»`).not.toContain(secreto);
    }
  });

  it("con credencial sí va el detalle completo", () => {
    const privado = cuerpoDeEstado(CHEQUEOS, true);
    expect(privado.checks).toEqual(CHEQUEOS);
  });

  it("redactar no apaga la alarma: `ok` y los booleanos siguen diciendo la verdad", () => {
    // `database` está caída en CHEQUEOS → el agregado tiene que ser false aunque no se
    // diga POR QUÉ. Si al redactar se perdiera esto, el monitor vería verde una caída.
    expect(cuerpoDeEstado(CHEQUEOS, false).ok).toBe(false);
    const conviCaido = cuerpoDeEstado({ ...CHEQUEOS, database: { ok: true }, convi: { ok: false, detail: "7 días mudo" } }, false);
    expect(conviCaido.ok).toBe(false);
    expect(conviCaido.conviOk).toBe(false);
    expect(conviCaido.aiOk).toBe(true); // cada área responde por lo suyo
    const todoBien = cuerpoDeEstado({ ...CHEQUEOS, database: { ok: true } }, false);
    expect(todoBien.ok).toBe(true);
  });

  it("el controlador construye el cuerpo con `cuerpoDeEstado`, no a mano", () => {
    // Si alguien vuelve a armar el objeto en el controlador, `checks` se cuela otra vez y
    // ninguna de las pruebas de arriba lo vería: miran la función, no el endpoint.
    const src = readFileSync(join(__dirname, "..", "src", "health.controller.ts"), "utf8").replace(/\r\n/g, "\n");
    const cuerpo = src.slice(src.indexOf('@Get("status")'));
    expect(cuerpo).toContain("cuerpoDeEstado(checks, conDetalle)");
    expect(cuerpo).toContain("detalleAutorizado(monitorToken, token)");
    // Ni el 200 ni el 503 pueden llevar `checks` escrito a mano.
    expect(cuerpo).not.toMatch(/(return|ServiceUnavailableException\()\s*\{[^}]*\bchecks\b/);
  });
});
