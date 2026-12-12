/**
 * LA BANDEJA NO MUESTRA EL HILO DE OTRA CONVERSACIÓN (recorrido QA, 12-dic-2026).
 *
 * Con clics rápidos A → B, las dos cargas del hilo quedaban en vuelo y la ÚLTIMA en llegar
 * pisaba a la otra: si la de A volvía después que la de B, la pantalla mostraba el hilo de A con
 * B seleccionada, y lo que el dueño respondía o etiquetaba caía en B mirando los mensajes de A.
 *
 * Regla: la respuesta de una carga se aplica SOLO si la conversación que se pidió sigue siendo
 * la seleccionada cuando llega. Devuelve si se aplicó.
 */
export async function cargarSiSigueSeleccionada<T>(
  id: string,
  seleccionada: () => string | null,
  pedir: (id: string) => Promise<T>,
  aplicar: (dato: T) => void,
): Promise<boolean> {
  const dato = await pedir(id);
  if (seleccionada() !== id) return false;
  aplicar(dato);
  return true;
}
