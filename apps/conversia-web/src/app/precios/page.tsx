import type { Metadata } from "next";
import { leerCatalogo, multicanalAprobado } from "@/lib/precios-servidor";
import { CREDITOS_POR_RESPUESTA } from "@/lib/calculadora-costo";
import { clp, derivarPrecios, porMesQueSePuedeAnunciar } from "@/lib/precios-nucleo";
import { Cabecera } from "@/components/publico/Cabecera";
import { Pie } from "@/components/publico/Pie";
import { GraficaPlanes } from "@/components/publico/GraficaPlanes";
import { ComprarPlan } from "./comprar-plan";
import { Calculadora } from "./calculadora";

/**
 * PÁGINA DE PRECIOS — componente de SERVIDOR.
 *
 * Existe por dos razones distintas y las dos importan:
 *
 *  1. **No existía.** El prompt del bot vendedor y el texto de consentimiento enlazaban a
 *     `conversia.cl/precios` y eso era un 404. Mandar a alguien a una página que no existe,
 *     justo cuando está decidiendo si paga, es la peor forma de perder una venta.
 *  2. **Los anuncios prometen «3 meses por $74.990»** y la portada tenía que poder mostrarlo
 *     antes de publicar la campaña.
 *
 * Es de SERVIDOR por el mismo motivo que la portada: el precio tiene que estar correcto EN EL
 * HTML, que es lo que indexa Google y lo que abre el revisor de anuncios de Meta. El 3-nov la
 * portada sirvió «Desde $24.990 al mes» con el plan activo cobrando $18.900 porque el precio lo
 * pedía solo el navegador.
 *
 * **Ningún número está escrito acá.** Todos salen del catálogo activo (`/public/plans`), así que
 * esta página dice la verdad del modelo que esté encendido y cambia sola el día que el dueño
 * corra `creditos-golive.mjs`. Si la lectura falla, se muestra sin precios en vez de inventarlos.
 *
 * ## La página se servía SIN ESTILOS, y eso duró desde que se publicó
 *
 * Usaba las clases de la portada —`lp-section`, `lp-price-grid`, `lp-check`, `lp-sub`— pero esas
 * reglas vivían dentro de un `<style>` de `landing.tsx`, o sea que solo existían EN la portada.
 * En producción esta página se veía como lo que era: tres tarjetas de precios apiladas a lo
 * ancho de la pantalla, sin rejilla, sin cabecera, sin pie y sin los enlaces legales. Encima
 * usaba ocho veces un `lp-wrap` que no estaba definido en ninguna parte. Ahora las reglas viven
 * en `globals.css` (lo carga el layout RAÍZ, así que ninguna ruta se queda sin ellas) y la
 * cabecera y el pie son los mismos componentes de la portada. Lo vigila
 * `publico-estilos.test.ts`.
 *
 * ## El orden de la página
 *
 * Planes → calculadora → recargas → preguntas → invitación. Primero se ve QUÉ hay, después
 * cuánto costaría con el volumen propio, y recién entonces de qué se trata una recarga: al
 * revés, la recarga es un precio suelto sin contexto. Las secciones alternan fondo para que se
 * lean como secciones y no como una lista larga.
 *
 * ## Sobre la bandera `CATALOGO_V3_PUBLICO` que pedía la especificación
 *
 * No se agregó, a propósito. La idea era publicar los precios nuevos «en el mismo momento» en que
 * el dueño activa los planes — pero eso ya ocurre: `/public/plans` devuelve solo los planes
 * `active && isPublic`, y `creditos-golive.mjs` es justamente lo que los enciende. Activar el
 * catálogo y publicar los precios YA son la misma acción. Una bandera aparte sería un segundo
 * interruptor que se puede desincronizar del primero: planes activos con la web mostrando los
 * precios viejos, o al revés. Es el mismo criterio que ya está escrito en `auth.service.ts` sobre
 * el plan de prueba («así "activar el catálogo" y "los clientes nuevos entran al modelo nuevo"
 * son la misma acción y no pueden quedar desfasados»).
 */

export const revalidate = 300;

export const metadata: Metadata = {
  title: "Precios — Conversia",
  description:
    "Planes prepagados para que tu asistente con IA atienda a tus clientes. Sin límite de clientes: solo pagas los mensajes que responde la IA. Sin contrato.",
};

