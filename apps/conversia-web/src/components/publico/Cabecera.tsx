"use client";

import { useEffect, useState } from "react";
import { LayoutDashboard, Menu, Moon, Sun, X } from "lucide-react";
import { clearToken, getRefreshToken, getSessionDeadline, getToken } from "@/lib/api";
import { estadoDelVisitante } from "@/lib/sesion";

/**
 * CABECERA de las páginas públicas (la portada y `/precios`).
 *
 * Vivía dentro de `landing.tsx`, así que `/precios` —la página a la que llevan los anuncios,
 * el bot vendedor y el texto de consentimiento— no tenía NI cabecera ni pie: se abría sin
 * logo, sin menú y sin una sola forma de seguir navegando. Quien llegaba ahí de un anuncio y
 * quería ver cómo funciona el producto tenía que teclear el dominio a mano.
 *
 * `enLaPortada` decide cómo se arman los enlaces de sección y no es cosmético: en la portada
 * son ancla (`#como`), pero en cualquier otra ruta un `#como` suelto no lleva a ninguna parte
 * —el navegador se queda en la misma página buscando un id que no existe—, así que ahí tienen
 * que apuntar a `/#como`. Es el defecto que aparece solo cuando una cabecera compartida se
 * copia tal cual de la portada a otra página.
 */

const ENLACES: { href: string; texto: string; esRuta?: boolean }[] = [
  { href: "#como", texto: "Cómo funciona" },
  { href: "#funciones", texto: "Funciones" },
  { href: "/precios", texto: "Precios", esRuta: true },
  { href: "#faq", texto: "Preguntas" },
];

export function Cabecera({ enLaPortada = false }: { enLaPortada?: boolean }) {
  // Arranca SIEMPRE en "anónimo" y solo cambia en el efecto: leer localStorage para el primer
  // render rompería la hidratación (el servidor no lo tiene) — es el React #418 que ya nos
  // costó una pantalla. Como consecuencia, el botón del panel aparece un instante después
  // del paint.
  const [visitante, setVisitante] = useState<"anonimo" | "con-sesion">("anonimo");
  const [menu, setMenu] = useState(false);

  // Una sesión MUERTA (access vencido y sin refresh con qué renovarla) se limpia acá mismo,
  // para no dejar basura que después mande al login con un aviso de expiración que el
  // visitante no pidió.
  useEffect(() => {
    const estado = estadoDelVisitante(getToken(), getRefreshToken(), getSessionDeadline());
    if (estado === "muerta") clearToken();
    setVisitante(estado === "con-sesion" ? "con-sesion" : "anonimo");
  }, []);
  const conSesion = visitante === "con-sesion";
  const href = (e: (typeof ENLACES)[number]) => (e.esRuta || enLaPortada ? e.href : `/${e.href}`);

  // El interruptor de tema. Arranca en `null` y lo resuelve el efecto por la misma razón que
  // la sesión: el servidor no sabe qué tema puso el guion de arranque, así que pintarlo en el
  // primer render rompe la hidratación. Mientras no lo sepa, no dibuja ningún icono.
  const [tema, setTema] = useState<"light" | "dark" | null>(null);
  useEffect(() => {
    setTema(document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light");
  }, []);
  function cambiarTema() {
    const siguiente = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", siguiente);
    try {
      localStorage.setItem("conversia_theme", siguiente);
    } catch {
      /* ventana privada: el tema vale para esta visita y no se guarda */
    }
    setTema(siguiente);
  }
  const interruptor = tema ? (
    <button
      type="button"
      className="lp-tema"
      onClick={cambiarTema}
      aria-label={tema === "dark" ? "Cambiar a tema claro" : "Cambiar a tema oscuro"}
      title={tema === "dark" ? "Tema claro" : "Tema oscuro"}
    >
      {tema === "dark" ? <Sun size={17} /> : <Moon size={17} />}
    </button>
  ) : null;

  return (
    <>
      <header className="lp-nav">
        <a href={enLaPortada ? "#top" : "/"} className="lp-logo display">
          Conversia
        </a>
        <nav className="lp-links">
          {ENLACES.map((e) => (
            <a key={e.href} href={href(e)}>
              {e.texto}
            </a>
          ))}
        </nav>
        {/* UN solo interruptor, no uno por tamaño de pantalla: dos botones con la misma
            etiqueta son dos controles para un lector de pantalla aunque el CSS esconda uno.
            El hueco se mueve con `margin-left:auto` y queda al lado de los botones en
            escritorio y al lado de la hamburguesa en el teléfono. */}
        <span className="lp-tema-slot">{interruptor}</span>
        <div className="lp-nav-cta">
          {conSesion ? (
            <a href="/inicio" className="lp-btn">
              <LayoutDashboard size={16} /> Ir a mi panel
            </a>
          ) : (
            <>
              <a href="/login" className="lp-ghost">Entrar</a>
              <a href="/crear" className="lp-btn">Crear gratis</a>
            </>
          )}
        </div>
        <button className="lp-burger" aria-label="Menú" aria-expanded={menu} onClick={() => setMenu((v) => !v)}>
          {menu ? <X size={22} /> : <Menu size={22} />}
        </button>
      </header>
      {menu ? (
        <div className="lp-mobile">
          {ENLACES.map((e) => (
            <a key={e.href} href={href(e)} onClick={() => setMenu(false)}>
              {e.texto}
            </a>
          ))}
          {conSesion ? (
            <a href="/inicio" className="lp-btn" onClick={() => setMenu(false)}>
              Ir a mi panel
            </a>
          ) : (
            <>
              <a href="/login" onClick={() => setMenu(false)}>Entrar</a>
              <a href="/crear" className="lp-btn" onClick={() => setMenu(false)}>
                Crear mi asistente gratis
              </a>
            </>
          )}
        </div>
      ) : null}
    </>
  );
}
