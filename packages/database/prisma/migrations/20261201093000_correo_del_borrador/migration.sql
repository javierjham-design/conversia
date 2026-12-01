-- M5 — EL CORREO DEL BORRADOR, para recuperar a quien armó su bot y no se registró.
--
-- El generador de `/crear` deja armado un asistente que la persona prueba en el simulador. Una
-- parte se registra ahí mismo; otra parte cierra la pestaña y no vuelve — y hasta ahora no había
-- NADA con qué recuperarla, porque el borrador no guardaba ningún dato de contacto.
--
-- El campo es OPCIONAL a propósito. Pedir el correo antes de dejar probar el simulador baja la
-- cantidad de gente que llega a convencerse, que es justo lo que el generador viene a hacer. Se
-- pide con un «te mando tu asistente para que no lo pierdas», que es una razón de verdad para
-- darlo.
--
-- `recordatorios` guarda los hitos ya enviados (`2h`, `48h`) en la propia fila, igual que
-- `pending_purchases.utm.recordatorios`: así una segunda pasada del ciclo en la misma hora no
-- vuelve a escribir. Por decisión y no por ventana de tiempo — una ventana manda dos veces si el
-- ciclo corre dos veces el mismo día.
--
-- ADITIVA: dos columnas nuevas, las dos con valor por defecto o nullable. El código viejo las
-- ignora.
--
-- Reversa: ALTER TABLE "draft_sessions" DROP COLUMN "email", DROP COLUMN "recordatorios";

ALTER TABLE "draft_sessions" ADD COLUMN IF NOT EXISTS "email" TEXT;
ALTER TABLE "draft_sessions" ADD COLUMN IF NOT EXISTS "recordatorios" JSONB NOT NULL DEFAULT '[]';

-- Por `email` se busca al mandar los recordatorios, y la tabla crece con cada visita al
-- generador. Parcial: solo las filas que TIENEN correo, que son las únicas que se consultan.
CREATE INDEX IF NOT EXISTS "draft_sessions_email_idx" ON "draft_sessions"("email") WHERE "email" IS NOT NULL;
