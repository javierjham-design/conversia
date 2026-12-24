import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { destinoDelAviso, etiquetaDeLaCampana, etiquetaDeNoLeidos, haceCuanto } from "./avisos";
import { separarAcciones } from "./convi-acciones";
import { mensajeDeErrorDeSoporte, respuestaDeConviCaido } from "./soporte-humano";

/**
 * A5 — la campana de avisos; M2/M6 — la tarjeta del caso y las confirmaciones en el chat;
 * M3 — qué dice Convi con la cuenta suspendida.
 */

describe("A5 — la campana de avisos", () => {
  it("existe y la usa la pantalla Hoy: los avisos del panel ya tienen dónde verse", () => {
    // Antes NINGUNA pantalla de conversia-web leía `GET /notifications`: el worker guardaba los
    // avisos y nadie los veía. Este guardián falla si la campana deja de pedirlos o deja de estar
    // montada donde el dueño entra todos los días.
    const campana = readFileSync(join(__dirname, "..", "components", "CampanaDeAvisos.tsx"), "utf8");
    expect(campana).toMatch(/api<[^>]*>\("\/notifications"\)/);
    expect(campana).toMatch(/"\/notifications\/read"/);
    const hoy = readFileSync(join(__dirname, "..", "app", "inicio", "page.tsx"), "utf8");
    // El conteo es el honesto de «Sin responder» (`waiting=1`), no el viejo `status=pending`.
    expect(hoy).toMatch(/<CampanaDeAvisos pendientes=\{nEsperan\} \/>/);
  });

  it("el globo cuenta los no leídos y se queda chico", () => {
    expect(etiquetaDeNoLeidos(0)).toBeNull();
    expect(etiquetaDeNoLeidos(3)).toBe("3");
    expect(etiquetaDeNoLeidos(27)).toBe("9+");
  });

  it("solo navega a rutas internas del panel", () => {
    expect(destinoDelAviso("/cobros?org=abc")).toBe("/cobros?org=abc");
    expect(destinoDelAviso("/inicio?convi=1")).toBe("/inicio?convi=1");
    expect(destinoDelAviso("//evil.example")).toBeNull();
    expect(destinoDelAviso("javascript:alert(1)")).toBeNull();
    expect(destinoDelAviso("https://otro.cl")).toBeNull();
    expect(destinoDelAviso(null)).toBeNull();
  });

  it("dice cuánto hace, en palabras", () => {
    const ahora = Date.parse("2026-12-03T12:00:00Z");
    expect(haceCuanto("2026-12-03T11:59:40Z", ahora)).toBe("recién");
    expect(haceCuanto("2026-12-03T11:45:00Z", ahora)).toBe("hace 15 min");
    expect(haceCuanto("2026-12-03T09:00:00Z", ahora)).toBe("hace 3 h");
    expect(haceCuanto("2026-12-01T12:00:00Z", ahora)).toBe("hace 2 d");
  });

  it("el botón se anuncia con lo que hay (lectores de pantalla)", () => {
    expect(etiquetaDeLaCampana(2, 1)).toBe("2 avisos sin leer · 1 conversación te espera");
    expect(etiquetaDeLaCampana(0, 0)).toBe("Avisos");
  });
});

describe("M2/M6 — lo que trae un mensaje de Convi no se pierde", () => {
  const acciones = [
    { type: "navigate", to: "/cobros" },
    { type: "button", label: "Pagar", kind: "pago" },
    { type: "confirm", id: "conf-1", texto: "¿Activo la recarga?" },
    { type: "confirm", id: "conf-2", texto: "¿Y reactivo la suscripción?" },
    { type: "ticket", codigo: "CV-482913", estado: "abierto", titulo: "Pidió hablar con una persona" },
  ];

  it("TODAS las confirmaciones, no solo la primera", () => {
    expect(separarAcciones(acciones).confirmaciones.map((c) => c.id)).toEqual(["conf-1", "conf-2"]);
  });

  it("la tarjeta del caso sale aparte, con su código", () => {
    expect(separarAcciones(acciones).casos).toEqual([{ codigo: "CV-482913", estado: "abierto", titulo: "Pidió hablar con una persona" }]);
  });

  it("al recargar el historial la tarjeta SIGUE ahí (antes solo quedaban los botones)", () => {
    const delHistorial = separarAcciones([{ type: "ticket", codigo: "CV-482913", estado: "respondido" }]);
    expect(delHistorial.casos).toEqual([{ codigo: "CV-482913", estado: "respondido" }]);
  });

  it("los botones y lo que se ejecuta, cada uno en su lugar", () => {
    const p = separarAcciones(acciones);
    expect(p.botones.map((b) => b.label)).toEqual(["Pagar"]);
    expect(p.ejecutar.map((a) => a.type)).toEqual(["navigate"]);
  });

  it("basura no revienta", () => {
    expect(separarAcciones(undefined)).toEqual({ ejecutar: [], botones: [], confirmaciones: [], casos: [], propuestas: [] });
    expect(separarAcciones([null, 3, "x"])).toEqual({ ejecutar: [], botones: [], confirmaciones: [], casos: [], propuestas: [] });
  });
});

describe("M3 — con la cuenta suspendida Convi no dice «reintenta»", () => {
  it("402: dice que está suspendida y ofrece Cobros", () => {
    const r = respuestaDeConviCaido(402);
    expect(r.texto).toMatch(/suspendida/);
    expect(r.texto).not.toMatch(/Reintenta en unos segundos/);
    expect(r.accion).toBe("cobros");
  });

  it("un fallo cualquiera sigue ofreciendo una persona", () => {
    expect(respuestaDeConviCaido(500).accion).toBe("persona");
    expect(respuestaDeConviCaido(undefined).accion).toBe("persona");
  });

  it("429 se resuelve esperando: no ofrece nada", () => {
    expect(respuestaDeConviCaido(429).accion).toBeNull();
  });

  it("los errores del formulario de soporte, para personas", () => {
    expect(mensajeDeErrorDeSoporte(429)).toMatch(/Espera unos minutos/);
    expect(mensajeDeErrorDeSoporte(400)).toMatch(/un poco más/);
    expect(mensajeDeErrorDeSoporte(500)).toMatch(/No se pudo enviar/);
  });
});
