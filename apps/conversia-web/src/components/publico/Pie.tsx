"use client";

import { useEffect, useState } from "react";
import { getRefreshToken, getSessionDeadline, getToken } from "@/lib/api";
import { estadoDelVisitante } from "@/lib/sesion";

/**
 * PIE de las páginas públicas (la portada y `/precios`).
 *
 * Lleva los enlaces legales, que es la razón de peso para que esté en TODAS las páginas
 * públicas y no solo en la portada: `/precios` es la página donde alguien decide pagar, y
 * hasta ahora se abría sin Términos, sin Privacidad y sin a quién escribirle.
 *
 * `enLaPortada` tiene el mismo motivo que en [[Cabecera]]: `#funciones` solo existe en la
 * portada.
 */
export function Pie({ enLaPortada = false }: { enLaPortada?: boolean }) {
  const [conSesion, setConSesion] = useState(false);
  useEffect(() => {
    // Solo LEE: la sesión muerta ya la limpia la cabecera, y hacerlo dos veces en el mismo
    // render no agrega nada.
    setConSesion(estadoDelVisitante(getToken(), getRefreshToken(), getSessionDeadline()) === "con-sesion");
  }, []);

  return (
    <footer className="lp-footer">
      <div className="lp-footer-grid">
        <div>
          <p className="lp-logo display">Conversia</p>
          <p className="lp-foot-tag">Atención por WhatsApp con inteligencia artificial para tu negocio.</p>
        </div>
        <div>
          <p className="lp-foot-h">Producto</p>
          <a href="/crear">Crear asistente</a>
          <a href={enLaPortada ? "#funciones" : "/#funciones"}>Funciones</a>
          <a href="/precios">Precios</a>
          {conSesion ? <a href="/inicio">Ir a mi panel</a> : <a href="/login">Entrar</a>}
        </div>
        <div>
          <p className="lp-foot-h">Legal</p>
          <a href="/legal/terminos">Términos</a>
          <a href="/legal/privacidad">Privacidad</a>
        </div>
        <div>
          <p className="lp-foot-h">Contacto</p>
          <a href="mailto:contacto@conversia.cl">contacto@conversia.cl</a>
        </div>
      </div>
      <div className="lp-foot-bottom">
        <span>© {new Date().getFullYear()} Conversia</span>
        {/* Sin la bandera en emoji: Windows no tiene emojis de banderas y mostraba "Hecho en
            Chile CL". */}
        <span>Hecho en Chile</span>
      </div>
    </footer>
  );
}
