/**
 * LAS INICIALES DE UN CLIENTE, como las escribiría una persona.
 *
 * Cuatro pantallas (Conversaciones, Clientes, Hoy y la ficha) tomaban las DOS PRIMERAS LETRAS
 * del nombre: «María José Contreras» salía «MA», «Jorge Muñoz» salía «JO». Así no se distingue
 * a nadie en una lista. Va acá, una sola vez, para que las cuatro digan lo mismo.
 *
 * - Una palabra → su inicial («Ana» → «A»).
 * - Dos o tres → primera y última («Jorge Muñoz» → «JM», «María José Contreras» → «MC»).
 * - Cuatro o más → primera y PENÚLTIMA: en Chile el nombre completo termina en los dos
 *   apellidos, y el que identifica es el paterno («María José Contreras Allende» → «MC», no
 *   «MA»).
 * - Sin letras (un teléfono que hace de nombre) → «#».
 */
export function iniciales(nombre: string | null | undefined): string {
  const palabras = (nombre ?? "")
    .trim()
    .split(/\s+/)
    .map((p) => p.match(/\p{L}/u)?.[0] ?? "")
    .filter(Boolean);
  if (palabras.length === 0) return (nombre ?? "").trim() ? "#" : "?";
  if (palabras.length === 1) return palabras[0]!.toLocaleUpperCase("es-CL");
  const segunda = palabras.length >= 4 ? palabras[palabras.length - 2]! : palabras[palabras.length - 1]!;
  return (palabras[0]! + segunda).toLocaleUpperCase("es-CL");
}
