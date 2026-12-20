/**
 * L1 (dic-2026) — LO QUE SE LE DICE AL DUEÑO CUANDO PULSA «APLICAR» EN UNA PROPUESTA DE CONVI.
 *
 * Las herramientas de Convi le contestan AL MODELO (a veces en JSON, a veces con instrucciones del tipo
 * «muéstrale al dueño…»). Una propuesta aplicada con un botón no pasa por el modelo —el dueño ya leyó y
 * dijo que sí; otra ronda de IA solo agregaría costo y una oportunidad de cambiar lo consentido—, así que
 * esto traduce cada resultado a una frase para el dueño. PURO.
 */

export type EstadoDelResultado = "hecho" | "fallo" | "reintentar";

export interface ResultadoParaElDueno {
  /** hecho: queda aplicada · fallo: vuelve a abierta y se dice por qué · reintentar: vuelve a abierta sin ser un error. */
  estado: EstadoDelResultado;
  reply: string;
}

const intentarJson = (t: string): Record<string, unknown> | null => {
  try {
    const j = JSON.parse(t);
    return j && typeof j === "object" ? (j as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

export function respuestaDeHerramienta(tool: string, out: { content: string; isError?: boolean }): ResultadoParaElDueno {
  const texto = String(out.content ?? "");

  if (tool === "publicarAsistente" && out.isError) {
    // LOS PRECIOS SON DEL DUEÑO: el servidor no publica con servicios en $0 o sin precio hasta que él los
    // confirme. Desde un botón no hay a quién preguntarle, así que se le pide en el chat.
    const lista = texto.match(/confirma los precios: (.+?)\. Los que están/)?.[1];
    if (lista) {
      return {
        estado: "reintentar",
        reply: `Antes de publicarlo, revisemos tus precios: ${lista}. Los que están en $0 el asistente los ofrecería gratis. Dime acá si están bien o cuáles cambio, y lo publico.`,
      };
    }
    return { estado: "fallo", reply: texto };
  }
  if (out.isError) return { estado: "fallo", reply: texto || "No pude hacerlo ahora mismo." };

  const j = intentarJson(texto);
  if (!j) return { estado: "hecho", reply: texto || "Listo." };

  switch (tool) {
    case "esperarPruebaReal":
      if (j.yaRespondio === true) return { estado: "hecho", reply: "¡Ya respondió! Tu asistente contestó la prueba. Mírala en la Bandeja y, si algo no te gustó, dímelo y lo ajusto." };
      if (j.sinNumero === true) return { estado: "reintentar", reply: "Todavía no veo tu WhatsApp conectado, así que no hay a qué escribirle. Conéctalo y vuelve a tocar «Revisar la prueba»." };
      return {
        estado: "reintentar",
        reply: `Todavía no veo ninguna respuesta. Escríbele desde tu celular personal${typeof j.numero === "string" && j.numero ? ` al ${j.numero}` : ""}, como si fueras un cliente, y vuelve a tocar «Revisar la prueba».`,
      };
    case "asignarAsistenteACanal":
      return j.asignado === true ? { estado: "hecho", reply: "Listo: el asistente quedó atendiendo tu WhatsApp. Los mensajes nuevos ya los contesta él." } : { estado: "fallo", reply: "No pude asignarlo al canal." };
    case "generarEnlaceDePago": {
      if (j.faltaElegirPlan === true && Array.isArray(j.planes)) {
        const planes = (j.planes as Array<Record<string, unknown>>).map((p) => `${p.nombre} ($${Number(p.precioClp ?? 0).toLocaleString("es-CL")}${p.dias ? `, ${p.dias} días` : ""})`).join(", ");
        return { estado: "reintentar", reply: `Tienes más de un plan para elegir: ${planes}. Dime cuál quieres y te preparo el enlace.` };
      }
      return { estado: "hecho", reply: "Aquí tienes el enlace para pagar. Se abre en la página segura de pago; nada se cobra hasta que lo confirmes ahí." };
    }
    default:
      return { estado: "hecho", reply: "Listo." };
  }
}
