"use client";
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { api, setSession, type SesionDelServidor } from "@/lib/api";
import { medirHito } from "@/lib/medicion-pagina";
import { camposDesdeBorrador, type BorradorPublico } from "@/lib/borrador-registro";
// El texto del consentimiento es el MISMO que guarda el servidor. Una copia redactada aca y
// otra alla significaria mostrar una cosa y guardar otra, y ante un reclamo vale la que se vio.
import { TEXTO_CONSENTIMIENTO_WHATSAPP } from "@/lib/consentimiento-whatsapp";

// Acento por país (espejo de accentForCountry en @conversia/config): da un preview
// inmediato al elegir país. El default real del acento lo fija el servidor por país.
const ACCENT_BY_COUNTRY: Record<string, string> = { CL: "menta", AR: "artico", CO: "oro", MX: "lima", PE: "coral" };

/**
 * M3.3 — el ejemplo del celular, por pais.
 *
 * Un ejemplo chileno mostrado a un mexicano le hace escribir su numero con el formato
 * equivocado y el registro se cae en el ULTIMO campo del formulario. Es solo ayuda visual: lo
 * que se acepta lo decide el servidor.
 */
const EJEMPLO_CELULAR: Record<string, string> = {
  CL: "+56 9 1234 5678",
  AR: "+54 9 11 2345 6789",
  CO: "+57 300 123 4567",
  MX: "+52 1 55 1234 5678",
  PE: "+51 987 654 321",
};
const COUNTRIES = [
  { code: "CL", label: "Chile" },
  { code: "AR", label: "Argentina" },
  { code: "CO", label: "Colombia" },
  { code: "MX", label: "México" },
  { code: "PE", label: "Perú" },
  { code: "ES", label: "España" },
  { code: "US", label: "Estados Unidos" },
];
type Vertical = { key: string; emoji: string; label: string; desc: string };
// Fallback (si el endpoint público no responde). La fuente real es GET /public/verticals
// (solo ola 1 active); así el Super Admin activa rubros por dato sin deploy.
// Fallback = los 14 rubros de ola 1 (mismo conjunto que sirve /public/verticals). Igualar el
// tamaño evita que la grilla "crezca" cuando llega el fetch bajo 4G (era el elemento LCP tardío).
const FALLBACK_VERTICALS: Vertical[] = [
  { key: "dental", emoji: "🦷", label: "Clínica dental", desc: "Odontología y consultas dentales" },
  { key: "centro_medico", emoji: "🩺", label: "Centro médico", desc: "Consultas y especialidades médicas" },
  { key: "estetica", emoji: "🌿", label: "Centro de estética", desc: "Faciales, corporales y depilación" },
  { key: "medspa", emoji: "💆", label: "Medspa", desc: "Estética médica y tratamientos" },
  { key: "barberia", emoji: "💈", label: "Barbería", desc: "Cortes, barba y combos" },
  { key: "peluqueria", emoji: "✂️", label: "Peluquería", desc: "Corte, color, peinado y tratamientos" },
  { key: "gimnasio", emoji: "🏋️", label: "Gimnasio", desc: "Planes, clases y membresías" },
  { key: "kinesiologia", emoji: "🤸", label: "Kinesiología", desc: "Rehabilitación y sesiones" },
  { key: "psicologia", emoji: "🧠", label: "Psicología", desc: "Terapia y consultas" },
  { key: "veterinaria", emoji: "🐾", label: "Veterinaria", desc: "Consultas y controles de mascotas" },
  { key: "abogados", emoji: "⚖️", label: "Estudio jurídico", desc: "Asesorías y consultas legales" },
  { key: "taller", emoji: "🔧", label: "Taller", desc: "Mantención y reparaciones" },
  { key: "servicios_domicilio", emoji: "🚚", label: "Servicios a domicilio", desc: "Agenda y visitas a terreno" },
  { key: "generico", emoji: "✨", label: "Otro rubro", desc: "Configuración general lista para adaptar" },
];

/**
 * El orden y el ícono de los rubros. El servidor los manda por clave alfabética, así que la
 * grilla abría con "Estudio jurídico" y dejaba "Otro rubro" en el medio. Va el orden curado del
 * respaldo (lo más común primero) y "Otro rubro" SIEMPRE al final; y el ícono del respaldo cuando
 * existe, porque algunos emojis compuestos (🧑‍⚕️) en Windows se dibujan partidos en dos.
 */
function ordenarRubros(rows: Vertical[]): Vertical[] {
  const rango = new Map(FALLBACK_VERTICALS.map((v, i) => [v.key, i] as const));
  const iconos = new Map(FALLBACK_VERTICALS.map((v) => [v.key, v.emoji] as const));
  return rows
    .map((r) => ({ ...r, emoji: iconos.get(r.key) ?? r.emoji }))
    .sort((a, b) => {
      if (a.key === "generico") return 1;
      if (b.key === "generico") return -1;
      return (rango.get(a.key) ?? 999) - (rango.get(b.key) ?? 999) || a.label.localeCompare(b.label, "es");
    });
}

