import { comparacionEnElHorizonte, type PlanParaGrafica } from "@/lib/grafica-planes";

/**
 * LA GRÁFICA DE LOS PLANES: los mismos días, pagados de tres formas.
 *
 * Una página de precios que es solo texto obliga al visitante a hacer la división de cabeza.
 * Acá la comparación se ve: seis mensuales, tres bimestrales o dos trimestrales cubren el mismo
 * medio año, y la barra del trimestral es visiblemente más corta.
 *
 * Es de SERVIDOR y sin estado: barras de CSS, sin librería de gráficos y sin un solo pixel
 * descargado (la CSP del sitio no admite recursos externos y una gráfica no vale el peso de una
 * librería). Los colores salen de los tokens, así que sirve igual en claro y en Nocturna.
 *
 * No escribe ningún número: el horizonte, los totales y el ahorro los calcula
 * `@/lib/grafica-planes` desde el catálogo, y si no hay nada honesto que comparar no se dibuja.
 */

const clp = (n: number) => `$${Math.round(n).toLocaleString("es-CL")}`;

export function GraficaPlanes({ planes, titulo }: { planes: PlanParaGrafica[]; titulo?: string }) {
  const c = comparacionEnElHorizonte(planes);
  if (!c) return null;
  const mejor = c.filas.reduce((a, b) => (b.totalClp < a.totalClp ? b : a));

  return (
    <figure className="lp-grafica">
      <figcaption className="lp-grafica-titulo">
        {titulo ?? `Los mismos ${c.meses} meses, tres formas de pagarlos`}
      </figcaption>
      <ul className="lp-grafica-filas">
        {c.filas.map((f) => (
          <li key={f.code} className={f.code === mejor.code ? "lp-g-fila lp-g-mejor" : "lp-g-fila"}>
            <span className="lp-g-nombre">{f.name}</span>
            <span className="lp-g-pista">
              {/* La barra lleva los atributos de una barra de verdad: un lector de pantalla
                  lee el valor, no "una caja vacía". */}
              <span
                className="lp-g-barra"
                style={{ width: `${f.pct}%` }}
                role="img"
                aria-label={`${f.name}: ${clp(f.totalClp)} en ${c.dias} días`}
              />
            </span>
            <span className="lp-g-valor">{clp(f.totalClp)}</span>
            <span className="lp-g-pie">
              {f.compras} {f.compras === 1 ? "pago" : "pagos"} de {clp(f.precioClp)}
              {f.ahorroClp ? <b className="lp-g-ahorro"> · ahorras {clp(f.ahorroClp)}</b> : null}
            </span>
          </li>
        ))}
      </ul>
      <p className="lp-grafica-nota">
        El mismo servicio en los tres: lo único que cambia es cuánto tiempo pagas por adelantado.
      </p>
    </figure>
  );
}
