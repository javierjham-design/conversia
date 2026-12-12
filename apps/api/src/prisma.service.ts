import { Injectable, OnModuleDestroy } from "@nestjs/common";
import { getAdminPrisma, getPrisma, leerComoTenant, withTenant, type Prisma, type PrismaClient, type TenantTx } from "@conversia/database";

@Injectable()
export class PrismaService implements OnModuleDestroy {
  /**
   * Cliente ADMIN (superusuario): SOLO operaciones de plataforma que cruzan
   * tenants por diseño (registro de organizaciones, login de usuarios
   * globales). Todo dato de tenant va por withTenant().
   */
  readonly admin = getAdminPrisma();

  withTenant<T>(orgId: string, fn: (tx: TenantTx) => Promise<T>): Promise<T> {
    return withTenant(orgId, fn);
  }

  /** Lecturas de tenant en una sola ida a la base (ver `leerComoTenant`). */
  leerComoTenant<T extends readonly Prisma.PrismaPromise<unknown>[]>(orgId: string, consultas: (db: PrismaClient) => readonly [...T]) {
    return leerComoTenant(orgId, consultas);
  }

  async onModuleDestroy() {
    await Promise.all([getPrisma().$disconnect(), this.admin.$disconnect()]);
  }
}
