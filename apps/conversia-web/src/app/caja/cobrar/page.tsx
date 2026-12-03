"use client";
import { useEffect, useState } from "react";
import { CheckCircle2, CircleAlert, Loader2 } from "lucide-react";
import { AppShell } from "@/components/AppShell";
import { EncabezadoSeccion } from "@/components/EncabezadoSeccion";
import { api } from "@/lib/api";
import {
  MAX_INSTRUCCIONES,
  PROVEEDORES,
  cuerpoDelGuardado,
  estadoDelCobro,
  formDesde,
  hayCambios,
  mensajeDeError,
  pruebaDisponible,
  resultadoDePrueba,
  textoDelEstado,
  textoGuardado,
  tieneLlaves,
  validarCobro,
  type ConfigCobro,
  type FormCobro,
  type Proveedor,
} from "@/lib/cobrar-clientes";

/**
 * CAJA → COBRAR A CLIENTES. Que el asistente le mande a un cliente un link de pago por
 * WhatsApp, con la cuenta de Flow o Getnet DEL NEGOCIO. La API (`/charging`) existía entera;
 * lo que faltaba era esta pantalla. Las decisiones (qué se manda, qué falta, cómo se dice)
 * viven en `lib/cobrar-clientes.ts` y tienen pruebas; esto solo dibuja.
 *
 * Guardar exige `settings:write` en el servidor (dueño o administrador): cambiar la cuenta
 * que recibe la plata no lo puede hacer cualquiera. Acá no se esconde nada por rol; si el
 * servidor dice que no, se explica con palabras.
 */

const CAMPO: React.CSSProperties = {
  width: "100%",
  padding: "10px 12px",
  marginTop: 5,
  borderRadius: 10,
  border: "1px solid var(--line)",
  background: "var(--surface-solid)",
  color: "var(--ink)",
  fontSize: 14,
  fontFamily: "inherit",
};
const ETIQUETA: React.CSSProperties = { fontSize: 12.5, color: "var(--ink-dim)", display: "block", marginTop: 14 };
const SECUNDARIO: React.CSSProperties = {
  border: "1px solid var(--line)",
  background: "transparent",
  color: "var(--ink)",
  borderRadius: 12,
  padding: "10px 16px",
  fontWeight: 600,
  fontSize: 14,
  cursor: "pointer",
  display: "inline-flex",
  alignItems: "center",
  gap: 7,
};

type Aviso = { ok: boolean; texto: string; detalle?: string };

