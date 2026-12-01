"use client";
import { useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { apiBase } from "@/lib/api-base";
import { EVENTO_CONSENTIMIENTO, esRutaDeMarketing, leerCookie, puedeMedir } from "@/lib/consentimiento";
import { cargarPixel, medir, rubroDeRuta } from "@/lib/pixel";
import {
  COOKIE_ATRIBUCION,
  DIAS_ATRIBUCION,
  mezclarAtribucion,
  parsearAtribucion,
  serializarAtribucion,
  toqueDesdeEntrada,
  type Atribucion,
  type Toque,
} from "@/lib/atribucion";

/**
 * M1 — EL PIXEL Y LA ATRIBUCIÓN, solo en las rutas de marketing.
 *
 * Va en el layout raíz pero se dibuja —y mide— SOLO en la lista blanca de `consentimiento.ts`.
 * El panel, el mini-sitio público de cada cliente (`/n/*`) y el super admin quedan fuera y no
 * pueden entrar: ahí el visitante es el cliente final de NUESTRO cliente, no alguien que llegó
 * por un anuncio nuestro, y medirlo sería mandarle a Meta el tráfico de un tercero.
 *
 * ## Tres decisiones que no se ven en el código
 *
 * **El primer toque se guarda en memoria antes del consentimiento.** La atribución se pierde en
 * el primer clic: el `fbclid` está en la URL de la página de aterrizaje y en ninguna otra. Si
 * solo se leyera después del «aceptado», quien acepta tras navegar una página ya habría perdido
 * de dónde vino. Una variable del módulo no es almacenamiento y no necesita permiso; a la cookie
 * solo baja cuando hay consentimiento.
 *
 * **El `PageView` se dispara en cada cambio de ruta.** Next no recarga la página al navegar, así
 * que sin esto Meta vería una sola visita por sesión y el embudo del anuncio quedaría cortado en
 * la primera pantalla.
 *
 * **El Pixel ID sale del API, no del build.** Un `NEXT_PUBLIC_` obliga a desplegar para cambiar
 * de conjunto de datos, y el dueño tiene que poder apagar la medición sin un deploy. Es el único
 * dato de medición que puede viajar al navegador: el token de CAPI nunca sale del servidor.
 */

/** El primer toque de esta pestaña, antes de que haya consentimiento para escribirlo. */
let toqueEnMemoria: Toque | null = null;

export default function MarketingPixel() {
  const pathname = usePathname();
  const [pixelId, setPixelId] = useState<string | null>(null);
  const [consentido, setConsentido] = useState(false);
  /** La última ruta por la que se mandó `PageView`, para no mandarlo dos veces por la misma. */
  const ultimaVista = useRef<string | null>(null);
  const enRuta = Boolean(pathname && esRutaDeMarketing(pathname));

  // 1. El toque: se lee SIEMPRE que la ruta sea de marketing, con o sin consentimiento, pero
  //    solo a memoria. Es el dato que no se puede recuperar después.
  useEffect(() => {
    if (!enRuta) return;
    const toque = toqueDesdeEntrada({
      search: window.location.search,
      pathname: window.location.pathname,
      referrer: document.referrer,
      fbp: leerCookie("_fbp"),
    });
    toqueEnMemoria = toque;
    if (!puedeMedir()) return;
    guardarToque(toque);
  }, [pathname, enRuta]);

  // 2. El consentimiento, que puede llegar después de haber aterrizado. `AvisoCookies` avisa con
  //    un evento propio: sin él habría que recargar la página para que el Pixel arrancara, y
  //    nadie recarga después de apretar "Aceptar".
  useEffect(() => {
    const leer = () => setConsentido(puedeMedir());
    leer();
    window.addEventListener(EVENTO_CONSENTIMIENTO, leer);
    return () => window.removeEventListener(EVENTO_CONSENTIMIENTO, leer);
  }, [pathname]);

  // 3. Al aceptar, el toque que estaba en memoria baja a la cookie.
  useEffect(() => {
    if (!consentido || !enRuta || !toqueEnMemoria) return;
    guardarToque(toqueEnMemoria);
  }, [consentido, enRuta]);

  // 4. El Pixel ID. Se pide una sola vez y solo en una ruta de marketing con consentimiento: en
  //    el panel no hay nada que medir, así que tampoco hay nada que preguntar.
  useEffect(() => {
    if (!enRuta || !consentido || pixelId !== null) return;
    let vivo = true;
    fetch(`${apiBase()}/public/marketing-config`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => {
        if (!vivo) return;
        // `enabled` apagado = el dueño cortó la medición desde el panel. Se respeta acá también,
        // y no solo en el servidor: si no, el navegador seguiría mandando eventos al conjunto de
        // datos mientras el servidor calla, y en Events Manager se vería media medición.
        setPixelId(j && j.enabled && typeof j.pixelId === "string" ? j.pixelId : "");
      })
      .catch(() => {
        if (vivo) setPixelId("");
      });
    return () => {
      vivo = false;
    };
  }, [enRuta, consentido, pixelId]);

  // 5. Cargar y medir. `PageView` en cada ruta de marketing; `ViewContent` solo en las de rubro.
  useEffect(() => {
    if (!enRuta || !consentido || !pixelId) return;
    cargarPixel(pixelId);
    if (ultimaVista.current === pathname) return;
    ultimaVista.current = pathname ?? null;
    medir("PageView");
    const rubro = pathname ? rubroDeRuta(pathname) : null;
    if (rubro) medir("ViewContent", { params: { content_category: rubro } });
  }, [enRuta, consentido, pixelId, pathname]);

  return null;
}

/** Mezcla el toque con lo que ya había y lo deja en la cookie. Nunca lanza. */
function guardarToque(toque: Toque): void {
  try {
    const previa: Atribucion | null = parsearAtribucion(leerCookie(COOKIE_ATRIBUCION));
    const mezclada = mezclarAtribucion(previa, toque);
    const seguro = location.protocol === "https:" ? "; Secure" : "";
    document.cookie = `${COOKIE_ATRIBUCION}=${serializarAtribucion(mezclada)}; Path=/; Max-Age=${DIAS_ATRIBUCION * 86_400}; SameSite=Lax${seguro}`;
  } catch {
    /* Una cookie que no se puede escribir no puede romper la página. */
  }
}
