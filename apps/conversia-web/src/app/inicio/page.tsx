"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { CalendarPlus, ChevronRight, Moon, Sun, Sparkles, Zap, ArrowRight } from "lucide-react";
import { api, getToken } from "@/lib/api";
import { AppShell } from "@/components/AppShell";
import { CampanaDeAvisos } from "@/components/CampanaDeAvisos";
import { EncabezadoSeccion } from "@/components/EncabezadoSeccion";
import { ConviCartel } from "@/components/ConviCartel";
import { BASE_RESPALDO } from "@/lib/precios-respaldo";
import { iniciales } from "@/lib/iniciales";
import { mostrarAvisoTemporal } from "@/lib/aviso-temporal";
import { estadoDelAsistente, textosDeHoy, type AgenteResumen, type CanalResumen } from "@/lib/estado-asistente";
import { ZONA_POR_DEFECTO, partesDeAhora, saludoPorHora } from "@/lib/reloj-negocio";
/** Límites del día [00:00, 24:00) en la zona del negocio, como ISO UTC. */
function dayRange(tz?: string): { from: string; to: string } {
  const now = new Date();
  const ymd = (() => { try { return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(now); } catch { return now.toISOString().slice(0, 10); } })();
  // Offset de la zona respecto a UTC a esta hora (minutos).
  let offMin = 0;
  try {
    const s = new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "shortOffset" }).formatToParts(now).find((p) => p.type === "timeZoneName")?.value ?? "GMT+0";
    const m = s.match(/GMT([+-]\d{1,2})(?::(\d{2}))?/);
    if (m) offMin = Number(m[1]) * 60 + (m[1].startsWith("-") ? -1 : 1) * Number(m[2] ?? 0);
  } catch { /* 0 */ }
  const from = new Date(`${ymd}T00:00:00.000Z`).getTime() - offMin * 60000;
  return { from: new Date(from).toISOString(), to: new Date(from + 24 * 3600_000).toISOString() };
}
const clp = (n: number) => (n < 0 ? "−$" : "$") + Math.abs(Math.round(n)).toLocaleString("es-CL");
const hhmm = (iso: string, tz?: string) => { try { return new Intl.DateTimeFormat("es-CL", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: tz || ZONA_POR_DEFECTO }).format(new Date(iso)); } catch { return ""; } };
function ago(iso: string | null): string {
  if (!iso) return "";
  const m = Math.floor((Date.now() - new Date(iso).getTime()) / 60000);
  if (m < 1) return "ahora"; if (m < 60) return `hace ${m} min`;
  const h = Math.floor(m / 60); if (h < 24) return `hace ${h} h`;
  return `hace ${Math.floor(h / 24)} d`;
}

/* ---------- Tipos de las respuestas ---------- */
type Me = { user?: { name?: string }; organization?: { timezone?: string; name?: string } };
type Medidor = { conversaciones: number; dias: number | null; creditosPorConversacion: number; base: "org" | "rubro" | "defecto"; frase: string; explicacion: string };
/** v3 — el período que ya pagó (30/60/90 días) y si su saldo llega al final. */
type Periodo = { diasDelPeriodo: number; diaActual: number; diasRestantes: number; alcanzaHastaDia: number | null; llegaAlFin: boolean | null };
type Wallet = { unit?: string; balance: number; included: number; consumed: number; pctUsed: number; projected: number; over80: boolean; medidor?: Medidor; periodo?: Periodo | null };
type Appt = { id: string; status: string; startsAt: string; endsAt: string; professionalName: string | null; serviceName: string | null; contact: { name: string } };
type ApptResp = { appointments: Appt[] };
type CashDay = { summary: { net: number } };
type Conv = { id: string; status: string; unreadCount: number; lastMessagePreview: string | null; lastMessageAt: string | null; contact: { firstName: string | null; lastName: string | null; profileName: string | null; phone: string | null } };
type ConvResp = { items: Conv[] };

const DONE_STATUSES = new Set(["CANCELLED", "COMPLETED", "NO_SHOW"]);
const WARN_STATUSES = new Set(["PENDING", "RESCHEDULED"]);
const contactName = (c: Conv["contact"]) => [c.firstName, c.lastName].filter(Boolean).join(" ").trim() || c.profileName || c.phone || "Sin nombre";

/* ---------- Anillo semántico de créditos (C1 — gradiente ok→warn→danger, nunca el acento) ---------- */
function CreditRing({ pct }: { pct: number }) {
  const R = 46, C = 2 * Math.PI * R;
  const p = Math.max(0, Math.min(100, pct));
  const color = p > 85 ? "var(--danger)" : p >= 60 ? "var(--warn)" : "var(--ok)";
  return (
    <svg width="120" height="120" viewBox="0 0 120 120" aria-hidden>
      <defs>
        <linearGradient id="credarc" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="var(--ok)" />
          <stop offset="0.55" stopColor="var(--warn)" />
          <stop offset="1" stopColor="var(--danger)" />
        </linearGradient>
      </defs>
      <circle cx="60" cy="60" r={R} fill="none" stroke="var(--line)" strokeWidth="9" />
      <circle cx="60" cy="60" r={R} fill="none" stroke="url(#credarc)" strokeWidth="9" strokeLinecap="round"
        strokeDasharray={`${(p / 100) * C} ${C}`} transform="rotate(-90 60 60)" />
      <text x="60" y="60" textAnchor="middle" dominantBaseline="central" fontSize="24" fontWeight="700" fill={color} className="display">{p}%</text>
    </svg>
  );
}

