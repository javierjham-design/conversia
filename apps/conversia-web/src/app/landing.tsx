"use client";
import { useState } from "react";
import {
  ArrowRight, CalendarCheck, Check, ChevronDown, CreditCard, Gift, Globe, MessageSquare,
  MessagesSquare, ShieldCheck, Sparkles, UserCheck, Users, Wand2, Zap,
} from "lucide-react";
import { Cabecera } from "@/components/publico/Cabecera";
import { Pie } from "@/components/publico/Pie";
import { GraficaPlanes } from "@/components/publico/GraficaPlanes";
import { clp, usarPrecios, type CatalogoInicial } from "@/lib/usar-precios";
import { porMesQueSePuedeAnunciar } from "@/lib/precios-nucleo";

/**
 * LANDING PÚBLICA de Conversia (apex conversia.cl). La ve CUALQUIERA, con sesión o sin ella.
 * Diseño Nocturna (tokens de globals.css). Gráficas 100% CSS/SVG — sin assets externos
 * (evita CSP/peso).
 *
 * NO REDIRIGE AL PANEL. Antes sí: con cualquier cosa en localStorage mandaba a /inicio, así que
 * quien tenía cuenta no podía ver la página pública de su propio producto —precios, cómo
 * funciona, preguntas— sin cerrar sesión. Lo único que mira la sesión es el botón de la
 * cabecera ("Ir a mi panel" en vez de "Entrar"), y eso vive en `Cabecera`, que es la MISMA
 * de `/precios`: la cabecera, el pie y los estilos `lp-` se compartían a punta de copiar, y
 * así fue como `/precios` terminó sin ninguno de los tres.
 */

