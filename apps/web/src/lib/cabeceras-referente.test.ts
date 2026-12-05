import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import config from "../../next.config.mjs";

/**
 * «Continuar con Google» en el login de TuBot (5-dic-2026).
 *
 * Con el `no-referrer` de todo el sitio, Chrome pedía el botón a Google sin decir de qué dominio
 * venía y Google contestaba 400 «origin not allowed»: el botón quedaba como un cascarón. Y la CSP
 * bloqueaba la hoja de estilos del botón (`accounts.google.com/gsi/style`).
 *
 * Se calcula como lo hace Next (`build-custom-route` + `resolve-routes`): si dos reglas ponen la
 * misma cabecera, gana la ÚLTIMA.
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

describe("Referrer-Policy", () => {
  it.each(["/login", "/admin/login"])("EL DEFECTO: %s manda el dominio (si no, Google no sirve su botón)", async (ruta) => {
    expect((await cabecerasDe(ruta))["Referrer-Policy"]).toBe("strict-origin-when-cross-origin");
  });
  it.each(["/", "/dashboard", "/admin", "/admin/organizaciones", "/login-otra"])("%s sigue sin referente", async (ruta) => {
    expect((await cabecerasDe(ruta))["Referrer-Policy"]).toBe("no-referrer");
  });
});

it("la CSP del login deja cargar la hoja de estilos del botón de Google", async () => {
  const csp = (await cabecerasDe("/login"))["Content-Security-Policy"] ?? "";
  const estilos = csp.split(";").map((d) => d.trim()).find((d) => d.startsWith("style-src")) ?? "";
  expect(estilos.split(" ")).toContain("https://accounts.google.com");
  expect(csp).toContain("frame-ancestors 'none'");
});
