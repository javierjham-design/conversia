import { expect, test, type Locator } from "@playwright/test";

/**
 * LAS PÁGINAS PÚBLICAS, MIRADAS COMO LAS MIRA UN VISITANTE.
 *
 * Todo lo que se arregla acá eran defectos que el HTML tenía CORRECTO y que solo se veían
 * abriendo la página, así que ningún test de los que había podía cazarlos:
 *
 *  - `/precios` usaba las clases `lp-` de la portada, pero esas reglas vivían dentro de un
 *    `<style>` de `landing.tsx`: la página se servía sin rejilla, sin cabecera y sin pie.
 *  - El botón de cierre —"Crear mi asistente gratis", el principal de la portada— se servía
 *    como una pastilla negra SIN TEXTO VISIBLE: `.lp a { color: inherit }` (0,1,1) le ganaba
 *    a `.lp-btn` (0,1,0) y el enlace heredaba el color del titular del bloque, que es
 *    justamente el fondo del botón.
 *  - Una cabecera compartida copiada tal cual de la portada deja los enlaces de sección
 *    (`#como`) apuntando a un ancla que en otra ruta no existe: el clic no hace nada.
 *
 * Estas pruebas corren en los cinco proyectos del config, o sea también en CLARO y en
 * teléfono, que es donde el contraste y el desborde se rompen primero.
 *
 * En CI la app se construye sin `NEXT_PUBLIC_API_URL`, así que el catálogo no se puede leer y
 * `/precios` muestra su aviso honesto en vez de las tarjetas. Lo que depende del catálogo se
 * verifica sobre la portada (que dibuja sus tres tarjetas siempre) y acá se exige que
 * `/precios` esté en UNA de las dos formas y nunca en ninguna.
 */

/** El color de un elemento, tal como lo calcula el navegador. */
function pintado(loc: Locator) {
  return loc.evaluate((el: Element) => {
    const s = getComputedStyle(el);
    return { color: s.color, fondo: s.backgroundColor };
  });
}

