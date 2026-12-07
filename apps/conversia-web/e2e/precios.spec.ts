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
          .filter((el) => {
            if (getComputedStyle(el).display !== "flex") return false;
            // Un <p> flex con un ICONO y una etiqueta está bien: ahí el `gap` pone la
            // separación y no hay espacio que perder. El defecto es la FRASE PARTIDA —texto,
            // <strong>, texto—, donde el navegador se come los espacios que el autor
            // escribió. Lo delata que el párrafo tenga dos trozos de texto suelto o más.
            const trozos = [...el.childNodes].filter(
              (n) => n.nodeType === 3 && (n.textContent ?? "").trim() !== "",
            );
            return trozos.length >= 2;
          })
          .map((el) => `${el.className || "(sin clase)"} :: ${(el.textContent ?? "").slice(0, 40)}`),
      );
      expect(culpables, `${ruta}: un <p> con hijos en línea y display:flex se come los espacios`).toEqual([]);
    }
  });

  test("los enlaces dentro de un párrafo se ven como enlaces", async ({ page }) => {
    await page.goto("/");
    const enlace = page.locator(".lp-price-note a").first();
    await enlace.scrollIntoViewIfNeeded();
    // Se le pregunta AL ENLACE por su padre. Con `filter({ has: enlace })` el selector del
    // hijo se interpreta relativo al contenedor, así que buscaba un `.lp-price-note a` DENTRO
    // de un `.lp-price-note`: no existe, el localizador no resolvía nada y la prueba moría de
    // tiempo de espera en vez de comparar colores.
    const { color, alrededor } = await enlace.evaluate((a) => ({
      color: getComputedStyle(a).color,
      alrededor: getComputedStyle(a.parentElement as Element).color,
    }));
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

test.describe("el tema con el que nace la vitrina", () => {
  /**
   * Los cinco proyectos del config FIJAN el tema en `localStorage` para que las jornadas
   * prueben el producto y no el tema. Acá hace falta lo contrario: un visitante que llega sin
   * preferencia.
   *
   * Se borra UNA vez, no con un `addInitScript`. Con el init script la prueba se mentía a sí
   * misma: corre en CADA navegación, así que al recargar borraba justo la preferencia que el
   * interruptor acababa de guardar y la recarga «perdía» el tema — un fallo del andamio
   * leído como fallo del producto.
   */
  const sinPreferencia = async (page: import("@playwright/test").Page) => {
    await page.goto("/");
    await page.evaluate(() => {
      try {
        localStorage.removeItem("conversia_theme");
      } catch {
        /* ventana privada */
      }
    });
  };

  test("la vitrina nace en CLARO y el panel en Nocturna", async ({ page }) => {
    await sinPreferencia(page);
    // TODO el embudo público: portada → precios → registro → login, sin cambiar de piel a mitad
    // del camino (el formulario de alta salía oscuro y se leía como "me mandaron a otro sitio").
    for (const ruta of ["/", "/precios", "/registro", "/login"]) {
      await page.goto(ruta);
      expect(await page.evaluate(() => document.documentElement.getAttribute("data-theme")), ruta).toBe("light");
      // `color-scheme` es lo único que entienden los controles NATIVOS: sin él, la pista del
      // deslizador de la calculadora se pinta NEGRA sobre la página clara.
      expect(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme), ruta).toBe("light");
    }
    // La puerta del super admin ya es panel.
    await page.goto("/admin/login");
    expect(await page.evaluate(() => document.documentElement.getAttribute("data-theme"))).toBe("dark");
    expect(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe("dark");
  });

  test("el interruptor cambia el tema, lo guarda y sobrevive a recargar", async ({ page }) => {
    await sinPreferencia(page);
    await page.goto("/precios");
    const boton = page.locator(".lp-tema");
    // UNO solo: dos botones con la misma etiqueta son dos controles para un lector de
    // pantalla aunque el CSS esconda uno.
    await expect(boton).toHaveCount(1);
    await boton.click();
    expect(await page.evaluate(() => document.documentElement.getAttribute("data-theme"))).toBe("dark");
    expect(await page.evaluate(() => localStorage.getItem("conversia_theme"))).toBe("dark");
    await page.reload();
    expect(await page.evaluate(() => document.documentElement.getAttribute("data-theme"))).toBe("dark");
  });

  test("y en los DOS temas el botón de cierre se lee", async ({ page }) => {
    // El defecto que esto vigila es de contraste, y el contraste se rompe primero al cambiar
    // de tema: el mismo color de texto sobre un fondo distinto.
    for (const tema of ["light", "dark"]) {
      await page.addInitScript((t) => {
        try {
          localStorage.setItem("conversia_theme", t as string);
        } catch {
          /* ventana privada */
        }
      }, tema);
      await page.goto("/");
      const boton = page.locator(".lp-cta-inner .lp-btn").first();
      await boton.scrollIntoViewIfNeeded();
      const { color, fondo } = await pintado(boton);
      expect(color, `en tema ${tema} el botón quedó del color de su fondo`).not.toBe(fondo);
    }
  });
});

test.describe("los precios dicen créditos, días y precio — nunca «≈ N respuestas» (dueño, 7-dic-2026)", () => {
  // El dueño sacó esas equivalencias: cuánto rinde un crédito varía mucho según lo que responda
  // el asistente, y en una página pública se leen como una promesa. Se mira la SALIDA dibujada
  // (no el código): así no engaña un comentario que las mencione.
  //
  // Sin API (como en CI) la portada cae al modelo viejo y NO dibuja la rama de créditos, que es
  // donde vivían las equivalencias: la prueba salía verde sin mirar nada. Por eso se le sirve el
  // catálogo v3 de producción a las llamadas del navegador.
  const prohibido = /≈|respuestas? de tu asistente|por respuesta|respuestas al día/i;
  const feats = (incluidos: number) => ({ aiCreditsWallet: true, aiCreditsIncluded: incluidos, v2SelfServe: true });
  const rec = (plan: string, priceClp: number) => ({ code: `conversia-rec-${plan}`, name: `Recarga 400 créditos · ${plan}`, credits: 400, priceClp, priceUsd: 0 });
  const PLANES = [
    { code: "conversia_creditos_base", name: "Mensual", priceClp: 34_990, priceUsd: 37, interval: "monthly", periodDays: 30, highlight: false, order: 11, features: feats(400), recarga: rec("mensual", 34_990) },
    { code: "conversia_creditos_bimestral", name: "Bimestral", priceClp: 69_990, priceUsd: 74, interval: "monthly", periodDays: 60, highlight: false, order: 12, features: feats(800), recarga: rec("bimestral", 34_990) },
    { code: "conversia_creditos_trimestral", name: "Trimestral", priceClp: 74_990, priceUsd: 79, interval: "monthly", periodDays: 90, highlight: true, order: 13, features: feats(1_200), recarga: rec("trimestral", 24_990) },
  ];
  const PACKS = PLANES.map((p) => ({ ...p.recarga, unit: "credit", planCode: p.code, creditosPorConversacion: 4.5 }));
  test.beforeEach(async ({ page }) => {
    await page.route("**/public/plans*", (r) => r.fulfill({ json: PLANES, headers: { "access-control-allow-origin": "*" } }));
    await page.route("**/public/conversation-packs*", (r) => r.fulfill({ json: PACKS, headers: { "access-control-allow-origin": "*" } }));
  });

  test("la portada: tarjetas de precio y preguntas", async ({ page }) => {
    await page.goto("/");
    // Primero, que de verdad esté dibujando el modelo de CRÉDITOS (si no, no prueba nada).
    await expect(page.locator(".lp-price-grid")).toContainText("1.200 créditos");
    const tarjetas = page.locator(".lp-price-grid");
    await expect(tarjetas).toBeVisible();
    expect(await tarjetas.innerText()).not.toMatch(prohibido);
    expect(await page.locator("body").innerText()).not.toMatch(/≈/);
  });

  test("/precios: tarjetas y recargas (si hay catálogo)", async ({ page }) => {
    await page.goto("/precios");
    // `/precios` lee el catálogo EN EL SERVIDOR (no hay llamada del navegador que servirle): sin
    // API muestra su aviso y no hay tarjetas que mirar. La rama de créditos la cubre la portada.
    test.skip((await page.locator(".lp-price").count()) === 0, "sin catálogo en este entorno: lo cubre la prueba de la portada");
    for (const sel of [".lp-price", ".lp-recarga"]) {
      for (const t of await page.locator(sel).allInnerTexts()) expect(t, sel).not.toMatch(prohibido);
    }
  });
});
