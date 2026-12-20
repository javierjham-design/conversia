import { describe, expect, it, vi } from "vitest";
import { adquisicionNueva, etiquetarConversacionPagada, origenDelRef, type OrigenDelRef } from "../src/common/atribucion-origen";

// L2 (19-dic-2026) — de qué conversación del bot vendedor (y de qué campaña) vino la venta.

const VENDEDOR = "tubot/conversia-ventas";
const AHORA = new Date("2026-12-19T15:00:00Z");

function adminFalso(refs: Array<{ ref: string; organizationId: string; conversationId: string; contactId?: string | null; campaignId?: string | null; createdAt: Date }>) {
  const tags = new Map<string, { id: string }>();
  const asignaciones = new Set<string>();
  const admin = {
    attributionRef: { findUnique: async ({ where }: any) => refs.find((r) => r.ref === where.ref) ?? null },
    organization: { findFirst: async ({ where }: any) => (where.slug === "tubot" ? { id: "org-tubot" } : where.slug === "otra" ? { id: "org-otra" } : null) },
    tag: {
      upsert: async ({ where, create }: any) => {
        const k = `${where.organizationId_name.organizationId}/${where.organizationId_name.name}`;
        if (!tags.has(k)) tags.set(k, { id: `tag-${tags.size + 1}`, ...create });
        return tags.get(k)!;
      },
    },
    tagAssignment: {
      findUnique: async ({ where }: any) => {
        const w = where.organizationId_tagId_entityType_entityId;
        return asignaciones.has(`${w.organizationId}/${w.tagId}/${w.entityType}/${w.entityId}`) ? { id: "x" } : null;
      },
      create: async ({ data }: any) => {
        asignaciones.add(`${data.organizationId}/${data.tagId}/${data.entityType}/${data.entityId}`);
        return data;
      },
    },
  };
  return { admin: admin as never, asignaciones, tags };
}

const fila = (ref: string, extra: Partial<{ organizationId: string; createdAt: Date }> = {}) => ({
  ref,
  organizationId: "org-tubot",
  conversationId: "conv-1",
  contactId: "contacto-1",
  campaignId: "camp-C2",
  createdAt: new Date("2026-12-10T12:00:00Z"),
  ...extra,
});

describe("L2 — el ref se resuelve solo si vale", () => {
  it("un ref vigente del bot vendedor da su conversación, contacto y campaña", async () => {
    const { admin } = adminFalso([fila("abcd2345")]);
    expect(await origenDelRef(admin, "abcd2345", AHORA, VENDEDOR)).toMatchObject({
      ref: "abcd2345",
      vendedorOrgId: "org-tubot",
      conversationId: "conv-1",
      contactId: "contacto-1",
      campaignId: "camp-C2",
    });
  });

  it("mal formado: ni se consulta", async () => {
    const { admin } = adminFalso([fila("abcd2345")]);
    const espia = vi.spyOn((admin as any).attributionRef, "findUnique");
    for (const malo of [null, undefined, "", "ABCD2345", "abcd234", "abcd2345' OR 1=1"]) expect(await origenDelRef(admin, malo, AHORA, VENDEDOR)).toBeNull();
    expect(espia).not.toHaveBeenCalled();
  });

  it("que no existe: nada", async () => {
    const { admin } = adminFalso([]);
    expect(await origenDelRef(admin, "abcd2345", AHORA, VENDEDOR)).toBeNull();
  });

  it("vencido (más de 30 días): la venta ya no se le atribuye a esa conversación", async () => {
    const { admin } = adminFalso([fila("abcd2345", { createdAt: new Date("2026-11-10T12:00:00Z") })]);
    expect(await origenDelRef(admin, "abcd2345", AHORA, VENDEDOR)).toBeNull();
  });

  it("de OTRO tenant (no del bot vendedor configurado): no le atribuye ventas a nadie", async () => {
    const { admin } = adminFalso([fila("abcd2345", { organizationId: "org-otra" })]);
    expect(await origenDelRef(admin, "abcd2345", AHORA, VENDEDOR)).toBeNull();
  });

  it("sin bot vendedor configurado: nada", async () => {
    const { admin } = adminFalso([fila("abcd2345")]);
    expect(await origenDelRef(admin, "abcd2345", AHORA, "")).toBeNull();
  });
});

