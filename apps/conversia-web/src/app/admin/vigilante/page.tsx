"use client";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { padmin } from "@/lib/platform-api";
import { BANDERA } from "./banderas";

/**
 * VIGILANTE (ADR-26) — todo en una sola vista: salud de la plataforma (los mismos chequeos que mira
 * el monitor externo), consolidación de métricas, canario, workflows que vigilan producción,
 * excepciones abiertas y métricas de la hora en curso y de 24 h por tenant. Se refresca sola cada
 * 60 s. Solo lectura: lo que se corrige se corrige en su pantalla (excepciones, ficha del tenant).
 */
type Semaforo = "verde" | "amarillo" | "rojo" | "gris";
type Totales = { inbound: number; botReplied: number; humanReplied: number; sendFailed: number; aiCostUsd: number; api5xx: number; jobsFailed: number; p50ReplyMs: number | null };
type Vigilante = {
  generadoEn: string;
  general: Semaforo;
  salud: Array<{ clave: string; nombre: string; semaforo: Semaforo; detalle: string | null }>;
  consolidacion: { semaforo: Semaforo; texto: string };
  canario: { semaforo: Semaforo; texto: string; ts: number | null };
  resumenDiario: { semaforo: Semaforo; texto: string };
  autocorreccion: {
    semaforo: Semaforo;
    texto: string;
    modo: "en_seco" | "actuando" | null;
    railway: boolean | null;
    resumen: { hechas: number; enSeco: number; fallidas: number; omitidas: number; alertas: number; escaladas: number };
    ultimas: Array<{ id: string; nombre: string; target: string; reason: string; result: string; detail: string | null; startedAt: string; resolved: boolean | null; escalatedAt: string | null }>;
  };
  canarios: { semaforo: Semaforo; texto: string; fallan: Array<{ organizationId: string; nombre: string; detalle: string; fallosSeguidos: number }> };
  bateria: { semaforo: Semaforo; texto: string; ts: number | null; escenarios: Array<{ id: string; nombre: string; ok: boolean; motivo: string }> };
  workflows: Array<{ archivo: string; nombre: string; semaforo: Semaforo; texto: string; haceHoras: number | null; url: string | null }>;
  githubError: string | null;
  excepciones: {
    abiertas: Record<string, number>;
    recientes: Array<{ id: string; type: string; severity: string; title: string; orgName: string | null; organizationId: string; createdAt: string }>;
  };
  metricas: {
    horaEnCurso: Totales & { desde: string };
    ultimas24h: Totales & { horasConDatos: number };
    porTenant: Array<Totales & { organizationId: string; nombre: string }>;
  };
  calidad: {
    juicios24h: number;
    promedio24h: number | null;
    porTenant: Array<{ organizationId: string; nombre: string; promedio24h: number | null; juicios24h: number; promedio7d: number | null; juicios7d: number; semaforo: Semaforo }>;
    flags24h: Array<{ flag: string; veces: number }>;
    peores: Array<{ id: string; organizationId: string; nombre: string; score: number; flags: string[]; motivo: string; createdAt: string }>;
    juez: { semaforo: Semaforo; texto: string; modo: string | null; topeUsd: number | null; gastadoHoyUsd: number | null };
  };
};


const COLOR: Record<Semaforo, string> = { verde: "var(--ok)", amarillo: "var(--warn)", rojo: "var(--danger)", gris: "var(--ink-dim)" };
const TITULO_GENERAL: Record<Semaforo, string> = {
  verde: "Todo en orden",
  amarillo: "Hay algo que mirar",
  rojo: "Hay un problema activo",
  gris: "Sin datos suficientes todavía",
};
const REFRESCO_MS = 60_000;
const RESULTADO: Record<string, string> = {
  hecho: "Hecho",
  en_seco: "En seco (no se hizo)",
  fallo: "Falló",
  omitido_tope: "Frenado por el tope",
  degradado_a_alerta: "Solo aviso (faltan credenciales)",
  alerta: "Alerta enviada",
};