export function Landing({ inicial, multicanal = false }: { inicial: CatalogoInicial | null; multicanal?: boolean }) {
  const [faq, setFaq] = useState<number | null>(0);

  // M0 — precios y prueba salen de `usarPrecios()`, la fuente ÚNICA para todas las páginas
  // públicas. Antes esto vivía acá y `/crear` tenía "30 conversaciones" escrito a mano: dos
  // lugares decidiendo lo mismo, a dos clics de distancia en el mismo embudo.
  //
  // `inicial` es el catálogo que ya leyó el servidor, así que el precio sale en el HTML y no
  // un instante después. `basePrice` es `null` cuando NO se pudo confirmar: en ese caso no se
  // muestra ningún precio (ver `precios-nucleo.ts`).
  const { esCreditos, unidad, basePrice, baseName, baseIncluded, pruebaGratis, porConversacion, packs, planes, resp, aprox, destacado } = usarPrecios(inicial);
  // El mes a mes: el plan de período más corto que no es el destacado (el Mensual en v3).
  const mesAMes = [...planes].filter((x) => x.code !== destacado?.code).sort((a, b) => a.periodDays - b.periodDays)[0] ?? null;

  return (
    <div className="lp">
      <Cabecera enLaPortada />

      {/* ===================== HERO ===================== */}
      <section className="lp-hero" id="top">
        <div className="lp-blob lp-blob-1" aria-hidden />
        <div className="lp-blob lp-blob-2" aria-hidden />
        <div className="lp-hero-grid">
          <div className="lp-hero-copy lp-fade">
            <span className="lp-eyebrow"><Sparkles size={14} /> Atención por WhatsApp con IA</span>
            <h1 className="display">Tu negocio, atendido en WhatsApp <span className="display-italic lp-accent">las 24 horas</span>. Sin que muevas un dedo.</h1>
            <p className="lp-sub">Conversia responde, agenda y cotiza por ti con un asistente que <strong>se arma solo</strong> en minutos.</p>
            {/* M0 — MISMO MENSAJE QUE LOS ANUNCIOS. Quien hace clic en "Desde $24.990 al mes,
                sin contrato · 200 créditos de prueba, sin tarjeta" tiene que leer exactamente
                eso al aterrizar, o siente que llegó al lugar equivocado y se va.
                Los números NO se escriben acá: salen del catálogo ACTIVO (`basePrice`,
                `pruebaGratis`, `unidad`), así que mientras los Créditos IA estén apagados dice
                la verdad del modelo viejo y cambia solo el día que el dueño los encienda.
                Y si el precio no se pudo CONFIRMAR, la frase sale sin él: anunciar un precio
                que el servidor no respaldó es lo que puso "$24.990" en la portada con el plan
                activo cobrando otra cosa. */}
            {/* v3 — si el catálogo tiene un plan DESTACADO, el reclamo es el suyo: «90 días por
                $74.990 · menos de $25.000 al mes». Es el mismo mensaje que llevan los anuncios, y
                quien hace clic tiene que leer exactamente eso al aterrizar.
                «Desde $24.990» está PROHIBIDO (hay un test): era el precio de un plan que se
                retiró del catálogo. Los números salen del catálogo activo y nunca escritos acá,
                así que mientras el v3 esté apagado la frase sigue diciendo la verdad del modelo
                viejo, y cambia sola el día del go-live. */}
            <p className="lp-claim">
              {destacado ? (
                <>
                  <strong>
                    {destacado.periodDays} días por {destacado.precio}
                  </strong>
                  {destacado.meses > 1 ? <> · menos de {clp(Math.ceil(destacado.porMesEquivalente / 1000) * 1000)} al mes</> : null}
                  , sin contrato ·{" "}
                </>
              ) : basePrice ? (
                <>Desde <strong>{basePrice} al mes</strong>, sin contrato · </>
              ) : (
                <>Sin contrato · </>
              )}
              <strong>{pruebaGratis} {unidad} de prueba</strong>, sin tarjeta
            </p>
            <div className="lp-hero-ctas">
              <a href="/crear" className="lp-btn lp-btn-lg">Crear mi asistente gratis <ArrowRight size={18} /></a>
              <a href="#como" className="lp-ghost lp-ghost-lg">Ver cómo funciona</a>
            </div>
            <ul className="lp-trust">
              <li><Check size={15} /> {pruebaGratis} {unidad} gratis</li>
              <li><Check size={15} /> Sin tarjeta</li>
              <li><Check size={15} /> Listo en minutos</li>
            </ul>
          </div>
          <div className="lp-hero-visual lp-fade lp-fade-2">
            <PhoneMock />
          </div>
        </div>
      </section>

      {/* ===================== TIRA DE VALOR ===================== */}
      <section className="lp-strip">
        {[
          { Icon: Zap, t: "Responde en segundos", d: "Nunca dejas a un cliente esperando." },
          // M0 — era "No inventa precios", un absoluto. Lo comprobable es de dónde saca la info.
          { Icon: ShieldCheck, t: "Usa tus precios", d: "Responde con la info que tú le das; si no la tiene, deriva." },
          { Icon: UserCheck, t: "Sabe cuándo pasar a un humano", d: "Urgencias y casos sensibles a tu equipo." },
          { Icon: CalendarCheck, t: "Agenda y confirma solo", d: "Citas y recordatorios automáticos." },
        ].map(({ Icon, t, d }) => (
          <div key={t} className="lp-strip-item">
            <span className="lp-strip-ic"><Icon size={20} /></span>
            <div><p className="lp-strip-t">{t}</p><p className="lp-strip-d">{d}</p></div>
          </div>
        ))}
      </section>

      {/* ===================== CÓMO FUNCIONA ===================== */}
      <section className="lp-section" id="como">
        <SectionHead eyebrow="En 3 pasos" title={<>De cero a atendiendo, <span className="display-italic lp-accent">hoy mismo</span></>} sub="No necesitas saber de tecnología. Lo describes, lo pruebas y lo activas." />
        <div className="lp-steps">
          {[
            { n: 1, Icon: Wand2, t: "Descríbelo", d: "Dinos tu rubro y el nombre de tu negocio. Conversia lee tu web o Instagram y arma tu asistente con tus servicios." },
            { n: 2, Icon: MessageSquare, t: "Pruébalo", d: "Conversa con tu bot en un simulador, como lo haría un cliente. Ajusta el tono hasta que te guste." },
            { n: 3, Icon: Zap, t: "Actívalo", d: "Conéctalo a tu WhatsApp y empieza a atender solo. Tú supervisas desde una bandeja simple." },
          ].map(({ n, Icon, t, d }) => (
            <div key={n} className="lp-step card">
              <span className="lp-step-n">{n}</span>
              <span className="lp-step-ic"><Icon size={22} /></span>
              <h3 className="display">{t}</h3>
              <p>{d}</p>
            </div>
          ))}
        </div>
        <div className="lp-center"><a href="/crear" className="lp-btn lp-btn-lg">Probar gratis ahora <ArrowRight size={18} /></a></div>
      </section>

      {/* ===================== FUNCIONES ===================== */}
      <section className="lp-section lp-section-alt" id="funciones">
        <SectionHead eyebrow="Todo en un solo lugar" title={<>Un equipo de atención <span className="display-italic lp-accent">que no duerme</span></>} sub="Conversia no es solo un chatbot: es la recepción completa de tu negocio." />
        <div className="lp-feats">
          {[
            { Icon: CalendarCheck, t: "Agenda automática", d: "Toma horas, confirma, reagenda y envía recordatorios sin que intervengas." },
            { Icon: MessageSquare, t: "Bandeja con copiloto", d: "Ves todas las conversaciones y, si quieres, apruebas las respuestas antes de enviarlas." },
            // M0 — "IA que no inventa" era un absoluto que no podemos sostener. Lo que SÍ es
            // comprobable es de dónde saca lo que dice y qué hace cuando no lo sabe.
            { Icon: ShieldCheck, t: "Responde con la información que tú le das", d: "Tus servicios, precios y horarios, los que tú cargas. Cuando no lo sabe o la cosa es urgente, deriva a tu equipo." },
            // M0 se cayó la tarjeta "Multicanal": el panel conectaba SOLO WhatsApp. C2 la
            // devuelve, pero SOLO cuando Meta aprobó la App Review de mensajería
            // (META_MESSAGING_REVIEW_APPROVED): antes de eso, los DM del público no llegan y
            // prometerlo sería vender algo que el cliente no va a poder usar.
            ...(multicanal
              ? [{ Icon: MessagesSquare, t: "WhatsApp, Instagram y Messenger", d: "El mismo asistente responde los tres, y todo llega a la misma bandeja." }]
              : []),
            { Icon: Globe, t: "Atiende cuando tú no puedes", d: "De noche, el fin de semana y mientras estás con otro cliente. El que escribe recibe respuesta al instante." },
            { Icon: CreditCard, t: "Cobra por WhatsApp", d: "Envía links de pago y cierra ventas sin salir del chat." },
            { Icon: Users, t: "Clientes ordenados", d: "Cada contacto con su historial, etiquetas y notas. Tu CRM, sin complicarte." },
          ].map(({ Icon, t, d }) => (
            <div key={t} className="lp-feat card">
              <span className="lp-feat-ic"><Icon size={22} /></span>
              <h3 className="display">{t}</h3>
              <p>{d}</p>
            </div>
          ))}
        </div>
      </section>

      {/* ===================== SE ARMA SOLO ===================== */}
      <section className="lp-section">
        <div className="lp-split">
          <div className="lp-split-copy lp-fade">
            <span className="lp-eyebrow"><Wand2 size={14} /> Se arma solo</span>
            <h2 className="display">Escribe el nombre de tu negocio y <span className="display-italic lp-accent">míralo cobrar vida</span></h2>
            <p className="lp-sub">Conversia lee tu sitio, entiende tu rubro y configura tu asistente con tus servicios y tono. En un minuto ya puedes conversar con él.</p>
            <ul className="lp-check">
              <li><Check size={16} /> Sin formularios eternos ni configuración técnica</li>
              <li><Check size={16} /> Plantillas por rubro (salud, retail, servicios y más)</li>
              <li><Check size={16} /> Lo pruebas antes de crear tu cuenta</li>
            </ul>
            <a href="/crear" className="lp-btn lp-btn-lg">Crear el mío <ArrowRight size={18} /></a>
          </div>
          <div className="lp-split-visual lp-fade lp-fade-2"><BuilderMock /></div>
        </div>
      </section>

      {/* ===================== PRECIOS ===================== */}
      <section className="lp-section lp-section-alt" id="precios">
        {/* M0 — el encabezado describe el MODELO DE COBRO, así que también tiene que seguir al
            catálogo activo. Con los Créditos IA apagados, "pagas por conversación" es LITERAL;
            encendidos, pasa a ser falso. Un texto fijo mentiría en uno de los dos momentos. */}
        <SectionHead
          eyebrow="Precios simples"
          title={esCreditos
            ? <>Pagas por lo que tu asistente <span className="display-italic lp-accent">responde</span></>
            : <>Pagas por <span className="display-italic lp-accent">conversación</span>, no por mensaje</>}
          sub={esCreditos
            ? "Una respuesta normal de tu asistente es 1 crédito. Las más largas, o las que tienen que buscar en tu información, cuestan algo más."
            : "Una conversación es toda la atención a un cliente dentro de 24 horas — da igual cuántos mensajes se envíen."}
        />
        {/* LA FILA DE PRECIOS cuenta lo MISMO que el hero y que /precios: el plan destacado es el
            del catálogo (el Trimestral) y al lado va el mes a mes. Antes la portada destacaba el
            Mensual como "El plan principal" mientras el hero vendía el trimestral y /precios lo
            marcaba "Más conveniente" (revisión del 3-dic-2026), y la tercera tarjeta —"Recarga",
            "+ créditos"— se leía como el precio de un plan. Las recargas viven en /precios. */}
        <div className="lp-price-grid">
          <div className="lp-price card">
            <span className="lp-price-tag lp-price-tag-free"><Gift size={14} /> Para empezar</span>
            <h3 className="display">Gratis</h3>
            <p className="lp-price-amount display">{pruebaGratis} <span>{unidad}</span></p>
            {esCreditos ? <p className="lp-price-note">≈ {resp(pruebaGratis).toLocaleString("es-CL")} respuestas de tu asistente, sin límite de clientes.</p> : null}
            <p className="lp-price-note">Sin tarjeta. Pruébalo con clientes reales.</p>
            <ul className="lp-check">
              <li><Check size={15} /> Tu asistente completo</li>
              <li><Check size={15} /> Agenda y bandeja</li>
              <li><Check size={15} /> Conéctalo a tu WhatsApp</li>
            </ul>
            <a href="/crear" className="lp-ghost lp-ghost-lg lp-full">Empezar gratis</a>
          </div>

          {destacado ? (
            <div className="lp-price card lp-price-feat">
              <span className="lp-price-tag"><Sparkles size={14} /> Más conveniente</span>
              <h3 className="display">{destacado.name}</h3>
              <p className="lp-price-amount display">{destacado.precio}<span> / {destacado.periodDays} días</span></p>
              <p className="lp-price-note">
                {porMesQueSePuedeAnunciar(destacado) ?? `${destacado.porMes} al mes`}
                {destacado.ahorroVsMensual ? ` · ahorras ${clp(destacado.ahorroVsMensual)} frente a pagar mes a mes` : ""}
                {esCreditos ? " · IVA incluido" : ""}.
              </p>
              <ul className="lp-check">
                {destacado.creditos ? (
                  <li><Check size={15} /> {destacado.creditos.toLocaleString("es-CL")} créditos · ≈ {(destacado.respuestas ?? 0).toLocaleString("es-CL")} respuestas</li>
                ) : null}
                <li><Check size={15} /> Clientes y contactos sin límite</li>
                <li><Check size={15} /> Te avisamos antes de que se acabe el saldo</li>
              </ul>
              <a href="/precios" className="lp-btn lp-btn-lg lp-full">Ver planes y pagar</a>
            </div>
          ) : (
            <div className="lp-price card lp-price-feat">
              <span className="lp-price-tag"><Sparkles size={14} /> El plan</span>
              {/* Sin catálogo confirmado la tarjeta queda sin cifra, no con una inventada. */}
              <h3 className="display">{baseName ?? "El plan"}</h3>
              {basePrice ? <p className="lp-price-amount display">{basePrice}<span>/mes</span></p> : <p className="lp-price-amount display lp-price-sin-dato">Consulta el precio</p>}
              {baseIncluded !== null ? (
                <p className="lp-price-note">{baseIncluded.toLocaleString("es-CL")} {unidad} {esCreditos ? "incluidos" : "incluidas"} al mes{aprox(baseIncluded)}{esCreditos ? " · IVA incluido" : ""}.</p>
              ) : (
                <p className="lp-price-note">Escríbenos y te confirmamos el plan vigente.</p>
              )}
              <ul className="lp-check">
                <li><Check size={15} /> Todo lo de la prueba</li>
                <li><Check size={15} /> Clientes y contactos sin límite</li>
                <li><Check size={15} /> Te avisamos antes de que se acabe el saldo</li>
              </ul>
              <a href="/crear" className="lp-btn lp-btn-lg lp-full">Crear mi asistente</a>
            </div>
          )}

          {mesAMes ? (
            <div className="lp-price card">
              <span className="lp-price-tag lp-price-tag-plain">Mes a mes</span>
              <h3 className="display">{mesAMes.name}</h3>
              <p className="lp-price-amount display">{mesAMes.precio}<span> / {mesAMes.periodDays} días</span></p>
              <p className="lp-price-note">Sin compromiso más largo{esCreditos ? " · IVA incluido" : ""}.</p>
              <ul className="lp-check">
                {mesAMes.creditos ? (
                  <li><Check size={15} /> {mesAMes.creditos.toLocaleString("es-CL")} créditos · ≈ {(mesAMes.respuestas ?? 0).toLocaleString("es-CL")} respuestas</li>
                ) : null}
                <li><Check size={15} /> Clientes y contactos sin límite</li>
                <li><Check size={15} /> Sin contrato: lo cancelas cuando quieras</li>
              </ul>
              <a href="/precios" className="lp-ghost lp-ghost-lg lp-full">Comparar los planes</a>
            </div>
          ) : (
            <div className="lp-price card">
              <span className="lp-price-tag lp-price-tag-plain">Todos los planes</span>
              <h3 className="display">Recargas y planes</h3>
              <p className="lp-price-note">Los planes, lo que incluye cada uno y sus recargas están en una sola página.</p>
              <a href="/precios" className="lp-ghost lp-ghost-lg lp-full">Ver precios</a>
            </div>
          )}
        </div>
        {/* El camino a /precios bajo las tarjetas: ahí están los tres planes, la calculadora y las
            recargas (la tarjeta "Recarga" que hacía de enlace se fue de la portada). */}
        <p className="lp-price-note" style={{ textAlign: "center", marginTop: 18 }}>
          ¿Quieres compararlos? <a href="/precios">Mira los tres planes, la calculadora y las recargas</a>.
        </p>
        {/* La portada mostraba UN precio y un enlace; los otros dos planes —incluido el
            trimestral, que es el que financia la pauta— no aparecían por ninguna parte. La
            gráfica los pone a los tres sin repetir las tarjetas de `/precios`. */}
        <GraficaPlanes
          planes={planes.map((x) => ({ code: x.code, name: x.name, priceClp: x.priceClp, periodDays: x.periodDays, destacado: x.destacado }))}
        />
        <p className="lp-center lp-fineprint">¿Tienes un equipo y prefieres que lo dejemos todo listo por ti? Escríbenos por el plan <strong>Gestionado</strong>.</p>
      </section>

      {/* ===================== FAQ ===================== */}
      <section className="lp-section" id="faq">
        <SectionHead eyebrow="Preguntas frecuentes" title={<>Lo que todos <span className="display-italic lp-accent">se preguntan</span></>} />
        <div className="lp-faq">
          {faqs({ esCreditos, pruebaGratis, resp, unidad, porConversacion }).map((f, i) => (
            <div key={i} className={faq === i ? "lp-faq-item open" : "lp-faq-item"}>
              <button onClick={() => setFaq(faq === i ? null : i)} aria-expanded={faq === i}>
                <span>{f.q}</span><ChevronDown size={18} />
              </button>
              <div className="lp-faq-a"><p>{f.a}</p></div>
            </div>
          ))}
        </div>
      </section>

      {/* ===================== CTA FINAL ===================== */}
      <section className="lp-cta">
        <div className="lp-cta-inner">
          <h2 className="display">Tu próximo cliente ya está escribiendo. <span className="display-italic">Que no espere.</span></h2>
          <p>Crea tu asistente en minutos y atiende por WhatsApp hoy mismo. {pruebaGratis} {unidad} gratis.</p>
          <a href="/crear" className="lp-btn lp-btn-lg lp-btn-invert">Crear mi asistente gratis <ArrowRight size={18} /></a>
        </div>
      </section>

      <Pie enLaPortada />
    </div>
  );
}

