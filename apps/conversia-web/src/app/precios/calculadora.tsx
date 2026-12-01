"use client";

import { useMemo, useState } from "react";
import { AVISO_DEL_ESTIMADO, costoPorPlan, planSugerido, type PlanParaCalcular } from "@/lib/calculadora-costo";

/**
 * M3.7 — LA CALCULADORA DE COSTO.
 *
 * Contesta la única pregunta que alguien se hace antes de pagar: «con los mensajes que recibo al
 * día, ¿cuánto me va a costar esto?». Sin ella hay que adivinarlo, y las dos direcciones cuestan:
 * adivinar de menos deja al cliente sin créditos a mitad del período —y sintiendo que lo que
 * compró no alcanzaba—, y adivinar de más es no vender.
 *
 * ## Lo que no hace, a propósito
 *
 * **No elige por el cliente.** Marca el que sale más barato por mes y muestra los tres: con qué
 * plazo se siente cómodo comprometiendo plata es una decisión suya, no un cálculo.
 *
 * **No escribe ningún número.** Los precios, los créditos y los días llegan del catálogo como
 * props (la página es de servidor); la aritmética vive en `@conversia/agents` con sus pruebas. Un
 * número copiado acá se desincroniza del catálogo y entonces la calculadora miente con total
 * seguridad.
 *
 * El deslizador llega hasta 30 mensajes al día porque es donde se decide la venta: más arriba la
 * conversación es «hablemos», no «cuánto me cuesta».
 */

const MAX_MENSAJES = 30;
const clp = (n: number) => `$${Math.round(n).toLocaleString("es-CL")}`;

export function Calculadora({ planes }: { planes: PlanParaCalcular[] }) {
  // 5 al día: un negocio chico de verdad, que es quien llega de los anuncios. Arrancar en 1
  // haría que la primera cifra sea la de alguien que no necesita el producto.
  const [mensajes, setMensajes] = useState(5);
  const costos = useMemo(() => costoPorPlan({ planes, mensajesPorDia: mensajes }), [planes, mensajes]);
  const sugerido = useMemo(() => planSugerido(costos), [costos]);

  if (planes.length === 0) return null;

  return (
    <section className="card" style={{ padding: 20, marginTop: 28 }} data-testid="calculadora-costo">
      <h2 style={{ fontSize: 19, margin: "0 0 4px" }}>¿Cuánto te costaría?</h2>
      <p className="text-dim" style={{ margin: "0 0 16px", fontSize: 13.5 }}>
        Mueve el deslizador según los mensajes de clientes que recibes al día.
      </p>

      <label style={{ display: "block", fontSize: 13.5 }}>
        <span style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 12 }}>
          <span>¿Cuántos mensajes de clientes recibes al día?</span>
          <strong style={{ fontSize: 17 }} data-testid="calculadora-mensajes">
            {mensajes}
            {mensajes === MAX_MENSAJES ? "+" : ""}
          </strong>
        </span>
        <input
          type="range"
          min={1}
          max={MAX_MENSAJES}
          step={1}
          value={mensajes}
          onChange={(e) => setMensajes(Number(e.target.value))}
          style={{ width: "100%", marginTop: 10, accentColor: "var(--acc)" }}
          aria-label="Mensajes de clientes al día"
        />
      </label>

      <div style={{ display: "grid", gap: 10, marginTop: 18 }}>
        {costos.map((c) => {
          const esSugerido = sugerido?.code === c.code;
          return (
            <div
              key={c.code}
              style={{
                display: "flex",
                flexWrap: "wrap",
                gap: "4px 14px",
                alignItems: "baseline",
                padding: "12px 14px",
                borderRadius: 12,
                border: esSugerido ? "none" : "1px solid var(--line)",
                background: esSugerido ? "var(--acc-dim)" : "transparent",
                boxShadow: esSugerido ? "inset 0 0 0 2px var(--acc)" : "none",
              }}
              data-testid={`calculadora-plan-${c.code}`}
            >
              <strong style={{ fontSize: 14.5, minWidth: 92 }}>{c.name}</strong>
              <span style={{ fontSize: 14.5 }}>
                {clp(c.totalDelPeriodoClp)} <span className="text-dim">por {c.periodDays} días</span>
              </span>
              <span className="text-dim" style={{ fontSize: 13 }}>
                ≈ {clp(c.porMesClp)}/mes · {clp(c.porConversacionClp)} por conversación
              </span>
              <span className="text-dim" style={{ fontSize: 12.5, flexBasis: "100%" }}>
                {/* Se dice QUÉ se está sumando: un total más alto sin explicación parece un error
                    de la página o un cobro escondido. */}
                {c.recargas > 0
                  ? `Incluye ${c.recargas} recarga${c.recargas > 1 ? "s" : ""}: con ${mensajes} mensajes al día usarías ~${c.creditosDelPeriodo.toLocaleString("es-CL")} créditos y el plan trae ${c.creditosIncluidos.toLocaleString("es-CL")}.`
                  : `Te alcanza sin recargar: usarías ~${c.creditosDelPeriodo.toLocaleString("es-CL")} de los ${c.creditosIncluidos.toLocaleString("es-CL")} créditos que trae.`}
              </span>
              {esSugerido ? (
                <span style={{ fontSize: 12, fontWeight: 600, color: "var(--acc-deep)", flexBasis: "100%" }}>
                  El más conveniente con este volumen
                </span>
              ) : null}
            </div>
          );
        })}
      </div>

      <p className="text-dim" style={{ margin: "14px 0 0", fontSize: 12.5 }}>
        {AVISO_DEL_ESTIMADO} Los créditos del plan duran lo que dura el período.
      </p>
    </section>
  );
}
