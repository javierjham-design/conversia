/**
 * QUÉ TEMA NACE EN CADA RUTA.
 *
 * El panel es Nocturna (oscuro): es la herramienta con la que el cliente trabaja horas y el
 * canon de `docs/CONVERSIA_DISENO.md` lo fija así. Las páginas PÚBLICAS son otra cosa —son la
 * vitrina, se leen una vez y compiten con las de la competencia, que son todas claras—, así que
 * nacen en claro. Es el MISMO sistema de tokens: modo claro es "el mismo layout con piel de
 * porcelana", no un segundo diseño.
 *
 * Lo que el visitante elige con el interruptor de la cabecera MANDA sobre esto y vale para
 * todas las rutas: la preferencia guardada siempre gana.
 *
 * Decidir esto en el arranque y no en React es la diferencia entre que la página salga del
 * color correcto y que salga oscura y parpadee a clara un instante después (el mismo React #418
 * que ya costó una pantalla).
 */

/**
 * Rutas que nacen en CLARO. El resto —el panel, el super admin, el mini-sitio— en Nocturna.
 *
 * Es TODO el embudo público, no solo la vitrina: con la lista corta, el recorrido de un
 * visitante nuevo era portada (claro) → /crear (claro) → /registro (OSCURO), y el cambio de piel
 * justo en el formulario de alta se lee como "me mandaron a otro sitio". El login y la
 * recuperación de clave van igual: son la puerta, y el panel recién empieza al entrar.
 */
export const RUTAS_EN_CLARO = ["/precios", "/crear", "/legal", "/registro", "/login", "/recuperar", "/verify", "/baja"] as const;

export type Tema = "light" | "dark";

/** El tema con el que nace una ruta cuando el visitante no eligió ninguno. */
export function temaPorDefecto(pathname: string): Tema {
  if (pathname === "/") return "light";
  return RUTAS_EN_CLARO.some((r) => pathname === r || pathname.startsWith(`${r}/`)) ? "light" : "dark";
}

/**
 * El guion que corre ANTES del primer pintado, en el `<head>`.
 *
 * Se genera desde `RUTAS_EN_CLARO` para que la lista viva en UN solo lugar, y se devuelve como
 * texto para poder EJECUTARLO en una prueba: lo que se verifica es el código que de verdad se
 * sirve, no una copia parecida. Sin eso, la lista y el guion se desincronizan y la página sale
 * del color equivocado sin que nada falle.
 */
export function guionDeArranque(): string {
  const rutas = JSON.stringify(RUTAS_EN_CLARO);
  return (
    "(function(){try{" +
    "var r=document.documentElement,p=location.pathname;" +
    `var claro=p==='/'||${rutas}.some(function(x){return p===x||p.indexOf(x+'/')===0;});` +
    "var t=localStorage.getItem('conversia_theme')||(claro?'light':'dark');" +
    "var a=localStorage.getItem('conversia_accent')||'menta';" +
    "r.setAttribute('data-theme',t);r.setAttribute('data-accent',a);" +
    "}catch(e){}})();"
  );
}
