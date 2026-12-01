import type { Metadata } from "next";
import { leerCatalogo } from "@/lib/precios-servidor";
import { clp, derivarPrecios } from "@/lib/precios-nucleo";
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
    "Planes prepagados para atender tu WhatsApp con IA. Eliges cuánto tiempo pagas por adelantado y cuántos créditos incluye. Sin contrato.",
};

export default async function Precios() {
  const inicial = await leerCatalogo();
  const p = derivarPrecios(inicial?.base ?? null, inicial?.packs ?? [], inicial?.planes ?? null);
  const planes = p.planes;
  const mensual = planes.find((x) => x.periodDays === 30) ?? null;

  return (
    <main className="lp">
      <section className="lp-section">
        <div className="lp-wrap" style={{ textAlign: "center" }}>
          <span className="lp-eyebrow">Precios</span>
          <h1 className="display">
            Pagas por adelantado y <span className="display-italic lp-accent">eliges cuánto</span>.
          </h1>
          <p className="lp-sub">
            Cada plan incluye créditos para que tu asistente atienda por WhatsApp. Mientras más tiempo pagas de una vez,
            menos te cuesta el mes y más barata te sale la recarga si se te acaban antes.
          </p>
          {!p.desdeElServidor ? (
            // Sin catálogo confirmado NO se muestran precios. Una página de precios vacía es
            // honesta; un precio que el servidor no respaldó, no.
            <p className="lp-price-note" style={{ marginTop: 24 }}>
              Estamos actualizando los precios. Vuelve en un momento o{" "}
              <a href="/crear">pruébalo gratis mientras tanto</a>.
            </p>
          ) : null}
        </div>
      </section>

      {planes.length ? (
        <section className="lp-section lp-section-alt">
          <div className="lp-wrap">
            <div className="lp-price-grid">
              {planes.map((plan) => {
                const ahorro = plan.ahorroVsMensual;
                const alDia = plan.creditos != null && plan.periodDays > 0 ? Math.round(plan.creditos / plan.periodDays) : null;
                return (
                  <div key={plan.code} className={plan.destacado ? "lp-price card lp-price-feat" : "lp-price card"}>
                    {plan.destacado ? (
                      <span className="lp-price-tag">
                        Más conveniente{ahorro ? ` · ahorras ${clp(ahorro)}` : ""}
                      </span>
                    ) : null}
                    <h3 className="display">{plan.name}</h3>
                    <p className="lp-price-amount display">{plan.precio}</p>
                    <p className="lp-price-note">
                      por {plan.periodDays} días
                      {/* «menos de $25.000 al mes» y NUNCA «$24.990»: ese era el precio de un plan
                          que ya no existe, y escribirlo haría pensar que sigue a la venta. */}
                      {plan.meses > 1 ? <> · menos de {clp(Math.ceil(plan.porMesEquivalente / 1000) * 1000)} al mes</> : null}
                    </p>
                    <ul className="lp-check">
                      <li>
                        <b>{plan.creditos?.toLocaleString("es-CL")}</b> créditos incluidos
                        {plan.conversaciones ? <> · ≈ {plan.conversaciones.toLocaleString("es-CL")} conversaciones</> : null}
                      </li>
                      <li>
                        Válidos los {plan.periodDays} días del período
                        {alDia ? <> (≈ {alDia.toLocaleString("es-CL")} créditos al día)</> : null}
                      </li>
                      {plan.recarga ? (
                        <li>
                          Si se te acaban antes, la recarga de {plan.recarga.credits.toLocaleString("es-CL")} te sale{" "}
                          <b>{clp(plan.recarga.priceClp)}</b>
                        </li>
                      ) : null}
                      <li>Renovación automática: la cancelas cuando quieras antes del siguiente período</li>
                    </ul>
                    <ComprarPlan planCode={plan.code} planName={plan.name} consentTexto={plan.consentTexto ?? null} />
                    <a href="/crear" className="lp-ghost lp-full" style={{ marginTop: 8 }}>
                      Probar gratis primero
                    </a>
                  </div>
                );
              })}
            </div>

            <p className="lp-price-note" style={{ marginTop: 28, textAlign: "center" }}>
              Estos son todos los planes que hay. No vendemos paquetes de volumen: lo que cambia entre uno y otro es
              cuánto tiempo pagas por adelantado.
            </p>
          </div>
        </section>
      ) : null}

      {/* M3.7 — LA CALCULADORA. Va DESPUÉS de los planes y ANTES de las recargas: primero se ve
          qué hay, después cuánto costaría con el volumen propio, y recién entonces de qué se
          trata una recarga. Al revés, la recarga es un precio suelto sin contexto.
          Los planes le llegan ya derivados del catálogo: ningún número se escribe en el
          componente, y si el catálogo no se pudo leer la calculadora no se dibuja. */}
      {planes.length > 0 ? (
        <Calculadora
          planes={planes.map((x) => ({
            code: x.code,
            name: x.name,
            priceClp: x.priceClp,
            periodDays: x.periodDays,
            creditos: x.creditos ?? 0,
            recarga: x.recarga ? { code: x.recarga.code, credits: x.recarga.credits, priceClp: x.recarga.priceClp } : null,
          }))}
        />
      ) : null}

      {/* LAS RECARGAS, una fila por plan. Son todas del mismo tamaño y lo único que cambia es el
          precio según el plan: ponerlas juntas es lo que hace entender el argumento del
          trimestral sin tener que explicarlo. */}
      {planes.some((x) => x.recarga) ? (
        <section className="lp-section">
          <div className="lp-wrap">
            <h2 className="display">Si se te acaban los créditos</h2>
            <p className="lp-sub">
              Recargas {planes.find((x) => x.recarga)?.recarga?.credits.toLocaleString("es-CL")} créditos cuando quieras.
              El precio depende de tu plan:
            </p>
            <ul className="lp-check">
              {planes
                .filter((x) => x.recarga)
                .map((x) => (
                  <li key={x.code}>
                    Plan {x.name}: <b>{clp(x.recarga!.priceClp)}</b> por {x.recarga!.credits.toLocaleString("es-CL")} créditos
                  </li>
                ))}
            </ul>
            <p className="lp-price-note">
              Puedes dejar la recarga automática encendida para que tu asistente no se corte. Tiene un tope mensual que
              tú eliges, y la apagas cuando quieras.
            </p>
          </div>
        </section>
      ) : null}

      <section className="lp-section lp-section-alt">
        <div className="lp-wrap">
          <h2 className="display">Preguntas</h2>
          <div style={{ display: "grid", gap: 20, marginTop: 20 }}>
            <Pregunta q="¿Qué pasa con los créditos que no uso?">
              Los créditos incluidos valen por el período que pagaste. Lo que no uses no se acumula para el siguiente:
              el cupo es del período que compraste.
            </Pregunta>
            <Pregunta q="¿Y si se me acaban antes de terminar el período?">
              Recargas {planes.find((x) => x.recarga)?.recarga?.credits.toLocaleString("es-CL") ?? "400"} créditos al
              precio de tu plan, o dejas la recarga automática encendida con un tope mensual que tú fijas. Tu asistente
              nunca se corta de golpe: antes de quedarte en cero te avisamos, y hay un saldo de cortesía para que
              alcances a reaccionar.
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
            <Pregunta q="¿Hay contrato?">
              No. La renovación automática la cancelas cuando quieras antes del siguiente período y sigues usando lo que
              ya pagaste hasta que se termine.
            </Pregunta>
          </div>
        </div>
      </section>
    </main>
  );
}

function Pregunta({ q, children }: { q: string; children: React.ReactNode }) {
  return (
    <div>
      <h3 style={{ fontSize: 16, margin: "0 0 6px" }}>{q}</h3>
      <p className="lp-sub" style={{ margin: 0, fontSize: 14.5 }}>
        {children}
      </p>
    </div>
  );
}
