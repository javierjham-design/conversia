"use client";

import { useMemo, useState } from "react";
import {
  AVISO_DEL_ESTIMADO,
  arranqueDelDeslizador,
  costoPorPlan,
  planSugerido,
  topeDelDeslizador,
  type PlanParaCalcular,
} from "@/lib/calculadora-costo";

/**
 * LA CALCULADORA DE COSTO de `/precios`.
 *
 * Contesta la única pregunta que alguien se hace antes de pagar: «con lo que me escriben al día,
 * ¿cuánto me va a costar esto?». Sin ella hay que adivinarlo, y las dos direcciones cuestan:
 * adivinar de menos deja al cliente sin créditos a mitad del período, y adivinar de más es no
 * vender.
 *
 * ## La unidad: mensajes que RESPONDE la IA
 *
 * Es lo único que se cobra (ver `@/lib/calculadora-costo`). Preguntar por «clientes al día» y
 * cobrar cada uno como una conversación completa hacía ver el servicio carísimo y además era
 * falso: muchos de los que escriben no siguen, y en una campaña la mayoría ni contesta, y esos no
 * gastan nada. Por eso la sección dice, al lado del número, que los clientes no tienen límite.
 *
 * ## Lo que no hace, a propósito
 *
 * **No elige por el cliente.** Marca el que sale más barato por mes y muestra los tres: con qué
 * plazo se siente cómodo comprometiendo plata es una decisión suya, no un cálculo.
 *
 * **No escribe ningún número.** Los precios, los créditos y los días llegan del catálogo como
 * props (la página es de servidor); la aritmética y los extremos del deslizador viven en
 * `@/lib/calculadora-costo` con sus pruebas. Un número copiado acá se desincroniza del catálogo
 * y entonces la calculadora miente con total seguridad.
 *
 * **No llega hasta el infinito.** El deslizador termina donde el autoservicio deja de ser la
 * respuesta, y ahí invita a hablar en vez de imprimir un total de seis cifras.
 */

const clp = (n: number) => `$${Math.round(n).toLocaleString("es-CL")}`;
const miles = (n: number) => Math.round(n).toLocaleString("es-CL");

export function Calculadora({ planes }: { planes: PlanParaCalcular[] }) {
  // Los dos extremos salen del catálogo: el arranque es el volumen que cubren los créditos
  // incluidos del plan más corto (así la primera cifra que se ve es el precio de la vitrina) y
  // el tope, cinco veces eso.
  const arranque = useMemo(() => arranqueDelDeslizador(planes), [planes]);
  const tope = useMemo(() => topeDelDeslizador(planes), [planes]);
  const [cuantos, setCuantos] = useState(arranque);
  const costos = useMemo(() => costoPorPlan({ planes, respuestasPorDia: cuantos }), [planes, cuantos]);
  const sugerido = useMemo(() => planSugerido(costos), [costos]);
  // Para la barra de cada fila: el costo mensual equivalente contra el más caro. Comparar los
  // totales del período no serviría —son 30, 60 y 90 días— y daría la barra más larga al plan
  // más barato por mes, que es exactamente al revés.
  const techo = Math.max(1, ...costos.map((c) => c.porMesClp));

  if (planes.length === 0) return null;
  const enElTope = cuantos >= tope;

  return (
    <section className="lp-section" id="calculadora">
      <div className="lp-head">
        <span className="lp-eyebrow">Tu caso</span>
        <h2 className="display">
          ¿Cuánto te costaría <span className="display-italic lp-accent">a ti</span>?
        </h2>
        <p className="lp-sub">
          Solo pagas los mensajes que responde tu asistente. Los clientes y los contactos no tienen límite: si alguien te
          escribe y no sigue la conversación, o no contesta tu campaña, no gasta nada.
        </p>
      </div>

      <div className="lp-calc card" data-testid="calculadora-costo">
        <div className="lp-calc-head">
          <p>
            <label htmlFor="calc-respuestas">Mensajes que responde tu asistente al día</label>
          </p>
          <span className="lp-calc-n" data-testid="calculadora-respuestas">
            {cuantos}
            {enElTope ? "+" : ""}
          </span>
        </div>
        <input
          id="calc-respuestas"
          type="range"
          min={1}
          max={tope}
          step={1}
          value={cuantos}
          onChange={(e) => setCuantos(Number(e.target.value))}
          // La pista nativa no sabe en qué valor va el deslizador, así que el relleno viaja
          // como variable y el degradado del CSS la usa como punto de corte.
          style={{ ["--relleno" as string]: `${tope > 1 ? Math.round(((cuantos - 1) / (tope - 1)) * 100) : 0}%` } as React.CSSProperties}
        />
        <div className="lp-calc-escala">
          <span>1</span>
          <span>{tope}+</span>
        </div>
        {/* El mes también, porque así se piensa la cuenta, y la cifra al día sola parece poca. */}
        <p className="lp-calc-nota">
          Son unas {miles(cuantos * 30)} respuestas al mes. Un cliente que pregunta, elige hora y confirma suele llevarse unas
          4.
        </p>

        <div className="lp-calc-rows">
          {costos.map((c) => {
            const esSugerido = sugerido?.code === c.code;
            return (
              <div
                key={c.code}
                className={esSugerido ? "lp-calc-row on" : "lp-calc-row"}
                data-testid={`calculadora-plan-${c.code}`}
              >
                <span className="lp-calc-plan">
                  {c.name}
                  {esSugerido ? <span className="lp-price-tag">El más conveniente</span> : null}
                </span>
                <span className="lp-calc-mes">
                  {clp(c.porMesClp)} <span>al mes</span>
                </span>
                <span className="lp-calc-pista" aria-hidden>
                  <span style={{ width: `${Math.round((c.porMesClp / techo) * 100)}%` }} />
                </span>
                <p className="lp-calc-det">
                  {/* Se dice QUÉ se está sumando: un total más alto sin explicación parece un
                      error de la página o un cobro escondido. */}
                  Pagas {clp(c.totalDelPeriodoClp)} cada {c.periodDays} días
                  {c.recargas > 0
                    ? `, con ${c.recargas} recarga${c.recargas > 1 ? "s" : ""} incluida${c.recargas > 1 ? "s" : ""}: usarías ~${miles(c.creditosDelPeriodo)} créditos y el plan trae ${miles(c.creditosIncluidos)}`
                    : `: te alcanza sin recargar, usarías ~${miles(c.creditosDelPeriodo)} de los ${miles(c.creditosIncluidos)} créditos que trae`}
                  . Cada respuesta te sale <b>{clp(c.porRespuestaClp)}</b>.
                </p>
              </div>
            );
          })}
        </div>

        {enElTope ? (
          <p className="lp-calc-tope">
            Con ese movimiento conviene que lo veamos contigo: hay que mirar el tope de recarga automática y qué
            conversaciones vale la pena que atienda una persona. <a href="mailto:contacto@conversia.cl">Escríbenos</a> y
            lo calculamos con tus números.
          </p>
        ) : null}

        <p className="lp-calc-nota">
          {AVISO_DEL_ESTIMADO} Los créditos del plan duran lo que dura el período, y los mensajes de WhatsApp los cobra
          Meta aparte.
        </p>
      </div>
    </section>
  );
}