export default async function Precios() {
  // Los canales se prometen con el MISMO interruptor que la portada: Instagram y Messenger
  // solo cuando Meta aprobó la mensajería. Si la página de precios los nombrara siempre,
  // venderíamos dos canales que el cliente no podría conectar.
  const [inicial, multicanal] = await Promise.all([leerCatalogo(), multicanalAprobado()]);
  const canales = multicanal ? "WhatsApp, Instagram o Messenger" : "WhatsApp";
  const p = derivarPrecios(inicial?.base ?? null, inicial?.packs ?? [], inicial?.planes ?? null);
  const planes = p.planes;
  const recargaTipo = planes.find((x) => x.recarga)?.recarga ?? null;

  return (
    <div className="lp">
      <Cabecera />

      <main>
        {/* ===================== ENCABEZADO Y PLANES ===================== */}
        <section className="lp-section lp-section-alt">
          <div className="lp-head">
            <span className="lp-eyebrow">Precios</span>
            <h1 className="display">
              Pagas por adelantado y <span className="display-italic lp-accent">eliges cuánto</span>.
            </h1>
            <p className="lp-sub">
              Cada plan incluye créditos para que tu asistente atienda por {canales}. Sin límite de clientes: solo
              se descuentan los mensajes que responde la IA. Mientras más tiempo pagas de una vez, menos te cuesta el
              mes y más barata te sale la recarga si se te acaban antes.
            </p>
            {planes.length === 0 ? (
              // Sin planes que mostrar NO se muestran precios. Una página de precios vacía es
              // honesta; un precio que el servidor no respaldó, no.
              //
              // La condición es «no hay planes» y no «no hubo respuesta», y la diferencia es
              // una página MUDA: con el catálogo viejo (el de conversaciones) activo, el
              // servidor sí contesta y sí hay un plan de entrada, pero ninguno es de la
              // familia de créditos, así que las tarjetas, la gráfica, la calculadora y las
              // recargas desaparecían las cuatro… y el aviso tampoco salía, porque el
              // catálogo «estaba confirmado». Quedaba un titular, las preguntas y nada más.
              <p className="lp-price-note">
                Estamos actualizando los precios. Vuelve en un momento o{" "}
                <a href="/crear">pruébalo gratis mientras tanto</a>.
              </p>
            ) : null}
          </div>

          {/* ===================== LOS TRES PLANES ===================== */}
          {/* En la MISMA sección que el titular: separadas, el relleno de una y el de la otra
              sumaban casi una pantalla de vacío entre «Pagas por adelantado» y las tarjetas. */}
          {planes.length ? (
            <div className="lp-price-grid">
              {planes.map((plan) => {
                const ahorro = plan.ahorroVsMensual;
                // Respuestas al día, hacia abajo: es la cifra que el dueño compara con su día, y
                // los créditos al día no le dicen nada a quien no sabe qué es un crédito.
                const alDia =
                  plan.creditos != null && plan.periodDays > 0
                    ? Math.floor(plan.creditos / CREDITOS_POR_RESPUESTA / plan.periodDays)
                    : null;
                return (
                  <div key={plan.code} className={plan.destacado ? "lp-price card lp-price-feat" : "lp-price card"}>
                    {/* Las TRES tarjetas llevan cartel. Con cartel en una sola, los títulos
                        arrancaban a dos alturas distintas y la rejilla se veía desarmada; y el
                        texto sale del período, no escrito a mano por plan. */}
                    {plan.destacado ? (
                      // El ahorro dice CONTRA QUÉ: la gráfica de abajo muestra otro ahorro (el de 6
                      // meses) y sin el período los dos números parecían contradecirse.
                      <span className="lp-price-tag">Más conveniente{ahorro ? ` · ahorras ${clp(ahorro)} en ${plan.periodDays} días` : ""}</span>
                    ) : (
                      <span className="lp-price-tag lp-price-tag-plain">
                        {plan.meses > 1 ? `Cada ${plan.meses} meses` : "Mes a mes"}
                      </span>
                    )}
                    <h3 className="display">{plan.name}</h3>
                    <p className="lp-price-amount display">{plan.precio}</p>
                    <p className="lp-price-note">por {plan.periodDays} días, de una vez</p>
                    {/* El «al mes» SOLO cuando el plan de verdad sale más barato que pagar el
                        mismo tiempo mes a mes. El bimestral cuesta $10 MÁS que dos mensuales (es
                        el señuelo, a propósito) y anunciarle un «menos de $35.000 al mes» al lado
                        de un mensual de $34.990 lo hacía ver más barato que el plan al que pierde.
                        Por eso la condición es el ahorro y no el período.
                        La cifra va redondeada hacia arriba al mil: «menos de $25.000 al mes» y
                        NUNCA «$24.990», que era el precio de un plan que ya no existe y escribirlo
                        haría pensar que sigue a la venta.
                        El párrafo se dibuja igual aunque esté vacío: reserva su línea y así las
                        tres tarjetas alinean las listas en vez de arrancar a distinta altura. */}
                    <p className="lp-price-por-mes">{porMesQueSePuedeAnunciar(plan)}</p>
                    <ul className="lp-check lp-check-texto">
                      <li>
                        <b>{plan.creditos?.toLocaleString("es-CL")}</b> créditos incluidos
                        {plan.respuestas ? (
                          <>
                            {" "}
                            · ≈ {plan.respuestas.toLocaleString("es-CL")} respuestas de tu asistente
                          </>
                        ) : null}
                      </li>
                      <li>
                        Clientes y contactos <b>sin límite</b>: solo gasta lo que responde la IA
                      </li>
                      <li>
                        Válidos los {plan.periodDays} días del período
                        {alDia ? <> (≈ {alDia.toLocaleString("es-CL")} respuestas al día)</> : null}
                      </li>
                      {plan.recarga ? (
                        <li>
                          Si se te acaban antes, la recarga de {plan.recarga.credits.toLocaleString("es-CL")} te sale{" "}
                          <b>{clp(plan.recarga.priceClp)}</b>
                        </li>
                      ) : null}
                      <li>Renovación automática: la cancelas cuando quieras antes del siguiente período</li>
                    </ul>
                    <div className="lp-price-foot">
                      <ComprarPlan planCode={plan.code} planName={plan.name} consentTexto={plan.consentTexto ?? null} />
                    </div>
                  </div>
                );
              })}
            </div>
          ) : null}

          {/* La comparación que no se puede hacer de cabeza: tres períodos con tres precios.
              Sobre un horizonte donde los tres se compran enteros es una resta, y se VE. */}
          <GraficaPlanes
            planes={planes.map((x) => ({
              code: x.code,
              name: x.name,
              priceClp: x.priceClp,
              periodDays: x.periodDays,
              destacado: x.destacado,
            }))}
          />

          {/* UNA invitación a probar, no una por tarjeta: el botón «probar gratis» repetido
              tres veces debajo de tres botones de pago era la mitad del desorden. */}
          {planes.length ? (
            <p className="lp-cierre">
              Estos son todos los planes que hay: no vendemos paquetes de volumen, lo que cambia es cuánto tiempo pagas
              por adelantado. ¿Prefieres verlo antes? <a href="/crear">Armas tu asistente gratis</a> con{" "}
              {p.pruebaGratis} créditos de prueba y sin tarjeta.
            </p>
          ) : null}
        </section>

        {/* ===================== LA CALCULADORA ===================== */}
        {/* Los planes le llegan ya derivados del catálogo: ningún número se escribe en el
            componente, y si el catálogo no se pudo leer la calculadora no se dibuja. */}
        {planes.length > 0 ? (
          <Calculadora
            planes={planes.map((x) => ({
              code: x.code,
              name: x.name,
              priceClp: x.priceClp,
              periodDays: x.periodDays,
              creditos: x.creditos ?? 0,
              recarga: x.recarga
                ? { code: x.recarga.code, credits: x.recarga.credits, priceClp: x.recarga.priceClp }
                : null,
            }))}
          />
        ) : null}

        {/* ===================== LAS RECARGAS ===================== */}
        {/* Una tarjeta por plan. Son todas del mismo tamaño y lo único que cambia es el precio
            según el plan: ponerlas lado a lado es lo que hace entender el argumento del
            trimestral sin tener que explicarlo. */}
        {recargaTipo ? (
          <section className="lp-section lp-section-alt">
            <div className="lp-head">
              <span className="lp-eyebrow">Recargas</span>
              <h2 className="display">
                Si se te acaban los <span className="display-italic lp-accent">créditos</span>
              </h2>
              <p className="lp-sub">
                Recargas {recargaTipo.credits.toLocaleString("es-CL")} créditos cuando quieras. El precio depende de tu
                plan:
              </p>
            </div>
            <div className="lp-recargas">
              {planes
                .filter((x) => x.recarga)
                .map((x) => {
                  const rec = x.recarga!;
                  // `resp()` puede dar 0 con un catálogo raro, y dividir por eso imprimiría
                  // "Infinity pesos por respuesta" en la página de precios.
                  const respuestas = p.resp(rec.credits);
                  return (
                    <div key={x.code} className={x.destacado ? "lp-recarga card lp-price-feat" : "lp-recarga card"}>
                      <p className="lp-recarga-plan">Plan {x.name}</p>
                      <p className="lp-recarga-precio display">{clp(rec.priceClp)}</p>
                      <p className="lp-recarga-det">
                        por {rec.credits.toLocaleString("es-CL")} créditos
                        {respuestas > 0 ? <> · {clp(rec.priceClp / respuestas)} por respuesta</> : null}
                      </p>
                    </div>
                  );
                })}
            </div>
            <p className="lp-cierre">
              Puedes dejar la recarga automática encendida para que tu asistente no se corte. Tiene un tope mensual que
              tú eliges, y la apagas cuando quieras.
            </p>
          </section>
        ) : null}

        {/* ===================== PREGUNTAS ===================== */}
        <section className="lp-section">
          <div className="lp-head">
            <span className="lp-eyebrow">Preguntas</span>
            <h2 className="display">
              Lo que todos <span className="display-italic lp-accent">se preguntan</span>
            </h2>
          </div>
          <div className="lp-qa">
            <Pregunta q="¿Qué gasta un crédito?">
              Cada mensaje que responde tu asistente: una respuesta normal es 1 crédito, y las que consultan la agenda o
              arman un cobro usan un poco más. Lo que la IA no responde no gasta nada: ni los contactos que no contestan
              tus campañas, ni los mensajes que contestas tú desde la bandeja. Por eso no ponemos límite de clientes.
            </Pregunta>
            <Pregunta q="¿Qué pasa con los créditos que no uso?">
              Los créditos incluidos valen por el período que pagaste. Lo que no uses no se acumula para el siguiente:
              el cupo es del período que compraste.
            </Pregunta>
            <Pregunta q="¿Y si se me acaban antes de terminar el período?">
              Recargas {recargaTipo ? recargaTipo.credits.toLocaleString("es-CL") : "más"} créditos al precio de tu
              plan, o dejas la recarga automática encendida con un tope mensual que tú fijas. Tu asistente nunca se
              corta de golpe: antes de quedarte en cero te avisamos, y hay un saldo de cortesía para que alcances a
              reaccionar.
            </Pregunta>
            <Pregunta q="¿Los mensajes de WhatsApp están incluidos?">
              {/* Es lo que más reclamos evita: el cliente recibe DOS cobros y hasta ahora solo
                  conocía uno. Decirlo acá, antes de pagar, es la diferencia entre una expectativa
                  y una sorpresa en la tarjeta. */}
              No. <b>Los mensajes de WhatsApp los cobra Meta directamente a tu cuenta</b>, con tu propio medio de pago.
              Conversia no los incluye ni los cobra. Lo que pagas acá es la plataforma y la inteligencia que atiende.
            </Pregunta>
            <Pregunta q="¿Puedo probar antes de pagar?">
              Sí: <a href="/crear">armas tu asistente gratis</a> y te damos {p.pruebaGratis} créditos de prueba, sin
              tarjeta.
            </Pregunta>
            <Pregunta q="¿Puedo cambiar de plan?">
              Sí, desde Cobros, y rige desde tu siguiente período: el que ya pagaste sigue igual hasta el final.
            </Pregunta>
            {multicanal ? (
              <Pregunta q="¿Funciona también en Instagram y Messenger?">
                Sí. El mismo asistente atiende WhatsApp, Instagram y Messenger, y todo llega a la misma bandeja. Los
                créditos son los mismos: se descuenta lo que responde la IA, venga de donde venga el mensaje.
              </Pregunta>
            ) : null}
            <Pregunta q="¿Hay contrato?">
              No. La renovación automática la cancelas cuando quieras antes del siguiente período y sigues usando lo que
              ya pagaste hasta que se termine.
            </Pregunta>
          </div>
        </section>

        {/* ===================== INVITACIÓN FINAL ===================== */}
        <section className="lp-cta">
          <div className="lp-cta-inner">
            <h2 className="display">
              Pruébalo con tus clientes de verdad. <span className="display-italic">Después eliges plan.</span>
            </h2>
            <p>Armas tu asistente en minutos y lo conectas a tu WhatsApp. Sin tarjeta y sin contrato.</p>
            <a href="/crear" className="lp-btn lp-btn-lg lp-btn-invert">
              Crear mi asistente gratis
            </a>
          </div>
        </section>
      </main>

      <Pie />
    </div>
  );
}

function Pregunta({ q, children }: { q: string; children: React.ReactNode }) {
  return (
    <div>
      <h3>{q}</h3>
      <p>{children}</p>
    </div>
  );
}