/* ---------------- Encabezado de sección ---------------- */
function SectionHead({ eyebrow, title, sub }: { eyebrow: string; title: React.ReactNode; sub?: string }) {
  return (
    <div className="lp-head">
      <span className="lp-eyebrow">{eyebrow}</span>
      <h2 className="display">{title}</h2>
      {sub ? <p className="lp-sub">{sub}</p> : null}
    </div>
  );
}

/* ---------------- Mockup de teléfono con chat WhatsApp ---------------- */
function PhoneMock() {
  return (
    <div className="lp-phone">
      <div className="lp-phone-notch" />
      <div className="lp-chat">
        <div className="lp-chat-top">
          <span className="lp-chat-av">DD</span>
          <div><p className="lp-chat-name">Clínica Dental</p><p className="lp-chat-on">en línea · responde al instante</p></div>
        </div>
        <div className="lp-chat-body">
          <div className="lp-bub lp-in">Hola, ¿tienen hora para limpieza esta semana? 😁</div>
          <div className="lp-bub lp-out">¡Hola! Sí 🙌 Tengo el jueves 15:00 o el viernes 10:30 con la Dra. Soto. ¿Cuál te acomoda?</div>
          <div className="lp-bub lp-in">El jueves 15:00</div>
          <div className="lp-bub lp-out">¡Listo! Agendé tu limpieza para el jueves a las 15:00. Te mando un recordatorio el día antes. ¿Algo más? ✨</div>
          <div className="lp-typing"><span /><span /><span /></div>
        </div>
      </div>
    </div>
  );
}

