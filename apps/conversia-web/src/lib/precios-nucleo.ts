import { CREDITOS_POR_CONVERSACION_RESPALDO, PACKS_RESPALDO, PLANES_RESPALDO, PRUEBA_RESPALDO_CREDITOS } from "@/lib/precios-respaldo";
import { respuestasDeCreditos } from "@/lib/calculadora-costo";

/**
 * NÚCLEO de precios: tipos + la derivación PURA de lo que una página pública puede decir.
 *
 * Vive aparte de `usar-precios.ts` (que lleva `"use client"`) por dos razones:
 *  - el **servidor** lo necesita para dejar el precio ya en el HTML, y un componente de
 *    servidor que importa de un módulo `"use client"` recibe una referencia de cliente, no la
 *    función;
 *  - sin React en el medio, la regla que de verdad importa se puede probar a secas.
 *
 * LA REGLA: **un precio que no está confirmado por el servidor no se muestra.** `basePrice` y
 * `baseIncluded` son `null` mientras no haya catálogo, y el tipo obliga a cada página a
 * resolver ese caso. No es teoría: el 3-nov `conversia.cl` sirvió "Desde $24.990 al mes" y
 * "300 conversaciones incluidos" durante horas, porque el respaldo del catálogo de CRÉDITOS
 * —que está apagado— contestaba por el de conversaciones, que cobra $18.900 por 30. Un
 * respaldo solo puede hablar del catálogo que se confirmó activo.
 *
 * CATÁLOGO v3 (30-nov-2026): el catálogo son TRES planes prepagados (30/60/90 días) con su
 * propia recarga de 400 créditos. `elegirPlanes` los devuelve ya ordenados y con el destacado
 * señalado, y `derivarPrecios` calcula el precio por mes equivalente y el ahorro frente al
 * mensual — los dos números con los que se vende el trimestral, y los dos que una página no
 * debe calcular por su cuenta.
 */

export interface RecargaDelPlan {
  code: string;
  name: string;
  credits: number;
  priceClp: number;
}

export interface Plan {
  code: string;
  priceClp: number;
  name?: string;
  /** v3 — días del período: 30, 60 o 90. Ausente en los planes legados: valen 30. */
  periodDays?: number;
  /** v3 — ¿es el plan que la página destaca? Lo decide el dato, no la web. */
  highlight?: boolean;
  /** v3 — la recarga de 400 créditos de ESTE plan, con su precio. */
  recarga?: RecargaDelPlan | null;
  /**
   * v3 — el texto de la casilla de recarga automática, REDACTADO POR EL SERVIDOR.
   *
   * La página lo muestra tal cual. Es el mismo texto que se guarda al aceptar, así que lo
   * mostrado y lo guardado no pueden decir montos distintos — y ante un reclamo vale lo que se
   * mostró. Esta app no depende de los paquetes internos (para no arrastrar el catálogo al
   * navegador), así que compartir el generador por código no era opción.
   */
  consentTexto?: string | null;
  features?: Record<string, unknown> | null;
}

export interface Pack {
  code: string;
  credits: number;
  priceClp: number;
  name?: string;
  /** v3 — a qué plan pertenece esta recarga. `null` en los packs legados. */
  planCode?: string | null;
  bonoPct?: number;
  creditosPorConversacion?: number;
}

/** Catálogo ya leído (por el servidor) para entrar como estado inicial del hook. */
export interface CatalogoInicial {
  base: Plan | null;
  packs: Pack[];
  /** v3 — TODOS los planes públicos, para las tres tarjetas. */
  planes?: Plan[];
}

/** Un plan con todo lo que una tarjeta de precios necesita, ya calculado. */
export interface PlanDerivado {
  code: string;
  name: string;
  priceClp: number;
  /** Precio ya formateado ("$74.990"). */
  precio: string;
  creditos: number | null;
  periodDays: number;
  /** Meses de servicio que cubre el período (1, 2 o 3). */
  meses: number;
  destacado: boolean;
  /** Precio por mes equivalente: $74.990 / 3 = $24.997. */
  porMesEquivalente: number;
  /** El mismo, formateado. */
  porMes: string;
  /**
   * Lo que se ahorra frente a pagar el mismo tiempo en períodos mensuales, o `null` si no se
   * ahorra nada. El bimestral da `null` A PROPÓSITO: cuesta $10 MÁS que dos mensuales (es el
   * señuelo del §1 de la decisión del dueño), así que no puede anunciarse como ahorro.
   */
  ahorroVsMensual: number | null;
  recarga: RecargaDelPlan | null;
  /** El texto de la casilla de recarga automática, tal como lo redactó el servidor. */
  consentTexto: string | null;
  /** Conversaciones aproximadas que rinden sus créditos. */
  conversaciones: number | null;
  /**
   * Respuestas de la IA que rinden sus créditos, a la decena y hacia abajo. Es la cifra que se
   * MUESTRA: lo que se descuenta es la respuesta, y contar conversaciones hacía ver el plan más
   * chico de lo que es (un contacto que no contesta no gasta nada).
   */
  respuestas: number | null;
}

