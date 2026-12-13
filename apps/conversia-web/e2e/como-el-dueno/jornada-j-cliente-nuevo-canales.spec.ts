import { test, expect, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { collectConsoleErrors, SIM_API } from "./_fixtures";

test.skip(!process.env.RUN_DUENO, "Suite 'como el dueño': requiere el stack Docker (RUN_DUENO=1).");

/**
 * JORNADA J — EL RECORRIDO DE PRELANZAMIENTO (dic-2026), en un navegador real.
 *
 * El criterio de «listo para lanzar»: un cliente nuevo va de `/crear` a `/registro`, conecta
 * Instagram, recibe su primer mensaje, desconecta y vuelve a conectar, sin ver NUNCA un mensaje en
 * inglés ni un error crudo. Recorre lo que tocaron las etapas 3 (desconectar de verdad), 4 (OAuth
 * ligado al navegador, `/oauth/meta`) y 7 (registro precargado desde `/crear`).
 *
 * Meta es el Graph de juguete del stack (`tools/sim/mock-graph.mjs`): el diálogo de autorización
 * de facebook.com se intercepta y se devuelve al callback de la API con el MISMO `state`, que es
 * exactamente lo que hace Meta. El DM entra por el webhook firmado, como en producción.
 */
const ENV_SIM = readFileSync(join(__dirname, "..", "..", "..", "..", "tools", "sim", ".env.sim"), "utf8");
const SECRETO_CRM = /^META_CRM_APP_SECRET=(.*)$/m.exec(ENV_SIM)?.[1]?.trim() ?? "";

/**
 * `/crear` permite 3 borradores por IP por hora (antiabuso, «Creaste varios asistentes de
 * prueba…»). Todas las corridas salen de la misma IP, así que se limpia ese contador en el Redis
 * DEL STACK antes de empezar; con el límite agotado, la jornada mediría el antiabuso y no el camino.
 */
function limpiarLimiteDeBorradores(): void {
  const redis = process.env.SIM_REDIS_CONTAINER || "conversia-sim-redis";
  execFileSync("docker", ["exec", redis, "sh", "-c", "redis-cli --scan --pattern 'rl:draft:*' | xargs -r redis-cli DEL"], { encoding: "utf8" });
}

/** Lo que un cliente nunca tiene que leer: inglés del navegador, errores de red, de Prisma o de Meta. */
const CRUDO = /Failed to fetch|Load failed|NetworkError|Internal Server Error|Bad Gateway|Unexpected token|TypeError|Cannot read|\bundefined\b|\bNaN\b|\bError \d{3}\b|Unique constraint|Prisma|OAuthException|Session has expired/;

async function sinCrudo(page: Page, donde: string): Promise<void> {
  const texto = await page.locator("body").innerText();
  expect(texto, `texto crudo o en inglés en ${donde}`).not.toMatch(CRUDO);
}

/**
 * Meta de juguete: el diálogo de facebook.com vuelve al callback con el mismo `state`. El código
 * `PAGINA-<id>` hace que el Graph de juguete le muestre a ESTA cuenta solo su página, sin estado
 * compartido: en la suite nocturna corren jornadas en paralelo.
 */
async function metaAutorizaSola(page: Page, pageId: string): Promise<void> {
  await page.route(/https:\/\/www\.facebook\.com\/.*\/dialog\/oauth.*/, async (route) => {
    const state = new URL(route.request().url()).searchParams.get("state") ?? "";
    await route.fulfill({ status: 302, headers: { location: `${SIM_API}/public/oauth/meta-crm/callback?code=PAGINA-${pageId}&state=${encodeURIComponent(state)}` } });
  });
}

/**
 * Toca «Conectar Instagram» y espera la vuelta COMPLETA: Meta → callback de la API → `/oauth/meta`
 * → `POST /oauth/finish` con `resultado: "ok"` → `/canales` con la tarjeta conectada. Esperar solo
 * la URL no sirve: ya está en `/canales` antes de salir, y la primera versión de esta jornada
 * «reconectó» en verde sin que Instagram volviera (13-dic-2026).
 */
async function conectarInstagram(page: Page): Promise<void> {
  const tarjetaIg = page.locator('[data-copilot="conectar-instagram"]');
  const fin = page.waitForResponse((r) => r.url().includes("/integrations/meta-crm/oauth/finish") && r.request().method() === "POST", { timeout: 45_000 });
  // `/oauth/meta` navega apenas recibe la respuesta (el cuerpo ya no se puede leer): el resultado
  // se lee de la URL con que vuelve a `/canales`, que es lo que decide la pantalla.
  let meta: string | null = null;
  const vuelta = page.waitForURL(
    (u) => {
      if (u.pathname !== "/canales" || !u.searchParams.has("meta")) return false;
      meta = u.searchParams.get("meta");
      return true;
    },
    { waitUntil: "commit", timeout: 45_000 },
  );
  await tarjetaIg.locator('[data-accion="conectar-ig"]').click();
  expect((await fin).status(), "oauth/finish").toBeLessThan(300);
  await vuelta;
  expect(meta, "la vuelta de Meta termina en ok").toBe("ok");
  await expect(tarjetaIg.locator('[data-accion="desconectar"]'), "la tarjeta de Instagram queda conectada").toBeVisible({ timeout: 30_000 });
  await expect(tarjetaIg.locator('[data-accion="conectar-ig"]')).toHaveCount(0);
}

async function dmDeInstagram(request: import("@playwright/test").APIRequestContext, igId: string, texto: string): Promise<void> {
  const payload = JSON.stringify({
    object: "instagram",
    entry: [{ id: igId, time: Date.now(), messaging: [{ sender: { id: `igsid-j-${Date.now()}` }, recipient: { id: igId }, timestamp: Date.now(), message: { mid: `mid.j.${Date.now()}`, text: texto } }] }],
  });
  const firma = `sha256=${createHmac("sha256", SECRETO_CRM).update(payload).digest("hex")}`;
  const r = await request.post(`${SIM_API}/webhooks/meta-crm`, { headers: { "content-type": "application/json", "x-hub-signature-256": firma }, data: payload });
  expect(r.status(), "el webhook firmado de Instagram").toBeLessThan(300);
}

test.describe("Jornada J — cliente nuevo: crear → registro → conectar Instagram → primer mensaje → desconectar → reconectar", () => {
  test("sin un solo mensaje en inglés ni error crudo", async ({ page, request }) => {
    test.setTimeout(240_000);
    const errores = collectConsoleErrors(page);
    const pageId = `8${Date.now().toString().slice(-8)}`;
    const igId = `ig_${pageId}`;
    await metaAutorizaSola(page, pageId);
    limpiarLimiteDeBorradores();

    // 1) /crear: arma su asistente antes de tener cuenta.
    const negocio = "Barbería Jornada J";
    const correo = `qa+jornada-j-${Date.now()}@conversia.local`;
    await page.goto("/crear", { waitUntil: "domcontentloaded" });
    // Con el catálogo completo el rubro es una lista desplegable; con pocos rubros, chips.
    await expect(page.getByText("Cargando rubros…")).toHaveCount(0, { timeout: 20_000 });
    const lista = page.getByLabel("Elige tu rubro");
    if (await lista.count()) await lista.selectOption("barberia");
    else await page.getByRole("button", { name: /Barber/i }).first().click();
    await page.getByPlaceholder("Barbería Estilo").fill(negocio);
    await page.getByTestId("crear-correo").fill(correo);
    await page.getByRole("button", { name: /Crear mi asistente/i }).click();
    const aRegistro = page.getByRole("link", { name: /Crear mi cuenta gratis/i });
    await expect(aRegistro).toBeVisible({ timeout: 30_000 });
    await sinCrudo(page, "/crear");
    await aRegistro.click();

    // 2) /registro: llega con lo que ya escribió (etapa 7) y termina de registrarse.
    await page.waitForURL(/\/registro/);
    await expect(page.getByLabel("Nombre del negocio")).toHaveValue(negocio, { timeout: 15_000 });
    await expect(page.getByLabel("Correo")).toHaveValue(correo);
    await page.getByLabel("Tu nombre").fill("Dueña Jornada J");
    await page.getByLabel(/Contraseña/).fill("PruebaJornadaJ2026");
    await page.getByTestId("registro-celular").fill("+56912345678");
    await page.getByTestId("registro-consentimiento-whatsapp").check();
    await sinCrudo(page, "/registro");
    await page.getByRole("button", { name: /Crear cuenta/i }).click();
    await page.waitForURL(/\/inicio/, { timeout: 25_000 });
    await sinCrudo(page, "/inicio");

    // 3) /canales: conecta Instagram. Ida a Meta, vuelta a la API, `/oauth/meta` termina con el nonce.
    await page.goto("/canales", { waitUntil: "domcontentloaded" });
    const tarjetaIg = page.locator('[data-copilot="conectar-instagram"]');
    await conectarInstagram(page);
    await sinCrudo(page, "/canales conectado");

    // 4) Primer mensaje: un DM de Instagram llega a la bandeja.
    await dmDeInstagram(request, igId, "Hola, ¿tienen hora para un corte hoy?");
    await page.goto("/conversaciones", { waitUntil: "domcontentloaded" });
    await expect(page.getByText(/tienen hora para un corte/i).first()).toBeVisible({ timeout: 40_000 });
    await sinCrudo(page, "/conversaciones");

    // 5) Desconecta Instagram: la tarjeta vuelve a «Conectar» y queda dicho qué hacer (etapa 3).
    await page.goto("/canales", { waitUntil: "domcontentloaded" });
    await tarjetaIg.locator('[data-accion="desconectar"]').click();
    await expect(page.getByText(/Instagram desconectado\. Si vuelven a llegar mensajes, reconéctalo desde aquí\./)).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('[data-accion="conectar-ig"]')).toBeVisible();
    await sinCrudo(page, "/canales desconectado");

    // 6) Reconecta: Instagram vuelve, y un DM nuevo vuelve a entrar.
    await conectarInstagram(page);
    await sinCrudo(page, "/canales reconectado");
    await dmDeInstagram(request, igId, "Volví a escribir después de reconectar");
    await page.goto("/conversaciones", { waitUntil: "domcontentloaded" });
    await expect(page.getByText(/Volví a escribir después de reconectar/i).first()).toBeVisible({ timeout: 40_000 });
    await sinCrudo(page, "/conversaciones tras reconectar");

    expect(errores.filter((e) => !/favicon|hydrat/i.test(e)), "errores de consola en el recorrido").toEqual([]);
  });
});
