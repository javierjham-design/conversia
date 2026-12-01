import type { Metadata } from "next";

/**
 * M5 — CONFIRMACIÓN DE LA BAJA de los correos del ciclo.
 *
 * El enlace del pie de cada correo pega en el API (que escribe la baja) y el API redirige acá.
 * La pantalla existe por una razón sencilla: una baja que no confirma nada deja a la persona sin
 * saber si funcionó, y entonces vuelve a apretar, o marca «spam» para asegurarse. Lo segundo
 * arrastra la reputación del dominio y con ella los correos de cobro de todos.
 *
 * Es de servidor y sin estado: solo lee `?ok` de la URL. No vuelve a llamar al API —la baja ya
 * está hecha— porque un reintento desde acá la haría dos veces y no cambiaría nada.
 */

export const metadata: Metadata = {
  title: "Baja de correos — Conversia",
  // `noindex`: es una página de confirmación con un parámetro, no contenido.
  robots: { index: false, follow: false },
};

export default async function Baja({ searchParams }: { searchParams: Promise<{ ok?: string }> }) {
  const { ok } = await searchParams;
  const listo = ok === "1";
  return (
    <main style={{ minHeight: "100dvh", display: "grid", placeItems: "center", padding: 24 }}>
      <div className="card" style={{ maxWidth: 460, padding: 28, textAlign: "center" }}>
        <p className="text-dim" style={{ fontSize: 13, margin: 0 }}>Conversia</p>
        <h1 className="display" style={{ fontSize: 24, margin: "6px 0 14px" }}>
          {listo ? "Listo, no te escribimos más" : "No pudimos procesar la baja"}
        </h1>
        {listo ? (
          <>
            <p style={{ fontSize: 14.5, lineHeight: 1.55, margin: "0 0 10px" }}>
              Te saqué de los correos de ayuda y de novedades.
            </p>
            {/* Se dice QUÉ sigue llegando. Sin esto, la gente cree que se dio de baja de los
                avisos de su cobro, y después reclama que no le avisamos. */}
            <p className="text-dim" style={{ fontSize: 13.5, lineHeight: 1.5, margin: 0 }}>
              Los avisos de tu cuenta y de tus cobros te van a seguir llegando: esos no son
              publicidad, son información de tu servicio.
            </p>
          </>
        ) : (
          <p style={{ fontSize: 14.5, lineHeight: 1.55, margin: 0 }}>
            El enlace no es válido o ya no existe. Puedes cambiar tus avisos desde Ajustes en el
            panel, o escribirnos y lo hacemos nosotros.
          </p>
        )}
        <p style={{ marginTop: 20 }}>
          <a href="/" style={{ color: "var(--acc-deep)", fontSize: 14 }}>Ir a Conversia</a>
        </p>
      </div>
    </main>
  );
}