/* ---------- Sparkline de caja (7 días) ---------- */
function Sparkline({ values }: { values: number[] }) {
  if (!values.length) return null;
  const max = Math.max(1, ...values.map(Math.abs));
  const w = 72, h = 22, step = w / Math.max(1, values.length - 1);
  const pts = values.map((v, i) => `${i * step},${h - (Math.max(0, v) / max) * h}`).join(" ");
  return <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden><polyline points={pts} fill="none" stroke="var(--acc)" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>;
}

/** El punto de estado: verde que late con el asistente activo; quieto en cualquier otro caso. */
function Pulse({ tono }: { tono: "ok" | "warn" | "dim" }) {
  const on = tono === "ok";
  const bg = tono === "ok" ? "var(--ok)" : tono === "warn" ? "var(--warn)" : "var(--ink-dim)";
  return <span style={{ display: "inline-block", width: 8, height: 8, borderRadius: "50%", background: bg, boxShadow: on ? "0 0 0 0 var(--ok)" : "none", animation: on ? "pulseDot 1.8s infinite" : "none" }} />;
}

export default function Home() {
  const [me, setMe] = useState<Me | null>(null);
  const [wallet, setWallet] = useState<Wallet | null>(null);
  const [appts, setAppts] = useState<Appt[] | null>(null);
  const [cashNet, setCashNet] = useState<number | null>(null);
  const [spark, setSpark] = useState<number[]>([]);
  /** Los que ESPERAN respuesta (último mensaje del cliente), no solo los de estado pendiente. */
  const [esperan, setEsperan] = useState<Conv[] | null>(null);
  const [agentes, setAgentes] = useState<AgenteResumen[] | null>(null);
  const [canales, setCanales] = useState<CanalResumen[] | null>(null);
  /** La hora se llena DESPUÉS de montar: en el servidor no hay hora del negocio que mostrar. */
  const [ahora, setAhora] = useState<Date | null>(null);
  const [walletErr, setWalletErr] = useState(false);

  // Sin zona en la organización (o mientras carga), la hora es la de Santiago, nunca la de la
  // máquina: en el CI y en el servidor es UTC.
  const tz = me?.organization?.timezone || ZONA_POR_DEFECTO;
  const firstName = me?.user?.name?.split(" ")[0] ?? "";

  const loadWallet = useCallback(() => {
    setWalletErr(false);
    api<Wallet>("/billing/wallet/summary").then(setWallet).catch(() => setWalletErr(true));
  }, []);

  useEffect(() => {
    if (!getToken()) return;
    api<Me>("/auth/me").then(setMe).catch(() => {});
    loadWallet();
    // ¿Contesta alguien solo? Un agente ACTIVO y PUBLICADO, y un canal conectado. Si una de las
    // dos llamadas falla se cuenta como «nada»: mejor avisar de más que prometer «al día».
    api<AgenteResumen[]>("/agents").then((a) => setAgentes(Array.isArray(a) ? a : [])).catch(() => setAgentes([]));
    api<CanalResumen[]>("/channels").then((c) => setCanales(Array.isArray(c) ? c : [])).catch(() => setCanales([]));
  }, [loadWallet]);

  const loadDay = useCallback(() => {
    const r = dayRange(tz);
    api<ApptResp>(`/agenda/appointments?from=${encodeURIComponent(r.from)}&to=${encodeURIComponent(r.to)}`)
      .then((x) => setAppts((x.appointments ?? []).slice().sort((a, b) => a.startsAt.localeCompare(b.startsAt))))
      .catch(() => setAppts([]));
    api<CashDay>("/cash/day").then((x) => setCashNet(x.summary?.net ?? 0)).catch(() => setCashNet(null));
    // `waiting=1`: las que esperan respuesta DE VERDAD. Antes se pedía `status=pending`, y una
    // conversación sin contestar sigue `OPEN`: tres clientes esperando salían como «nada».
    api<ConvResp>("/conversations?waiting=1&order=oldest").then((x) => setEsperan(x.items ?? [])).catch(() => setEsperan([]));
  }, [tz]);
  useEffect(() => { loadDay(); }, [loadDay]);

  // Sparkline: neto de caja de los últimos 7 días.
  useEffect(() => {
    (async () => {
      const out: number[] = [];
      for (let i = 6; i >= 0; i--) {
        const d = new Date(Date.now() - i * 24 * 3600_000).toISOString().slice(0, 10);
        try { const r = await api<CashDay>(`/cash/day?date=${d}`); out.push(r.summary?.net ?? 0); } catch { out.push(0); }
      }
      setSpark(out);
    })();
  }, []);

  // El reloj y la línea «AHORA» se calculan SOLO en el navegador: arrancan al montar y se
  // refrescan cada 30 s. En el servidor no se dibuja ninguna hora (salía la de UTC).
  useEffect(() => {
    setAhora(new Date());
    const t = setInterval(() => setAhora(new Date()), 30_000);
    return () => clearInterval(t);
  }, []);

  // El tema se lee DESPUÉS de montar (estado, no document en render): leerlo en el
  // render rompía la hidratación (SSR pinta Luna, el cliente oscuro pinta Sol →
  // React regeneraba el árbol completo con flash). Hallazgo smoke UI sim 250.
  const [isDark, setIsDark] = useState(false);
  useEffect(() => { setIsDark(document.documentElement.getAttribute("data-theme") === "dark"); }, []);
  function toggleTheme() {
    const r = document.documentElement;
    const next = r.getAttribute("data-theme") === "dark" ? "light" : "dark";
    r.setAttribute("data-theme", next);
    try { localStorage.setItem("conversia_theme", next); } catch { /* ignore */ }
    setIsDark(next === "dark");
  }

  const parts = ahora ? partesDeAhora(ahora, tz) : null;
  const nowMs = ahora ? ahora.getTime() : null;
  const upcoming = (appts ?? []).filter((a) => !DONE_STATUSES.has(a.status));
  const porConfirmar = upcoming.filter((a) => WARN_STATUSES.has(a.status)).length;
  // Índice donde cae la línea "AHORA" (primera cita futura). Sin hora todavía, no hay línea.
  const nowIdx = nowMs === null ? -1 : (appts ?? []).findIndex((a) => new Date(a.startsAt).getTime() > nowMs);

  const estado = estadoDelAsistente(agentes, canales);
  const nEsperan = esperan?.length ?? 0;
  const textos = textosDeHoy(estado, nEsperan);
  const colorTono = textos.tono === "ok" ? "var(--ok-txt)" : textos.tono === "warn" ? "var(--warn-txt)" : "var(--ink-dim)";

  return (
    <AppShell>
      <main style={{ maxWidth: 1120, margin: "0 auto", padding: "22px 20px 48px" }}>
        {/* Topbar */}
        <header className="topbar-hoy" style={{ display: "flex", alignItems: "center", gap: 14, marginBottom: 20, flexWrap: "wrap" }}>
          {/* El `flex: 1` vive en el CSS y no acá: en línea le ganaba a la regla de móvil que
              le da fila propia a la fecha (y la dejaba partida en cuatro renglones). */}
          <div className="topbar-fecha">
            {/* Altura reservada aunque todavía no haya hora: así no salta la fila al montar. */}
            <p className="text-dim" style={{ margin: 0, fontSize: 12.5, minHeight: "1.3em" }}>{parts ? `${parts.fecha} · ${parts.hora}` : " "}</p>
            <span data-hoy-asistente={estado} style={{ display: "inline-flex", alignItems: "center", gap: 7, marginTop: 3, fontSize: 12.5, color: colorTono }}>
              <Pulse tono={textos.tono} />
              {textos.pastilla}
            </span>
          </div>
          <a href="/agenda" className="btn-accent" style={{ display: "inline-flex", alignItems: "center", gap: 7, textDecoration: "none", height: 38, padding: "0 16px" }}><CalendarPlus size={16} /> Nueva cita</a>
          <button onClick={toggleTheme} aria-label="Modo claro/oscuro" className="card" style={{ width: 38, height: 38, display: "grid", placeItems: "center", cursor: "pointer", borderRadius: 11 }}>
            {isDark ? <Sun size={17} /> : <Moon size={17} />}
          </button>
          {/* A5 — LA CAMPANA DE AVISOS. Primero fue un botón muerto, después un enlace a
              Conversaciones; y los avisos del panel (saldo, un cliente esperando a una
              persona, la respuesta del equipo a un caso) se guardaban sin dónde verlos. Ahora
              los lista, y las conversaciones que esperan siguen arriba de la lista: contadas con el
              mismo criterio honesto que el KPI «Sin responder» (`waiting=1`). */}
          <CampanaDeAvisos pendientes={nEsperan} />
          <div className="shell-brand" style={{ width: 38, height: 38, fontSize: 15, marginBottom: 0 }}>{(firstName || "C").charAt(0).toUpperCase()}</div>
        </header>

        {/* Saludo (Fraunces cursiva en el acento). Es la única pantalla cuyo título NO es el
            nombre de su sección, así que el nombre va arriba como antetítulo: también acá
            tiene que quedar claro a qué parte del menú entraste. */}
        <EncabezadoSeccion
          ruta="/inicio"
          titulo={
            <>
              {ahora ? saludoPorHora(ahora, tz) : "Hola"}
              {firstName ? <span className="display-italic" style={{ color: "var(--acc-txt)" }}>, {firstName}</span> : null}
            </>
          }
        />

        {/* Convi se presenta con palabras mientras el montaje no esté listo. Va PRIMERO:
            es lo único que importa en una cuenta recién nacida, y desaparece solo. */}
        <ConviCartel />

        {/* V2-9 — prueba/activación (modelo por conversación) o migración grandfathering */}
        <V2Banner />

        {/* CRE 1 — cambio de modelo de IA propuesto por el equipo: lo decide el cliente */}
        <ModelChangeBanner />

        {/* 4 KPIs */}
        {/* 150 y no 210: en el teléfono van de a dos (2×2) y no cuatro tarjetas a lo ancho que
            empujaban «Te esperan» tres pantallas más abajo. En escritorio siguen en una fila. */}
        <section style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 12, marginBottom: 18 }}>
          <Kpi label="Citas hoy" value={appts === null ? "…" : String(upcoming.length)} hint={appts === null ? "" : `${(appts ?? []).length} en total`} />
          <Kpi label="Por confirmar" value={appts === null ? "…" : String(porConfirmar)} hint="esperan confirmación" tone={porConfirmar > 0 ? "warn" : undefined} />
          <Kpi label="Caja del día" value={cashNet === null ? "—" : clp(cashNet)} extra={<Sparkline values={spark} />} />
          {/* Decía «Atendió tu asistente» y mostraba las que ESPERAN: lo contrario. */}
          <Kpi label="Sin responder" value={esperan === null ? "…" : String(nEsperan)} hint={nEsperan === 1 ? "cliente espera respuesta" : "clientes esperan respuesta"} tone={nEsperan > 0 ? "warn" : undefined} />
        </section>

        {/* Dos columnas solo con espacio para dos: en un teléfono la de la derecha medía 128px
            y «Créditos» salía con una palabra por línea y el anillo de 10px. */}
        {/* Con clientes esperando, en una columna «Te esperan» va PRIMERO (ver .hoy-columnas). */}
        <section className="hoy-columnas" data-urgente={nEsperan > 0 ? "1" : undefined}>
          {/* Agenda del día */}
          <div className="card" style={{ padding: 18 }}>
            <div style={{ display: "flex", alignItems: "center", marginBottom: 12 }}>
              <h2 className="display" style={{ fontSize: 18, margin: 0, flex: 1 }}>Agenda de hoy</h2>
              <a href="/agenda" className="text-dim" style={{ fontSize: 13, textDecoration: "none", display: "inline-flex", alignItems: "center", gap: 2 }}>Ver semana <ChevronRight size={15} /></a>
            </div>
            {appts === null ? (
              <p className="text-dim" style={{ fontSize: 14 }}>Cargando…</p>
            ) : appts.length === 0 ? (
              <p className="text-dim" style={{ fontSize: 14, margin: "6px 0" }}>No hay citas para hoy. {upcoming.length === 0 && (appts.length === 0) ? "Agenda una desde “Nueva cita” o configura tu equipo en Agenda." : ""}</p>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                {appts.map((a, i) => (
                  <div key={a.id}>
                    {i === nowIdx ? (
                      <div style={{ display: "flex", alignItems: "center", gap: 8, margin: "6px 0" }}>
                        <span style={{ fontSize: 10.5, fontWeight: 700, color: "var(--acc-txt)", letterSpacing: "0.04em" }}>AHORA · {parts?.hora}</span>
                        <span style={{ flex: 1, height: 1, background: "var(--acc)" }} />
                      </div>
                    ) : null}
                    <div style={{ display: "flex", alignItems: "center", gap: 12, padding: "9px 10px", borderRadius: 10, opacity: DONE_STATUSES.has(a.status) || (nowMs !== null && new Date(a.endsAt).getTime() < nowMs) ? 0.55 : 1 }}>
                      <span style={{ width: 3, alignSelf: "stretch", borderRadius: 2, background: "var(--acc)" }} />
                      <span style={{ fontSize: 13, fontWeight: 600, minWidth: 48, fontVariantNumeric: "tabular-nums" }}>{hhmm(a.startsAt, tz)}</span>
                      <span style={{ flex: 1, minWidth: 0 }}>
                        <span style={{ fontSize: 14 }}>{a.contact.name}</span>
                        <br /><span className="text-dim" style={{ fontSize: 12 }}>{[a.serviceName, a.professionalName].filter(Boolean).join(" · ") || "Cita"}</span>
                      </span>
                      <StatusPill status={a.status} />
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Columna derecha: Te esperan + Créditos */}
          <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
            <div className="card" style={{ padding: 18 }}>
              <div style={{ display: "flex", alignItems: "center", marginBottom: 10 }}>
                <h2 className="display" style={{ fontSize: 17, margin: 0, flex: 1 }}>Te esperan</h2>
                <a href="/conversaciones" className="text-dim" style={{ fontSize: 13, textDecoration: "none", display: "inline-flex", alignItems: "center" }}>Ver <ChevronRight size={15} /></a>
              </div>
              {esperan === null || estado === "comprobando" ? (
                <p className="text-dim" style={{ fontSize: 13.5, margin: "4px 0" }}>Revisando tus conversaciones…</p>
              ) : nEsperan === 0 ? (
                <p data-hoy-esperan="0" style={{ fontSize: 13.5, margin: "4px 0", color: estado === "activo" ? "var(--ink-dim)" : "var(--warn-txt)" }}>{textos.vacio}</p>
              ) : (
                <div data-hoy-esperan={nEsperan} style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                  {textos.aviso ? (
                    <p style={{ fontSize: 12.5, margin: "0 0 6px", padding: "8px 10px", borderRadius: 10, color: "var(--warn-txt)", background: "color-mix(in srgb, var(--warn) 10%, transparent)", border: "1px solid color-mix(in srgb, var(--warn) 30%, transparent)" }}>
                      {textos.aviso}
                    </p>
                  ) : null}
                  {esperan.slice(0, 6).map((c) => (
                    <a key={c.id} href={`/conversaciones?c=${c.id}`} style={{ display: "flex", alignItems: "center", gap: 10, padding: "8px 8px", borderRadius: 10, textDecoration: "none", color: "var(--ink)", minHeight: 44 }}>
                      <span style={{ width: 34, height: 34, borderRadius: "50%", background: "var(--acc-dim)", color: "var(--acc-txt)", display: "grid", placeItems: "center", fontSize: 13, fontWeight: 700, flexShrink: 0 }}>{iniciales(contactName(c.contact))}</span>
                      <span style={{ flex: 1, minWidth: 0 }}>
                        <span style={{ fontSize: 13.5, fontWeight: 600 }}>{contactName(c.contact)}</span>
                        <br /><span className="text-dim" style={{ fontSize: 12, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", display: "block" }}>{c.lastMessagePreview ?? "—"}</span>
                      </span>
                      <span className="text-dim" style={{ fontSize: 11, flexShrink: 0 }}>{ago(c.lastMessageAt)}</span>
                    </a>
                  ))}
                </div>
              )}
            </div>

            <div className="card" style={{ padding: 18, minHeight: 150 }}>
              <h2 className="display" style={{ fontSize: 17, margin: "0 0 10px" }}>Créditos</h2>
              {wallet ? (
                <div style={{ display: "flex", alignItems: "center", gap: 16, flexWrap: "wrap" }}>
                  <CreditRing pct={wallet.included > 0 ? wallet.pctUsed : 0} />
                  <div style={{ minWidth: 0 }}>
                    {/* Prueba (included 0): nada de "0 de 0" — se muestra el saldo del regalo.
                        El CTA depende de la UNIDAD: V2 recarga conversaciones; V1 compra el sobre. */}
                    {wallet.included > 0 ? (
                      <>
                        <p style={{ margin: 0, fontSize: 14 }}><b style={{ fontVariantNumeric: "tabular-nums" }}>{wallet.consumed.toLocaleString("es-CL")}</b> de {wallet.included.toLocaleString("es-CL")} usadas este mes</p>
                        <p className="text-dim" style={{ margin: "2px 0 0", fontSize: 12.5 }}>Proyección fin de mes: {wallet.projected.toLocaleString("es-CL")}{wallet.projected > wallet.included ? " ⚠" : ""}</p>
                        <p className="text-dim" style={{ margin: "2px 0 10px", fontSize: 12.5 }}>Saldo total: {wallet.balance.toLocaleString("es-CL")}</p>
                        {/* CRE 3 — EL MEDIDOR. Un saldo en créditos no le dice nada a nadie:
                            lo que el dueño quiere saber es cuántas conversaciones más le
                            alcanzan y cuántos días a su ritmo. El título explica de dónde
                            sale el número, para que la estimación no parezca magia. */}
                        {wallet.medidor ? (
                          <p title={wallet.medidor.explicacion} style={{ margin: "0 0 10px", fontSize: 13 }}>
                            ≈ <b style={{ fontVariantNumeric: "tabular-nums" }}>{wallet.medidor.conversaciones.toLocaleString("es-CL")}</b> conversaciones más
                            {wallet.medidor.dias != null && wallet.medidor.dias > 0 ? ` · ~${wallet.medidor.dias.toLocaleString("es-CL")} días a tu ritmo` : ""}
                          </p>
                        ) : null}
                        {/* v3 — DÍA X DE 90. El cliente paga 30, 60 o 90 días de una vez, así
                            que «te quedan 18 días de saldo» no contesta lo único que quiere
                            saber: si llega al final de lo que YA pagó. El mismo número significa
                            cosas opuestas en un mensual y en un trimestral. */}
                        {wallet.periodo ? (
                          <p style={{ margin: "0 0 10px", fontSize: 13 }} data-inicio-periodo={wallet.periodo.llegaAlFin === false ? "corto" : "ok"}>
                            Día {wallet.periodo.diaActual} de {wallet.periodo.diasDelPeriodo}
                            {wallet.periodo.alcanzaHastaDia != null ? (
                              wallet.periodo.llegaAlFin ? (
                                <span style={{ color: "var(--ok-txt)" }}> · te alcanza hasta el final</span>
                              ) : (
                                <span style={{ color: "var(--danger-txt)" }}> · te alcanza hasta el día {wallet.periodo.alcanzaHastaDia}</span>
                              )
                            ) : null}
                          </p>
                        ) : null}
                      </>
                    ) : (
                      <>
                        <p style={{ margin: 0, fontSize: 14 }}>Te quedan <b style={{ fontVariantNumeric: "tabular-nums" }}>{wallet.balance.toLocaleString("es-CL")}</b> {wallet.unit === "conversation" ? "conversaciones" : "créditos"} de prueba</p>
                        {wallet.medidor && wallet.medidor.conversaciones > 0 ? (
                          <p title={wallet.medidor.explicacion} style={{ margin: "2px 0 0", fontSize: 13 }}>
                            Te alcanzan para ≈ <b style={{ fontVariantNumeric: "tabular-nums" }}>{wallet.medidor.conversaciones.toLocaleString("es-CL")}</b> conversaciones
                            {wallet.medidor.dias != null && wallet.medidor.dias > 0 ? ` · ~${wallet.medidor.dias.toLocaleString("es-CL")} días` : ""}
                          </p>
                        ) : null}
                        <p className="text-dim" style={{ margin: "2px 0 10px", fontSize: 12.5 }}>Al activar tu plan tendrás saldo para todo el período, y recargas cuando quieras.</p>
                      </>
                    )}
                    <a href="/cobros" className="btn-accent" style={{ display: "inline-block", textDecoration: "none", fontSize: 13, padding: "8px 14px" }}>
                      {wallet.unit === "conversation" ? "Recargar conversaciones" : wallet.unit === "credit" ? "Recargar créditos" : "Comprar sobre de créditos"}
                    </a>
                  </div>
                </div>
              ) : walletErr ? (
                <div style={{ fontSize: 14 }}>
                  <p className="text-dim" style={{ margin: "0 0 8px" }}>No pudimos cargar tu saldo.</p>
                  <button onClick={loadWallet} className="card" style={{ cursor: "pointer", fontSize: 13, padding: "7px 14px" }}>Reintentar</button>
                </div>
              ) : (
                <p className="text-dim" style={{ fontSize: 14 }}>Cargando saldo…</p>
              )}
            </div>
          </div>
        </section>
      </main>
    </AppShell>
  );
}

/* ---------- V2-9 — Banner de prueba/activación + migración grandfathering ---------- */
type V2Status = {
  isV2: boolean;
  lifecycle: string | null;
  unit?: "conversation" | "credit";
  trial: { active: boolean; freeRemaining: number; freeTotal: number } | null;
  wallet: { remaining: number; graceUsed: number } | null;
  activation: { basePlanCode: string; basePriceClp: number; basePriceUsd: number; baseIncluded: number } | null;
  // `targetUnit` = unidad del plan al que lleva "Cambiarme" (NO la del plan actual, que es
  // V1 y no cobra por uso). Si es null no hay plan de prepago en venta y no se ofrece nada.
  grandfather: { eligible: boolean; v1PlanCode: string; v1PlanName: string; targetUnit: "conversation" | "credit" | null } | null;
};
type V2Sim = {
  currency: string;
  monthlyConversations: number;
  // CRE 2 — la unidad del plan que se le va a contratar. Manda sobre los textos: el mismo
  // botón lleva a "por conversación" o a "Créditos IA" según qué catálogo esté encendido, y
  // el estimado está calculado en esa unidad. `null` = no hay plan de prepago en venta.
  unit: "conversation" | "credit" | null;
  v1: { planName: string; monthlyPrice: number };
  v2: {
    basePlanCode: string | null;
    included: number;
    estimatedMonthly: number;
    extraConversations: number;
    creditsNeeded: number | null;
    extraCredits: number | null;
    recharges: number | null;
    rechargePack: { code: string; credits: number; priceClp: number; priceUsd: number } | null;
    courtesy: number | null;
  };
  savesMoney: boolean;
};

/**
 * CRE 1 (§4) — el equipo de Conversia propuso un modelo de IA más potente para un
 * asistente. Como le cambia cuánto le rinde el saldo de créditos, lo decide el cliente:
 * acá ve el impacto en conversaciones —no en tokens, que no le dicen nada— y acepta o no.
 * Mientras no responda, su bot sigue con el modelo que tenía.
 */
type PendingModelChange = {
  agentId: string;
  agentName: string;
  from: string;
  to: string;
  impact: {
    from: { creditsPerReply: number; conversations: number };
    to: { creditsPerReply: number; conversations: number };
  };
};

function ModelChangeBanner() {
  const [pending, setPending] = useState<PendingModelChange[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  useEffect(() => {
    api<{ pending: PendingModelChange[] }>("/agents/model-changes")
      .then((r) => setPending(r.pending ?? []))
      .catch(() => setPending([]));
  }, []);

  async function decidir(p: PendingModelChange, accept: boolean) {
    setBusy(p.agentId);
    setMsg(null);
    try {
      await api(`/agents/model-changes/${p.agentId}`, { method: "POST", body: JSON.stringify({ accept }) });
      setPending((xs) => xs.filter((x) => x.agentId !== p.agentId));
      setMsg(accept ? `Listo: ${p.agentName} ya está usando el modelo nuevo.` : `Sin cambios: ${p.agentName} sigue como estaba.`);
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  if (pending.length === 0) return msg ? <p className="text-dim" style={{ fontSize: 12.5, margin: "0 0 14px" }}>{msg}</p> : null;

  return (
    <>
      {pending.map((p) => (
        <div key={p.agentId} className="card" style={{ padding: 18, marginBottom: 18, borderColor: "var(--acc)" }}>
          <div style={{ display: "flex", alignItems: "flex-start", gap: 12, flexWrap: "wrap" }}>
            <span style={{ width: 38, height: 38, borderRadius: 11, background: "var(--acc-dim)", color: "var(--acc-txt)", display: "grid", placeItems: "center", flexShrink: 0 }}><Sparkles size={19} /></span>
            <div style={{ flex: 1, minWidth: 240 }}>
              <h2 className="display" style={{ fontSize: 17, margin: "0 0 2px" }}>Te proponemos una IA más potente para {p.agentName}</h2>
              <p className="text-dim" style={{ margin: 0, fontSize: 13.5 }}>
                Responde mejor, pero consume más: <b>{p.impact.to.creditsPerReply} créditos por respuesta</b> en vez de {p.impact.from.creditsPerReply}.
                Con tu saldo de hoy te alcanzaría para <b>~{p.impact.to.conversations} conversaciones</b> en vez de ~{p.impact.from.conversations}.
                Mientras no lo aceptes, tu asistente sigue igual.
              </p>
            </div>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <button onClick={() => void decidir(p, false)} disabled={busy === p.agentId} className="card" style={{ cursor: "pointer", fontSize: 13, padding: "8px 14px" }}>No, gracias</button>
              <button onClick={() => void decidir(p, true)} disabled={busy === p.agentId} className="btn-accent" style={{ border: "none", cursor: "pointer", fontSize: 13, padding: "8px 14px", display: "inline-flex", alignItems: "center", gap: 6 }}>
                Acepto <ArrowRight size={15} />
              </button>
            </div>
          </div>
          {msg ? <p className="text-dim" style={{ margin: "10px 0 0", fontSize: 12.5 }}>{msg}</p> : null}
        </div>
      ))}
    </>
  );
}

function V2Banner() {
  const [st, setSt] = useState<V2Status | null>(null);
  const [sim, setSim] = useState<V2Sim | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  // El éxito del cambio de plan sobrevive a que el banner se oculte: se ve 3 s y se va.
  const [exito, setExito] = useState<string | null>(null);
  const cancelarExito = useRef<(() => void) | null>(null);
  useEffect(() => () => cancelarExito.current?.(), []);

  useEffect(() => {
    if (!getToken()) return;
    api<V2Status>("/billing/v2").then(setSt).catch(() => {});
  }, []);

  async function activate() {
    setBusy(true); setMsg(null);
    try {
      const code = st?.activation?.basePlanCode ?? "conversia_v2_base";
      const r = await api<{ url?: string; mock?: boolean }>("/billing/checkout", { method: "POST", body: JSON.stringify({ planCode: code }) });
      if (r.url) window.location.href = r.url;
      else if (r.mock) { await api("/billing/mock-confirm", { method: "POST", body: JSON.stringify({ planCode: code }) }); setMsg("¡Listo! Tu plan quedó activo."); }
      else setMsg("Iniciamos el cobro. Revisa tu medio de pago.");
    } catch (e) { setMsg((e as Error).message); } finally { setBusy(false); }
  }
  async function loadSim() {
    setBusy(true); setMsg(null);
    try { setSim(await api<V2Sim>("/billing/v2-simulator")); } catch (e) { setMsg((e as Error).message); } finally { setBusy(false); }
  }
  async function migrate() {
    setBusy(true); setMsg(null);
    // El nombre del plan y la cortesía salen del backend: el mensaje tenía "plan por
    // conversación" y "100 conversaciones" escritos a mano, así que el día del go-live le
    // decía eso a quien acababa de quedar en Créditos IA con 1.000 créditos de regalo.
    try {
      const r = (await api("/billing/v2-migrate", { method: "POST", body: "{}" })) as { unit?: string; courtesyCredits?: number } | null;
      const u = r?.unit ?? st?.grandfather?.targetUnit;
      const cortesia = typeof r?.courtesyCredits === "number" ? r.courtesyCredits : null;
      const regalo = cortesia !== null ? ` Te regalamos ${cortesia.toLocaleString("es-CL")} ${u === "credit" ? "créditos" : "conversaciones"} del primer mes.` : "";
      cancelarExito.current = mostrarAvisoTemporal(setExito, `¡Te cambiaste al plan ${u === "credit" ? "de Créditos IA" : "por conversación"}!${regalo}`);
      setSt(null);
    }
    catch (e) { setMsg((e as Error).message); } finally { setBusy(false); }
  }

  if (!st) {
    return exito ? (
      <div className="card" role="status" style={{ padding: 18, marginBottom: 18, borderColor: "var(--ok, var(--acc))" }}>
        <p style={{ margin: 0, fontSize: 14, fontWeight: 600 }}>{exito}</p>
      </div>
    ) : null;
  }
  const clpN = (n: number) => "$" + Math.round(n).toLocaleString("es-CL");

  // Caso A — org V1 elegible a migrar (grandfathering): banner + simulador.
  // `eligible` ya exige que HAYA un plan de prepago en venta: sin eso no se ofrece nada,
  // porque un banner que ofrece contratar un plan apagado termina en un error al apretar.
  if (st.grandfather?.eligible) {
    const esCred = st.grandfather.targetUnit === "credit";
    return (
      <div className="card" style={{ padding: 18, marginBottom: 18, borderColor: "var(--acc)" }}>
        <div style={{ display: "flex", alignItems: "flex-start", gap: 12, flexWrap: "wrap" }}>
          <span style={{ width: 38, height: 38, borderRadius: 11, background: "var(--acc-dim)", color: "var(--acc-txt)", display: "grid", placeItems: "center", flexShrink: 0 }}><Sparkles size={19} /></span>
          <div style={{ flex: 1, minWidth: 220 }}>
            <h2 className="display" style={{ fontSize: 17, margin: "0 0 2px" }}>{esCred ? "Nuevo: paga solo por lo que usa tu asistente" : "Nuevo: paga solo por conversación"}</h2>
            <p className="text-dim" style={{ margin: 0, fontSize: 13.5 }}>Estás en el plan <b>{st.grandfather.v1PlanName}</b>. {esCred ? "El plan de Créditos IA suele salir más barato" : "El modelo por conversación suele salir más barato"} — míralo con tu uso real. Sin apuro: tu plan sigue igual hasta que decidas.</p>
          </div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            {!sim ? <button onClick={loadSim} disabled={busy} className="card" style={{ cursor: "pointer", fontSize: 13, padding: "8px 14px" }}>Ver mi ahorro</button> : null}
            <button onClick={migrate} disabled={busy} className="btn-accent" style={{ border: "none", cursor: "pointer", fontSize: 13, padding: "8px 14px", display: "inline-flex", alignItems: "center", gap: 6 }}>Cambiarme <ArrowRight size={15} /></button>
          </div>
        </div>
        {sim ? (
          <div style={{ marginTop: 14, paddingTop: 14, borderTop: "1px solid var(--hairline)", display: "flex", gap: 20, flexWrap: "wrap", alignItems: "center" }}>
            <div><p className="text-dim" style={{ margin: 0, fontSize: 12 }}>Tu uso (~2 meses)</p><p className="display" style={{ margin: 0, fontSize: 20 }}>{sim.monthlyConversations.toLocaleString("es-CL")} <span style={{ fontSize: 13 }} className="text-dim">conv/mes</span></p></div>
            <div><p className="text-dim" style={{ margin: 0, fontSize: 12 }}>Hoy pagas</p><p className="display" style={{ margin: 0, fontSize: 20 }}>{clpN(sim.v1.monthlyPrice)}</p></div>
            <ArrowRight size={18} className="text-dim" />
            <div>
              <p className="text-dim" style={{ margin: 0, fontSize: 12 }}>{sim.unit === "credit" ? "Con Créditos IA" : "Por conversación"}</p>
              <p className="display" style={{ margin: 0, fontSize: 20, color: sim.savesMoney ? "var(--ok-txt)" : "var(--ink)" }}>{clpN(sim.v2.estimatedMonthly)}</p>
              {/* Con créditos el extra se compra en recargas ENTERAS, así que se muestra el
                  desglose: el número suelto no se puede reproducir y parece inventado. */}
              {sim.unit === "credit" && sim.v2.recharges !== null ? (
                <p className="text-dim" style={{ margin: "2px 0 0", fontSize: 11.5 }}>
                  plan{sim.v2.recharges > 0 ? ` + ${sim.v2.recharges} recarga${sim.v2.recharges === 1 ? "" : "s"}` : " (te alcanza sin recargar)"}
                </p>
              ) : null}
            </div>
            {sim.savesMoney ? <span style={{ fontSize: 12.5, fontWeight: 600, color: "var(--ok-txt)", border: "1px solid var(--ok)", borderRadius: 999, padding: "3px 10px" }}>Ahorras {clpN(sim.v1.monthlyPrice - sim.v2.estimatedMonthly)}/mes</span> : <span className="text-dim" style={{ fontSize: 12.5 }}>Estimación con tu uso reciente</span>}
          </div>
        ) : null}
        {msg ? <p className="text-dim" style={{ margin: "10px 0 0", fontSize: 12.5 }}>{msg}</p> : null}
      </div>
    );
  }

  // Caso B — prueba V2 (30 gratis): contador + CTA de activación. Más urgente al agotarse.
  if (st.trial?.active) {
    const left = st.trial.freeRemaining;
    const used = st.trial.freeTotal - left;
    const urgent = left <= 5;
    // El precio y los créditos los manda el backend desde el catálogo; estos son solo el
    // respaldo para cuando esa llamada no llegó. Sale de `precios-respaldo.ts`, que un test
    // compara contra `seeds/creditos-catalogo.json`: escrito a mano acá quedaba mintiendo en
    // el primer cambio de precio y solo se veía cuando la llamada fallaba, o sea cuando nadie
    // estaba mirando. El 30-nov pasó de $24.990/300 a $34.990/400 y nadie habría tocado esta
    // línea.
    const price = st.activation ? clpN(st.activation.basePriceClp) : clpN(BASE_RESPALDO.priceClp);
    const included = st.activation?.baseIncluded ?? BASE_RESPALDO.creditos;
    // CRE 2 — la unidad la manda el backend: a quien paga con Créditos IA no se le habla
    // de conversaciones, porque los números no son los mismos (1 conversación ≈ 4 créditos).
    const unidad = st.unit === "credit" ? "créditos" : "conversaciones";
    return (
      <div className="card" style={{ padding: 18, marginBottom: 18, borderColor: urgent ? "var(--warn)" : "var(--acc)" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
          <span style={{ width: 38, height: 38, borderRadius: 11, background: urgent ? "color-mix(in srgb, var(--warn) 18%, transparent)" : "var(--acc-dim)", color: urgent ? "var(--warn-txt)" : "var(--acc-txt)", display: "grid", placeItems: "center", flexShrink: 0 }}><Zap size={19} /></span>
          <div style={{ flex: 1, minWidth: 220 }}>
            <h2 className="display" style={{ fontSize: 17, margin: "0 0 2px" }}>
              {left > 0 ? <>Te quedan <span style={{ color: urgent ? "var(--warn-txt)" : "var(--acc-txt)" }}>{left}</span> de {st.trial.freeTotal} {unidad} gratis</> : <>Usaste tus {st.trial.freeTotal} {unidad} gratis</>}
            </h2>
            <p className="text-dim" style={{ margin: 0, fontSize: 13.5 }}>
              {left > 0 ? `Tu asistente ya usó ${used}. Actívalo cuando quieras para no cortarte: ${price}/mes incluye ${included.toLocaleString("es-CL")} ${unidad}.` : `Tu asistente usó tus ${st.trial.freeTotal} ${unidad} de prueba. Actívalo (${price}/mes, ${included.toLocaleString("es-CL")} incluidos) para seguir atendiendo. Mientras, queda en modo copiloto por 7 días.`}
            </p>
          </div>
          <button onClick={activate} disabled={busy} className="btn-accent" style={{ border: "none", cursor: "pointer", fontSize: 13.5, padding: "9px 16px", display: "inline-flex", alignItems: "center", gap: 6 }}>Activar · {price}<ArrowRight size={15} /></button>
        </div>
        {msg ? <p className="text-dim" style={{ margin: "10px 0 0", fontSize: 12.5 }}>{msg}</p> : null}
      </div>
    );
  }

  return null;
}

function Kpi({ label, value, hint, extra, tone }: { label: string; value: string; hint?: string; extra?: React.ReactNode; tone?: "warn" }) {
  return (
    <div className="card" style={{ padding: 16 }}>
      <p className="text-dim" style={{ margin: 0, fontSize: 12.5 }}>{label}</p>
      <div style={{ display: "flex", alignItems: "flex-end", justifyContent: "space-between", gap: 8, marginTop: 4 }}>
        <p className="display" style={{ margin: 0, fontSize: 26, fontVariantNumeric: "tabular-nums", color: tone === "warn" ? "var(--warn-txt)" : "var(--ink)" }}>{value}</p>
        {extra}
      </div>
      {hint ? <p className="text-dim" style={{ margin: "3px 0 0", fontSize: 12 }}>{hint}</p> : null}
    </div>
  );
}

const STATUS_LABEL: Record<string, string> = { PENDING: "Por confirmar", CONFIRMED: "Confirmada", RESCHEDULED: "Reagendada", COMPLETED: "Atendida", CANCELLED: "Cancelada", NO_SHOW: "No asistió" };
function StatusPill({ status }: { status: string }) {
  const warn = WARN_STATUSES.has(status);
  const bad = status === "CANCELLED" || status === "NO_SHOW";
  // Letra en el tono de TEXTO (legible en claro); el borde sigue el semáforo.
  const color = bad ? "var(--danger-txt)" : warn ? "var(--warn-txt)" : "var(--ok-txt)";
  return <span style={{ fontSize: 11, fontWeight: 600, color, border: `1px solid ${color}`, borderRadius: 999, padding: "2px 9px", whiteSpace: "nowrap" }}>{STATUS_LABEL[status] ?? status}</span>;
}
