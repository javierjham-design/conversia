import { Injectable, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { QueueService } from "../queues";
import { runLatido } from "./autocorreccion-latido";

/**
 * VIGILANTE V4 (ADR-26) — corre cada 30 s la regla «worker sin latido» (`autocorreccion-latido.ts`).
 * La primera, un minuto después de arrancar (al desplegar, el worker tarda en volver a latir).
 */
@Injectable()
export class AutocorreccionLatidoService implements OnModuleInit, OnModuleDestroy {
  private timers: ReturnType<typeof setTimeout>[] = [];

  constructor(private queues: QueueService) {}

  onModuleInit() {
    if (process.env.VITEST) return;
    const correr = () => void runLatido(this.queues.connection).catch((e) => console.error("autocorrección (latido):", (e as Error).message));
    const cada = setInterval(correr, 30_000);
    const primera = setTimeout(correr, 60_000);
    cada.unref?.();
    primera.unref?.();
    this.timers.push(cada, primera);
  }

  onModuleDestroy() {
    for (const t of this.timers) clearTimeout(t);
  }
}