export interface Precios {
  /** ¿El catálogo ACTIVO es el de Créditos IA? Decide la unidad y el discurso de cobro. */
  esCreditos: boolean;
  /** "créditos" o "conversaciones". Nunca se escribe a mano en una página. */
  unidad: string;
  /** Precio del plan de entrada ya formateado, o **null si el catálogo no está confirmado**. */
  basePrice: string | null;
  /**
   * NOMBRE del plan de entrada, tal como lo llama el catálogo, o `null` sin confirmar.
   *
   * La portada lo tenía escrito a mano como «Base» y el catálogo v3 lo renombró a «Mensual»:
   * la página que vende el plan lo llamaba de una forma y el checkout, la página de precios y
   * el correo de cobro de otra. Un nombre de plan es un dato del catálogo, igual que su precio.
   */
  baseName: string | null;
  /** Cuánto incluye el plan de entrada en su período, o **null si no está confirmado**. */
  baseIncluded: number | null;
  /** Lo que regala la prueba, en `unidad`. */
  pruebaGratis: number;
  /** Créditos que consume una conversación promedio (MEDIDO, lo manda el servidor). */
  porConversacion: number;
  /** Packs/recargas, con su bono ya calculado por el servidor. Vacío = no hay qué mostrar. */
  packs: Pack[];
  /** v3 — los planes del catálogo v3 ya derivados, en orden de período. Vacío si no hay. */
  planes: PlanDerivado[];
  /** v3 — el plan destacado, si el catálogo marca uno. */
  destacado: PlanDerivado | null;
  /** Créditos → conversaciones aproximadas. */
  conv: (creditos: number) => number;
  /** Créditos → respuestas de la IA aproximadas (a la decena, hacia abajo). */
  resp: (creditos: number) => number;
  /** Sufijo " (≈ N respuestas de tu asistente)", vacío si la unidad ya es la conversación. */
  aprox: (creditos: number) => string;
  /** El plan de entrada llegó del servidor. `false` = no hay precio que mostrar. */
  desdeElServidor: boolean;
}

export const clp = (n: number) => `$${Math.round(n).toLocaleString("es-CL")}`;

/**
 * Lo que una tarjeta puede decir del precio POR MES, o `null` si no puede decir nada.
 *
 * Cuelga del AHORRO y no del período, y esa es toda la regla. Colgado del período, el
 * bimestral anunciaba «menos de $35.000 al mes» justo al lado de un mensual de $34.990: se
 * lee como que sale más barato por mes y cuesta $10 MÁS que pagar dos mensuales. Es el
 * señuelo del catálogo (§1 de la decisión del dueño) y por eso `ahorroVsMensual` ya viene en
 * `null`; esto es lo que impide que la página lo anuncie igual por otra vía.
 *
 * La cifra se redondea HACIA ARRIBA al mil: «menos de $25.000 al mes» y nunca «$24.990»,
 * que era el precio de un plan que ya no existe y verlo escrito haría pensar que sigue a la
 * venta.
 */
export function porMesQueSePuedeAnunciar(plan: Pick<PlanDerivado, "ahorroVsMensual" | "porMesEquivalente">): string | null {
  if (!plan.ahorroVsMensual || plan.ahorroVsMensual <= 0) return null;
  if (!Number.isFinite(plan.porMesEquivalente) || plan.porMesEquivalente <= 0) return null;
  return `Menos de ${clp(Math.ceil(plan.porMesEquivalente / 1000) * 1000)} al mes`;
}

const BASE_CREDITOS = "conversia_creditos_base";
const BASE_V2 = "conversia_v2_base";

/** Días del período de un plan. 30 si no lo declara, que es lo que valía todo hasta v3. */
export function diasDelPlan(p: Plan | null | undefined): number {
  const n = Number(p?.periodDays);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 30;
}

/**
 * Elige el plan de ENTRADA del catálogo que está ACTIVO: si el de Créditos IA está encendido
 * manda ese; si no, el viejo. Un código desconocido NO sirve: antes que mostrar el precio de
 * un plan que no es el de entrada, no se muestra ninguno.
 *
 * Sigue existiendo aparte de `elegirPlanes` porque `/inicio` y el hook muestran UN precio.
 */
export function elegirPlanBase(planes: Plan[] | null | undefined): Plan | null {
  if (!Array.isArray(planes)) return null;
  return planes.find((p) => p?.code === BASE_CREDITOS) ?? planes.find((p) => p?.code === BASE_V2) ?? null;
}

/**
 * Los planes de Créditos IA que están públicos, ordenados por período, con el destacado
 * señalado.
 *
 * Solo devuelve planes de la familia de créditos: el plan legado por conversación no entra
 * (es otra unidad y otro discurso, y mezclarlos es lo que hizo que el 3-nov la portada
 * anunciara el precio de uno con los incluidos del otro).
 */