export default function CobrarAClientes() {
  const [cfg, setCfg] = useState<ConfigCobro | null>(null);
  const [form, setForm] = useState<FormCobro | null>(null);
  const [errorCarga, setErrorCarga] = useState<string | null>(null);
  const [aviso, setAviso] = useState<Aviso | null>(null);
  const [prueba, setPrueba] = useState<Aviso | null>(null);
  const [guardando, setGuardando] = useState(false);
  const [probando, setProbando] = useState(false);

  useEffect(() => {
    api<ConfigCobro>("/charging")
      .then((c) => {
        setCfg(c);
        setForm(formDesde(c));
      })
      .catch((e) => setErrorCarga(mensajeDeError(e)));
  }, []);

  function cambiar(parcial: Partial<FormCobro>) {
    setForm((f) => (f ? { ...f, ...parcial } : f));
    setAviso(null);
  }

  function elegirProveedor(p: Proveedor) {
    // Las llaves escritas son del proveedor anterior: mandarlas con el otro las guardaría mal.
    cambiar({ provider: p, llave: "", secreto: "" });
    setPrueba(null);
  }

  async function guardar() {
    if (!form || !cfg) return;
    const problema = validarCobro(form, cfg);
    if (problema) {
      setAviso({ ok: false, texto: problema });
      return;
    }
    setGuardando(true);
    setAviso(null);
    try {
      await api("/charging", { method: "PUT", body: JSON.stringify(cuerpoDelGuardado(form)) });
      const nuevo = await api<ConfigCobro>("/charging");
      setCfg(nuevo);
      setForm(formDesde(nuevo)); // las llaves vuelven a quedar vacías: nunca se muestran de vuelta
      setPrueba(null);
      setAviso({ ok: estadoDelCobro(nuevo) !== "faltan_llaves", texto: textoGuardado(nuevo) });
    } catch (e) {
      setAviso({ ok: false, texto: mensajeDeError(e) });
    } finally {
      setGuardando(false);
    }
  }

  async function probar() {
    if (!cfg) return;
    setProbando(true);
    setPrueba(null);
    try {
      const r = await api<{ ok: boolean; detail?: string }>("/charging/test", { method: "POST" });
      const h = resultadoDePrueba(cfg, r);
      setPrueba({ ok: h.ok, texto: h.titulo, detalle: h.detalle });
    } catch (e) {
      setPrueba({ ok: false, texto: mensajeDeError(e) });
    } finally {
      setProbando(false);
    }
  }

  const estado = textoDelEstado(cfg);
  const activo = estadoDelCobro(cfg) === "activo";
  const p = form ? PROVEEDORES[form.provider] : PROVEEDORES.flow;
  const guardadas = form ? tieneLlaves(cfg, form.provider) : false;
  const enmascarada = form?.provider === "getnet" ? cfg?.getnet.loginMasked : cfg?.flow.apiKeyMasked;
  const sePuedeProbar = form ? pruebaDisponible(form, cfg) : { puede: false, motivo: null };
  const sinGuardar = form ? hayCambios(form, cfg) : false;

  return (
    <AppShell>
      <main style={{ maxWidth: 720, margin: "0 auto", padding: "28px 20px 40px" }}>
        <EncabezadoSeccion ruta="/caja/cobrar" bajada="Que tu asistente cobre por WhatsApp con un link de pago." />

        <div className="card" style={{ padding: 18, marginBottom: 14 }}>
          <p style={{ margin: 0, fontSize: 14, lineHeight: 1.55 }}>
            Cuando un cliente confirma qué quiere y cuánto paga, tu asistente le manda por WhatsApp un link de pago con el monto exacto.
            La plata va directo a <b>tu</b> cuenta de Flow o Getnet (Conversia no la toca) y, cuando el cliente paga, el pago aparece en tu{" "}
            <a href="/caja" style={{ color: "var(--acc-txt)", fontWeight: 600 }}>Caja del día</a>.
          </p>
          <p className="text-dim" style={{ margin: "8px 0 0", fontSize: 12.5, lineHeight: 1.5 }}>
            También puedes mandar un link a mano desde una conversación, con el botón «Link de pago».
          </p>
        </div>

        {errorCarga ? (
          <div className="card" role="alert" style={{ padding: 18 }}>
            <p style={{ margin: 0, color: "var(--danger-txt)", fontSize: 14 }}>No pudimos cargar tu configuración de cobros: {errorCarga}</p>
          </div>
        ) : !form || !cfg ? (
          <p className="text-dim" style={{ fontSize: 14, display: "flex", alignItems: "center", gap: 8 }}>
            <Loader2 size={15} className="lp-spin" /> Cargando…
          </p>
        ) : (
          <>
            {/* Estado GUARDADO: lo que hoy hace el asistente, no lo que está a medio editar. */}
            <div
              className="card"
              role="status"
              style={{ padding: "14px 18px", marginBottom: 14, display: "flex", gap: 12, alignItems: "flex-start" }}
            >
              <span
                style={{
                  flexShrink: 0,
                  fontSize: 12,
                  fontWeight: 700,
                  borderRadius: 999,
                  padding: "4px 10px",
                  border: "1px solid",
                  color: activo ? "var(--ok)" : estadoDelCobro(cfg) === "faltan_llaves" ? "var(--warn)" : "var(--ink-dim)",
                  borderColor: activo ? "var(--ok)" : estadoDelCobro(cfg) === "faltan_llaves" ? "var(--warn)" : "var(--line)",
                }}
              >
                {estado.titulo}
              </span>
              <p style={{ margin: 0, fontSize: 13.5, lineHeight: 1.5, minWidth: 0 }}>{estado.detalle}</p>
            </div>

            <form
              className="card"
              data-copilot="cobrar-clientes"
              onSubmit={(e) => {
                e.preventDefault();
                void guardar();
              }}
              style={{ padding: 18 }}
            >
              <Interruptor
                id="cobro-activo"
                encendido={form.enabled}
                onCambio={(v) => cambiar({ enabled: v })}
                etiqueta="Cobrar con link de pago"
                ayuda={form.enabled ? "Tu asistente podrá mandar links de pago." : "Apagado, tu asistente no cobra (puedes dejar todo listo y activarlo después)."}
              />

              <h2 className="display" style={{ fontSize: 17, margin: "22px 0 8px" }}>¿Con qué cobras?</h2>
              <div role="radiogroup" aria-label="Proveedor de pago" style={{ display: "flex", gap: 8 }}>
                {(["flow", "getnet"] as const).map((k) => {
                  const elegido = form.provider === k;
                  return (
                    <button
                      key={k}
                      type="button"
                      role="radio"
                      aria-checked={elegido}
                      onClick={() => elegirProveedor(k)}
                      style={{
                        flex: 1,
                        minWidth: 0,
                        minHeight: 48,
                        borderRadius: 12,
                        border: elegido ? "1.5px solid var(--acc)" : "1px solid var(--line)",
                        background: elegido ? "var(--acc-dim)" : "transparent",
                        color: "var(--ink)",
                        cursor: "pointer",
                        padding: "8px 10px",
                        textAlign: "center",
                      }}
                    >
                      <span style={{ display: "block", fontWeight: 700, fontSize: 14 }}>{PROVEEDORES[k].nombre}</span>
                      <span className="text-dim" style={{ display: "block", fontSize: 11.5 }}>
                        {tieneLlaves(cfg, k) ? "llaves guardadas" : "sin llaves"}
                      </span>
                    </button>
                  );
                })}
              </div>

              <label style={ETIQUETA} htmlFor="cobro-llave">
                {p.llave} de {p.nombre}
                {guardadas && enmascarada ? (
                  <span style={{ color: "var(--ok-txt)", overflowWrap: "anywhere" }}> · guardada ({enmascarada})</span>
                ) : null}
              </label>
              <input
                id="cobro-llave"
                style={CAMPO}
                value={form.llave}
                onChange={(e) => cambiar({ llave: e.target.value })}
                placeholder={guardadas ? "Déjalo en blanco para no cambiarla" : `Pega tu ${p.llave}`}
                autoComplete="off"
                spellCheck={false}
                data-1p-ignore
                data-lpignore="true"
              />
              <label style={ETIQUETA} htmlFor="cobro-secreto">
                {p.secreto} de {p.nombre}
              </label>
              <input
                id="cobro-secreto"
                style={CAMPO}
                value={form.secreto}
                onChange={(e) => cambiar({ secreto: e.target.value })}
                placeholder={guardadas ? "Déjalo en blanco para no cambiarla" : `Pega tu ${p.secreto}`}
                autoComplete="off"
                spellCheck={false}
                data-1p-ignore
                data-lpignore="true"
              />
              <p className="text-dim" style={{ margin: "6px 0 0", fontSize: 12, lineHeight: 1.5 }}>
                {p.dondeEstan} Se guardan cifradas y nunca se vuelven a mostrar.
              </p>

              <div style={{ marginTop: 16 }}>
                <Interruptor
                  id="cobro-prueba"
                  encendido={form.sandbox}
                  onCambio={(v) => {
                    cambiar({ sandbox: v });
                    setPrueba(null);
                  }}
                  etiqueta="Modo de prueba (sandbox)"
                  ayuda={`Usa las llaves de prueba de ${p.nombre}: los links no cobran plata real. Apágalo para empezar a cobrar de verdad.`}
                />
              </div>

              <h2 className="display" style={{ fontSize: 17, margin: "22px 0 4px" }}>Cuándo y cuánto cobrar</h2>
              <label htmlFor="cobro-indicaciones" className="text-dim" style={{ fontSize: 12.5, lineHeight: 1.5, display: "block" }}>
                Tu asistente lee esto antes de mandar un link. Si no sabe el monto exacto, no cobra: le dice al cliente que tú le confirmas.
              </label>
              <textarea
                id="cobro-indicaciones"
                style={{ ...CAMPO, resize: "vertical", lineHeight: 1.45 }}
                rows={4}
                maxLength={MAX_INSTRUCCIONES}
                value={form.instructions}
                onChange={(e) => cambiar({ instructions: e.target.value })}
                placeholder="Ej: Cobra la reserva de $10.000 cuando el cliente confirme su hora; el resto se paga en el local. Si pide algo que no está en la lista de precios, no cobres y avísame."
              />
              <p className="text-dim" style={{ margin: "4px 0 0", fontSize: 11.5, textAlign: "right" }}>
                {form.instructions.length.toLocaleString("es-CL")} / {MAX_INSTRUCCIONES.toLocaleString("es-CL")}
              </p>

              <div style={{ marginTop: 10 }}>
                <Interruptor
                  id="cobro-aviso"
                  encendido={form.notifyTeam}
                  onCambio={(v) => cambiar({ notifyTeam: v })}
                  etiqueta="Avisar al equipo cuando un cliente pague"
                  ayuda="Deja una nota en la conversación con el monto y el concepto."
                />
              </div>

              {aviso ? (
                <p
                  role={aviso.ok ? "status" : "alert"}
                  style={{ margin: "16px 0 0", fontSize: 13.5, color: aviso.ok ? "var(--ok)" : "var(--danger)", display: "flex", gap: 7, alignItems: "flex-start" }}
                >
                  {aviso.ok ? <CheckCircle2 size={16} style={{ flexShrink: 0, marginTop: 1 }} /> : <CircleAlert size={16} style={{ flexShrink: 0, marginTop: 1 }} />}
                  <span style={{ minWidth: 0 }}>{aviso.texto}</span>
                </p>
              ) : null}

              <div style={{ display: "flex", gap: 10, flexWrap: "wrap", marginTop: 18, alignItems: "center" }}>
                <button className="btn-accent" type="submit" disabled={guardando} style={{ minHeight: 44, opacity: guardando ? 0.6 : 1, display: "inline-flex", alignItems: "center", gap: 7 }}>
                  {guardando ? <Loader2 size={15} className="lp-spin" /> : null} Guardar
                </button>
                <button
                  type="button"
                  onClick={() => void probar()}
                  disabled={!sePuedeProbar.puede || probando}
                  style={{ ...SECUNDARIO, minHeight: 44, opacity: !sePuedeProbar.puede || probando ? 0.5 : 1, cursor: !sePuedeProbar.puede || probando ? "default" : "pointer" }}
                >
                  {probando ? <Loader2 size={15} className="lp-spin" /> : null} Probar conexión
                </button>
                {sinGuardar ? <span className="text-dim" style={{ fontSize: 12.5 }}>Tienes cambios sin guardar.</span> : null}
              </div>
              {!sePuedeProbar.puede && sePuedeProbar.motivo ? (
                <p className="text-dim" style={{ margin: "8px 0 0", fontSize: 12 }}>{sePuedeProbar.motivo}</p>
              ) : null}

              {prueba ? (
                <div
                  role="status"
                  aria-live="polite"
                  style={{
                    marginTop: 14,
                    padding: "12px 14px",
                    borderRadius: 12,
                    border: `1px solid ${prueba.ok ? "var(--ok)" : "var(--danger)"}`,
                    background: `color-mix(in srgb, ${prueba.ok ? "var(--ok)" : "var(--danger)"} 8%, transparent)`,
                  }}
                >
                  <p style={{ margin: 0, fontSize: 13.5, fontWeight: 600, color: prueba.ok ? "var(--ok)" : "var(--danger)" }}>{prueba.texto}</p>
                  {prueba.detalle ? (
                    <p className="text-dim" style={{ margin: "4px 0 0", fontSize: 12, overflowWrap: "anywhere" }}>
                      Respuesta de {PROVEEDORES[cfg.provider].nombre}: {prueba.detalle}
                    </p>
                  ) : null}
                </div>
              ) : null}
            </form>
          </>
        )}
      </main>
    </AppShell>
  );
}

