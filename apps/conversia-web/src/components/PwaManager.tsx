"use client";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Download, RefreshCw, Share, X } from "lucide-react";
import { api } from "@/lib/api";

/* M1 (PWA) — instalación guiada + aviso de versión nueva.
 *  - Android/escritorio: captura `beforeinstallprompt` y ofrece "Instalar".
 *  - iOS (16.4+): no hay prompt; muestra instrucciones (Compartir → Añadir a inicio).
 *  - Registra `pwa.installed` (auditoría) para medir adopción.
 *  - Detecta un SW nuevo en espera y ofrece "Recargar" (coherente con el SW: SKIP_WAITING). */

const DISMISS_KEY = "conversia_pwa_install_dismissed";

function isStandalone(): boolean {
  try {
    return window.matchMedia("(display-mode: standalone)").matches || (window.navigator as any).standalone === true;
  } catch {
    return false;
  }
}

/**
 * `mostrarInstalar` lo decide el AppShell con `avisoQueToca()` (un aviso arriba a la vez), y
 * `onInstalarDisponible` le cuenta si hay algo que ofrecer. El de «versión nueva» no entra en la
 * regla: es corto y se resuelve con un toque.
 */
export function PwaManager({ mostrarInstalar = true, onInstalarDisponible }: { mostrarInstalar?: boolean; onInstalarDisponible?: (si: boolean) => void } = {}) {
  const router = useRouter();
  const [installEvt, setInstallEvt] = useState<any>(null);
  const [showIosHint, setShowIosHint] = useState(false);
  const [updateReg, setUpdateReg] = useState<ServiceWorkerRegistration | null>(null);
  const [dismissed, setDismissed] = useState(true);
  const instalarDisponible = !dismissed && !updateReg && (Boolean(installEvt) || showIosHint);
  useEffect(() => {
    onInstalarDisponible?.(instalarDisponible);
  }, [instalarDisponible, onInstalarDisponible]);

  // M2 — al tocar una notificación push, el SW manda {type:"navigate",link}; navegamos
  // dentro de la app (imprescindible en iOS, donde el SW no puede navegar el cliente).
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    const onMsg = (e: MessageEvent) => {
      const d = e.data;
      if (d && d.type === "navigate" && typeof d.link === "string") {
        try {
          const url = new URL(d.link, window.location.origin);
          if (url.origin === window.location.origin) router.push(url.pathname + url.search);
        } catch {
          /* noop */
        }
      }
    };
    navigator.serviceWorker.addEventListener("message", onMsg);
    return () => navigator.serviceWorker.removeEventListener("message", onMsg);
  }, [router]);

  useEffect(() => {
    try {
      setDismissed(localStorage.getItem(DISMISS_KEY) === "1");
    } catch {
      /* noop */
    }
    if (isStandalone()) return; // ya instalada: nada que ofrecer

    const onBip = (e: Event) => {
      e.preventDefault();
      setInstallEvt(e);
    };
    const onInstalled = () => {
      setInstallEvt(null);
      setShowIosHint(false);
      try {
        localStorage.setItem(DISMISS_KEY, "1");
      } catch {
        /* noop */
      }
      // Auditoría de adopción (best-effort, no rompe nada si falla).
      void api("/auth/pwa-installed", { method: "POST", body: JSON.stringify({ platform: navigator.platform || "web" }) }).catch(() => undefined);
    };
    window.addEventListener("beforeinstallprompt", onBip);
    window.addEventListener("appinstalled", onInstalled);

    // iOS: sin beforeinstallprompt. Mostrar instrucciones si es iPhone/iPad en Safari.
    const ua = navigator.userAgent || "";
    const isIOS = /iphone|ipad|ipod/i.test(ua);
    const isSafari = /safari/i.test(ua) && !/crios|fxios|edgios/i.test(ua);
    if (isIOS && isSafari) setShowIosHint(true);

    return () => {
      window.removeEventListener("beforeinstallprompt", onBip);
      window.removeEventListener("appinstalled", onInstalled);
    };
  }, []);

  // Detección de versión nueva del service worker.
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    let active = true;
    navigator.serviceWorker.getRegistration().then((reg) => {
      if (!reg || !active) return;
      if (reg.waiting && navigator.serviceWorker.controller) setUpdateReg(reg);
      reg.addEventListener("updatefound", () => {
        const nw = reg.installing;
        if (!nw) return;
        nw.addEventListener("statechange", () => {
          if (nw.state === "installed" && navigator.serviceWorker.controller) setUpdateReg(reg);
        });
      });
    });
    // BUG ARREGLADO (jornada G, 28-oct): esto recargaba la página en la PRIMERA visita de
    // cada cliente. El service worker nuevo llama a `clients.claim()` al activarse, así que
    // toma el control de una pestaña que todavía no tenía ninguno → `controllerchange` →
    // recarga. No había nada que refrescar: la página que se estaba viendo ya era la nueva.
    //
    // Lo que rompía: al volver de la pasarela a `/cobros?pago=ok`, la pantalla alcanzaba a
    // mostrar "Pago recibido" y limpiaba la query; medio segundo después la recarga traía
    // `/cobros` sin query y el aviso desaparecía. El cliente que acababa de pagar no veía
    // ninguna confirmación. En el e2e se veía como una carrera: el proyecto `iphone` pasaba
    // y `desktop` fallaba con el mismo código.
    //
    // La recarga tiene sentido SOLO cuando un service worker nuevo reemplaza a uno que ya
    // estaba controlando la pestaña (ahí sí cambió el código servido). Si no había
    // controlador, el cambio es la instalación inicial y no se recarga nada.
    const habiaControlador = Boolean(navigator.serviceWorker.controller);
    let reloaded = false;
    const onControllerChange = () => {
      if (reloaded || !habiaControlador) return;
      reloaded = true;
      window.location.reload();
    };
    navigator.serviceWorker.addEventListener("controllerchange", onControllerChange);
    return () => {
      active = false;
      navigator.serviceWorker.removeEventListener("controllerchange", onControllerChange);
    };
  }, []);

  async function doInstall() {
    if (!installEvt) return;
    try {
      installEvt.prompt();
      await installEvt.userChoice;
    } catch {
      /* el usuario cerró el diálogo */
    }
    setInstallEvt(null);
  }

  function dismiss() {
    setInstallEvt(null);
    setShowIosHint(false);
    try {
      localStorage.setItem(DISMISS_KEY, "1");
    } catch {
      /* noop */
    }
  }

  function applyUpdate() {
    updateReg?.waiting?.postMessage("SKIP_WAITING");
    setUpdateReg(null);
  }

  /**
   * Este aviso **ya no flota**: va en el flujo, arriba del contenido, junto al de verificar
   * el correo.
   *
   * Estaba `position: fixed` a 12px del borde inferior con z-index 60, o sea apoyado encima
   * de la barra de pestañas (bottom 0, 62px de alto, z-index 20) — la ÚNICA navegación que
   * hay en un teléfono. Quien no cerrara "Instala Conversia" no podía tocar ningún ítem del
   * menú. Lo cazó la jornada I al intentar abrir "Más" en iPhone.
   *
   * Subirlo 62px no era el arreglo: ahí tapaba el botón "Reintentar" de la tarjeta de
   * saldo, y lo cazaron las jornadas B y H. Una barra fija abajo SIEMPRE tapa algo; lo que
   * cambia es qué. En el flujo no tapa nada, en ningún ancho ni a ninguna altura de scroll.
   */
  const barBase: React.CSSProperties = {
    margin: "12px 16px 0",
    maxWidth: 560,
    borderRadius: 14,
    padding: "12px 14px",
    display: "flex",
    alignItems: "center",
    gap: 10,
  };

  return (
    <>
      {/* Versión nueva disponible */}
      {updateReg ? (
        <div className="card pwa-barra" style={{ ...barBase, borderColor: "var(--acc)", background: "var(--surface-solid)" }}>
          <RefreshCw size={18} style={{ color: "var(--acc-txt)", flexShrink: 0 }} />
          <span style={{ flex: 1, fontSize: 13.5 }}>Hay una versión nueva de Conversia.</span>
          <button onClick={applyUpdate} className="btn-accent" style={{ border: "none", cursor: "pointer", fontSize: 13, padding: "7px 14px" }}>Recargar</button>
        </div>
      ) : null}

      {/* Instalación (Android/escritorio) */}
      {mostrarInstalar && !dismissed && !updateReg && installEvt ? (
        <div className="card pwa-barra" style={{ ...barBase, background: "var(--surface-solid)" }}>
          <Download size={18} style={{ color: "var(--acc-txt)", flexShrink: 0 }} />
          <span style={{ flex: 1, fontSize: 13.5 }}>Instala Conversia en tu {isMobile() ? "teléfono" : "equipo"} para abrirla como app y recibir avisos.</span>
          <button onClick={doInstall} className="btn-accent" style={{ border: "none", cursor: "pointer", fontSize: 13, padding: "7px 14px", whiteSpace: "nowrap" }}>Instalar</button>
          <button onClick={dismiss} aria-label="Cerrar" className="boton-icono"><X size={16} /></button>
        </div>
      ) : null}

      {/* Instrucciones iOS */}
      {mostrarInstalar && !dismissed && !updateReg && !installEvt && showIosHint ? (
        <div className="card pwa-barra" style={{ ...barBase, background: "var(--surface-solid)", alignItems: "flex-start" }}>
          <Share size={18} style={{ color: "var(--acc-txt)", flexShrink: 0, marginTop: 2 }} />
          <span style={{ flex: 1, fontSize: 13 }}>
            Instala Conversia: toca <strong>Compartir</strong> <Share size={12} style={{ verticalAlign: "middle" }} /> y luego <strong>“Añadir a pantalla de inicio”</strong>. Así recibes avisos aunque la cierres.
          </span>
          <button onClick={dismiss} aria-label="Cerrar" className="boton-icono"><X size={16} /></button>
        </div>
      ) : null}
    </>
  );
}

function isMobile(): boolean {
  try {
    return window.matchMedia("(max-width: 768px)").matches;
  } catch {
    return false;
  }
}
