"use client";

import { useState } from "react";
import { apiBase } from "@/lib/api-base";

/**
 * PAGAR SIN TENER CUENTA — el formulario mínimo.
 *
 * Pide lo imprescindible y nada más: el correo (que es por donde vuelve) y, opcional, el
 * teléfono y el nombre del negocio. El registro completo viene DESPUÉS de pagar, con un enlace.
 *
 * El orden es a propósito. Antes había que crear la cuenta para poder pagar, y el registro es
 * exactamente donde se cae la mitad de la gente que llega de un anuncio: nombre, correo,
 * contraseña, nombre del negocio, rubro, confirmar el correo… todo eso antes de haber visto nada.
 * Acá el visitante paga en dos campos y arma su cuenta cuando ya es cliente.
 *
 * La casilla de recarga automática va MARCADA (decisión del dueño): es legal con el texto
 * explícito, el monto y el tope a la vista. El texto lo manda el SERVIDOR junto con el plan, no
 * se redacta acá: lo que vale ante un reclamo es lo que se mostró, y el servidor es quien lo
 * guarda al aceptar.
 */
export function ComprarPlan({
  planCode,
  planName,
  consentTexto,
}: {
  planCode: string;
  planName: string;
  consentTexto: string | null;
}) {
  const [abierto, setAbierto] = useState(false);
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [businessName, setBusinessName] = useState("");
  const [recarga, setRecarga] = useState(true);
  const [yendo, setYendo] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function pagar(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setYendo(true);
    try {
      const res = await fetch(`${apiBase()}/public/checkout`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          planCode,
          email: email.trim(),
          phone: phone.trim() || undefined,
          businessName: businessName.trim() || undefined,
          autoRecharge: { enabled: recarga },
          // Atribución: de qué anuncio viene. Se lee de la URL y se manda tal cual; si no hay,
          // no se inventa nada.
          ...leerAtribucion(),
        }),
      });
      const j = (await res.json().catch(() => null)) as { url?: string; message?: string } | null;
      if (!res.ok || !j?.url) {
        setError(j?.message ?? "No pudimos abrir el pago. Inténtalo de nuevo en un momento.");
        setYendo(false);
        return;
      }
      window.location.href = j.url;
    } catch {
      setError("No pudimos abrir el pago. Revisa tu conexión e inténtalo de nuevo.");
      setYendo(false);
    }
  }

  if (!abierto) {
    return (
      <button type="button" className="lp-btn lp-full" onClick={() => setAbierto(true)} data-precios-pagar={planCode}>
        Pagar y crear mi cuenta
      </button>
    );
  }

  return (
    <form onSubmit={pagar} style={{ display: "grid", gap: 8, textAlign: "left" }}>
      <label style={{ fontSize: 12, fontWeight: 600 }}>
        Tu correo
        <input
          type="email"
          required
          value={email}
          onChange={(ev) => setEmail(ev.target.value)}
          placeholder="tu@correo.cl"
          autoComplete="email"
          style={campo}
        />
      </label>
      <label style={{ fontSize: 12, fontWeight: 600 }}>
        Tu WhatsApp <span style={{ fontWeight: 400, opacity: 0.7 }}>(opcional)</span>
        <input type="tel" value={phone} onChange={(ev) => setPhone(ev.target.value)} placeholder="+56 9 1234 5678" autoComplete="tel" style={campo} />
      </label>
      <label style={{ fontSize: 12, fontWeight: 600 }}>
        Tu negocio <span style={{ fontWeight: 400, opacity: 0.7 }}>(opcional)</span>
        <input value={businessName} onChange={(ev) => setBusinessName(ev.target.value)} placeholder="Clínica Sonrisa" style={campo} />
      </label>
      {consentTexto ? (
        <label style={{ display: "flex", gap: 8, alignItems: "flex-start", fontSize: 11.5, lineHeight: 1.45 }}>
          <input type="checkbox" checked={recarga} onChange={(ev) => setRecarga(ev.target.checked)} style={{ marginTop: 3 }} />
          <span style={{ opacity: 0.85 }}>{consentTexto}</span>
        </label>
      ) : null}
      {error ? <p style={{ color: "var(--danger, #c0392b)", fontSize: 12, margin: 0 }}>{error}</p> : null}
      <button type="submit" className="lp-btn lp-full" disabled={yendo}>
        {yendo ? "Abriendo el pago…" : `Pagar el ${planName}`}
      </button>
      <p style={{ fontSize: 11, opacity: 0.7, margin: 0 }}>
        Pagas primero y creas tu cuenta con un enlace que te llega al correo. Te tomará un minuto.
      </p>
    </form>
  );
}

const campo: React.CSSProperties = {
  display: "block",
  width: "100%",
  marginTop: 4,
  padding: "9px 11px",
  borderRadius: 10,
  border: "1px solid var(--line, rgba(255,255,255,.18))",
  background: "transparent",
  color: "inherit",
  font: "inherit",
  fontWeight: 400,
};

/**
 * Atribución del anuncio, leída de la URL. Si no hay nada, no se manda nada: un `utm` vacío en la
 * base es peor que ninguno, porque parece que la venta vino de una campaña.
 */
function leerAtribucion(): Record<string, unknown> {
  if (typeof window === "undefined") return {};
  const q = new URLSearchParams(window.location.search);
  const utm: Record<string, string> = {};
  for (const k of ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"]) {
    const v = q.get(k);
    if (v) utm[k] = v.slice(0, 200);
  }
  const fbclid = q.get("fbclid");
  const ctwaClid = q.get("ctwa_clid");
  const ref = q.get("ref");
  return {
    ...(Object.keys(utm).length ? { utm } : {}),
    ...(fbclid ? { fbclid: fbclid.slice(0, 255) } : {}),
    ...(ctwaClid ? { ctwaClid: ctwaClid.slice(0, 255) } : {}),
    ...(ref ? { ref: ref.slice(0, 120) } : {}),
  };
}