const hora = (iso: string) => new Intl.DateTimeFormat("es-CL", { timeZone: "America/Santiago", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(iso));
const ms = (v: number | null) => (v === null ? "—" : v < 1000 ? `${v} ms` : v < 60_000 ? `${(v / 1000).toFixed(1)} s` : `${Math.round(v / 60_000)} min`);
const usd = (v: number) => `US$ ${v.toFixed(v < 1 ? 4 : 2)}`;
const n = (v: number) => v.toLocaleString("es-CL");

function Luz({ s, size = 10 }: { s: Semaforo; size?: number }) {
  return <span aria-hidden style={{ width: size, height: size, borderRadius: "50%", background: COLOR[s], flexShrink: 0, display: "inline-block" }} />;
}

function Fila({ s, nombre, texto, enlace, textoEnlace = "ver corrida", nuevaPestana = true }: { s: Semaforo; nombre: string; texto: string; enlace?: string | null; textoEnlace?: string; nuevaPestana?: boolean }) {
  return (
    <div style={{ display: "flex", alignItems: "flex-start", gap: 10, padding: "9px 0", borderTop: "1px solid var(--hairline)" }}>
      <span style={{ paddingTop: 5 }}><Luz s={s} /></span>
      <div style={{ minWidth: 0, flex: 1 }}>
        <p style={{ margin: 0, fontSize: 14, fontWeight: 600 }}>{nombre}</p>
        <p className="text-dim" style={{ margin: "2px 0 0", fontSize: 12, overflowWrap: "anywhere" }}>
          {texto}
          {enlace ? <> · <a href={enlace} {...(nuevaPestana ? { target: "_blank", rel: "noreferrer" } : {})} className="text-accent" style={{ textDecoration: "none" }}>{textoEnlace}</a></> : null}
        </p>
      </div>
    </div>
  );
}

function Tarjeta({ titulo, children }: { titulo: string; children: ReactNode }) {
  return (
    <section className="card" style={{ padding: "14px 16px", minWidth: 0 }}>
      <h2 className="display" style={{ fontSize: 16, margin: "0 0 4px" }}>{titulo}</h2>
      {children}
    </section>
  );
}

function Numero({ etiqueta, valor, alerta }: { etiqueta: string; valor: string; alerta?: boolean }) {
  return (
    <div style={{ minWidth: 0 }}>
      <p className="text-dim" style={{ margin: 0, fontSize: 11 }}>{etiqueta}</p>
      <p className="display" style={{ margin: "2px 0 0", fontSize: 20, color: alerta ? "var(--danger)" : "var(--ink)" }}>{valor}</p>
    </div>
  );
}

function Bloque({ t }: { t: Totales }) {
  return (
    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(110px, 1fr))", gap: 12, marginTop: 8 }}>
      <Numero etiqueta="Mensajes entrantes" valor={n(t.inbound)} />
      <Numero etiqueta="Respondió el bot" valor={n(t.botReplied)} />
      <Numero etiqueta="Respondió una persona" valor={n(t.humanReplied)} />
      <Numero etiqueta="Tiempo de respuesta (mediana)" valor={ms(t.p50ReplyMs)} />
      <Numero etiqueta="Envíos fallidos" valor={n(t.sendFailed)} alerta={t.sendFailed > 0} />
      <Numero etiqueta="Errores 5xx de la API" valor={n(t.api5xx)} alerta={t.api5xx > 0} />
      <Numero etiqueta="Trabajos fallidos" valor={n(t.jobsFailed)} alerta={t.jobsFailed > 0} />
      <Numero etiqueta="Costo de IA" valor={usd(t.aiCostUsd)} />
    </div>
  );
}