const ORIGEN: OrigenDelRef = { ref: "abcd2345", vendedorOrgId: "org-tubot", conversationId: "conv-1", contactId: "contacto-1", campaignId: "camp-C2", refCreadoEn: "2026-12-10T12:00:00.000Z" };
const PAGO = { referencia: "ORD-1", montoClp: 24_990, pagadoEn: "2026-12-19T15:00:00.000Z" };

describe("L2 — al pagar, la conversación de origen queda «pagado»", () => {
  it("etiqueta en el tenant VENDEDOR y emite tag.added (el disparador del flujo que ya existe)", async () => {
    const { admin, asignaciones } = adminFalso([]);
    const add = vi.fn(async () => undefined);
    expect(await etiquetarConversacionPagada(admin, { events: { add } } as never, ORIGEN, PAGO)).toBe(true);
    expect([...asignaciones]).toEqual(["org-tubot/tag-1/conversation/conv-1"]);
    expect(add).toHaveBeenCalledWith("emit", expect.objectContaining({ organizationId: "org-tubot", type: "tag.added", conversationId: "conv-1", data: expect.objectContaining({ tag: "pagado", referencia: "ORD-1" }) }));
  });

  it("idempotente: el segundo pago (o el reintento del webhook) no vuelve a disparar el flujo", async () => {
    const { admin } = adminFalso([]);
    const add = vi.fn(async () => undefined);
    await etiquetarConversacionPagada(admin, { events: { add } } as never, ORIGEN, PAGO);
    expect(await etiquetarConversacionPagada(admin, { events: { add } } as never, ORIGEN, { ...PAGO, referencia: "ORD-2" })).toBe(false);
    expect(add).toHaveBeenCalledTimes(1);
  });

  it("si otra réplica la etiquetó en el mismo instante (choque de llave), no emite dos veces", async () => {
    const { admin } = adminFalso([]);
    (admin as any).tagAssignment.create = async () => {
      throw Object.assign(new Error("unique"), { code: "P2002" });
    };
    const add = vi.fn();
    expect(await etiquetarConversacionPagada(admin, { events: { add } } as never, ORIGEN, PAGO)).toBe(false);
    expect(add).not.toHaveBeenCalled();
  });
});

describe("L2 — organizations.acquisition", () => {
  it("guarda el origen con la fuente, cuándo se registró y el pago", () => {
    const a = adquisicionNueva(null, ORIGEN, { registradoEn: "2026-12-19T14:00:00.000Z", pago: PAGO });
    expect(a).toMatchObject({ ref: "abcd2345", conversationId: "conv-1", campaignId: "camp-C2", fuente: "bot_vendedor", registradoEn: "2026-12-19T14:00:00.000Z", pago: PAGO });
  });

  it("el primer origen manda: volver por otro enlace no le cambia el dueño a la venta", () => {
    const primera = adquisicionNueva(null, ORIGEN, { registradoEn: "2026-12-19T14:00:00.000Z" });
    const otra = adquisicionNueva(primera, { ...ORIGEN, ref: "zzzz9999", conversationId: "conv-9" }, {});
    expect(otra).toMatchObject({ ref: "abcd2345", conversationId: "conv-1" });
  });

  it("el pago se guarda una vez: una renovación no lo pisa", () => {
    const pagada = adquisicionNueva(null, ORIGEN, { pago: PAGO });
    expect(adquisicionNueva(pagada, ORIGEN, { pago: { ...PAGO, referencia: "RENOVACION" } })).toMatchObject({ pago: PAGO });
  });
});