/**
 * Interruptor accesible (`role="switch"`). La etiqueta va asociada al botón, así que tocar el
 * TEXTO también lo cambia: en el teléfono la píldora sola es un blanco chico.
 */
function Interruptor({
  id,
  encendido,
  onCambio,
  etiqueta,
  ayuda,
}: {
  id: string;
  encendido: boolean;
  onCambio: (v: boolean) => void;
  etiqueta: string;
  ayuda?: string;
}) {
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 12, justifyContent: "space-between" }}>
      <div style={{ minWidth: 0 }}>
        <label htmlFor={id} style={{ fontSize: 14, fontWeight: 600, cursor: "pointer" }}>
          {etiqueta}
        </label>
        {ayuda ? (
          <p className="text-dim" style={{ margin: "2px 0 0", fontSize: 12.5, lineHeight: 1.45 }}>
            {ayuda}
          </p>
        ) : null}
      </div>
      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={encendido}
        onClick={() => onCambio(!encendido)}
        style={{
          flexShrink: 0,
          position: "relative",
          width: 48,
          height: 28,
          margin: "8px 0",
          padding: 0,
          borderRadius: 999,
          border: "1px solid var(--line)",
          background: encendido ? "var(--acc)" : "color-mix(in srgb, var(--ink-dim) 30%, transparent)",
          cursor: "pointer",
          transition: "background .15s",
        }}
      >
        <span
          aria-hidden="true"
          style={{
            position: "absolute",
            top: 3,
            left: encendido ? 23 : 3,
            width: 20,
            height: 20,
            borderRadius: "50%",
            background: encendido ? "var(--acc-ink)" : "var(--surface-solid)",
            boxShadow: "0 1px 3px rgba(0,0,0,.25)",
            transition: "left .15s",
          }}
        />
      </button>
    </div>
  );
}
