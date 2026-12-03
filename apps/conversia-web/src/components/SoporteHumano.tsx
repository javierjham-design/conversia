"use client";
import { useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { LifeBuoy, X } from "lucide-react";
import { api } from "@/lib/api";
import { EVENTO_SOPORTE } from "@/lib/assistant";
import { mensajeDeErrorDeSoporte } from "@/lib/soporte-humano";

/**
 * A4 — HABLAR CON UNA PERSONA SIN SALIR DEL PANEL.
 *
 * Cuando Convi no puede responder (proveedor caído, la cuenta suspendida, una cuenta sin Convi) y
 * no hay WhatsApp de soporte configurado, el botón «hablar con una persona» abría
 * `mailto:soporte@conversia.cl`… y conversia.cl NO recibe correo: rebotaba. Ahora abre esto: un
 * formulario que deja un ticket con su CÓDIGO (`POST /support`) en la consola del equipo, y cuya
 * respuesta le llega al dueño en el panel.
 *
 * Lo abre cualquiera con el evento `conversia:soporte:abrir` (ver `abrirSoporteHumano`). Es un
 * modal a pantalla completa con velo: lo abrió el dueño, y se cierra con la X, el velo o Escape.
 */
export function SoporteHumano() {
  const pathname = usePathname();
  const [abierto, setAbierto] = useState(false);
  const [texto, setTexto] = useState("");
  const [enviando, setEnviando] = useState(false);
  const [codigo, setCodigo] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const areaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    function onAbrir(e: Event) {
      const contexto = String(((e as CustomEvent).detail as { contexto?: string } | undefined)?.contexto ?? "");
      setTexto(contexto ? `${contexto}\n\n` : "");
      setCodigo(null);
      setError(null);
      setAbierto(true);
      window.setTimeout(() => areaRef.current?.focus(), 50);
    }
    window.addEventListener(EVENTO_SOPORTE, onAbrir);
    return () => window.removeEventListener(EVENTO_SOPORTE, onAbrir);
  }, []);

  useEffect(() => {
    if (!abierto) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setAbierto(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [abierto]);

  async function enviar(e: React.FormEvent) {
    e.preventDefault();
    if (enviando) return;
    setEnviando(true);
    setError(null);
    try {
      const r = await api<{ ok: boolean; code: string | null }>("/support", {
        method: "POST",
        body: JSON.stringify({ subject: "Desde el panel", message: texto.trim(), url: pathname }),
      });
      setCodigo(r.code ?? "");
    } catch (err) {
      setError(mensajeDeErrorDeSoporte((err as { status?: number }).status));
    } finally {
      setEnviando(false);
    }
  }

  if (!abierto) return null;
  return (
    <div role="presentation" onClick={() => setAbierto(false)} style={{ position: "fixed", inset: 0, zIndex: 60, background: "rgba(0,0,0,.45)", display: "grid", placeItems: "center", padding: 16 }}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Hablar con una persona del equipo"
        onClick={(e) => e.stopPropagation()}
        className="card"
        style={{ width: "min(440px, 100%)", maxHeight: "calc(100dvh - 32px)", overflowY: "auto", padding: 18, background: "var(--surface-solid)", borderRadius: 16 }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 10 }}>
          <LifeBuoy size={18} style={{ color: "var(--acc-deep)", flexShrink: 0 }} />
          <h2 style={{ margin: 0, fontSize: 16, fontWeight: 650, flex: 1 }}>Hablar con una persona del equipo</h2>
          <button onClick={() => setAbierto(false)} aria-label="Cerrar" style={{ border: "none", background: "transparent", cursor: "pointer", color: "var(--ink-dim)", lineHeight: 0 }}><X size={18} /></button>
        </div>
        {codigo !== null ? (
          <div role="status" data-testid="soporte-enviado">
            <p style={{ margin: "0 0 8px", fontSize: 14, lineHeight: 1.45 }}>
              Listo, tu mensaje le llegó al equipo{codigo ? <> con el código <b>{codigo}</b></> : null}.
            </p>
            <p className="text-dim" style={{ margin: "0 0 14px", fontSize: 13, lineHeight: 1.45 }}>
              Una persona lo revisa en horario hábil. La respuesta te llega acá en el panel: en tu conversación con Convi y en la campana de avisos de Hoy.
            </p>
            <button onClick={() => setAbierto(false)} className="btn-accent" style={{ border: "none", cursor: "pointer", fontSize: 13, padding: "8px 16px" }}>Entendido</button>
          </div>
        ) : (
          <form onSubmit={enviar}>
            <p className="text-dim" style={{ margin: "0 0 10px", fontSize: 13, lineHeight: 1.45 }}>
              Cuéntanos qué pasa. Queda como un caso con código, y la respuesta te llega acá en el panel.
            </p>
            <textarea
              ref={areaRef}
              value={texto}
              onChange={(e) => setTexto(e.target.value)}
              rows={5}
              maxLength={4000}
              aria-label="Tu mensaje para el equipo"
              placeholder="Ej.: pagué el plan y mi asistente sigue pausado"
              style={{ width: "100%", boxSizing: "border-box", resize: "vertical", padding: "10px 12px", borderRadius: 12, border: "1px solid var(--line)", background: "var(--surface-solid)", color: "var(--ink)", fontSize: 14, fontFamily: "inherit" }}
            />
            {error ? <p role="alert" style={{ margin: "8px 0 0", fontSize: 12.5, color: "var(--danger)" }}>{error}</p> : null}
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 12 }}>
              <button type="button" onClick={() => setAbierto(false)} style={{ border: "1px solid var(--line)", background: "transparent", color: "var(--ink-dim)", borderRadius: 999, cursor: "pointer", fontSize: 13, padding: "7px 14px" }}>Cancelar</button>
              <button type="submit" className="btn-accent" disabled={enviando || texto.trim().length < 5} style={{ border: "none", cursor: "pointer", fontSize: 13, padding: "7px 16px", opacity: enviando || texto.trim().length < 5 ? 0.5 : 1 }}>
                {enviando ? "Enviando…" : "Enviar al equipo"}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
