-- M3.1 / M3.2 — EL REGALO Y EL PLAZO DE LA PRUEBA PASAN AL CATÁLOGO.
--
-- Por qué hace falta una migración de datos y no basta el seed: el seed solo corre en entornos
-- nuevos. En producción el plan `conversia_v2_trial` existe SIN `features.signupGiftCredits`, y el
-- controlador lo tapaba con un `|| 30` escrito a mano. Al quitar ese respaldo —que es justo lo que
-- el encargo pide— la pantalla de créditos se queda SIN la barra de prueba: el cliente nuevo no ve
-- cuántos mensajes gratis le quedan.
--
-- Lo cazó una prueba real contra el stack levantado; con las 120 pruebas unitarias en verde.
--
-- NO ES UN CAMBIO DE PRECIO. El 30 es exactamente lo que ese plan regala hoy (lo decía el código),
-- así que esto hace que el dato COINCIDA con el comportamiento que ya está en producción. Lo mismo
-- el plazo: son los 7 días que el propio aviso de la prueba ya nombra («Estos 7 días queda en modo
-- copiloto»), ahora en el catálogo en vez de escritos en el worker.
--
-- IDEMPOTENTE y conservadora: solo escribe donde falta el dato. Si el dueño ya cargó otro valor,
-- no se toca — su número manda sobre el nuestro.
--
-- Reversa: UPDATE "plans" SET "features" = "features" - 'signupGiftCredits', "trial_days" = 0
--          WHERE "code" = 'conversia_v2_trial';

-- El regalo de bienvenida, solo si no está.
UPDATE "plans"
SET "features" = jsonb_set(COALESCE("features", '{}'::jsonb), '{signupGiftCredits}', '30'::jsonb)
WHERE "code" = 'conversia_v2_trial'
  AND ("features" -> 'signupGiftCredits') IS NULL;

-- El plazo de la prueba, solo si está en cero (que es «sin plazo», el valor de antes).
UPDATE "plans"
SET "trial_days" = 7
WHERE "code" = 'conversia_v2_trial'
  AND COALESCE("trial_days", 0) = 0;

-- El plan de prueba de CRÉDITOS: su regalo (200) ya viene del catálogo v3, pero el plazo es nuevo.
-- Se escribe acá también para que un entorno que ya sembró el v3 antes de esta etapa lo reciba sin
-- tener que volver a sembrar.
UPDATE "plans"
SET "trial_days" = 7
WHERE "code" = 'conversia_creditos_trial'
  AND COALESCE("trial_days", 0) = 0;
