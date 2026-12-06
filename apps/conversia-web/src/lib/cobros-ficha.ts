import { CREDITOS_POR_RESPUESTA } from "@/lib/calculadora-costo";
import { clp, derivarPrecios, porMesQueSePuedeAnunciar, type Plan as PlanDeCatalogo } from "@/lib/precios-nucleo";

/**
 * QUÉ DICE CADA PLAN EN COBROS, Y LAS CONDICIONES (6-dic-2026).
 *
 * El dueño miró Cobros y le faltaba casi todo: las tarjetas decían nombre, precio y «por 30
 * días». Ni cuántos créditos traía cada plan, ni cuánto costaba SU recarga (que cambia con el
 * plan: $34.990 el Mensual y el Bimestral, $24.990 el Trimestral), ni cuánto duran los créditos,
 * ni qué pasa si se acaban. La página pública de precios lo explicaba; el panel, donde el
 * cliente paga, no. Y como encima de los planes se vendía un sobre viejo de $21.900 (#695), al
 * elegir el Mensual parecía que ESA era su recarga.
 *
 * Todo sale de los datos: las cifras de cada plan con el MISMO cálculo que la página pública
 * (`derivarPrecios`), y los números de las condiciones del servidor (`GET /billing/condiciones`),
 * que los toma de las constantes que hacen cumplir esas reglas. Nada se escribe a mano.
 */

/** Lo que el panel recibe de `GET /billing/plans` y le importa a la ficha. */
export type PlanDelPanel = {
  code: string;
  name: string;
  priceClp: number;
  periodDays?: number | null;
  highlight?: boolean;
  recarga?: { code: string; name: string; credits: number; priceClp: number } | null;
  features?: Record<string, unknown> | null;
};

export interface FichaDePlan {
  /** «por 90 días, de una vez». */
  duracion: string;
  /** «Menos de $25.000 al mes», solo si de verdad sale más barato que mes a mes. */
  porMes: string | null;
  /** «ahorras $29.980 en 90 días», solo si hay ahorro (el bimestral no tiene: es el señuelo). */
  ahorro: string | null;
  /** Lo que incluye, una línea por cosa. */
  lineas: string[];
  /** Una frase para el recuadro de pago: qué trae el plan que está por contratar y su recarga. */
  resumen: string;
}

const miles = (n: number) => n.toLocaleString("es-CL");

/**
 * La ficha de cada plan de créditos, por código. Un plan que no es del catálogo de créditos (uno
 * viejo que el cliente todavía tiene) no lleva ficha: no hay cifras confirmadas que mostrar, y la
 * tarjeta queda como estaba antes que inventarlas.
 */
export function fichasDePlanes(planes: PlanDelPanel[]): Record<string, FichaDePlan> {
  const catalogo: PlanDeCatalogo[] = planes.map((p) => ({
    code: p.code,
    name: p.name,
    priceClp: p.priceClp,
    periodDays: p.periodDays ?? undefined,
    highlight: p.highlight,
    recarga: p.recarga ?? null,
    features: p.features ?? null,
  }));
  const out: Record<string, FichaDePlan> = {};
  for (const d of derivarPrecios(null, [], catalogo).planes) {
    if (d.creditos == null) continue;
    // Respuestas al día, hacia abajo: es la cifra que el dueño compara con su día (igual que la
    // página pública). Los créditos al día no le dicen nada a quien no sabe qué es un crédito.
    const alDia = d.periodDays > 0 ? Math.floor(d.creditos / CREDITOS_POR_RESPUESTA / d.periodDays) : 0;
    const lineas = [
      `${miles(d.creditos)} créditos incluidos${d.respuestas ? ` · ≈ ${miles(d.respuestas)} respuestas de tu asistente` : ""}`,
      `Válidos los ${d.periodDays} días del período${alDia > 0 ? ` (≈ ${miles(alDia)} respuestas al día)` : ""}`,
    ];
    if (d.recarga) {
      lineas.push(`Si se te acaban antes, la recarga de ${miles(d.recarga.credits)} créditos te sale ${clp(d.recarga.priceClp)}`);
    }
    lineas.push("Clientes y contactos sin límite: solo gasta lo que responde la IA");
    out[d.code] = {
      duracion: `por ${d.periodDays} días, de una vez · IVA incluido`,
      porMes: porMesQueSePuedeAnunciar(d),
      ahorro: d.ahorroVsMensual ? `ahorras ${clp(d.ahorroVsMensual)} en ${d.periodDays} días` : null,
      lineas,
      resumen:
        `Incluye ${miles(d.creditos)} créditos, válidos los ${d.periodDays} días del período.` +
        (d.recarga ? ` Si se te acaban antes, la recarga de ${miles(d.recarga.credits)} créditos de este plan cuesta ${clp(d.recarga.priceClp)}.` : ""),
    };
  }
  return out;
}

