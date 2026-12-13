"use client";

import { useEffect, useState } from "react";
import { api } from "@/lib/api";
import { leerNonceMeta, tomarNonceMeta } from "@/lib/oauth-meta";
import { rutaDeVuelta } from "@/lib/oauth-meta-vuelta";

/**
 * VUELTA DE «CONECTAR CON META» (prelanzamiento, 12-dic-2026).
 *
 * Meta devuelve al cliente a la API, que verifica el `state` y lo manda acá con el código. Esta
 * pantalla termina la conexión con la sesión del usuario y el nonce que solo ESTA pestaña tiene
 * (`lib/oauth-meta.ts`): si el enlace de autorización lo abrió otra persona, su navegador no tiene
 * el nonce y la API no canjea nada. Después vuelve a la pantalla que pidió la conexión con
 * `?meta=ok|permisos|error|invalid`, que ya sabe qué decir.
 */
export default function VueltaDeMeta() {
  const [texto, setTexto] = useState("Terminando la conexión con Meta…");

  useEffect(() => {
    const qs = new URLSearchParams(window.location.search);
    const code = qs.get("code");
    const state = qs.get("state");
    const nonce = leerNonceMeta();
    if (!code || !state || !nonce) {
      tomarNonceMeta();
      window.location.replace(rutaDeVuelta(null, "invalid"));
      return;
    }
    api<{ resultado: string; retorno: string | null }>("/integrations/meta-crm/oauth/finish", { method: "POST", body: JSON.stringify({ code, state, nonce }) })
      .then((r) => {
        tomarNonceMeta();
        window.location.replace(rutaDeVuelta(r.retorno, r.resultado));
      })
      .catch(() => {
        tomarNonceMeta();
        setTexto("No pudimos terminar la conexión con Meta. Vuelve a Canales e inténtalo de nuevo.");
        window.setTimeout(() => window.location.replace(rutaDeVuelta(null, "error")), 2500);
      });
  }, []);

  return (
    <main style={{ minHeight: "100dvh", display: "grid", placeItems: "center", padding: 24 }}>
      <p role="status" style={{ fontSize: 15, color: "var(--ink)" }}>
        {texto}
      </p>
    </main>
  );
}
