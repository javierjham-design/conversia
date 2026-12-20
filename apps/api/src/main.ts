import "reflect-metadata";
import helmet from "helmet";
import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { getEnv, allowedOriginsOf } from "@conversia/config";
import { AppModule } from "./app.module";
import { AllExceptionsFilter } from "./common/all-exceptions.filter";
import { LIMITE_GENERAL, montarCuerposConArchivos } from "./common/body-limits";
import { motivoParaNoArrancarSinSecretoDePlataforma } from "./platform/platform.jwt";
import { QueueService } from "./queues";

async function bootstrap() {
  const env = getEnv();
  const sinSecretoDePlataforma = motivoParaNoArrancarSinSecretoDePlataforma(env);
  if (sinSecretoDePlataforma) throw new Error(sinSecretoDePlataforma);
  // rawBody: necesario para verificar la firma HMAC de los webhooks de Meta
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { rawBody: true });

  // Convi y los adjuntos de la bandeja reciben archivos en base64 (que infla 4/3): con el tope
  // de 2mb se rechazaban con un 413 crudo. Van ANTES del parser global y acotados a esas
  // rutas (ver `common/body-limits.ts`).
  montarCuerposConArchivos(app);

  // Límites de tamaño de cuerpo (anti-DoS por payloads gigantes) sin doble
  // parseo. 2mb: el import CSV de contactos admite hasta 10 000 filas por POST.
  app.useBodyParser("json", { limit: LIMITE_GENERAL });
  app.useBodyParser("urlencoded", { limit: "512kb", extended: false });

  // Detrás del proxy de Railway/Next: honra X-Forwarded-* (IP, proto)
  app.getHttpAdapter().getInstance().set("trust proxy", 1);

  // Cabeceras de seguridad. La API sólo devuelve JSON → CSP restrictiva.
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'none'"],
          frameAncestors: ["'none'"],
          baseUri: ["'none'"],
        },
      },
      hsts: { maxAge: 31536000, includeSubDomains: true, preload: true },
      referrerPolicy: { policy: "no-referrer" },
      crossOriginResourcePolicy: { policy: "same-site" },
    }),
  );

  // Con el Redis de las colas: cada 5xx suma al contador por hora del vigilante (ADR-26).
  app.useGlobalFilters(new AllExceptionsFilter(app.get(QueueService).connection));
  // CORS multi-marca: el panel de cada marca (TuBot y Conversia) debe poder llamar la API.
  // Para cada WEB_URL se permiten también el APEX y www del mismo dominio (hallazgo prod
  // 17-oct-2026: la landing/generador viven en conversia.cl y www.conversia.cl además de
  // app.conversia.cl, y sus fetch públicos quedaban bloqueados por CORS en silencio).
  // La expansión apex/www vive en `allowedOriginsOf` (@conversia/config) y NO está duplicada
  // acá a propósito: la misma lista decide qué orígenes acepta la verificación de passkeys.
  // Con dos listas separadas, agregar un host a una dejaría la otra rota EN SILENCIO — y del
  // lado de los passkeys el síntoma sería «el Face ID dejó de funcionar», sin ningún error.
  const corsOrigins = new Set<string>();
  for (const u of [env.WEB_URL, env.WEB_URL_CONVERSIA]) {
    for (const o of allowedOriginsOf(u)) corsOrigins.add(o);
  }
  app.enableCors({ origin: [...corsOrigins], credentials: true });

  // Railway/PaaS inyectan PORT; en local se usa API_PORT
  const port = Number(process.env.PORT ?? env.API_PORT);
  await app.listen(port, "0.0.0.0");
  console.log(`✔ API Conversia en puerto ${port} (${env.NODE_ENV})`);
}

void bootstrap();