export function elegirPlanes(planes: Plan[] | null | undefined): Plan[] {
  if (!Array.isArray(planes)) return [];
  return planes
    .filter((p) => p && typeof p.code === "string" && p.code.startsWith("conversia_creditos_") && p.priceClp > 0)
    .sort((a, b) => diasDelPlan(a) - diasDelPlan(b));
}

/** Créditos incluidos en un plan, o null si el plan no lo declara. */
function incluidosDe(p: Plan): number | null {
  const n = Number(p.features?.aiCreditsIncluded ?? p.features?.conversationsIncluded);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

/** Deriva todo lo que una página pública dice de precios. Pura: mismo dato, misma salida. */
export function derivarPrecios(base: Plan | null, packs: Pack[], planes?: Plan[] | null): Precios {
  const esCreditos = base?.code === BASE_CREDITOS;
  const unidad = esCreditos ? "créditos" : "conversaciones";

  const incluido = base ? incluidosDe(base) : null;
  const basePrice = base ? clp(base.priceClp) : null;
  const baseName = base?.name ?? null;
  const baseIncluded = incluido;

  // El regalo de la prueba sale del PLAN: `features.signupGiftCredits` es el mismo campo que
  // lee `auth.service.ts` para acreditarlo de verdad, así que la web no puede prometer un
  // número distinto del que la cuenta recibe. Sin catálogo rige el modelo viejo (30), que es
  // el que está en producción mientras los Créditos IA no se enciendan.
  const regaloDelPlan = Number(base?.features?.signupGiftCredits);
  const pruebaGratis = Number.isFinite(regaloDelPlan) && regaloDelPlan > 0
    ? Math.floor(regaloDelPlan)
    : esCreditos
      ? PRUEBA_RESPALDO_CREDITOS
      : 30;

  // El respaldo de packs es el del catálogo de CRÉDITOS, así que solo se usa cuando se
  // confirmó que ese catálogo es el activo. En el modelo de conversaciones no tenemos esos
  // números: la tarjeta se queda sin lista antes que inventar una.
  const aLaVista = packs.length ? packs : esCreditos ? PACKS_RESPALDO.map((r) => ({ ...r })) : [];
  const porConversacion = packs.find((p) => p.creditosPorConversacion)?.creditosPorConversacion ?? CREDITOS_POR_CONVERSACION_RESPALDO;

  // v3 — las tres tarjetas. Mismo criterio que los packs: el respaldo solo habla cuando se
  // confirmó que el catálogo de créditos es el activo.
  const delServidor = elegirPlanes(planes);
  const fuente: Plan[] = delServidor.length
    ? delServidor
    : esCreditos
      ? PLANES_RESPALDO.map((p) => ({
          code: p.code,
          name: p.name,
          priceClp: p.priceClp,
          periodDays: p.periodDays,
          highlight: p.highlight,
          recarga: p.recarga,
          features: { aiCreditsIncluded: p.creditos },
        }))
      : [];

  const mensual = fuente.find((p) => diasDelPlan(p) === 30) ?? null;
  const derivados: PlanDerivado[] = fuente.map((p) => {
    const dias = diasDelPlan(p);
    const meses = dias / 30;
    const creditos = incluidosDe(p);
    const porMesEquivalente = p.priceClp / meses;
    // El ahorro solo se anuncia si existe. El bimestral sale $10 más caro que dos mensuales
    // (es el señuelo, a propósito), y un "ahorras -$10" en una tarjeta de precios es peor que
    // no decir nada.
    const ahorro = mensual ? meses * mensual.priceClp - p.priceClp : 0;
    return {
      code: p.code,
      name: p.name ?? p.code,
      priceClp: p.priceClp,
      precio: clp(p.priceClp),
      creditos,
      periodDays: dias,
      meses,
      destacado: p.highlight === true,
      porMesEquivalente,
      porMes: clp(porMesEquivalente),
      ahorroVsMensual: ahorro > 0 ? ahorro : null,
      recarga: p.recarga ?? null,
      consentTexto: p.consentTexto ?? null,
      conversaciones: creditos === null ? null : Math.floor(creditos / porConversacion),
      respuestas: creditos === null ? null : respuestasDeCreditos(creditos),
    };
  });

  return {
    esCreditos,
    unidad,
    basePrice,
    baseName,
    baseIncluded,
    pruebaGratis,
    porConversacion,
    packs: aLaVista,
    planes: derivados,
    destacado: derivados.find((p) => p.destacado) ?? null,
    conv: (creditos: number) => Math.floor(creditos / porConversacion),
    resp: (creditos: number) => respuestasDeCreditos(creditos),
    aprox: (creditos: number) => (esCreditos ? ` (≈ ${respuestasDeCreditos(creditos).toLocaleString("es-CL")} respuestas de tu asistente)` : ""),
    desdeElServidor: base !== null,
  };
}