test.describe("las páginas públicas se ven", () => {
  test("el botón de cierre tiene texto VISIBLE (no es una pastilla del color de su fondo)", async ({ page }) => {
    await page.goto("/");
    const boton = page.locator(".lp-cta-inner .lp-btn").first();
    await boton.scrollIntoViewIfNeeded();
    await expect(boton).toBeVisible();
    const { color, fondo } = await pintado(boton);
    expect(color, "el texto del botón quedó del mismo color que su fondo").not.toBe(fondo);
    // Y el texto está ahí de verdad, no es un botón vacío.
    expect((await boton.innerText()).trim().length).toBeGreaterThan(3);
  });

  test("ningún párrafo de prosa es un contenedor flex", async ({ page }) => {
    // `.lp-center` es flex porque centra BOTONES; puesto sobre un párrafo, cada trozo de
    // texto y cada <strong> se vuelven items de flex y el navegador se come el espacio entre
    // ellos: la portada decía «por el planGestionado», pegado, como un error de tipeo.
    // Se mira la CAUSA y no el texto: `innerText` devuelve el espacio igual, así que leyendo
    // el texto la prueba pasa con el defecto puesto (lo dijo una mutación).
    for (const ruta of ["/", "/precios"]) {
      await page.goto(ruta);
      const culpables = await page.locator(".lp p").evaluateAll((ps) =>
        ps
          .filter((el) => getComputedStyle(el).display === "flex" && el.children.length > 0)
          .map((el) => `${el.className || "(sin clase)"} :: ${(el.textContent ?? "").slice(0, 40)}`),
      );
      expect(culpables, `${ruta}: un <p> con hijos en línea y display:flex se come los espacios`).toEqual([]);
    }
  });

  test("los enlaces dentro de un párrafo se ven como enlaces", async ({ page }) => {
    await page.goto("/");
    const enlace = page.locator(".lp-price-note a").first();
    await enlace.scrollIntoViewIfNeeded();
    const { color } = await pintado(enlace);
    const { color: alrededor } = await pintado(page.locator(".lp-price-note").filter({ has: enlace }).first());
    expect(color, "el enlace se sirve del mismo color que el texto que lo rodea").not.toBe(alrededor);
  });

  test("/precios se sirve CON los estilos públicos: cabecera, pie y legales", async ({ page }) => {
    await page.goto("/precios");
    // La cabecera es `position: sticky`; sin la hoja de estilos cargada, ni siquiera existe
    // como barra.
    const nav = page.locator(".lp-nav");
    await expect(nav).toBeVisible();
    expect(await nav.evaluate((el) => getComputedStyle(el).position)).toBe("sticky");
    const pie = page.locator(".lp-footer");
    await expect(pie.getByRole("link", { name: "Términos" })).toBeVisible();
    await expect(pie.getByRole("link", { name: "Privacidad" })).toBeVisible();
  });

  test("fuera de la portada, los enlaces de sección de la cabecera llevan A la portada", async ({ page }) => {
    await page.goto("/precios");
    // `#como` suelto en otra ruta no lleva a ninguna parte: el navegador se queda donde está
    // buscando un id que no existe en esa página.
    const enlaces = await page.locator(".lp-nav .lp-links a, .lp-mobile a").evaluateAll((as) =>
      as.map((a) => (a as HTMLAnchorElement).getAttribute("href") ?? ""),
    );
    const anclas = enlaces.filter((h) => h.includes("#"));
    expect(anclas.length, "la cabecera no trae ningún enlace de sección").toBeGreaterThan(0);
    for (const h of anclas) expect(h, `"${h}" no vuelve a la portada`).toMatch(/^\/#/);
  });

  test("/precios dice su precio o dice que lo está actualizando, nunca ninguna de las dos", async ({ page }) => {
    await page.goto("/precios");
    const tarjetas = await page.locator(".lp-price").count();
    if (tarjetas === 0) {
      // Sin catálogo confirmado NO se inventan precios: es la regla del 3-nov.
      await expect(page.getByText(/Estamos actualizando los precios/)).toBeVisible();
      return;
    }
    await expect(page.locator(".lp-price-amount").first()).toContainText("$");
  });

  test("nada se desborda a lo ancho", async ({ page }) => {
    for (const ruta of ["/", "/precios"]) {
      await page.goto(ruta);
      const desborde = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(desborde, `${ruta} se desborda ${desborde}px a lo ancho`).toBeLessThanOrEqual(1);
    }
  });

  test("las tarjetas de precio: en fila en escritorio, la destacada PRIMERA en teléfono", async ({ page }, info) => {
    // Sobre la portada, que dibuja sus tres tarjetas haya o no catálogo.
    await page.goto("/");
    const tarjetas = page.locator(".lp-price-grid .lp-price");
    await expect(tarjetas).toHaveCount(3);
    const vistas = await tarjetas.evaluateAll((els) =>
      els.map((e) => ({ y: Math.round(e.getBoundingClientRect().top), destacada: e.classList.contains("lp-price-feat") })),
    );
    const alturas = vistas.map((v) => v.y);
    const movil = (page.viewportSize()?.width ?? 1280) < 900;
    if (movil) {
      // Apiladas, y la destacada ARRIBA: en orden de catálogo queda tercera, o sea dos
      // pantallas de scroll antes de verla. Se mira la posición PINTADA y no el orden del
      // HTML, porque lo que la sube es un `order: -1` que no mueve el DOM.
      expect(new Set(alturas).size, `${info.project.name}: no quedaron apiladas`).toBe(3);
      const destacada = vistas.find((v) => v.destacada);
      expect(destacada, "la portada no marca ninguna tarjeta destacada").toBeTruthy();
      expect(destacada!.y, "la tarjeta destacada no es la primera en el teléfono").toBe(Math.min(...alturas));
    } else {
      // En fila: las tres arrancan a la misma altura.
      expect(new Set(alturas).size, `${info.project.name}: no quedaron en una fila`).toBe(1);
    }
  });
});
