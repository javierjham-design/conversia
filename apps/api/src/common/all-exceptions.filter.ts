import { randomUUID } from "node:crypto";
import { ArgumentsHost, Catch, ExceptionFilter, HttpException, Logger } from "@nestjs/common";
import type { Request, Response } from "express";
import { getEnv } from "@conversia/config";
import { OPS_COUNTER_TTL_SECONDS, api5xxRedisKey } from "@conversia/types";

/** Lo mínimo de Redis que necesita el contador de 5xx (así la prueba no levanta un Redis). */
export type Contador5xx = { incr(key: string): Promise<unknown>; expire(key: string, seconds: number): Promise<unknown> };

/**
 * ¿Esta respuesta cuenta como 5xx para el vigilante? PURA.
 *
 * `/health/*` NO cuenta: cuando algo se cae, `/health/status` responde 503 a propósito para que el
 * monitor externo lo vea, y lo consulta cada minuto; contarlo sumaría 60 «errores» por hora que no
 * vio ningún cliente y taparía los que sí.
 */
export function cuentaComo5xx(status: number, path: string): boolean {
  return status >= 500 && !path.startsWith("/health");
}

/**
 * Filtro global de excepciones (ASVS 7.4 / API8:2023):
 * - HttpException conocidas (zod/negocio) → status y mensaje tal cual (seguros).
 * - Cualquier otro error → 500 genérico SIN stack trace ni detalle interno,
 *   con un errorId correlacionable con el log del servidor.
 * - Nunca filtra rutas internas, SQL ni secretos al cliente.
 * - Vigilante V1 (ADR-26): cada 5xx suma 1 al contador de la hora en Redis; el worker lo vuelca en
 *   `ops_metrics_hourly`. Best-effort: si Redis falla, la respuesta sale igual.
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private logger = new Logger("Exception");

  constructor(private readonly contador?: Contador5xx) {}

  private contar(status: number, req: Request): void {
    const path = (req.originalUrl ?? req.url ?? "").split("?")[0];
    if (!this.contador || !cuentaComo5xx(status, path)) return;
    const key = api5xxRedisKey(new Date());
    void this.contador
      .incr(key)
      .then(() => this.contador!.expire(key, OPS_COUNTER_TTL_SECONDS))
      .catch(() => undefined);
  }

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const req = ctx.getRequest<Request>();
    const requestId = (req.headers["x-request-id"] as string) ?? randomUUID();
    res.setHeader("x-request-id", requestId);

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const body = exception.getResponse();
      this.contar(status, req);
      return res.status(status).json(
        typeof body === "string" ? { statusCode: status, message: body, requestId } : { ...(body as object), requestId },
      );
    }

    // Error no controlado: log completo server-side, respuesta opaca al cliente
    const errorId = randomUUID();
    this.logger.error(
      `errorId=${errorId} requestId=${requestId} path=${req.method} ${(req.originalUrl ?? "").split("?")[0]} :: ${(exception as Error)?.message}`,
      getEnv().NODE_ENV === "production" ? undefined : (exception as Error)?.stack,
    );
    this.contar(500, req);
    return res.status(500).json({
      statusCode: 500,
      message: "Error interno del servidor",
      errorId,
      requestId,
    });
  }
}
