/**
 * LAS ETAPAS DEL CLIENTE EN CASTELLANO DE MOSTRADOR.
 *
 * Las etapas de una cuenta nueva se siembran con nombres de embudo de ventas («Nuevo lead»,
 * «Lead caliente», «Lead frío» — `DEFAULT_LEAD_STATUSES` en packages/types, compartido con
 * TuBot). Para el dueño de una peluquería «lead» no significa nada. Acá se traducen SOLO al
 * mostrarlas y SOLO si el negocio no las renombró: si el nombre guardado no es el de fábrica, es
 * el que el dueño eligió y se respeta tal cual. El `code` no se toca (lo usan los flujos y el bot).
 */

const DE_FABRICA: Record<string, { fabrica: string; claro: string }> = {
  new_lead: { fabrica: "Nuevo lead", claro: "Nuevo contacto" },
  hot_lead: { fabrica: "Lead caliente", claro: "Interesado" },
  cold_lead: { fabrica: "Lead frío", claro: "No interesado" },
};

export function nombreDeEtapa(etapa: { code: string; name: string } | null | undefined): string {
  if (!etapa) return "—";
  const t = DE_FABRICA[etapa.code];
  return t && etapa.name.trim() === t.fabrica ? t.claro : etapa.name;
}

/**
 * Las etapas que vale la pena ofrecer como filtro: las que TIENEN clientes (más la elegida,
 * para poder soltarla). Seis chips con un cero cada uno no filtran nada y empujan la lista hacia
 * abajo. Si ninguna tiene clientes, no hay fila de filtros.
 */
export function etapasParaFiltrar<T extends { code: string; count: number }>(etapas: T[], activa: string): T[] {
  return etapas.filter((e) => e.count > 0 || e.code === activa);
}
