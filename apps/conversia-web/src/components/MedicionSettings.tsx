"use client";
import { useEffect, useState } from "react";
import { Activity, CheckCircle2, Loader2, TriangleAlert } from "lucide-react";
import { api } from "@/lib/api";

/* MEDICIÓN DEL CLIENTE — Ajustes › Medición de anuncios.
 *
 * El panel de Conversia no tenía dónde conectar esto: los endpoints existían desde TuBot
 * (`/integrations/meta/event-mapping`), pero sin pantalla, así que un cliente de Conversia no
 * tenía forma de enchufar su medición. Esta tarjeta es esa pantalla y reusa el backend tal cual.
 *
 * En Meta los tres datos viven en el mismo sitio (Administrador de eventos → su conjunto de
 * datos). El texto no habla de «Pixel» y «conjunto de datos» como si fueran dos cosas distintas,
 * porque hoy en Meta son la misma y el cliente ve un solo número: se le pide el número y se le
 * dice dónde está. */

type Mapping = {
  pixelId: string | null;
  datasetId: string | null;
  hasDatasetToken: boolean;
  active: boolean;
  rules: unknown[];
};

const SOLO_DIGITOS = /^[0-9]{8,24}$/;

export function MedicionSettings() {
  const [pixelId, setPixelId] = useState("");
  const [datasetId, setDatasetId] = useState("");
  const [token, setToken] = useState("");
  const [tieneToken, setTieneToken] = useState(false);
  const [activo, setActivo] = useState(false);
  const [reglas, setReglas] = useState<unknown[]>([]);
  const [cargando, setCargando] = useState(true);
  const [guardando, setGuardando] = useState(false);
  const [probando, setProbando] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<Mapping>("/integrations/meta/event-mapping")
      .then((m) => {
        setPixelId(m.pixelId ?? "");
        setDatasetId(m.datasetId ?? "");
        setTieneToken(Boolean(m.hasDatasetToken));
        setActivo(Boolean(m.active));
        setReglas(Array.isArray(m.rules) ? m.rules : []);
      })
      .catch(() => setError("No pudimos leer tu configuración. Recarga la página."))
      .finally(() => setCargando(false));
  }, []);

  const pixelMal = pixelId.trim() !== "" && !SOLO_DIGITOS.test(pixelId.trim());
  const datasetMal = datasetId.trim() !== "" && !SOLO_DIGITOS.test(datasetId.trim());
  // Encender sin número ni token no mide nada y deja al cliente creyendo que sí.
  const puedeEncender = SOLO_DIGITOS.test(datasetId.trim()) && (tieneToken || token.trim() !== "");

  async function guardar() {
    setGuardando(true);
    setMsg(null);
    setError(null);
    try {
      const body: Record<string, unknown> = {
        pixelId: pixelId.trim() || null,
        datasetId: datasetId.trim() || null,
        active: activo,
        rules: reglas,
      };
      // El token es de escritura: se manda solo si el cliente escribió uno nuevo. Mandar cadena
      // vacía borraría el que ya está puesto.
      if (token.trim()) body.datasetToken = token.trim();
      const m = await api<Mapping>("/integrations/meta/event-mapping", { method: "PUT", body: JSON.stringify(body) });
      setTieneToken(Boolean(m.hasDatasetToken));
      setToken("");
      setMsg("Guardado.");
    } catch (e) {
      setError((e as Error).message || "No se pudo guardar.");
    } finally {
      setGuardando(false);
    }
  }

  async function probar() {
    setProbando(true);
    setMsg(null);
    setError(null);
    try {
      const r = await api<{ ok: boolean; detail?: string }>("/integrations/meta/capi-test", {
        method: "POST",
        body: JSON.stringify({ eventName: "Lead" }),
      });
      setMsg(r.detail ?? "Evento de prueba enviado.");
    } catch (e) {
      setError((e as Error).message || "No se pudo enviar la prueba.");
    } finally {
      setProbando(false);
    }
  }

  if (cargando) {
    return (
      <section className="card" style={{ padding: 18, display: "flex", alignItems: "center", gap: 8 }}>
        <Loader2 size={16} className="spin" />
        <span className="text-dim" style={{ fontSize: 14 }}>Cargando tu medición…</span>
      </section>
    );
  }

  return (
    <section className="card" style={{ padding: 18, display: "grid", gap: 14 }}>
      <header style={{ display: "flex", alignItems: "center", gap: 9 }}>
        <Activity size={18} style={{ color: "var(--acc)" }} />
        <h2 style={{ margin: 0, fontSize: 16, fontWeight: 650 }}>Medición de anuncios</h2>
        {activo && tieneToken ? (
          <span style={{ marginLeft: "auto", display: "inline-flex", alignItems: "center", gap: 5, fontSize: 12.5, color: "var(--acc)" }}>
            <CheckCircle2 size={14} /> midiendo
          </span>
        ) : null}
      </header>

      <p className="text-dim" style={{ margin: 0, fontSize: 13.5, lineHeight: 1.55 }}>
        Si haces publicidad en Instagram o Facebook, conecta acá tu medición y Meta sabrá qué
        anuncios te traen clientes de verdad. Los eventos van a <strong>tu</strong> cuenta de Meta,
        no a la nuestra.
      </p>

      <label style={{ display: "grid", gap: 5 }}>
        <span style={{ fontSize: 13, fontWeight: 600 }}>Número de tu conjunto de datos (Pixel)</span>
        <input
          className="input"
          inputMode="numeric"
          placeholder="1234567890123456"
          value={datasetId}
          onChange={(e) => setDatasetId(e.target.value.replace(/[^0-9]/g, ""))}
        />
        <span className="text-dim" style={{ fontSize: 12.5 }}>
          Está en Meta → Administrador de eventos → tu conjunto de datos. Es el número largo que
          aparece bajo el nombre.
        </span>
        {datasetMal ? <span style={{ fontSize: 12.5, color: "#f87171" }}>Son solo números, entre 8 y 24.</span> : null}
      </label>

      <label style={{ display: "grid", gap: 5 }}>
        <span style={{ fontSize: 13, fontWeight: 600 }}>Token de acceso</span>
        <input
          className="input"
          type="password"
          autoComplete="off"
          placeholder={tieneToken ? "ya cargado — escribe uno nuevo para cambiarlo" : "pégalo acá"}
          value={token}
          onChange={(e) => setToken(e.target.value)}
        />
        <span className="text-dim" style={{ fontSize: 12.5 }}>
          En el mismo lugar: Configuración → «Generar token de acceso». No lo volvemos a mostrar
          después de guardarlo.
        </span>
      </label>

      <label style={{ display: "grid", gap: 5 }}>
        <span style={{ fontSize: 13, fontWeight: 600 }}>
          Número del Pixel para tu mini-sitio <span className="text-dim" style={{ fontWeight: 400 }}>(opcional)</span>
        </span>
        <input
          className="input"
          inputMode="numeric"
          placeholder={datasetId || "normalmente el mismo número de arriba"}
          value={pixelId}
          onChange={(e) => setPixelId(e.target.value.replace(/[^0-9]/g, ""))}
        />
        <span className="text-dim" style={{ fontSize: 12.5 }}>
          Mide las visitas a tu mini-sitio y los clics en «WhatsApp». Casi siempre es el mismo
          número de arriba. Si lo dejas vacío, el mini-sitio no mide y todo lo demás sigue igual.
        </span>
        {pixelMal ? <span style={{ fontSize: 12.5, color: "#f87171" }}>Son solo números, entre 8 y 24.</span> : null}
      </label>

      <label style={{ display: "flex", alignItems: "flex-start", gap: 9 }}>
        <input
          type="checkbox"
          checked={activo}
          disabled={!puedeEncender}
          onChange={(e) => setActivo(e.target.checked)}
          style={{ marginTop: 3 }}
        />
        <span style={{ fontSize: 13.5 }}>
          Enviar mis conversiones a Meta
          {!puedeEncender ? (
            <span className="text-dim" style={{ display: "block", fontSize: 12.5 }}>Primero carga el número y el token.</span>
          ) : null}
        </span>
      </label>

      <div style={{ display: "flex", gap: 9, flexWrap: "wrap" }}>
        <button className="btn-accent" onClick={guardar} disabled={guardando || pixelMal || datasetMal}>
          {guardando ? <Loader2 size={14} className="spin" /> : null} Guardar
        </button>
        <button
          className="btn"
          onClick={probar}
          disabled={probando || !tieneToken || !SOLO_DIGITOS.test(datasetId.trim())}
        >
          {probando ? <Loader2 size={14} className="spin" /> : null} Enviar un evento de prueba
        </button>
      </div>

      {msg ? <p style={{ margin: 0, fontSize: 13, color: "var(--acc)" }}>{msg}</p> : null}
      {error ? (
        <p style={{ margin: 0, fontSize: 13, display: "flex", alignItems: "center", gap: 6, color: "#f87171" }}>
          <TriangleAlert size={14} /> {error}
        </p>
      ) : null}
    </section>
  );
}