export default function Register() {
  const router = useRouter();
  const [name, setName] = useState("");
  const [organizationName, setOrg] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [country, setCountry] = useState("CL");
  // M3.3 — el celular y su permiso. Obligatorios: son el unico camino para ayudar a quien se
  // queda trabado conectando WhatsApp, que es la mitad de la gente que llega de un anuncio.
  const [phone, setPhone] = useState("");
  const [whatsappConsent, setWhatsappConsent] = useState(false);
  const [verticals, setVerticals] = useState<Vertical[]>(FALLBACK_VERTICALS);
  const [vertical, setVertical] = useState("dental");
  const draftTokenRef = useRef<string | null>(null); // V2-3: materializar draft del generador
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  // Rubros disponibles desde el catálogo (solo ola 1 active); fallback a la lista local.
  useEffect(() => {
    api<{ key: string; name: string; emoji: string; tagline: string }[]>("/public/verticals")
      .then((rows) => {
        if (rows.length) setVerticals(ordenarRubros(rows.map((r) => ({ key: r.key, emoji: r.emoji || "✨", label: r.name, desc: r.tagline || "" }))));
      })
      .catch(() => {});
  }, []);

  // Autoservicio (D7): el bot comercial manda /registro?vertical=barberia → preselecciona
  // el rubro. También acepta ?country= para el acento/moneda.
  useEffect(() => {
    const qs = new URLSearchParams(window.location.search);
    const v = qs.get("vertical");
    if (v) setVertical(v);
    // V2-3: viene del generador /crear → materializa el draft (rubro + 30 conversaciones gratis).
    const dt = qs.get("draftToken");
    if (dt) {
      draftTokenRef.current = dt;
      // Precarga lo que ya escribió en /crear (nombre del negocio, correo y rubro) sin pisar lo
      // que haya tecleado mientras tanto. Si el borrador venció, el formulario queda como siempre.
      api<BorradorPublico>(`/public/crear/${encodeURIComponent(dt)}`)
        .then((b) => {
          const c = camposDesdeBorrador(b);
          if (!c) return;
          if (c.organizationName) setOrg((prev) => prev || c.organizationName);
          if (c.email) setEmail((prev) => prev || c.email);
          if (c.vertical) setVertical(c.vertical);
        })
        .catch(() => undefined);
    }
    const c = qs.get("country")?.toUpperCase();
    if (c && COUNTRIES.some((x) => x.code === c)) {
      setCountry(c);
      const acc = ACCENT_BY_COUNTRY[c] ?? "indigo";
      document.documentElement.setAttribute("data-accent", acc);
      try {
        localStorage.setItem("conversia_accent", acc);
      } catch {}
    }
  }, []);

  function chooseCountry(code: string) {
    setCountry(code);
    const acc = ACCENT_BY_COUNTRY[code] ?? "indigo";
    document.documentElement.setAttribute("data-accent", acc);
    try {
      localStorage.setItem("conversia_accent", acc);
    } catch {}
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      // M1 — `CompleteRegistration`: la conversión principal del embudo. El `event_id` y la
      // atribución viajan al API, que manda el MISMO evento por CAPI con el mismo id: así Meta
      // los une y la conversión se cuenta una vez. La IP y el user agent los pone el servidor.
      const medicion = medirHito("CompleteRegistration", { content_category: vertical ?? undefined });
      const res = await api<SesionDelServidor>("/auth/register", {
        method: "POST",
        body: JSON.stringify({
          name,
          organizationName,
          email,
          password,
          country,
          vertical,
          ...(draftTokenRef.current ? { draftToken: draftTokenRef.current } : {}),
          eventId: medicion.eventId,
          phone,
          whatsappConsent,
          ...(medicion.attribution ? { attribution: medicion.attribution } : {}),
        }),
      });
      setSession(res);
      router.replace("/inicio");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }

  const field: React.CSSProperties = { width: "100%", padding: "11px 13px", marginTop: 6, borderRadius: 12, border: "1px solid var(--line)", background: "var(--surface-solid)", color: "var(--ink)", fontSize: 15 };
  const label: React.CSSProperties = { fontSize: 13, color: "var(--ink-dim)", display: "block", marginTop: 14 };

  return (
    <main style={{ minHeight: "100dvh", display: "grid", placeItems: "center", padding: 20 }}>
      <form onSubmit={submit} className="card" style={{ width: "100%", maxWidth: 480, padding: 28 }}>
        <p className="text-dim" style={{ fontSize: 13, margin: 0 }}>Conversia</p>
        <h1 className="display" style={{ fontSize: 26, margin: "4px 0 20px" }}>
          Crea tu <span className="display-italic">cuenta</span>
        </h1>

        <label style={{ ...label, marginTop: 0 }}>Tu nombre
          <input style={field} value={name} onChange={(e) => setName(e.target.value)} required minLength={2} autoComplete="name" />
        </label>
        <label style={label}>Nombre del negocio
          <input style={field} value={organizationName} onChange={(e) => setOrg(e.target.value)} required minLength={2} />
        </label>
        <label style={label}>Correo
          <input style={field} type="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoComplete="email" />
        </label>
        <label style={label}>Contraseña (mínimo 10)
          <input style={field} type="password" value={password} onChange={(e) => setPassword(e.target.value)} required minLength={10} autoComplete="new-password" />
        </label>
        <label style={label}>País
          <select style={field} value={country} onChange={(e) => chooseCountry(e.target.value)}>
            {COUNTRIES.map((c) => <option key={c.code} value={c.code}>{c.label}</option>)}
          </select>
        </label>
        {/* M3.3 — EL CELULAR. Va DESPUÉS del país porque el país decide el formato que se le
            pide, y antes se mostraba un ejemplo chileno a todo el mundo. `type="tel"` abre el
            teclado numérico en el celular, que es de donde llega casi todo el tráfico de los
            anuncios; sin eso hay que cambiar de teclado para escribir su propio número. */}
        <label style={label}>Tu celular (con WhatsApp)
          <input
            style={field}
            type="tel"
            inputMode="tel"
            autoComplete="tel"
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            placeholder={EJEMPLO_CELULAR[country] ?? "+00 000 000 000"}
            required
            data-testid="registro-celular"
          />
        </label>
        <label style={{ display: "flex", alignItems: "flex-start", gap: 9, marginTop: 14, fontSize: 13, lineHeight: 1.45, cursor: "pointer" }}>
          {/* SIN pre-marcar, a diferencia de la casilla de la recarga automática: esto es un
              permiso para CONTACTAR a alguien, y pre-marcarlo es dar por hecho un consentimiento
              que la persona no dio. Es obligatorio, así que el formulario no avanza sin él y el
              navegador mismo lo señala. */}
          <input
            type="checkbox"
            checked={whatsappConsent}
            onChange={(e) => setWhatsappConsent(e.target.checked)}
            required
            style={{ marginTop: 3 }}
            data-testid="registro-consentimiento-whatsapp"
          />
          <span>{TEXTO_CONSENTIMIENTO_WHATSAPP}</span>
        </label>

        <p style={{ ...label, marginBottom: 2 }}>¿Cuál es tu rubro?</p>
        <div style={{ display: "grid", gridTemplateColumns: "1fr", gap: 8 }}>
          {verticals.map((v) => {
            const on = vertical === v.key;
            return (
              <button
                key={v.key}
                type="button"
                onClick={() => setVertical(v.key)}
                style={{ display: "flex", alignItems: "center", gap: 12, textAlign: "left", padding: "12px 14px", borderRadius: 14, cursor: "pointer", border: on ? "none" : "1px solid var(--line)", background: on ? "var(--acc-dim)" : "transparent", boxShadow: on ? "inset 0 0 0 2px var(--acc)" : "none" }}
              >
                {/* Caja de ancho fijo: el texto de cada rubro arrancaba entre x=97 y x=140 según el emoji. */}
                <span aria-hidden style={{ fontSize: 24, flex: "0 0 32px", width: 32, textAlign: "center" }}>{v.emoji}</span>
                <span>
                  <span style={{ display: "block", fontWeight: 600, fontSize: 14, color: on ? "var(--acc-txt)" : "var(--ink)" }}>{v.label}</span>
                  <span className="text-dim" style={{ fontSize: 12 }}>{v.desc}</span>
                </span>
              </button>
            );
          })}
        </div>

        {error ? <p style={{ color: "var(--danger-txt)", fontSize: 13, marginTop: 14 }}>{error}</p> : null}
        <button className="btn-accent" type="submit" disabled={loading} style={{ width: "100%", marginTop: 20, opacity: loading ? 0.6 : 1 }}>
          {loading ? "Creando…" : "Crear cuenta"}
        </button>
        <p className="text-dim" style={{ fontSize: 11.5, textAlign: "center", marginTop: 12, lineHeight: 1.5 }}>
          Al crear tu cuenta aceptas los{" "}
          <a href="/legal/terminos" className="text-accent" style={{ textDecoration: "none" }}>Términos</a> y la{" "}
          <a href="/legal/privacidad" className="text-accent" style={{ textDecoration: "none" }}>Política de Privacidad</a>.
        </p>
        <p className="text-dim" style={{ fontSize: 13, textAlign: "center", marginTop: 14 }}>
          ¿Ya tienes cuenta? <a href="/login" className="text-accent" style={{ textDecoration: "none" }}>Entrar</a>
        </p>
      </form>
    </main>
  );
}
