import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  CODIGO_COBRO_NO_LISTO,
  RUTA_COBRAR_CLIENTES,
  cuerpoDelGuardado,
  esCobroNoListo,
  estadoDelCobro,
  formDesde,
  hayCambios,
  mensajeDeError,
  pruebaDisponible,
  resultadoDePrueba,
  textoDelEstado,
  validarCobro,
  type ConfigCobro,
} from "./cobrar-clientes";
import { SECCIONES } from "./nav";

/**
 * COBRAR A TUS CLIENTES — la pantalla que faltaba.
 *
 * La vitrina promete «Cobra por WhatsApp» y no había dónde configurarlo: la bandeja mandaba a
 * «Configuración → Cobros», una pantalla de TuBot. Estas pruebas encierran lo que la pantalla
 * decide (qué se manda, qué falta, cómo se dice) y que de verdad exista donde se dice.
 */

const BASE: ConfigCobro = {
  enabled: false,
  sandbox: false,
  notifyTeam: true,
  instructions: "",
  provider: "flow",
  flow: { hasCredentials: false, apiKeyMasked: "" },
  getnet: { hasCredentials: false, loginMasked: "" },
};
const CON_FLOW: ConfigCobro = { ...BASE, flow: { hasCredentials: true, apiKeyMasked: "abcd••••••wxyz" } };

describe("lo que se manda al guardar", () => {
  it("Flow: manda apiKey + secretKey (recortadas) y nunca un login", () => {
    const body = cuerpoDelGuardado({ ...formDesde(BASE), llave: "  KEY  ", secreto: " SECRET " });
    expect(body).toMatchObject({ provider: "flow", apiKey: "KEY", secretKey: "SECRET" });
    expect(body).not.toHaveProperty("login");
  });

  it("Getnet: manda login + secretKey y nunca un apiKey", () => {
    const body = cuerpoDelGuardado({ ...formDesde(BASE), provider: "getnet", llave: "LOGIN", secreto: "SECRET" });
    expect(body).toMatchObject({ provider: "getnet", login: "LOGIN", secretKey: "SECRET" });
    expect(body).not.toHaveProperty("apiKey");
  });

  it("sin llaves escritas no manda ninguna (vacío = no cambiarlas)", () => {
    const body = cuerpoDelGuardado({ ...formDesde(CON_FLOW), enabled: true });
    expect(body).not.toHaveProperty("apiKey");
    expect(body).not.toHaveProperty("secretKey");
    expect(body).toMatchObject({ enabled: true, notifyTeam: true, sandbox: false, instructions: "" });
  });
});

describe("validarCobro", () => {
  it("UNA sola llave es un error visible (la API la descartaría en silencio)", () => {
    expect(validarCobro({ ...formDesde(BASE), llave: "KEY" }, BASE)).toMatch(/las dos llaves de Flow/);
    expect(validarCobro({ ...formDesde(BASE), provider: "getnet", secreto: "S" }, BASE)).toMatch(/las dos llaves de Getnet \(Login y Secret Key\)/);
  });

  it("no deja activar sin llaves del proveedor elegido", () => {
    expect(validarCobro({ ...formDesde(BASE), enabled: true }, BASE)).toMatch(/primero pega tus llaves de Flow/);
    // Tiene las de Flow pero eligió Getnet: tampoco.
    expect(validarCobro({ ...formDesde(CON_FLOW), enabled: true, provider: "getnet" }, CON_FLOW)).toMatch(/llaves de Getnet/);
  });

  it("deja activar con llaves guardadas o con las dos recién pegadas", () => {
    expect(validarCobro({ ...formDesde(CON_FLOW), enabled: true }, CON_FLOW)).toBeNull();
    expect(validarCobro({ ...formDesde(BASE), enabled: true, llave: "K", secreto: "S" }, BASE)).toBeNull();
  });

  it("deja guardar apagado sin llaves (configurar de a poco)", () => {
    expect(validarCobro({ ...formDesde(BASE), instructions: "Cobra la reserva." }, BASE)).toBeNull();
  });

  it("respeta el tope de la API para las indicaciones", () => {
    expect(validarCobro({ ...formDesde(BASE), instructions: "x".repeat(2001) }, BASE)).toMatch(/2\.000 caracteres/);
  });
});

describe("estado guardado", () => {
  it("activo solo con encendido + llaves del proveedor elegido", () => {
    expect(estadoDelCobro({ ...CON_FLOW, enabled: true })).toBe("activo");
    expect(estadoDelCobro({ ...BASE, enabled: true })).toBe("faltan_llaves");
    expect(estadoDelCobro({ ...CON_FLOW, enabled: true, provider: "getnet" })).toBe("faltan_llaves");
    expect(estadoDelCobro(CON_FLOW)).toBe("apagado");
    expect(estadoDelCobro(null)).toBe("apagado");
  });

  it("el modo de prueba se dice: no se cobra plata real", () => {
    expect(textoDelEstado({ ...CON_FLOW, enabled: true, sandbox: true }).detalle).toMatch(/no se cobra plata real/);
  });
});

