"use client";
import { useEffect, useState } from "react";
import { useParams } from "next/navigation";
import { padmin } from "@/lib/platform-api";
import { BANDERA } from "../../banderas";

/**
 * VIGILANTE V2 (ADR-26) — un juicio del juez de calidad con su conversación: los turnos previos, la
 * respuesta juzgada, las herramientas que llamó el bot, las banderas, el motivo y la sugerencia.
 * Solo lectura: el vigilante NUNCA cambia un agente; si hay que corregir, se hace desde su ficha.
 */
type Revision = {
  id: string;
  organizationId: string;
  orgName: string;
  conversationId: string;
  score: number;
  flags: string[];
  motivo: string;
  sugerencia: string | null;
  judgeModel: string;
  createdAt: string;
  turnos: Array<{ rol: "cliente" | "bot" | "equipo"; texto: string; createdAt: string }>;
  respuesta: { texto: string; createdAt: string } | null;
  herramientas: Array<{ nombre: string; ok: boolean; resultado: string }>;
};

const QUIEN = { cliente: "Cliente", bot: "Bot", equipo: "Persona del equipo" } as const;
const fecha = (iso: string) =>
  new Intl.DateTimeFormat("es-CL", { timeZone: "America/Santiago", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(iso));

function Burbuja({ quien, texto, cuando, juzgada }: { quien: string; texto: string; cuando: string; juzgada?: boolean }) {
  return (
    <div style={{ padding: "10px 12px", borderRadius: 12, border: `1px solid ${juzgada ? "var(--danger)" : "var(--hairline)"}`, background: "var(--surface-solid)" }}>
      <p className="text-dim" style={{ margin: "0 0 4px", fontSize: 11 }}>
        {quien} · {fecha(cuando)}
        {juzgada ? " · respuesta juzgada" : ""}
      </p>
      <p style={{ margin: 0, fontSize: 14, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{texto || <span className="text-dim">(vacía)</span>}</p>
    </div>
  );
}

export default function RevisionDelJuez() {
  const { id } = useParams<{ id: string }>();
  const [r, setR] = useState<Revision | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    padmin<Revision>(`/platform/vigilante/revisiones/${encodeURIComponent(id)}`)
      .then(setR)
      .catch((e) => setError((e as Error).message || "No pudimos abrir este juicio. Vuelve a intentarlo."));
  }, [id]);

  return (
    <div style={{ maxWidth: 760 }}>
      <a href="/admin/vigilante" className="text-accent" style={{ fontSize: 13, textDecoration: "none" }}>← Volver al vigilante</a>
      <h1 className="display" style={{ fontSize: 24, margin: "8px 0 4px" }}>Respuesta juzgada</h1>
      {error ? <p style={{ color: "var(--danger)", fontSize: 13 }}>{error}</p> : null}
      {!r ? (
        !error ? <p className="text-dim">Cargando…</p> : null
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <p className="text-dim" style={{ margin: 0, fontSize: 13 }}>
            <a href={`/admin/organizations/${r.organizationId}`} className="text-accent" style={{ textDecoration: "none" }}>{r.orgName}</a> · juzgada {fecha(r.createdAt)} · {r.judgeModel}
          </p>

          <section className="card" style={{ padding: "14px 16px" }}>
            <p className="display" style={{ margin: 0, fontSize: 28, color: r.score < 50 ? "var(--danger)" : r.score < 70 ? "var(--warn)" : "var(--ok)" }}>{r.score}/100</p>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6, margin: "8px 0" }}>
              {r.flags.length === 0 ? <span className="text-dim" style={{ fontSize: 13 }}>Sin banderas</span> : null}
              {r.flags.map((f) => (
                <span key={f} style={{ fontSize: 12, padding: "2px 9px", borderRadius: 999, border: "1px solid var(--line)" }}>{BANDERA[f] ?? f}</span>
              ))}
            </div>
            <p style={{ margin: "6px 0 0", fontSize: 14 }}>{r.motivo}</p>
            {r.sugerencia ? (
              <p style={{ margin: "10px 0 0", padding: "10px 12px", borderRadius: 10, background: "var(--acc-dim)", fontSize: 13 }}>
                <b>Sugerencia:</b> {r.sugerencia}
                <br />
                <span className="text-dim" style={{ fontSize: 12 }}>El vigilante no cambia el agente: si corresponde, ajústalo desde la ficha del tenant.</span>
              </p>
            ) : null}
          </section>

          <section className="card" style={{ padding: "14px 16px", display: "flex", flexDirection: "column", gap: 8 }}>
            <h2 className="display" style={{ fontSize: 16, margin: 0 }}>Conversación</h2>
            {r.turnos.length === 0 ? <p className="text-dim" style={{ margin: 0, fontSize: 13 }}>Era el primer mensaje de la conversación.</p> : null}
            {r.turnos.map((t, i) => (
              <Burbuja key={i} quien={QUIEN[t.rol]} texto={t.texto} cuando={t.createdAt} />
            ))}
            {r.respuesta ? <Burbuja quien="Bot" texto={r.respuesta.texto} cuando={r.respuesta.createdAt} juzgada /> : <p className="text-dim" style={{ margin: 0, fontSize: 13 }}>El mensaje juzgado ya no existe (se borró por la política de retención).</p>}
          </section>

          {r.herramientas.length ? (
            <section className="card" style={{ padding: "14px 16px" }}>
              <h2 className="display" style={{ fontSize: 16, margin: "0 0 6px" }}>Herramientas que llamó el bot</h2>
              {r.herramientas.map((h, i) => (
                <p key={i} style={{ margin: "6px 0 0", fontSize: 13, overflowWrap: "anywhere" }}>
                  <b style={{ color: h.ok ? undefined : "var(--danger)" }}>{h.nombre}</b> {h.ok ? "· bien" : "· con error"} <span className="text-dim">— {h.resultado}</span>
                </p>
              ))}
            </section>
          ) : null}
        </div>
      )}
    </div>
  );
}
