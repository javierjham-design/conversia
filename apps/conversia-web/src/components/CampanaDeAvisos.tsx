"use client";
import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Bell, CheckCheck, MessageCircle, X } from "lucide-react";
import { api } from "@/lib/api";
import { destinoDelAviso, etiquetaDeLaCampana, etiquetaDeNoLeidos, haceCuanto, type Aviso } from "@/lib/avisos";

/**
 * A5 — LA CAMPANA DE AVISOS.
 *
 * Antes la campana de «Hoy» era solo un enlace a Conversaciones: los avisos del panel (`in_app`)
 * se guardaban y no había dónde verlos. Ahora lista `GET /notifications` con los no leídos
 * contados, marca como leído (uno o todos) y lleva a la pantalla de cada aviso. Las conversaciones
 * que esperan respuesta —lo que la campana anunciaba antes— siguen arriba de la lista.
 *
 * El panel se abre a pedido del dueño y se cierra con la X, tocando fuera o con Escape. Va
 * anclado ARRIBA: en teléfono la barra de pestañas de abajo es todo el menú y no se tapa.
 */
export function CampanaDeAvisos({ pendientes = 0 }: { pendientes?: number }) {
  const router = useRouter();
  const [abierta, setAbierta] = useState(false);
  const [avisos, setAvisos] = useState<Aviso[] | null>(null);
  const [noLeidos, setNoLeidos] = useState(0);
  const [falla, setFalla] = useState(false);

  const cargar = useCallback(async () => {
    try {
      const r = await api<{ unread: number; items: Aviso[] }>("/notifications");
      setAvisos(r.items);
      setNoLeidos(r.unread);
      setFalla(false);
    } catch {
      setFalla(true);
    }
  }, []);

  // Al montar, cada 90 s y al volver a la pestaña: el aviso de un cliente esperando no puede
  // depender de recargar la página.
  useEffect(() => {
    void cargar();
    const t = window.setInterval(() => void cargar(), 90_000);
    const alVolver = () => { if (document.visibilityState === "visible") void cargar(); };
    document.addEventListener("visibilitychange", alVolver);
    return () => {
      window.clearInterval(t);
      document.removeEventListener("visibilitychange", alVolver);
    };
  }, [cargar]);

  useEffect(() => {
    if (!abierta) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setAbierta(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [abierta]);

  async function marcarLeido(id?: string) {
    // Optimista: el número baja al tiro. Si el servidor falla, la próxima carga lo corrige.
    setAvisos((prev) => (prev ?? []).map((a) => (!id || a.id === id ? { ...a, readAt: a.readAt ?? new Date().toISOString() } : a)));
    setNoLeidos((n) => (id ? Math.max(0, n - 1) : 0));
    await api("/notifications/read", { method: "POST", body: JSON.stringify(id ? { id } : {}) }).catch(() => undefined);
  }

  async function abrirAviso(a: Aviso) {
    if (!a.readAt) void marcarLeido(a.id);
    const destino = destinoDelAviso(a.link);
    if (destino) {
      setAbierta(false);
      router.push(destino);
    }
  }

  const globo = etiquetaDeNoLeidos(noLeidos);
  return (
    <>
      <button
        type="button"
        onClick={() => { setAbierta((v) => !v); if (!abierta) void cargar(); }}
        aria-label={etiquetaDeLaCampana(noLeidos, pendientes)}
        aria-expanded={abierta}
        aria-haspopup="dialog"
        title={etiquetaDeLaCampana(noLeidos, pendientes)}
        data-testid="campana-avisos"
        className="card"
        style={{ width: 38, height: 38, display: "grid", placeItems: "center", cursor: "pointer", borderRadius: 11, position: "relative", color: "var(--ink)" }}
      >
        <Bell size={17} />
        {globo ? (
          <span aria-hidden="true" style={{ position: "absolute", top: -4, right: -4, minWidth: 18, height: 18, padding: "0 5px", borderRadius: 999, background: "var(--danger)", color: "#fff", fontSize: 10.5, fontWeight: 700, display: "grid", placeItems: "center", boxSizing: "border-box" }}>{globo}</span>
        ) : pendientes ? (
          <span aria-hidden="true" style={{ position: "absolute", top: 8, right: 8, width: 7, height: 7, borderRadius: "50%", background: "var(--warn)" }} />
        ) : null}
      </button>

      {abierta ? (
        <>
          {/* Velo a pantalla completa: tocar fuera cierra. */}
          <div aria-hidden="true" onClick={() => setAbierta(false)} style={{ position: "fixed", inset: 0, zIndex: 55, background: "rgba(0,0,0,.18)" }} />
          <div role="dialog" aria-label="Avisos" className="card cv-avisos-panel">
            <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "12px 14px", borderBottom: "1px solid var(--hairline)" }}>
              <p style={{ margin: 0, fontWeight: 650, fontSize: 14.5, flex: 1 }}>Avisos</p>
              {noLeidos > 0 ? (
                <button type="button" onClick={() => void marcarLeido()} style={{ display: "inline-flex", alignItems: "center", gap: 5, border: "none", background: "transparent", color: "var(--acc-deep)", cursor: "pointer", fontSize: 12.5, padding: 4 }}>
                  <CheckCheck size={14} /> Marcar todo como leído
                </button>
              ) : null}
              <button type="button" onClick={() => setAbierta(false)} aria-label="Cerrar" style={{ border: "none", background: "transparent", cursor: "pointer", color: "var(--ink-dim)", lineHeight: 0, padding: 4 }}><X size={17} /></button>
            </div>

            <div style={{ overflowY: "auto", flex: 1 }}>
              {pendientes > 0 ? (
                <a href="/conversaciones" style={{ display: "flex", alignItems: "center", gap: 10, padding: "11px 14px", borderBottom: "1px solid var(--hairline)", textDecoration: "none", color: "var(--ink)", background: "color-mix(in srgb, var(--warn) 9%, transparent)" }}>
                  <MessageCircle size={16} style={{ color: "var(--warn)", flexShrink: 0 }} />
                  <span style={{ fontSize: 13.5 }}>{pendientes === 1 ? "1 conversación te espera" : `${pendientes} conversaciones te esperan`}</span>
                </a>
              ) : null}

              {avisos === null && !falla ? (
                <p className="text-dim" style={{ padding: "14px", margin: 0, fontSize: 13 }}>Cargando…</p>
              ) : falla && !avisos?.length ? (
                <p className="text-dim" style={{ padding: "14px", margin: 0, fontSize: 13 }}>
                  No pude cargar tus avisos.{" "}
                  <button type="button" onClick={() => void cargar()} style={{ border: "none", background: "none", color: "var(--acc-deep)", textDecoration: "underline", cursor: "pointer", padding: 0, fontSize: 13 }}>Reintentar</button>
                </p>
              ) : !avisos?.length ? (
                <p className="text-dim" style={{ padding: "14px", margin: 0, fontSize: 13 }}>No tienes avisos. Cuando pase algo importante —saldo, un cliente esperando, una respuesta del equipo— aparece acá.</p>
              ) : (
                <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
                  {avisos.map((a) => {
                    const nuevo = !a.readAt;
                    return (
                      <li key={a.id} style={{ borderBottom: "1px solid var(--hairline)" }}>
                        <button
                          type="button"
                          onClick={() => void abrirAviso(a)}
                          data-testid="aviso"
                          style={{ display: "flex", gap: 10, width: "100%", textAlign: "left", border: "none", background: nuevo ? "var(--acc-dim)" : "transparent", color: "var(--ink)", cursor: "pointer", padding: "11px 14px" }}
                        >
                          <span aria-hidden="true" style={{ width: 8, height: 8, borderRadius: "50%", marginTop: 6, flexShrink: 0, background: nuevo ? "var(--acc)" : "transparent" }} />
                          <span style={{ flex: 1, minWidth: 0 }}>
                            <span style={{ display: "block", fontSize: 13.5, fontWeight: nuevo ? 650 : 500, lineHeight: 1.3 }}>{a.title}</span>
                            {a.body ? (
                              <span className="text-dim" style={{ display: "-webkit-box", WebkitLineClamp: 3, WebkitBoxOrient: "vertical", overflow: "hidden", fontSize: 12.5, lineHeight: 1.4, marginTop: 2 }}>{a.body}</span>
                            ) : null}
                            <span className="text-dim" suppressHydrationWarning style={{ display: "block", fontSize: 11, marginTop: 3 }}>
                              {haceCuanto(a.createdAt)}
                              {nuevo ? <span className="sr-only"> · sin leer</span> : null}
                            </span>
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>
          <style>{`
/* Anclado ARRIBA a propósito: en teléfono la barra de pestañas de abajo es todo el menú.
   El alto deja libres los 62px de la barra más su margen de iOS. */
.cv-avisos-panel { position: fixed; z-index: 56; top: 64px; right: 16px; width: min(380px, calc(100vw - 32px)); max-height: min(560px, calc(100dvh - 160px)); display: flex; flex-direction: column; padding: 0; overflow: hidden; background: var(--surface-solid); border-radius: 16px; box-shadow: 0 18px 50px rgba(0,0,0,.35); }
@media (max-width: 767px) { .cv-avisos-panel { left: 12px; right: 12px; width: auto; top: 60px; } }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0,0,0,0); white-space: nowrap; border: 0; }
`}</style>
        </>
      ) : null}
    </>
  );
}
