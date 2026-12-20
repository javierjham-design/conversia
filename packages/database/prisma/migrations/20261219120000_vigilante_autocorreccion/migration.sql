-- VIGILANTE V4 (ADR-26, docs/DECISIONS.md) — REGISTRO DE LA AUTOCORRECCIÓN.
--
-- Cada acción automática de la lista blanca (redesplegar un servicio atrasado, reiniciar el worker sin
-- latido, reintentar un job con error transitorio, re-encolar un turno sin responder) y cada alerta de
-- las reglas que solo avisan queda en `ops_actions`: qué regla, sobre qué, por qué y con qué resultado.
-- Con VIGILANTE_AUTOFIX apagado (en seco) se registra lo que se HABRÍA hecho. El tope horario de cada
-- regla se cuenta sobre esta tabla, y `verify_at`/`resolved`/`escalated_at` dicen si la acción resolvió
-- o si hubo que escalar a crítico.
--
-- Es de la PLATAFORMA: sin organization_id (no hay datos de tenants; la conversación de un turno
-- re-encolado va como texto en `target`). ADITIVA. Aplicar ANTES de mergear.
--
-- Reversa:
--   DROP TABLE IF EXISTS "ops_actions";

-- CreateTable
CREATE TABLE "ops_actions" (
    "id" TEXT NOT NULL,
    "rule" TEXT NOT NULL,
    "target" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "result" TEXT NOT NULL,
    "dry_run" BOOLEAN NOT NULL DEFAULT false,
    "detail" TEXT,
    "started_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finished_at" TIMESTAMP(3),
    "verify_at" TIMESTAMP(3),
    "resolved" BOOLEAN,
    "escalated_at" TIMESTAMP(3),

    CONSTRAINT "ops_actions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ops_actions_rule_started_at_idx" ON "ops_actions"("rule", "started_at");

-- CreateIndex
CREATE INDEX "ops_actions_verify_at_idx" ON "ops_actions"("verify_at");

-- CreateIndex
CREATE INDEX "ops_actions_started_at_idx" ON "ops_actions"("started_at");