export default function AdminVigilante() {
  const [data, setData] = useState<Vigilante | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [cargando, setCargando] = useState(false);
  const [corriendoBateria, setCorriendoBateria] = useState(false);
  const [avisoBateria, setAvisoBateria] = useState<string | null>(null);
  const vivo = useRef(true);

  const cargar = useCallback(() => {
    setCargando(true);
    padmin<Vigilante>("/platform/vigilante")
      .then((d) => {
        if (!vivo.current) return;
        setData(d);
        setError(null);
      })
      .catch((e) => {
        if (!vivo.current) return;
        setError((e as Error).message || "No pudimos leer el estado. Vuelve a intentarlo en un minuto.");
      })
      .finally(() => vivo.current && setCargando(false));
  }, []);

  async function correrBateria() {
    setCorriendoBateria(true);
    setAvisoBateria(null);
    try {
      await padmin("/platform/vigilante/bateria", { method: "POST" });
      setAvisoBateria("Batería corrida: el resultado ya está arriba.");
      cargar();
    } catch (e) {
      setAvisoBateria((e as Error).message || "No pudimos correr la batería. Vuelve a intentarlo en un minuto.");
    } finally {
      setCorriendoBateria(false);
    }
  }

  useEffect(() => {
    vivo.current = true;
    cargar();
    const t = setInterval(cargar, REFRESCO_MS);
    return () => {
      vivo.current = false;
      clearInterval(t);
    };
  }, [cargar]);

  return (
    <div style={{ maxWidth: 1100 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap", marginBottom: 4 }}>
        <h1 className="display" style={{ fontSize: 28, margin: 0 }}>Vigilante</h1>
        <button onClick={cargar} disabled={cargando} style={{ marginLeft: "auto", fontSize: 13, padding: "6px 12px", borderRadius: 999, border: "1px solid var(--line)", background: "transparent", color: "var(--ink)", cursor: "pointer", opacity: cargando ? 0.6 : 1 }}>
          {cargando ? "Actualizando…" : "Actualizar"}
        </button>
      </div>
      <p className="text-dim" style={{ margin: "0 0 16px", fontSize: 13 }}>
        Salud de la plataforma y de los bots en una sola vista. Se actualiza sola cada minuto{data ? ` · última lectura ${hora(data.generadoEn)}` : ""}.
      </p>

      {error ? <p style={{ color: "var(--danger)", fontSize: 13 }}>{error}</p> : null}

      {!data ? (
        !error ? <p className="text-dim">Cargando…</p> : null
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <div className="card" style={{ padding: "14px 16px", display: "flex", alignItems: "center", gap: 12, borderColor: data.general === "rojo" ? "var(--danger)" : undefined }}>
            <Luz s={data.general} size={14} />
            <p className="display" style={{ margin: 0, fontSize: 18 }}>{TITULO_GENERAL[data.general]}</p>
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(300px, 1fr))", gap: 14 }}>
            <Tarjeta titulo="Plataforma">
              {data.salud.map((c) => (
                <Fila key={c.clave} s={c.semaforo} nombre={c.nombre} texto={c.detalle ?? (c.semaforo === "verde" ? "Bien" : "Con problemas")} />
              ))}
            </Tarjeta>

            <div style={{ display: "flex", flexDirection: "column", gap: 14, minWidth: 0 }}>
              <Tarjeta titulo="Bots">
                <Fila s={data.canario.semaforo} nombre="Canario (bot de TuBot, cada 15 min)" texto={data.canario.texto} />
                <Fila s={data.canarios.semaforo} nombre="Canario por tenant (cada 30 min)" texto={data.canarios.texto} />
                {data.canarios.fallan.map((f) => (
                  <p key={f.organizationId} className="text-dim" style={{ margin: "2px 0 0 20px", fontSize: 12 }}>
                    <a href={`/admin/organizations/${f.organizationId}`} className="text-accent" style={{ textDecoration: "none" }}>{f.nombre}</a>: {f.detalle}
                    {f.fallosSeguidos > 1 ? ` (${f.fallosSeguidos} seguidos)` : ""}
                  </p>
                ))}
                <Fila s={data.bateria.semaforo} nombre="Batería del bot vendedor (cada hora)" texto={data.bateria.texto} />
                {data.bateria.escenarios.map((e) => (
                  <p key={e.id} className="text-dim" style={{ margin: "2px 0 0 20px", fontSize: 12 }}>
                    {e.ok ? "✓" : "✗"} {e.nombre}: {e.motivo}
                  </p>
                ))}
                <div style={{ display: "flex", alignItems: "center", gap: 10, margin: "8px 0 0 20px", flexWrap: "wrap" }}>
                  <button onClick={correrBateria} disabled={corriendoBateria} style={{ fontSize: 12, padding: "5px 11px", borderRadius: 999, border: "1px solid var(--line)", background: "transparent", color: "var(--ink)", cursor: "pointer", opacity: corriendoBateria ? 0.6 : 1 }}>
                    {corriendoBateria ? "Corriendo la batería…" : "Correr la batería ahora"}
                  </button>
                  {avisoBateria ? <span className="text-dim" style={{ fontSize: 12 }}>{avisoBateria}</span> : null}
                </div>
                <Fila s={data.consolidacion.semaforo} nombre="Métricas por hora" texto={data.consolidacion.texto} />
              </Tarjeta>
              <Tarjeta titulo="Chequeos diarios">
                <Fila s={data.resumenDiario.semaforo} nombre="Resumen de las 08:00 (correo)" texto={data.resumenDiario.texto} />
                {data.workflows.map((w) => (
                  <Fila key={w.archivo} s={w.semaforo} nombre={w.nombre} texto={w.haceHoras !== null ? `${w.texto} · hace ${w.haceHoras} h` : w.texto} enlace={w.url} />
                ))}
                {data.githubError ? <p className="text-dim" style={{ margin: "8px 0 0", fontSize: 11 }}>No se pudo actualizar desde GitHub: {data.githubError}</p> : null}
              </Tarjeta>
            </div>
          </div>

          <Tarjeta titulo="Calidad de los bots">
            <Fila
              s={data.calidad.juez.semaforo}
              nombre="Juez de calidad (cada hora)"
              texto={`${data.calidad.juez.texto}${data.calidad.juez.topeUsd !== null ? ` · IA del vigilante hoy: US$ ${(data.calidad.juez.gastadoHoyUsd ?? 0).toFixed(3)} de ${data.calidad.juez.topeUsd}` : ""}`}
            />
            <p style={{ margin: "10px 0 6px", fontSize: 13 }}>
              {data.calidad.juicios24h === 0 ? (
                <span className="text-dim">Sin respuestas juzgadas en las últimas 24 horas.</span>
              ) : (
                <>
                  Nota promedio de 24 h: <b>{data.calidad.promedio24h}/100</b> <span className="text-dim">· {n(data.calidad.juicios24h)} respuestas juzgadas</span>
                </>
              )}
            </p>
            {data.calidad.flags24h.length ? (
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6, margin: "4px 0 10px" }}>
                {data.calidad.flags24h.map((f) => (
                  <span key={f.flag} style={{ fontSize: 12, padding: "2px 9px", borderRadius: 999, border: "1px solid var(--line)" }}>
                    {BANDERA[f.flag] ?? f.flag} · {f.veces}
                  </span>
                ))}
              </div>
            ) : null}
            {data.calidad.porTenant.length ? (
              <div style={{ overflowX: "auto" }}>
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13, minWidth: 420 }}>
                  <thead>
                    <tr className="text-dim" style={{ textAlign: "left", fontSize: 11 }}>
                      <th style={{ padding: "6px 8px 6px 0", fontWeight: 600 }}>Tenant</th>
                      <th style={{ padding: 6, fontWeight: 600, textAlign: "right" }}>Nota 24 h</th>
                      <th style={{ padding: 6, fontWeight: 600, textAlign: "right" }}>Nota 7 días</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.calidad.porTenant.map((t) => (
                      <tr key={t.organizationId} style={{ borderTop: "1px solid var(--hairline)" }}>
                        <td style={{ padding: "7px 8px 7px 0" }}>
                          <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                            <Luz s={t.semaforo} />
                            <a href={`/admin/organizations/${t.organizationId}`} className="text-accent" style={{ textDecoration: "none" }}>{t.nombre}</a>
                          </span>
                        </td>
                        <td style={{ padding: 6, textAlign: "right" }}>{t.promedio24h === null ? "—" : `${t.promedio24h} (${t.juicios24h})`}</td>
                        <td style={{ padding: 6, textAlign: "right" }}>{t.promedio7d === null ? "—" : `${t.promedio7d} (${t.juicios7d})`}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
            {data.calidad.peores.length ? (
              <>
                <p className="text-dim" style={{ margin: "12px 0 0", fontSize: 12, fontWeight: 600 }}>Las peores respuestas de 24 h</p>
                {data.calidad.peores.map((p) => (
                  <Fila
                    key={p.id}
                    s={p.score < 50 ? "rojo" : p.score < 70 ? "amarillo" : "verde"}
                    nombre={`${p.nombre} · ${p.score}/100 · ${p.flags.map((f) => BANDERA[f] ?? f).join(", ") || "sin banderas"}`}
                    texto={p.motivo}
                    enlace={`/admin/vigilante/revision/${p.id}`}
                    textoEnlace="ver la conversación"
                    nuevaPestana={false}
                  />
                ))}
              </>
            ) : null}
          </Tarjeta>

          <Tarjeta titulo="Autocorrección (lista blanca)">
            <Fila s={data.autocorreccion.semaforo} nombre={data.autocorreccion.modo === "actuando" ? "Corrige sola" : data.autocorreccion.modo === "en_seco" ? "En seco" : "Autocorrección"} texto={data.autocorreccion.texto} />
            <p className="text-dim" style={{ margin: "8px 0", fontSize: 12 }}>
              24 h: {data.autocorreccion.resumen.hechas} hechas · {data.autocorreccion.resumen.enSeco} en seco · {data.autocorreccion.resumen.alertas} alertas · {data.autocorreccion.resumen.omitidas} frenadas por el tope · {data.autocorreccion.resumen.fallidas} fallidas · {data.autocorreccion.resumen.escaladas} escaladas
            </p>
            {data.autocorreccion.ultimas.length === 0 ? (
              <p className="text-dim" style={{ margin: 0, fontSize: 13 }}>Ninguna acción en los últimos 7 días.</p>
            ) : (
              <div style={{ overflowX: "auto" }}>
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12, minWidth: 560 }}>
                  <thead>
                    <tr className="text-dim" style={{ textAlign: "left", fontSize: 11 }}>
                      <th style={{ padding: "6px 8px 6px 0", fontWeight: 600 }}>Cuándo</th>
                      <th style={{ padding: 6, fontWeight: 600 }}>Regla</th>
                      <th style={{ padding: 6, fontWeight: 600 }}>Sobre</th>
                      <th style={{ padding: 6, fontWeight: 600 }}>Resultado</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.autocorreccion.ultimas.map((a) => (
                      <tr key={a.id} style={{ borderTop: "1px solid var(--hairline)", verticalAlign: "top" }}>
                        <td style={{ padding: "6px 8px 6px 0", whiteSpace: "nowrap" }}>{hora(a.startedAt)}</td>
                        <td style={{ padding: 6 }}>{a.nombre}</td>
                        <td style={{ padding: 6, overflowWrap: "anywhere" }}>{a.target}<br /><span className="text-dim">{a.reason}</span></td>
                        <td style={{ padding: 6, color: a.escalatedAt || a.result === "fallo" ? "var(--danger)" : undefined }}>
                          {RESULTADO[a.result] ?? a.result}
                          {a.resolved === true ? " · resolvió" : a.escalatedAt ? " · no resolvió, escalada" : ""}
                          {a.detail ? <><br /><span className="text-dim">{a.detail}</span></> : null}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Tarjeta>

          <Tarjeta titulo="Excepciones abiertas">
            <p style={{ margin: "4px 0 8px", fontSize: 13 }}>
              <span style={{ color: "var(--danger)", fontWeight: 600 }}>{data.excepciones.abiertas.critical ?? 0} críticas</span>
              <span className="text-dim"> · {data.excepciones.abiertas.warning ?? 0} avisos · {data.excepciones.abiertas.info ?? 0} informativas · </span>
              <a href="/admin/excepciones" className="text-accent" style={{ textDecoration: "none" }}>ver la cola completa</a>
            </p>
            {data.excepciones.recientes.length === 0 ? (
              <p className="text-dim" style={{ margin: 0, fontSize: 13 }}>Nada pendiente.</p>
            ) : (
              data.excepciones.recientes.map((e) => (
                <Fila key={e.id} s={e.severity === "critical" ? "rojo" : e.severity === "warning" ? "amarillo" : "gris"} nombre={e.title} texto={`${e.orgName ?? "Organización"} · ${hora(e.createdAt)}`} />
              ))
            )}
          </Tarjeta>

          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))", gap: 14 }}>
            <Tarjeta titulo={`Hora en curso (desde las ${hora(data.metricas.horaEnCurso.desde)})`}>
              <Bloque t={data.metricas.horaEnCurso} />
            </Tarjeta>
            <Tarjeta titulo="Últimas 24 horas">
              <Bloque t={data.metricas.ultimas24h} />
              <p className="text-dim" style={{ margin: "10px 0 0", fontSize: 11 }}>
                El tiempo de respuesta de 24 h es la PEOR mediana por hora. {data.metricas.ultimas24h.horasConDatos} de 24 horas con datos.
              </p>
            </Tarjeta>
          </div>

          <Tarjeta titulo="Por tenant (24 h)">
            {data.metricas.porTenant.length === 0 ? (
              <p className="text-dim" style={{ margin: 0, fontSize: 13 }}>Ningún tenant tuvo tráfico en las últimas 24 horas.</p>
            ) : (
              <div style={{ overflowX: "auto", marginTop: 6 }}>
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13, minWidth: 560 }}>
                  <thead>
                    <tr className="text-dim" style={{ textAlign: "left", fontSize: 11 }}>
                      <th style={{ padding: "6px 8px 6px 0", fontWeight: 600 }}>Tenant</th>
                      <th style={{ padding: 6, fontWeight: 600, textAlign: "right" }}>Entrantes</th>
                      <th style={{ padding: 6, fontWeight: 600, textAlign: "right" }}>Bot</th>
                      <th style={{ padding: 6, fontWeight: 600, textAlign: "right" }}>Persona</th>
                      <th style={{ padding: 6, fontWeight: 600, textAlign: "right" }}>Peor mediana</th>
                      <th style={{ padding: 6, fontWeight: 600, textAlign: "right" }}>Fallidos</th>
                      <th style={{ padding: "6px 0 6px 6px", fontWeight: 600, textAlign: "right" }}>IA</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.metricas.porTenant.map((t) => (
                      <tr key={t.organizationId} style={{ borderTop: "1px solid var(--hairline)" }}>
                        <td style={{ padding: "7px 8px 7px 0" }}>
                          <a href={`/admin/organizations/${t.organizationId}`} className="text-accent" style={{ textDecoration: "none" }}>{t.nombre}</a>
                        </td>
                        <td style={{ padding: 6, textAlign: "right" }}>{n(t.inbound)}</td>
                        <td style={{ padding: 6, textAlign: "right" }}>{n(t.botReplied)}</td>
                        <td style={{ padding: 6, textAlign: "right" }}>{n(t.humanReplied)}</td>
                        <td style={{ padding: 6, textAlign: "right" }}>{ms(t.p50ReplyMs)}</td>
                        <td style={{ padding: 6, textAlign: "right", color: t.sendFailed > 0 ? "var(--danger)" : undefined }}>{n(t.sendFailed)}</td>
                        <td style={{ padding: "7px 0 7px 6px", textAlign: "right" }}>{usd(t.aiCostUsd)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Tarjeta>
        </div>
      )}
    </div>
  );
}
