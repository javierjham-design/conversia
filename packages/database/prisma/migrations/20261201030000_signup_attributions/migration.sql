-- M1 — ATRIBUCIÓN DEL REGISTRO: de qué anuncio vino cada cuenta.
--
-- Sin esto no se puede saber qué campaña funciona ni cuánto cuesta un cliente por rubro, que es
-- la decisión que la pauta necesita todos los días. Y es información que se pierde para siempre
-- en el primer clic: cuando la persona vuelve mañana, el `fbclid` ya no está en la URL.
--
-- ADITIVA: crea una tabla nueva y no toca ninguna existente. El código viejo la ignora.
--
-- A DIFERENCIA de `pending_purchases`, esta tabla SÍ lleva `organization_id` y SÍ entra en RLS:
-- la fila nace junto con la organización y le pertenece. Por eso se le ponen aquí mismo la
-- política y los permisos, con la MISMA forma que el resto de las tablas de tenant — si se
-- dejaran para `sql/setup.sql`, el guard `verify-rls-coverage.ts` (que corre en CI) la vería sin
-- política y fallaría, y con razón: una tabla de tenant sin RLS es una tabla que cualquier tenant
-- puede leer.
--
-- Reversa: DROP TABLE "signup_attributions";

-- ---------------------------------------------------------------------------------------
-- El `fbc` del CLIC y el `event_id` del navegador en la compra sin cuenta.
-- ---------------------------------------------------------------------------------------
-- `pending_purchases` guardaba el `fbclid` crudo y el evento `Purchase` reconstruía el `fbc` con
-- la hora del PAGO. El formato de Meta lleva el timestamp del clic, así que ese identificador
-- sale con la hora equivocada: Meta lo acepta, la calidad de coincidencia baja y no hay ningún
-- error que lo explique. Ahora el navegador manda el `fbc` ya armado y `fbclid` queda como
-- respaldo de los enlaces que llegan sin pasar por la cookie.
ALTER TABLE "pending_purchases" ADD COLUMN IF NOT EXISTS "fbc" TEXT;
ALTER TABLE "pending_purchases" ADD COLUMN IF NOT EXISTS "browser_event_id" TEXT;

CREATE TABLE IF NOT EXISTS "signup_attributions" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "user_id" TEXT,
    "first_touch" JSONB,
    "last_touch" JSONB,
    "fbc" TEXT,
    "fbp" TEXT,
    "ref" TEXT,
    "client_ip" TEXT,
    "client_user_agent" TEXT,
    "vertical" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "signup_attributions_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "signup_attributions_organization_id_idx"
  ON "signup_attributions"("organization_id");

-- Por `ref` se busca cuando el bot vendedor pregunta «¿esta conversación acabó en una cuenta?».
CREATE INDEX IF NOT EXISTS "signup_attributions_ref_idx" ON "signup_attributions"("ref");

-- ---------------------------------------------------------------------------------------
-- RLS, igual que cualquier tabla de tenant.
-- ---------------------------------------------------------------------------------------
-- FORCE incluido: la RLS aplica incluso al dueño de la tabla (solo un superusuario o un rol con
-- BYPASSRLS la salta, y la app se conecta como `conversia_app`, que no lo tiene).
ALTER TABLE "signup_attributions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "signup_attributions" FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policy p
    JOIN pg_class c ON c.oid = p.polrelid
    WHERE c.relname = 'signup_attributions' AND p.polname = 'tenant_isolation'
  ) THEN
    EXECUTE 'CREATE POLICY tenant_isolation ON public.signup_attributions '
         || 'USING (organization_id = current_setting(''app.org_id'', true)) '
         || 'WITH CHECK (organization_id = current_setting(''app.org_id'', true))';
  END IF;
  -- Permisos del rol de aplicación, para que la tabla sirva desde el primer despliegue y no
  -- solo después de correr `setup.sql`. Se conceden los cuatro verbos, los MISMOS que
  -- `setup.sql` le da a toda tabla de tenant: restringirlos acá a SELECT+INSERT no duraría nada
  -- —`setup.sql` corre después y los vuelve a conceder—, y un candado que algo deshace es peor
  -- que no tenerlo, porque se cree puesto.
  --
  -- Que la atribución se escriba UNA sola vez lo garantiza el código (`guardarAtribucion` sale
  -- si ya hay fila para esa organización), con su propia prueba.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'conversia_app') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON public.signup_attributions TO conversia_app';
  END IF;
END $$;
