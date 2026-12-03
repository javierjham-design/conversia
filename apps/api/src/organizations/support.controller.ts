import { BadRequestException, Body, Controller, Get, HttpException, HttpStatus, Post, Req } from "@nestjs/common";
import type { Request } from "express";
import { z } from "zod";
import { PrismaService } from "../prisma.service";
import { RateLimitService } from "../common/rate-limit";
import { requireContext } from "../tenancy/context";
import { avisarTicketAlEquipo, conCodigoUnico } from "./soporte-tickets";

const ticketSchema = z.object({
  subject: z.string().trim().max(120).optional(),
  message: z.string().trim().min(5, "Cuéntanos un poco más").max(4000),
  url: z.string().trim().max(300).optional(),
});

type ThreadMsg = { author: "user" | "team" | "agent"; body: string; at: string };

/**
 * Soporte in-app: el cliente reporta un problema desde el panel y queda visible
 * para el Super Admin (bandeja + correo), sin depender de que escriba por WhatsApp.
 */
@Controller("support")
export class SupportController {
  constructor(
    private prisma: PrismaService,
    private rateLimit: RateLimitService,
  ) {}

  @Post()
  async create(@Body() body: unknown, @Req() req: Request) {
    const ctx = requireContext();
    const parsed = ticketSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues.map((i) => i.message).join("; "));

    // Anti-spam: máx. 5 tickets cada 10 min por usuario.
    const rl = await this.rateLimit.custom(`rl:support:${ctx.userId ?? "anon"}`, 5, 600);
    if (!rl.allowed) throw new HttpException("Demasiados reportes seguidos. Espera unos minutos.", HttpStatus.TOO_MANY_REQUESTS);

    const user = ctx.userId
      ? await this.prisma.admin.user.findUnique({ where: { id: ctx.userId }, select: { email: true, name: true } })
      : null;

    const firstMsg: ThreadMsg = { author: "user", body: parsed.data.message, at: new Date().toISOString() };
    // B1 — el código ya no puede chocar: 6 dígitos, reservado contra TODA la tabla y, si igual
    // choca por una carrera, se reintenta la creación entera (no un 500 para el cliente).
    const ticket = await conCodigoUnico(this.prisma.admin, (code) =>
      this.prisma.withTenant(ctx.organizationId, (tx) =>
        tx.supportTicket.create({
          data: {
            organizationId: ctx.organizationId,
            userId: ctx.userId ?? null,
            email: user?.email ?? null,
            subject: parsed.data.subject || null,
            message: parsed.data.message,
            url: parsed.data.url || null,
            code,
            thread: [firstMsg] as object,
          },
        }),
      ),
    );

    void this.notify(ctx.organizationId, ticket, user, parsed.data).catch(() => undefined);
    return { ok: true, id: ticket.id, code: ticket.code };
  }

  /** Ticket ABIERTO del usuario (con su hilo) para el widget — retoma donde quedó. */
  @Get("active")
  async active() {
    const ctx = requireContext();
    return this.prisma.withTenant(ctx.organizationId, async (tx) => {
      const t = await tx.supportTicket.findFirst({
        where: { status: "open", ...(ctx.userId ? { userId: ctx.userId } : {}) },
        orderBy: { createdAt: "desc" },
        select: { id: true, code: true, subject: true, status: true, thread: true, createdAt: true },
      });
      return t ?? null;
    });
  }

  /** Crea o continúa el ticket abierto del usuario con un mensaje (persistencia server-side). */
  @Post("messages")
  async addMessage(@Body() body: unknown) {
    const ctx = requireContext();
    const parsed = z.object({ body: z.string().trim().min(1).max(4000) }).safeParse(body);
    if (!parsed.success) throw new BadRequestException("Mensaje requerido");
    const rl = await this.rateLimit.custom(`rl:supportmsg:${ctx.userId ?? "anon"}`, 30, 600);
    if (!rl.allowed) throw new HttpException("Demasiados mensajes seguidos. Espera un momento.", HttpStatus.TOO_MANY_REQUESTS);
    const user = ctx.userId ? await this.prisma.admin.user.findUnique({ where: { id: ctx.userId }, select: { email: true, name: true } }) : null;
    const now = new Date().toISOString();
    const out = await conCodigoUnico(this.prisma.admin, (code) =>
      this.prisma.withTenant(ctx.organizationId, async (tx) => {
        const open = await tx.supportTicket.findFirst({ where: { status: "open", ...(ctx.userId ? { userId: ctx.userId } : {}) }, orderBy: { createdAt: "desc" } });
        if (open) {
          const previo = (open.thread as unknown as ThreadMsg[]) ?? [];
          const thread = [...previo, { author: "user", body: parsed.data.body, at: now }];
          const t = await tx.supportTicket.update({ where: { id: open.id }, data: { thread: thread as object }, select: { id: true, code: true, status: true, thread: true } });
          // Solo vuelve a sonar si el equipo ya había contestado: diez mensajes seguidos del
          // cliente son UN caso esperando, no diez avisos.
          return { t, nuevo: false, volvioAEsperar: previo[previo.length - 1]?.author === "team" };
        }
        const t = await tx.supportTicket.create({
          data: {
            organizationId: ctx.organizationId,
            userId: ctx.userId ?? null,
            email: user?.email ?? null,
            message: parsed.data.body,
            code,
            thread: [{ author: "user", body: parsed.data.body, at: now }] as object,
          },
          select: { id: true, code: true, status: true, thread: true },
        });
        return { t, nuevo: true, volvioAEsperar: false };
      }),
    );
    // Un ticket nuevo, o uno que el equipo ya había respondido y el cliente reabre con un
    // mensaje: vuelve a la cola del equipo (al responder, la alarma se había apagado).
    if (out.nuevo || out.volvioAEsperar) {
      void this.notify(ctx.organizationId, out.t, user, { message: parsed.data.body }, out.nuevo ? undefined : "El cliente volvió a escribir en su caso").catch(() => undefined);
    }
    return out.t;
  }

  /** Tickets propios del tenant (para mostrar historial en el widget). */
  @Get("mine")
  mine() {
    const ctx = requireContext();
    return this.prisma.withTenant(ctx.organizationId, (tx) =>
      tx.supportTicket.findMany({
        orderBy: { createdAt: "desc" },
        take: 10,
        select: { id: true, code: true, subject: true, message: true, status: true, createdAt: true },
      }),
    );
  }

  /**
   * Aviso al equipo. Antes era SOLO un correo a `SUPPORT_NOTIFY_EMAIL` y, con esa variable vacía
   * (producción), volvía sin avisar a nadie. Ahora va siempre a la cola de excepciones de la
   * consola, y además por correo/webhook si están configurados (`soporte-tickets.ts`).
   */
  private async notify(
    orgId: string,
    ticket: { id: string; code: string | null },
    user: { email: string; name: string } | null,
    data: z.infer<typeof ticketSchema>,
    titulo?: string,
  ) {
    const org = await this.prisma.admin.organization.findUnique({ where: { id: orgId }, select: { name: true } }).catch(() => null);
    await avisarTicketAlEquipo(this.prisma.admin, {
      organizationId: orgId,
      organizacion: org?.name ?? null,
      ticketId: ticket.id,
      code: ticket.code ?? ticket.id,
      titulo: titulo ?? (data.subject ? `Soporte: ${data.subject}` : "Ticket de soporte desde el panel"),
      detalle: data.message,
      severidad: "warning",
      de: user ? { nombre: user.name, email: user.email } : null,
      origen: "formulario",
      url: data.url ?? null,
    });
  }
}
