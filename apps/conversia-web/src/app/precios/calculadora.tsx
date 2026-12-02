"use client";

import { useMemo, useState } from "react";
import {
  AVISO_DEL_ESTIMADO,
  MENSAJES_POR_CONVERSACION,
  arranqueDelDeslizador,
  costoPorPlan,
  planSugerido,
  topeDelDeslizador,
  type PlanParaCalcular,
} from "@/lib/calculadora-costo";

/**
 * LA CALCULADORA DE COSTO de `/precios`.
 *
 * Contesta la única pregunta que alguien se hace antes de pagar: «con los clientes que me
 * escriben al día, ¿cuánto me va a costar esto?». Sin ella hay que adivinarlo, y las dos
 * direcciones cuestan: adivinar de menos deja al cliente sin créditos a mitad del período —y
 * sintiendo que lo que compró no alcanzaba—, y adivinar de más es no vender.
 *
 * ## Lo que cambió, y por qué importaba
 *
 * Preguntaba por MENSAJES y multiplicaba por los créditos de una CONVERSACIÓN, así que
 * cuadruplicaba el consumo de cualquiera: con 5 mensajes al día declaraba que el plan Mensual
 * no alcanzaba y le sumaba una recarga, o sea $69.980 impresos justo debajo de las tarjetas que
 * anuncian $34.990. Lo primero que leía un visitante era que el precio de la vitrina no era el
 * precio. Ahora pregunta por lo que de verdad se cobra —el cliente que escribe, con todos sus
 * mensajes dentro— y ofrece la traducción a mensajes como ayuda, no como unidad de cuenta.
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
  const costos = useMemo(() => costoPorPlan({ planes, conversacionesPorDia: cuantos }), [planes, cuantos]);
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
          Cada cliente que te escribe es una conversación: tu asistente le contesta las veces que haga falta y se cobra
          una sola vez.
        </p>
      </div>

      <div className="lp-calc card" data-testid="calculadora-costo">
        <div className="lp-calc-head">
          <p>
            <label htmlFor="calc-clientes">Clientes que te escriben al día</label>
          </p>
          <span className="lp-calc-n" data-testid="calculadora-conversaciones">
            {cuantos}
            {enElTope ? "+" : ""}
          </span>
        </div>
        <input
          id="calc-clientes"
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
        {/* La traducción a mensajes va como AYUDA, no como unidad: hay gente que cuenta
            mensajes y no personas, y es la forma de que no tenga que adivinar la conversión. */}
        <p className="lp-calc-nota">
          Son ~{miles(cuantos * MENSAJES_POR_CONVERSACION)} mensajes suyos al día, si los cuentas de a mensajes.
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
                  . Te sale <b>{clp(c.porConversacionClp)} por cliente atendido</b>.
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
