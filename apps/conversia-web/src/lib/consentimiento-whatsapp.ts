/**
 * M3.3 — EL TEXTO DEL CONSENTIMIENTO DE WHATSAPP.
 *
 * Es una copia del de `@conversia/types` (`TEXTO_CONSENTIMIENTO_WHATSAPP`), porque esta app se
 * despliega aparte y no comparte paquetes con el API. La copia es deliberada y está vigilada: hay
 * una prueba que compara las dos cadenas carácter por carácter.
 *
 * Por qué importa que sean idénticas: lo que vale ante un reclamo es **lo que la persona vio**, y
 * el servidor guarda SU versión del texto junto con la fecha. Si la pantalla dijera una cosa y el
 * servidor guardara otra, el registro de consentimiento no probaría nada — y sería peor que no
 * tenerlo, porque parece que sí.
 */
export const TEXTO_CONSENTIMIENTO_WHATSAPP =
  "Acepto que Conversia me contacte por WhatsApp para ayudarme a activar mi asistente.";