describe("probar la conexión", () => {
  it("prueba lo GUARDADO: con cambios de proveedor, ambiente o llaves, pide guardar primero", () => {
    expect(pruebaDisponible(formDesde(CON_FLOW), CON_FLOW)).toEqual({ puede: true, motivo: null });
    expect(pruebaDisponible({ ...formDesde(CON_FLOW), sandbox: true }, CON_FLOW).puede).toBe(false);
    expect(pruebaDisponible({ ...formDesde(CON_FLOW), provider: "getnet" }, CON_FLOW).puede).toBe(false);
    expect(pruebaDisponible({ ...formDesde(CON_FLOW), llave: "otra" }, CON_FLOW).motivo).toMatch(/Guarda los cambios/);
    // Cambiar las indicaciones no afecta la prueba.
    expect(pruebaDisponible({ ...formDesde(CON_FLOW), instructions: "otra cosa" }, CON_FLOW).puede).toBe(true);
  });

  it("sin llaves guardadas no hay nada que probar", () => {
    expect(pruebaDisponible(formDesde(BASE), BASE)).toEqual({ puede: false, motivo: "Guarda tus llaves de Flow para probar la conexión." });
  });

  it("el resultado se dice en palabras y conserva el detalle del proveedor", () => {
    const ok = resultadoDePrueba({ provider: "flow", sandbox: true }, { ok: true, detail: "Credenciales válidas en SANDBOX" });
    expect(ok).toMatchObject({ ok: true, detalle: "Credenciales válidas en SANDBOX" });
    expect(ok.titulo).toMatch(/Flow aceptó tus llaves \(modo de prueba\)/);
    const mal = resultadoDePrueba({ provider: "getnet", sandbox: false }, { ok: false, detail: "401" });
    expect(mal.ok).toBe(false);
    expect(mal.titulo).toMatch(/Getnet no aceptó/);
    expect(mal.titulo).toMatch(/PRODUCCIÓN/);
  });
});

describe("cambios sin guardar", () => {
  it("una llave escrita o un interruptor movido cuentan; recién cargado, no", () => {
    expect(hayCambios(formDesde(CON_FLOW), CON_FLOW)).toBe(false);
    expect(hayCambios({ ...formDesde(CON_FLOW), secreto: "x" }, CON_FLOW)).toBe(true);
    expect(hayCambios({ ...formDesde(CON_FLOW), notifyTeam: false }, CON_FLOW)).toBe(true);
  });
});

describe("errores de la API", () => {
  it("«el cobro no está listo» se reconoce por el code, no por el texto", () => {
    expect(esCobroNoListo(Object.assign(new Error("cualquier texto"), { code: CODIGO_COBRO_NO_LISTO }))).toBe(true);
    expect(esCobroNoListo(new Error("El cobro no está configurado."))).toBe(false);
    expect(esCobroNoListo(null)).toBe(false);
  });

  it("el 403 no muestra el nombre técnico del permiso", () => {
    const e = Object.assign(new Error("Tu rol no tiene el permiso settings:write"), { status: 403 });
    expect(mensajeDeError(e)).not.toMatch(/settings:write/);
    expect(mensajeDeError(e)).toMatch(/dueño o un administrador/);
  });

  it("el code es el mismo que manda la API", () => {
    const api = readFileSync(join(__dirname, "..", "..", "..", "api", "src", "charging", "charging-aviso.ts"), "utf8");
    expect(api).toContain(`export const CODIGO_COBRO_NO_LISTO = "${CODIGO_COBRO_NO_LISTO}";`);
    expect(api).toContain(`export const PANTALLA_COBRAR_CONVERSIA = "${RUTA_COBRAR_CLIENTES}";`);
  });
});

describe("la pantalla existe donde se dice", () => {
  const leer = (rel: string) => readFileSync(join(__dirname, "..", rel), "utf8");

  it("es una pestaña de Caja con su page.tsx", () => {
    const caja = SECCIONES.find((s) => s.href === "/caja")!;
    expect(caja.pestanas?.map((p) => p.href)).toContain(RUTA_COBRAR_CLIENTES);
    expect(leer("app/caja/cobrar/page.tsx")).toContain(`ruta="${RUTA_COBRAR_CLIENTES}"`);
  });

  it("el modal de la bandeja ofrece ir a configurarlo cuando la API dice que no está listo", () => {
    const src = leer("app/conversaciones/page.tsx").replace(/\r\n/g, "\n");
    // Acotado al modal y SIN comentarios: un comentario que nombra el arreglo, o la línea
    // comentada, no pueden dejar esto en verde.
    const inicio = src.indexOf("function PagoModal(");
    expect(inicio, "no encontré PagoModal").toBeGreaterThan(-1);
    const fin = src.indexOf("\n}\n", inicio);
    expect(fin, "no encontré el cierre de PagoModal").toBeGreaterThan(inicio);
    const modal = src
      .slice(inicio, fin)
      .replace(/\{\s*\/\*[\s\S]*?\*\/\s*\}/g, " ")
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .replace(/^[ \t]*\/\/[^\n]*/gm, " ");
    expect(modal).toMatch(/esCobroNoListo\(e\)/);
    expect(modal).toMatch(/href=\{RUTA_COBRAR_CLIENTES\}/);
  });
});
