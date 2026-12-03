"use client";
import { useEffect, useState } from "react";
import { Fingerprint, X } from "lucide-react";
import { browserSupportsWebAuthn, platformAuthenticatorIsAvailable, startRegistration } from "@simplewebauthn/browser";
import { api } from "@/lib/api";
import { convieneSugerirPasskey, noOfrecerPasskeyEnEsteAparato, recordarPasskeyEnEsteAparato } from "@/lib/passkey-aparato";

/**
 * P4 — SUGERENCIA de activar Face ID / huella en ESTE aparato.
 *
 * El valor de los passkeys se pierde entero si nadie los activa, y la pantalla donde se activan
 * (Ajustes → Acceso) no la visita quien no sabe que existe. Así que se ofrece una vez, donde la
 * persona ya está, y se acepta el «no» como definitivo (ver `passkey-aparato`).
 *
 * VA EN EL FLUJO, nunca flotando. Un aviso `position: fixed` abajo ya se envió una vez a
 * producción y tapaba la barra de pestañas, que en teléfono es el menú ENTERO: el aviso recibía
 * el toque en vez del botón de abajo, y un `toBeVisible` no lo ve porque los dos elementos
 * están visibles. Lo encierra `passkeys-permisos.test.ts`.
 */
export function SugerirPasskey() {
  const [mostrar, setMostrar] = useState(false);
  const [ocupado, setOcupado] = useState(false);
  const [listo, setListo] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let vivo = true;
    (async () => {
      // Tres condiciones: el navegador puede, el aparato tiene lector (cara/dedo/Hello) y esta
      // persona no lo activó ni lo rechazó acá. `platformAuthenticatorIsAvailable` es el que
      // evita ofrecérselo a un escritorio sin ningún sensor.
      if (!browserSupportsWebAuthn() || !convieneSugerirPasskey()) return;
      const hayLector = await platformAuthenticatorIsAvailable().catch(() => false);
      if (vivo && hayLector) setMostrar(true);
    })();
    return () => {
      vivo = false;
    };
  }, []);

  async function activar() {
    setError(null);
    setOcupado(true);
    try {
      const opciones = await api<Parameters<typeof startRegistration>[0]["optionsJSON"]>("/auth/passkeys/options", { method: "POST" });
      const response = await startRegistration({ optionsJSON: opciones });
      await api("/auth/passkeys", { method: "POST", body: JSON.stringify({ response, label: nombreDelAparato() }) });
      recordarPasskeyEnEsteAparato();
      setListo(true);
    } catch (e) {
      const nombre = (e as { name?: string })?.name ?? "";
      // Cancelar no es una falla: el aviso se queda como estaba, sin texto rojo.
      if (nombre === "NotAllowedError" || nombre === "AbortError") return;
      if (nombre === "InvalidStateError") {
        // Ya estaba activado en esta cuenta: la pista estaba mal, se corrige y el aviso se va.
        recordarPasskeyEnEsteAparato();
        setMostrar(false);
        return;
      }
      const msg = (e as Error)?.message;
      setError(msg && msg.length < 200 ? msg : "No se pudo activar este aparato. Puedes hacerlo en Ajustes → Acceso.");
    } finally {
      setOcupado(false);
    }
  }

  function ahoraNo() {
    noOfrecerPasskeyEnEsteAparato();
    setMostrar(false);
  }

  if (!mostrar) return null;

  // Mismo molde que el aviso del correo (`.aviso-superior` en globals.css): en el teléfono va
  // en UNA línea y la explicación larga queda para el escritorio. Y el AppShell nunca dibuja
  // los dos a la vez (`lib/avisos-superiores.ts`).
  if (listo) {
    return (
      <div className="aviso-superior" role="status">
        <Fingerprint size={16} style={{ flexShrink: 0 }} />
        <span className="aviso-superior-texto">Listo<span className="aviso-superior-extra">. La próxima vez que entres, este aparato te va a pedir la cara o el dedo</span>.</span>
        <button onClick={() => setMostrar(false)} aria-label="Cerrar" className="aviso-superior-cerrar">
          <X size={16} />
        </button>
      </div>
    );
  }

  return (
    <div className="aviso-superior">
      <Fingerprint size={16} style={{ flexShrink: 0 }} />
      <span className="aviso-superior-texto">
        {error ?? (
          <>
            Entra con Face ID o huella<span className="aviso-superior-extra">, sin escribir tu contraseña</span>.
          </>
        )}
      </span>
      <button onClick={() => void activar()} disabled={ocupado} className="aviso-superior-accion" style={{ cursor: ocupado ? "default" : "pointer", opacity: ocupado ? 0.6 : 1 }}>
        {ocupado ? "Activando…" : "Activar"}
      </button>
      {/* Sin opacidad: a 75% el «Ahora no» quedaba en 2,8:1 — justo el botón para decir que no. */}
      <button onClick={ahoraNo} className="aviso-superior-cerrar" style={{ textDecoration: "underline", padding: "0 6px" }}>
        Ahora no
      </button>
    </div>
  );
}

/** El mismo nombre que pone la tarjeta de Ajustes, para que la lista se lea igual. */
function nombreDelAparato(): string {
  const ua = typeof navigator === "undefined" ? "" : navigator.userAgent;
  if (/iPhone/i.test(ua)) return "iPhone";
  if (/iPad/i.test(ua)) return "iPad";
  if (/Android/i.test(ua)) return "Teléfono Android";
  if (/Macintosh|Mac OS X/i.test(ua)) return "Mac";
  if (/Windows/i.test(ua)) return "Computador Windows";
  return "Este dispositivo";
}
