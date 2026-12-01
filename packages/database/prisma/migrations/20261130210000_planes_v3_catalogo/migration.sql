-- CATÁLOGO v3 — planes prepagados de 30/60/90 días, recarga por plan y compra antes de la
-- cuenta (P1 de docs/PROMPT_PLANES_PREPAGO.md, decisión del dueño del 30-nov-2026).
--
-- ADITIVA en su totalidad: agrega dos columnas con default a `plans`, una columna opcional a
-- `message_packages` y una tabla nueva. El código viejo que esté corriendo sigue funcionando
-- —`period_days` nace en 30, que es lo que hoy está escrito a mano en tres lugares— así que
-- se puede aplicar ANTES de desplegar el código nuevo, que es el orden obligatorio: una
-- columna que el código espera y la base no tiene aborta la transacción de `withTenant`
-- entera y devuelve 500 en cascada.
--
-- Reversa:
--   ALTER TABLE "plans" DROP COLUMN "period_days", DROP COLUMN "highlight";
--   ALTER TABLE "message_packages" DROP COLUMN "plan_code";
--   DROP TABLE "pending_purchases";

-- ---------------------------------------------------------------------------------------
-- 1. El período del plan deja de ser un 30 escrito a mano.
-- ---------------------------------------------------------------------------------------
ALTER TABLE "plans" ADD COLUMN IF NOT EXISTS "period_days" INTEGER NOT NULL DEFAULT 30;
ALTER TABLE "plans" ADD COLUMN IF NOT EXISTS "highlight" BOOLEAN NOT NULL DEFAULT false;

-- Los planes legados con cadencia anual duran un año, no 30 días. Si no se rellenan acá, el
-- día que el motor recurrente empiece a leer `period_days` les cobraría doce veces al año.
-- El `interval` es el campo legado de cadencia y sigue siendo la única pista que hay.
UPDATE "plans" SET "period_days" = 365 WHERE "interval" = 'yearly' AND "period_days" = 30;

-- ---------------------------------------------------------------------------------------
-- 2. Una recarga pertenece a UN plan.
-- ---------------------------------------------------------------------------------------
-- Cada plan tiene su propia recarga de 400 créditos a su propio precio ($34.990 el mensual y
-- el bimestral, $24.990 el trimestral). Sin esta columna el precio de la recarga sería único
-- para todos y un cliente mensual compraría la recarga del trimestral a $24.990.
-- NULL en los packs legados: no pertenecen a ningún plan y se siguen comprando como hoy.
ALTER TABLE "message_packages" ADD COLUMN IF NOT EXISTS "plan_code" TEXT;

CREATE INDEX IF NOT EXISTS "message_packages_plan_code_idx"
  ON "message_packages"("plan_code");

-- ---------------------------------------------------------------------------------------
-- 3. Compra pagada antes de que exista la cuenta (se usa en P4).
-- ---------------------------------------------------------------------------------------
-- La tabla se crea ya en P1 para no hacer dos migraciones sobre lo mismo.
--
-- SIN `organization_id`, a propósito y por la misma razón que `draft_sessions` y
-- `webauthn_credentials`: la fila nace ANTES de que el tenant exista. `sql/setup.sql` y el
-- guard `verify-rls-coverage.ts` (que corre en CI) ponen y exigen política `tenant_isolation`
-- en toda tabla que tenga esa columna, y una política de tenant acá rechazaría el propio
-- checkout público — la app se conecta como `conversia_app`, sin BYPASSRLS, y una fila sin
-- organización no pasa el WITH CHECK. La alternativa (una política que deje ver las filas sin
-- organización) le mostraría a cualquier tenant el correo y el teléfono de todo el que pagó y
-- todavía no se registró. La columna que apunta a la cuenta ya creada se llama
-- `registered_org_id`, igual que `materialized_org_id` en `draft_sessions`.
--
-- El acceso es por `token` (32 bytes aleatorios) o por el webhook de la pasarela, nunca por
-- listado. `commerce_order` es UNIQUE: es lo que hace idempotente el webhook, que Flow
-- reintenta.
CREATE TABLE IF NOT EXISTS "pending_purchases" (
    "id" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "plan_code" TEXT NOT NULL,
    "amount_clp" INTEGER NOT NULL,
    "email" TEXT NOT NULL,
    "phone" TEXT,
    "business_name" TEXT,
    "vertical" TEXT,
    "auto_recharge" BOOLEAN NOT NULL DEFAULT false,
    "consent_text" TEXT,
    "ref" TEXT,
    "fbclid" TEXT,
    "ctwa_clid" TEXT,
    "utm" JSONB,
    "provider" TEXT NOT NULL DEFAULT 'flow',
    "provider_session_id" TEXT,
    "commerce_order" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "paid_at" TIMESTAMP(3),
    "registered_org_id" TEXT,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "pending_purchases_pkey" PRIMARY KEY ("id")
);

-- El token es la única llave con la que el comprador vuelve: tiene que ser único y es por
-- donde se busca la fila en cada paso (página de gracias, registro).
CREATE UNIQUE INDEX IF NOT EXISTS "pending_purchases_token_key"
  ON "pending_purchases"("token");

-- Idempotencia del webhook: Flow reintenta el mismo `commerceOrder` y el segundo aviso no
-- puede acreditar dos veces.
CREATE UNIQUE INDEX IF NOT EXISTS "pending_purchases_commerce_order_key"
  ON "pending_purchases"("commerce_order");

-- Las tres consultas que existen: el barrido diario de vencidos, el recordatorio de "pagaste
-- y no creaste la cuenta" y buscar por correo cuando alguien escribe a soporte.
CREATE INDEX IF NOT EXISTS "pending_purchases_status_idx" ON "pending_purchases"("status");
CREATE INDEX IF NOT EXISTS "pending_purchases_email_idx" ON "pending_purchases"("email");
CREATE INDEX IF NOT EXISTS "pending_purchases_expires_at_idx" ON "pending_purchases"("expires_at");
