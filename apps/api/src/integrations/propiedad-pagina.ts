import type { PrismaService } from "../prisma.service";

/**
 * UNA PÁGINA DE FACEBOOK O CUENTA DE INSTAGRAM NO PUEDE QUEDAR EN DOS ORGANIZACIONES
 * (prelanzamiento, 12-dic-2026).
 *
 * `meta_assets` era único por organización: `connectPage` registraba la página aunque otra
 * organización ya la tuviera, y el worker le mandaba los DMs a la que la base devolviera primero.
 * WhatsApp ya tenía su chequeo (`assertChannelOwnership`); páginas e Instagram, no.
 *
 * El chequeo va con el cliente ADMIN (tiene que ver las otras organizaciones) y ANTES de suscribir
 * y de cualquier `upsert`. El índice único parcial `meta_assets_pagina_unica` es el candado para la
 * carrera de dos conexiones simultáneas que pasen las dos el chequeo.
 */
export const MENSAJE_PAGINA_TOMADA =
  "Esta página ya está conectada a otra cuenta. Si es tuya, desconéctala desde la otra cuenta o escríbenos y lo resolvemos.";

export interface DuenoAjeno {
  organizationId: string;
  kind: string;
  externalId: string;
}

/** ¿Otra organización tiene esta página (o su Instagram) HABILITADA? */
export async function duenoAjenoDeLaPagina(prisma: PrismaService, organizationId: string, pageId: string, igId: string | null): Promise<DuenoAjeno | null> {
  return prisma.admin.metaAsset.findFirst({
    where: {
      enabled: true,
      organizationId: { not: organizationId },
      OR: [{ kind: "page", externalId: pageId }, ...(igId ? [{ kind: "instagram", externalId: igId }] : [])],
    },
    select: { organizationId: true, kind: true, externalId: true },
  });
}

/**
 * Deja rastro en las DOS organizaciones sin nombrar a la otra: la que pidió sabe que la página está
 * tomada; la dueña, que alguien intentó conectarla (por si no fue ella).
 */
export async function registrarConflicto(prisma: PrismaService, orgQuePide: string, dueno: DuenoAjeno): Promise<void> {
  const que = dueno.kind === "instagram" ? "La cuenta de Instagram" : "La página";
  const eventos: Array<[string, string, string]> = [
    [orgQuePide, "warning", `${que} ${dueno.externalId} ya está conectada a otra cuenta: no se conectó.`],
    [dueno.organizationId, "warning", `Otra cuenta intentó conectar ${que.toLowerCase()} ${dueno.externalId}, que está conectada acá. Si no fuiste tú, no hace falta hacer nada.`],
  ];
  for (const [org, status, message] of eventos) {
    await prisma
      .withTenant(org, (tx) =>
        tx.integrationEvent.create({ data: { organizationId: org, provider: "meta_crm", type: "connection.page_conflict", status, message, payload: { externalId: dueno.externalId, kind: dueno.kind } as object } }),
      )
      .catch(() => undefined);
  }
}

/** ¿Es el choque de un índice único (Prisma P2002)? */
export function esChoqueDeUnicidad(e: unknown): boolean {
  return (e as { code?: unknown } | null)?.code === "P2002";
}