/* ---------------- Mockup del generador "se arma solo" ---------------- */
function BuilderMock() {
  return (
    <div className="lp-builder card">
      <div className="lp-builder-row"><span className="lp-builder-lb">Tu negocio</span><span className="lp-builder-val">Clínica Dental Sonríe</span></div>
      <div className="lp-builder-row"><span className="lp-builder-lb">Rubro</span><span className="lp-chip">Salud · Dental</span></div>
      <div className="lp-builder-steps">
        <p className="done"><Check size={14} /> Leyendo tu sitio web…</p>
        <p className="done"><Check size={14} /> Configurando tu asistente…</p>
        <p className="done"><Check size={14} /> Preparando tu agenda…</p>
        <p className="live"><span className="lp-dot" /> Tu asistente ya puede atender</p>
      </div>
      <a href="/crear" className="lp-btn lp-full">Probar conmigo</a>
    </div>
  );
}

/**
 * Preguntas frecuentes. Es una FUNCIÓN y no una constante porque dos de las respuestas
 * dicen cifras: los créditos de regalo de la prueba y su equivalencia en respuestas.
 * Mientras fue constante decía "30 conversaciones gratis" —el regalo del modelo viejo—
 * aunque la cuenta nueva reciba 200 créditos: una cifra equivocada en la pregunta que lee
 * justo quien está decidiendo si probar.
 */