/** Lo que manda `GET /billing/condiciones` (ver `apps/api/src/billing/condiciones.ts`). */
export interface CondicionesDeCobro {
  mesesDeLoComprado: number;
  graciaCreditos: number;
  umbralRecargaCreditos: number;
  recargasDelTope: number;
  diasAvisoRenovacion: number;
}

export interface Condicion {
  id: string;
  titulo: string;
  texto: string;
}

/**
 * Las condiciones de cobro, en el orden en que el cliente se las pregunta. Sin las del servidor
 * no se muestra ninguna: una condición con el número inventado es peor que no decirla.
 */
export function condicionesParaMostrar(c: CondicionesDeCobro | null, planes: PlanDelPanel[]): Condicion[] {
  if (!c) return [];
  const conRecarga = planes.filter((p) => p.recarga && p.recarga.priceClp > 0);
  const creditosRecarga = conRecarga[0]?.recarga?.credits ?? null;
  const preciosRecarga = conRecarga.map((p) => `${p.name} ${clp(p.recarga!.priceClp)}`).join(", ");
  const dias = [...new Set(planes.map((p) => p.periodDays).filter((d): d is number => typeof d === "number" && d > 0))].sort((a, b) => a - b);
  const periodos = dias.length > 1 ? ` (${dias.slice(0, -1).join(", ")} o ${dias[dias.length - 1]} días, según el plan)` : "";

  return [
    {
      id: "que-gasta",
      titulo: "¿Qué gasta un crédito?",
      texto:
        "Cada mensaje que responde tu asistente: una respuesta normal es 1 crédito, y las que consultan la agenda o arman un cobro usan un poco más. " +
        "Lo que la IA no responde no gasta nada: ni los contactos que no contestan, ni los mensajes que contestas tú desde la bandeja. Por eso no hay límite de clientes.",
    },
    {
      id: "duracion",
      titulo: "¿Cuánto duran mis créditos?",
      texto:
        `Los créditos de tu plan valen durante el período que pagaste${periodos}, y lo que no uses no pasa al siguiente. ` +
        `Los de las recargas duran ${c.mesesDeLoComprado} meses y se gastan después de los del plan, así que no pierdes lo que compraste.`,
    },
    {
      id: "recarga",
      titulo: "¿Y si se me acaban antes?",
      texto:
        (creditosRecarga
          ? `Compras una recarga de ${miles(creditosRecarga)} créditos. Su precio depende de tu plan${preciosRecarga ? `: ${preciosRecarga}` : ""}. `
          : "Compras una recarga al precio de tu plan. ") +
        "Si cambias de plan, la recarga pasa a tener el precio del plan nuevo desde que empieza.",
    },
    {
      id: "recarga-automatica",
      titulo: "Recarga automática",
      texto:
        `Si la dejas encendida, cuando te quedan menos de ${miles(c.umbralRecargaCreditos)} créditos se compra sola la recarga de tu plan con tu tarjeta, ` +
        `con un tope mensual (de entrada, ${c.recargasDelTope} ${c.recargasDelTope === 1 ? "recarga" : "recargas"} al mes). La apagas o cambias el tope cuando quieras desde esta pantalla.`,
    },
    {
      id: "sin-cortes",
      titulo: "Tu asistente no se corta de golpe",
      texto:
        `Te avisamos cuando te quedan pocos créditos. Si llegas a cero tienes ${miles(c.graciaCreditos)} créditos de cortesía para alcanzar a recargar, ` +
        "y si también se terminan, tu asistente contesta con un mensaje de respaldo en vez de quedarse callado.",
    },
    {
      id: "renovacion",
      titulo: "Renovación",
      texto:
        `Al terminar tu período volvemos a cobrar tu plan con tu tarjeta y entra un cupo nuevo de créditos. Te avisamos ${c.diasAvisoRenovacion} días antes del cobro. ` +
        "Puedes apagar la renovación cuando quieras y sigues usando lo que ya pagaste hasta el final del período.",
    },
    {
      id: "cambio-de-plan",
      titulo: "Cambiar de plan",
      texto: "Lo pides desde esta pantalla y rige desde tu siguiente período: el que ya pagaste sigue igual hasta el final.",
    },
    {
      id: "whatsapp",
      titulo: "¿Los mensajes de WhatsApp están incluidos?",
      texto:
        "No. Meta los cobra directamente a tu cuenta de WhatsApp, con tu propio medio de pago. Conversia no los incluye ni los cobra: lo que pagas acá es la plataforma y la IA que atiende.",
    },
    {
      id: "precios",
      titulo: "Precios y contrato",
      texto: "Precios en pesos chilenos con IVA incluido. Sin contrato ni permanencia.",
    },
  ];
}
