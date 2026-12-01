-- M5 — EL TOKEN DEL ENLACE DE BAJA de los correos del ciclo de vida.
--
-- Todo correo no transaccional lleva un enlace para darse de baja, y ese enlace tiene que
-- funcionar donde la persona lo abra: en el teléfono, sin sesión, a veces meses después. Un
-- enlace de baja que caducó o que pide contraseña no es un enlace de baja — y lo que hace la
-- gente cuando no funciona es marcar «spam», que arrastra la reputación del dominio y con ella
-- los correos de cobro de todos los demás.
--
-- Es un token PROPIO y no un JWT por tres razones:
--   · no caduca (un JWT sí, y acá eso rompe el enlace justo cuando se usa);
--   · el worker que manda los correos no comparte la rutina de firma del API, y duplicar código
--     de firma es duplicar código de seguridad;
--   · es REVOCABLE: regenerarlo invalida los enlaces viejos, cosa que con un JWT exige una lista
--     de revocación.
--
-- `UNIQUE` para que la búsqueda por token use el índice y para que dos usuarios no puedan
-- compartirlo nunca. Nullable porque se crea la primera vez que hace falta: la mayoría de las
-- cuentas no recibe ningún correo no transaccional.
--
-- ADITIVA: una columna nueva, nullable. El código viejo la ignora.
--
-- Reversa: ALTER TABLE "users" DROP COLUMN "unsubscribe_token";

ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "unsubscribe_token" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "users_unsubscribe_token_key" ON "users"("unsubscribe_token");