function faqs(ctx: { esCreditos: boolean; pruebaGratis: number; resp: (c: number) => number; unidad: string; porConversacion: number }) {
  const { esCreditos, pruebaGratis, resp } = ctx;
  const regalo = esCreditos
    ? `${pruebaGratis.toLocaleString("es-CL")} créditos gratis (≈ ${resp(pruebaGratis).toLocaleString("es-CL")} respuestas de tu asistente)`
    : `${pruebaGratis} conversaciones gratis`;
  return [
    // M0 — se cayó "es la forma más justa y predecible de cobrar" (opinión disfrazada de
    // hecho) y la respuesta sigue al modelo activo: con Créditos IA la unidad de cobro ya no
    // es la conversación, así que explicarla como la unidad sería falso.
    esCreditos
      ? { q: "¿Qué me cuesta atender a un cliente?", a: `Solo pagas los mensajes que responde tu asistente: una respuesta normal es 1 crédito, y las que consultan la agenda o arman un cobro usan un poco más. No hay límite de clientes ni de contactos, y lo que la IA no responde no gasta nada: si alguien te escribe y no sigue, o no contesta tu campaña, no te cuesta. ${pruebaGratis.toLocaleString("es-CL")} créditos son unas ${resp(pruebaGratis).toLocaleString("es-CL")} respuestas.` }
      : { q: "¿Qué cuenta como una “conversación”?", a: "Toda la atención a un mismo cliente dentro de una ventana de 24 horas, sin importar cuántos mensajes se intercambien." },
    { q: "¿Necesito tarjeta para probar?", a: `No. Creas tu asistente y tienes ${regalo} para probarlo con clientes reales. La tarjeta se pide al activar un plan, no para probar.` },
    { q: "¿Cómo se paga?", a: "El plan y las recargas se cobran con Flow. Para el cobro automático necesitas una tarjeta de CRÉDITO: las de débito y prepago (incluida Redcompra) no permiten cargos automáticos, y con ellas se paga con un link cada vez." },
    // M0 — decía "se me acaban los créditos" y "100 créditos de gracia". Las dos cosas estaban
    // mal con el catálogo de conversaciones activo: la unidad no es el crédito, y la gracia de
    // ese modelo son 20, no 100 (`billing.controller.ts`: `graceLimit ?? 20`, y 100 solo en la
    // rama de créditos). La cifra NO se escribe acá: es un dato del servidor que ninguna página
    // pública puede leer, así que la respuesta promete lo comprobable —que hay gracia y que el
    // bot no se calla de golpe— sin inventar cuánta. "Saldo" sirve para los dos modelos.
    { q: "¿Qué pasa si se me acaba el saldo?", a: "Te avisamos al 75% y al 90%. Con la recarga automática activada no pasa nada: se cobra tu pack y sigue. Sin ella, tu bot sigue respondiendo con un saldo de gracia y después se pausa hasta que recargues — nunca queda mudo de golpe." },
    { q: "¿Los mensajes de WhatsApp los cobran ustedes?", a: "No. Los cobra Meta directamente a tu tarjeta, con sus propias tarifas. Nosotros te cobramos el asistente; el canal es tuyo." },
    { q: "¿Funciona con mi número de WhatsApp actual?", a: "Conversia usa la plataforma oficial de WhatsApp Business. Te guiamos para conectar tu número y empezar a atender." },
    // M0 — antes afirmaba que el asistente "no inventa", en absoluto. Ninguna IA puede
    // garantizar eso: lo que sí podemos decir es de dónde saca lo que responde, qué hace
    // cuando no lo sabe y que el dueño puede revisar cada respuesta en la bandeja.
    { q: "¿La IA puede equivocarse?", a: "Puede, como cualquier IA. Por eso responde con la información que tú le cargas —servicios, precios, horarios— y está instruido para derivar a tu equipo cuando no la tiene o cuando el caso es urgente. En la bandeja ves todas las conversaciones y puedes corregir o tomar el control en cualquier momento." },
    // M0 — ⚠️ decía "Cancelas desde el panel", y ese botón NO EXISTE en conversia-web (el
    // endpoint sí está en la api, pero ninguna pantalla lo llama). Era una promesa falsa en
    // la pregunta que lee justo quien duda de atarse. Cuando M3 publique el botón, acá vuelve
    // "cancelas desde el panel" y se puede sumar "cancelas cuando quieras" a los anuncios.
    { q: "¿Puedo cancelar cuando quiera?", a: "Sí, no hay contrato ni plazo mínimo. Nos escribes y damos de baja tu plan: tu cuenta sigue activa hasta el fin del período que ya pagaste y no se cobra nada más. Estamos dejando la baja disponible también desde el panel." },
  ];
}
