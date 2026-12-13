"use client";

import { useEffect, useState } from "react";
import { api } from "@/lib/api";

/**
 * VUELTA DE «CONECTAR CON META» en el panel de TuBot (prelanzamiento, 12-dic-2026).
 *
 * Meta devuelve al cliente a la API, que verifica el `state` y lo manda acá con el código. Esta
 * pantalla termina la conexión con la sesión del usuario y el nonce que solo ESTA pestaña guardó al
 * pedir la autorización: un enlace de autorización ajeno no sirve, porque el navegador de quien lo
 * abre no tiene el nonce. Después vuelve al Centro Meta CRM con el `?oauth=` que ya sabe mostrar.
 */
const CLAVE_NONCE = "cv_oauth_meta_nonce";
const COMO_LO_LEE_LA_PANTALLA: Record<string, string> = { ok: "connected", permisos: "permisos", error: "error", invalid: "invalid", denied: "denied" };

function nonce(borrar: boolean): string | null {
  try {
    const n = window.sessionStorage.getItem(CLAVE_NONCE);
    if (borrar) window.sessionStorage.removeItem(CLAVE_NONCE);
    return n;
  } catch {
    return null;
  }
}

const volver = (resultado: string) => window.location.replace(`/integrations/meta-crm?oauth=${COMO_LO_LEE_LA_PANTALLA[resultado] ?? "error"}`);

export default function VueltaDeMeta() {
  const [texto, setTexto] = useState("Terminando la conexión con Meta…");

  useEffect(() => {
    const qs = new URLSearchParams(window.location.search);
    const code = qs.get("code");
    const state = qs.get("state");
    const n = nonce(false);
    if (!code || !state || !n) {
      nonce(true);
      volver("invalid");
      return;
    }
    api<{ resultado: string }>("/integrations/meta-crm/oauth/finish", { method: "POST", body: JSON.stringify({ code, state, nonce: n }) })
      .then((r) => {
        nonce(true);
        volver(r.resultado);
      })
      .catch(() => {
        nonce(true);
        setTexto("No pudimos terminar la conexión con Meta. Vuelve al Centro Meta CRM e inténtalo de nuevo.");
        window.setTimeout(() => volver("error"), 2500);
      });
  }, []);

  return (
    <main className="grid min-h-screen place-items-center p-6">
      <p role="status" className="text-sm text-slate-700">
        {texto}
      </p>
    </main>
  );
}
