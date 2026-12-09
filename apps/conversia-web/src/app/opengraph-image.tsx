import { ImageResponse } from "next/og";

/**
 * LA IMAGEN QUE ACOMPAÑA AL ENLACE cuando alguien comparte conversia.cl por WhatsApp, Facebook,
 * Instagram o LinkedIn (revisión prelanzamiento, 7-dic-2026).
 *
 * Antes no había ninguna etiqueta Open Graph: el enlace —que es justo lo que más va a circular
 * con las campañas, y casi siempre por WhatsApp— salía pelado, sin imagen y con el título
 * «Conversia» a secas. Next sirve este archivo como `/opengraph-image` y pone `og:image` y
 * `twitter:image` en todas las páginas que no traigan una propia.
 *
 * Sin precios a propósito: los decide el dueño y cambian, y una imagen compartida queda guardada
 * en los chats y en el caché de cada red social mucho después de que cambien.
 */
export const alt = "Conversia: tu negocio atendido en WhatsApp las 24 horas, con un asistente con IA";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

const TEAL = "#2dd4bf";
const TENUE = "#a9b3bb";

export default function ImagenParaCompartir() {
  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          padding: "64px 76px",
          background: "linear-gradient(135deg, #0f2027 0%, #0c1a1f 55%, #091215 100%)",
          color: "#ecedf0",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 22 }}>
          <div
            style={{
              width: 76,
              height: 76,
              borderRadius: 20,
              background: "#132a31",
              border: "2px solid #21414a",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              color: TEAL,
              fontSize: 54,
              fontWeight: 700,
            }}
          >
            C
          </div>
          <div style={{ display: "flex", fontSize: 42, fontWeight: 600 }}>Conversia</div>
        </div>

        <div style={{ display: "flex", flexDirection: "column" }}>
          <div style={{ display: "flex", fontSize: 70, fontWeight: 700, lineHeight: 1.08, letterSpacing: -1 }}>
            Tu negocio, atendido en WhatsApp
          </div>
          <div style={{ display: "flex", fontSize: 70, fontWeight: 700, lineHeight: 1.08, letterSpacing: -1, color: TEAL }}>
            las 24 horas.
          </div>
          <div style={{ display: "flex", fontSize: 31, color: TENUE, marginTop: 26 }}>
            Un asistente con IA que responde, agenda y cotiza por ti.
          </div>
        </div>

        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 29 }}>
          <div style={{ display: "flex", color: TENUE }}>Pruébalo gratis · sin tarjeta</div>
          <div style={{ display: "flex", color: TEAL, fontWeight: 600 }}>conversia.cl</div>
        </div>
      </div>
    ),
    size,
  );
}
