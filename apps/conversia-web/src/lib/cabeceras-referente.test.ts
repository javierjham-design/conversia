import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import config from "../../next.config.mjs";

/**
 * Qué `Referrer-Policy` le llega al navegador en cada ruta (5-dic-2026).
 *
 * Producción servía `no-referrer` en TODAS las rutas: las reglas de marketing iban ANTES de
 * `/:path*`, y Next se queda con la última. Así, Meta recibía los eventos de la vitrina sin saber
 * de dónde venían (#675), y Google no servía el botón «Continuar con Google» (respondía 400
 * «origin not allowed» porque el pedido no decía de qué dominio venía).
 *
 * Se calcula como lo hace Next (`build-custom-route` + `resolve-routes`), no leyendo el texto:
 * el orden de las reglas es justamente lo que estaba mal.
 */

// El comparador con que Next sirve (`buildCustomRoute` de router-utils/filesystem). OJO: el
// `pathToRegexp` pelado NO sirve: sin `modifyRouteRegex` `/:path*` no cubre `/`.
const requerir = createRequire(import.meta.url);
const { getPathMatch } = requerir("next/dist/shared/lib/router/utils/path-match");
const { modifyRouteRegex } = requerir("next/dist/lib/redirect-status");
const coincide = (fuente: string, ruta: string) =>
  !!getPathMatch(fuente, { strict: true, removeUnnamedParams: true, regexModifier: (r: string) => modifyRouteRegex(r, undefined) })(ruta);

/** Las cabeceras que Next le pone a una ruta: su comparador, y si dos reglas chocan gana la ÚLTIMA. */
async function cabecerasDe(ruta: string) {
  const out: Record<string, string> = {};
  for (const regla of await config.headers!()) {
    if (!coincide(regla.source, ruta)) continue;
    for (const h of regla.headers) out[h.key] = String(h.value);
  }
  return out;
}

describe("rutas que mandan el referente como ORIGEN", () => {
  it.each(["/", "/precios", "/crear", "/registro", "/dental", "/barberias"])("marketing %s (atribución de anuncios)", async (ruta) => {
    expect((await cabecerasDe(ruta))["Referrer-Policy"]).toBe("strict-origin-when-cross-origin");
  });
  it.each(["/login", "/admin/login"])("EL DEFECTO: %s, sin el dominio Google no sirve su botón", async (ruta) => {
    expect((await cabecerasDe(ruta))["Referrer-Policy"]).toBe("strict-origin-when-cross-origin");
  });
});

describe("el panel y el mini-sitio siguen sin referente", () => {
  it.each(["/inicio", "/conversaciones", "/n/mi-negocio", "/admin", "/admin/clientes", "/login-otra"])("%s → no-referrer", async (ruta) => {
    expect((await cabecerasDe(ruta))["Referrer-Policy"]).toBe("no-referrer");
  });
});

it("las excepciones solo cambian el referente: el login conserva la CSP y el resto", async () => {
  const login = await cabecerasDe("/login");
  expect(login["Content-Security-Policy"]).toContain("frame-ancestors 'none'");
  expect(login["X-Frame-Options"]).toBe("DENY");
  expect(login["Strict-Transport-Security"]).toContain("max-age=");
});
