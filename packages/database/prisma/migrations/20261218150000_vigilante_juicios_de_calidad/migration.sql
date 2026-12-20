-- VIGILANTE V2 (ADR-26, docs/DECISIONS.md) — JUICIOS DE CALIDAD DEL BOT.
--
-- Cada hora el worker toma una muestra de respuestas reales de los bots y un juez les pone banderas
-- (rúbrica en packages/agents/src/quality-rubric.ts). Una fila por mensaje juzgado: el único sobre
-- `message_id` hace que dos réplicas o dos pasadas no juzguen ni cobren lo mismo dos veces.
--
-- `cost_usd` es el costo de la PLATAFORMA (el juez nunca debita a un tenant). No se guarda el texto
-- de la conversación: el transcript se lee de `messages` cuando un super admin lo abre.
--
-- ADITIVA: una tabla nueva. El código viejo no la mira. Lleva `organization_id`, así que DESPUÉS de
-- esta migración hay que re-aplicar `sql/setup.sql` (RLS, política y FK). El worker y la consola la
-- usan con el cliente admin.
--
-- Reversa:
--   DROP TABLE IF EXISTS "bot_quality_reviews";

-- CreateTable
CREATE TABLE "bot_quality_reviews" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "conversation_id" TEXT NOT NULL,
    "message_id" TEXT NOT NULL,
    "agent_id" TEXT,
    "score" INTEGER NOT NULL,
    "flags" TEXT[],
    "motivo" TEXT NOT NULL,
    "sugerencia" TEXT,
    "judge_model" TEXT NOT NULL,
    "tokens" INTEGER NOT NULL DEFAULT 0,
    "cost_usd" DECIMAL(12,6) NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "bot_quality_reviews_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "bot_quality_reviews_message_id_key" ON "bot_quality_reviews"("message_id");

-- CreateIndex
CREATE INDEX "bot_quality_reviews_organization_id_created_at_idx" ON "bot_quality_reviews"("organization_id", "created_at");

-- CreateIndex
CREATE INDEX "bot_quality_reviews_created_at_idx" ON "bot_quality_reviews"("created_at");
