/**
 * /registro NO PIDE DOS VECES LO QUE YA SE ESCRIBIÓ EN /crear (recorrido QA, 12-dic-2026).
 *
 * El `draftToken` del generador viajaba hasta el registro, pero el nombre del negocio y el correo
 * llegaban vacíos: quien venía de armar su asistente los tenía que escribir otra vez, justo en el
 * paso donde más gente se cae. `GET /public/crear/:token` devuelve esos tres datos y esto decide
 * qué se precarga.
 */
export interface BorradorPublico {
  businessName?: string | null;
  email?: string | null;
  vertical?: string | null;
  materialized?: boolean;
}

/** Los campos a precargar, o `null` si no hay nada (sin borrador, o ya se usó para crear una cuenta). */
export function camposDesdeBorrador(b: BorradorPublico | null | undefined): { organizationName: string; email: string; vertical: string | null } | null {
  if (!b || b.materialized) return null;
  return {
    organizationName: (b.businessName ?? "").trim(),
    email: (b.email ?? "").trim(),
    vertical: (b.vertical ?? "").trim() || null,
  };
}
