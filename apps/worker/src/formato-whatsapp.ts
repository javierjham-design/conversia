/**
 * EL TEXTO DEL BOT, CON EL FORMATO QUE ENTIENDE WHATSAPP.
 *
 * Los modelos escriben Markdown: `**negrita**`, `[Pagar aquí](https://…)`, `### Título`. WhatsApp
 * no es Markdown: la negrita es `*una*` sola, y lo demás se muestra TAL CUAL. En la prueba
 * funcional del 3-dic-2026 salieron 28 mensajes con `**` literales en 12 de 15 negocios, y un
 * link de pago escondido dentro de `[Pagar Membresía](…)`, que en el teléfono se lee como
 * corchetes y paréntesis pegados a una URL.
 *
 * Es determinista y conservador: solo toca patrones de Markdown inequívocos y nunca toca una URL
 * suelta. Instagram y Messenger no muestran ni la negrita de WhatsApp, pero un `*` solo se lee
 * mejor que dos.
 */
export function formatoWhatsapp(texto: string): string {
  if (!texto) return texto;
  return (
    texto
      // [texto](https://url) → "texto: https://url" (o solo la URL si el texto ES la URL)
      .replace(/\[([^\]\n]{1,120})\]\((https?:\/\/[^\s)]+)\)/g, (_m, t: string, u: string) => (t.trim() === u ? u : `${t.trim()}: ${u}`))
      // **negrita** / __negrita__ → *negrita*
      .replace(/\*\*([^*\n]+?)\*\*/g, "*$1*")
      .replace(/__([^_\n]+?)__/g, "_$1_")
      // ### Título → *Título*
      .replace(/^#{1,6}\s+(.+)$/gm, "*$1*")
      // Un link no termina en puntuación: «…token=abc.» deja el punto PEGADO al link. En la ronda
      // 4 de la prueba funcional (3-dic-2026) los tres cobros quedaron sin pagar porque el punto
      // del final de la frase viajó como parte del token. Se saca la puntuación que va justo
      // después de una URL, antes de un espacio o del final.
      .replace(/(https?:\/\/\S+?)[.,;:!?]+(?=\s|$)/g, "$1")
  );
}
