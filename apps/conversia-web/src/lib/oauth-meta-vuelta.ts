/**
 * A qué pantalla vuelve `/oauth/meta` al terminar. La ruta la firmó la API dentro del `state`
 * (`retorno`), pero se vuelve a validar acá: solo rutas internas, sin `//` ni `..`. Sin ruta
 * válida, `/canales`, que es donde se conecta Instagram y Messenger. PURA.
 */
export function rutaDeVuelta(retorno: string | null | undefined, resultado: string): string {
  const r = typeof retorno === "string" && /^\/[A-Za-z0-9\-_/]*$/.test(retorno) && !retorno.startsWith("//") && !retorno.includes("..") ? retorno : "/canales";
  const valido = ["ok", "permisos", "error", "invalid", "denied"].includes(resultado) ? resultado : "error";
  return `${r}?meta=${valido}`;
}
