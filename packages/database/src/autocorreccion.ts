/**
 * VIGILANTE V4 (ADR-26) — EL MOTOR DE LA AUTOCORRECCIÓN, compartido por el worker (servicios
 * atrasados, jobs transitorios, turnos sin responder, tokens caídos, IA degradada, colas atascadas)
 * y la API (worker sin latido: el worker no puede reiniciarse a sí mismo si está caído).
 *
 * Es una LISTA BLANCA cerrada: cada regla dice qué detecta, qué hace, cuántas veces puede hacerlo
 * en una ventana (tope) y cómo se verifica que resolvió. Cada acción —o la que se HABRÍA hecho—
 * queda en `ops_actions`.
 *
 *   - `VIGILANTE_AUTOFIX` distinto de "true" → EN SECO: registra lo que haría, sin hacerlo.
 *   - Tope alcanzado → no actúa; deja UNA fila «omitido_tope» por ventana.
 *   - Sin credenciales para actuar (p. ej. sin `RAILWAY_TOKEN`) → se degrada a ALERTA.
 *   - La acción falla, o pasado el plazo el problema sigue → alerta CRÍTICA con lo intentado.
 *
 * Las reglas de tipo «alerta» (IA degradada, cola atascada) no tocan nada: avisan, porque arreglarlas
 * es reponer una llave o decidir un costo, y eso es de una persona.
 */

export interface Hallazgo {
  target: string;
  reason: string;
}

export interface ReglaDeAutocorreccion {
  id: string;
  tipo: "accion" | "alerta";
  tope: { max: number; ventanaMs: number; porTarget: boolean };
  /** Cuánto esperar antes de mirar si la acción resolvió (solo acciones con `resuelto`). */
  verificarTrasMs?: number;
  detectar(): Promise<Hallazgo[]>;
  /** Hace la corrección (o manda la alerta, si es de tipo alerta). */
  actuar(h: Hallazgo): Promise<{ ok: boolean; detalle: string }>;
  /** Qué se habría hecho (para el registro en seco). */
  describir(h: Hallazgo): string;
  resuelto?(target: string): Promise<boolean>;
  /** `false` = faltan credenciales para actuar: la regla se degrada a alerta. */
  puedeActuar?(): boolean;
}

export type ResultadoDeAccion = "hecho" | "en_seco" | "fallo" | "omitido_tope" | "degradado_a_alerta" | "alerta";

export interface FilaDeAccion {
  rule: string;
  target: string;
  reason: string;
  result: ResultadoDeAccion;
  dryRun: boolean;
  detail: string | null;
  finishedAt: Date | null;
  verifyAt: Date | null;
}

export interface DepsDelMotor {
  /**
   * Acciones de la regla (y del target, si se pasa) desde `desde`, sin contar las «omitido_tope». Con
   * `soloReales`, sin contar las hechas EN SECO: al encender la autocorrección, lo que se anotó en seco
   * no le quita el cupo a la primera acción de verdad.
   */
  contar(rule: string, target: string | null, desde: Date, soloReales: boolean): Promise<number>;
  /** ¿Ya hay una fila «omitido_tope» de esta regla y target desde `desde`? */
  yaOmitido(rule: string, target: string, desde: Date): Promise<boolean>;
  registrar(fila: FilaDeAccion): Promise<void>;
  /** Acciones hechas con `verify_at` vencido y sin verificar. */
  pendientes(ahora: Date): Promise<Array<{ id: string; rule: string; target: string; detail: string | null }>>;
  marcar(id: string, resolved: boolean, escalada: boolean): Promise<void>;
  alertar(a: { summary: string; description: string; severity: "warning" | "critical"; dedupeKey: string }): Promise<void>;
  ahora(): number;
}

export interface ResumenDelMotor {
  hechas: number;
  enSeco: number;
  fallidas: number;
  omitidas: number;
  degradadas: number;
  alertas: number;
  resueltas: number;
  escaladas: number;
  errores: string[];
}

export async function correrAutocorreccion(reglas: ReglaDeAutocorreccion[], deps: DepsDelMotor, cfg: { autofix: boolean }): Promise<ResumenDelMotor> {
  const r: ResumenDelMotor = { hechas: 0, enSeco: 0, fallidas: 0, omitidas: 0, degradadas: 0, alertas: 0, resueltas: 0, escaladas: 0, errores: [] };
  const porId = new Map(reglas.map((x) => [x.id, x]));

  // 1. Verificar lo que se hizo antes: ¿resolvió? Si no, crítica con lo intentado.
  for (const p of await deps.pendientes(new Date(deps.ahora()))) {
    const regla = porId.get(p.rule);
    if (!regla?.resuelto) continue;
    try {
      const ok = await regla.resuelto(p.target);
      await deps.marcar(p.id, ok, !ok);
      if (ok) r.resueltas++;
      else {
        r.escaladas++;
        await deps.alertar({
          summary: `La autocorrección no resolvió: ${p.rule} (${p.target})`,
          description: `Se intentó: ${p.detail ?? p.rule}. Pasado el plazo el problema sigue. Hay que mirarlo a mano.`,
          severity: "critical",
          dedupeKey: `autocorreccion-escalada:${p.rule}`,
        });
      }
    } catch (e) {
      r.errores.push(`${p.rule}: ${(e as Error).message.slice(0, 120)}`);
    }
  }

  // 2. Detectar y actuar, regla por regla.
  for (const regla of reglas) {
    let hallazgos: Hallazgo[] = [];
    try {
      hallazgos = await regla.detectar();
    } catch (e) {
      r.errores.push(`${regla.id}: ${(e as Error).message.slice(0, 120)}`);
      continue;
    }
    for (const h of hallazgos) {
      const ahora = deps.ahora();
      const desde = new Date(ahora - regla.tope.ventanaMs);
      // En seco cuenta todo (lo anotado refleja lo que se habría hecho, tope incluido); actuando, solo lo real.
      const hechas = await deps.contar(regla.id, regla.tope.porTarget ? h.target : null, desde, cfg.autofix);
      const base = { rule: regla.id, target: h.target, reason: h.reason, finishedAt: new Date(ahora), verifyAt: null };
      if (hechas >= regla.tope.max) {
        if (!(await deps.yaOmitido(regla.id, h.target, desde))) {
          await deps.registrar({ ...base, result: "omitido_tope", dryRun: !cfg.autofix, detail: `Tope de ${regla.tope.max} cada ${Math.round(regla.tope.ventanaMs / 60_000)} min alcanzado.` });
          r.omitidas++;
        }
        continue;
      }
      if (regla.tipo === "alerta") {
        // Las alertas no tocan nada: salen también en seco.
        const res = await regla.actuar(h).catch((e) => ({ ok: false, detalle: (e as Error).message }));
        await deps.registrar({ ...base, result: "alerta", dryRun: false, detail: res.detalle.slice(0, 500) });
        r.alertas++;
        continue;
      }
      if (!cfg.autofix) {
        await deps.registrar({ ...base, result: "en_seco", dryRun: true, detail: `Haría: ${regla.describir(h)}`.slice(0, 500) });
        r.enSeco++;
        continue;
      }
      if (regla.puedeActuar && !regla.puedeActuar()) {
        await deps.alertar({ summary: `No puedo corregir solo: ${regla.id} (${h.target})`, description: `${h.reason}. Faltan las credenciales para actuar; habría hecho: ${regla.describir(h)}.`, severity: "warning", dedupeKey: `autocorreccion-degradada:${regla.id}:${h.target}` });
        await deps.registrar({ ...base, result: "degradado_a_alerta", dryRun: false, detail: `Sin credenciales: ${regla.describir(h)}`.slice(0, 500) });
        r.degradadas++;
        continue;
      }
      let res: { ok: boolean; detalle: string };
      try {
        res = await regla.actuar(h);
      } catch (e) {
        res = { ok: false, detalle: (e as Error).message.slice(0, 300) };
      }
      if (res.ok) {
        await deps.registrar({ ...base, result: "hecho", dryRun: false, detail: res.detalle.slice(0, 500), verifyAt: regla.resuelto && regla.verificarTrasMs ? new Date(ahora + regla.verificarTrasMs) : null });
        r.hechas++;
      } else {
        await deps.registrar({ ...base, result: "fallo", dryRun: false, detail: res.detalle.slice(0, 500) });
        r.fallidas++;
        await deps.alertar({ summary: `La autocorrección falló: ${regla.id} (${h.target})`, description: `${h.reason}. Se intentó: ${regla.describir(h)}. Error: ${res.detalle}`, severity: "critical", dedupeKey: `autocorreccion-fallo:${regla.id}` });
      }
    }
  }
  return r;
}

/**
 * Las dependencias del motor sobre `ops_actions` con el cliente ADMIN (la tabla es de la plataforma).
 * Las usan el worker y la API; cada uno pone su canal de alerta.
 */
export function depsDeRegistro(
  admin: {
    opsAction: {
      count(a: unknown): Promise<number>;
      findFirst(a: unknown): Promise<unknown>;
      create(a: unknown): Promise<unknown>;
      findMany(a: unknown): Promise<unknown>;
      update(a: unknown): Promise<unknown>;
    };
  },
  alertar: DepsDelMotor["alertar"],
): DepsDelMotor {
  return {
    ahora: () => Date.now(),
    contar: (rule, target, desde, soloReales) => admin.opsAction.count({ where: { rule, ...(target ? { target } : {}), startedAt: { gte: desde }, result: { not: "omitido_tope" }, ...(soloReales ? { dryRun: false } : {}) } }),
    yaOmitido: async (rule, target, desde) => !!(await admin.opsAction.findFirst({ where: { rule, target, result: "omitido_tope", startedAt: { gte: desde } }, select: { id: true } })),
    registrar: async (f) => void (await admin.opsAction.create({ data: f })),
    pendientes: (ahora) =>
      admin.opsAction.findMany({ where: { verifyAt: { lte: ahora }, resolved: null, result: "hecho" }, select: { id: true, rule: true, target: true, detail: true }, take: 100 }) as Promise<
        Array<{ id: string; rule: string; target: string; detail: string | null }>
      >,
    marcar: async (id, resolved, escalada) => void (await admin.opsAction.update({ where: { id }, data: { resolved, ...(escalada ? { escalatedAt: new Date() } : {}) } })),
    alertar,
  };
}

/** Las reglas de la API dependen de saber si el worker late: la MISMA clave que escribe el worker. */
export const WORKER_HEARTBEAT_KEY = "conversia:health:worker";

// ───────────────────────── Railway y GitHub ─────────────────────────

export interface DespliegueDeRailway {
  id: string;
  status: string;
  createdAt: string;
  commitHash: string | null;
}

/** Estados de un despliegue que todavía se está haciendo (no son un fallo, ni «atrasado»). */
export const DESPLIEGUE_EN_CURSO = new Set(["BUILDING", "DEPLOYING", "INITIALIZING", "QUEUED", "WAITING", "NEEDS_APPROVAL"]);

/**
 * Cliente mínimo de la API pública de Railway con un token de PROYECTO (cabecera
 * `Project-Access-Token`, docs.railway.com/reference/public-api). Solo lo que usa la autocorrección.
 * Railway puede responder 200 con `errors`: se revisa siempre.
 */
export class RailwayCliente {
  constructor(
    private token: string,
    private url = "https://backboard.railway.com/graphql/v2",
    private fetchImpl: typeof fetch = fetch,
  ) {}

  private async gql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    const res = await this.fetchImpl(this.url, {
      method: "POST",
      headers: { "Project-Access-Token": this.token, "content-type": "application/json" },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(15_000),
    });
    const json = (await res.json().catch(() => ({}))) as { data?: T; errors?: Array<{ message: string }> };
    if (json.errors?.length) throw new Error(`Railway: ${json.errors[0].message}`);
    if (!res.ok || !json.data) throw new Error(`Railway respondió ${res.status}`);
    return json.data;
  }

  async contexto(): Promise<{ projectId: string; environmentId: string }> {
    const d = await this.gql<{ projectToken: { projectId: string; environmentId: string } }>("query { projectToken { projectId environmentId } }");
    return d.projectToken;
  }

  async servicios(projectId: string): Promise<Array<{ id: string; name: string }>> {
    const d = await this.gql<{ project: { services: { edges: Array<{ node: { id: string; name: string } }> } } }>(
      "query($id: String!) { project(id: $id) { services { edges { node { id name } } } } }",
      { id: projectId },
    );
    return d.project.services.edges.map((e) => e.node);
  }

  async despliegues(input: { projectId: string; serviceId: string; environmentId: string }, first = 5): Promise<DespliegueDeRailway[]> {
    const d = await this.gql<{ deployments: { edges: Array<{ node: { id: string; status: string; createdAt: string; meta?: { commitHash?: string } | null } }> } }>(
      "query($input: DeploymentListInput!, $first: Int) { deployments(input: $input, first: $first) { edges { node { id status createdAt meta } } } }",
      { input, first },
    );
    return d.deployments.edges.map((e) => ({ id: e.node.id, status: e.node.status, createdAt: e.node.createdAt, commitHash: e.node.meta?.commitHash ?? null }));
  }

  /** Despliega un commit CONCRETO (el último de `main`): sin `commitSha` Railway redespliega el viejo. */
  async desplegarCommit(serviceId: string, environmentId: string, commitSha: string): Promise<string> {
    const d = await this.gql<{ serviceInstanceDeployV2: string }>(
      "mutation($serviceId: String!, $environmentId: String!, $commitSha: String!) { serviceInstanceDeployV2(serviceId: $serviceId, environmentId: $environmentId, commitSha: $commitSha) }",
      { serviceId, environmentId, commitSha },
    );
    return d.serviceInstanceDeployV2;
  }

  /** Reinicia un despliegue sin reconstruir. */
  async reiniciar(deploymentId: string): Promise<void> {
    await this.gql("mutation($id: String!) { deploymentRestart(id: $id) }", { id: deploymentId });
  }
}

/** El último commit de `main` en GitHub (el repo es público: sin token se lee igual). */
export async function cabezaDeMain(repo: string, opts: { token?: string; api?: string; fetchImpl?: typeof fetch } = {}): Promise<{ sha: string; fecha: number }> {
  const res = await (opts.fetchImpl ?? fetch)(`${opts.api ?? "https://api.github.com"}/repos/${repo}/commits/main`, {
    headers: { accept: "application/vnd.github+json", "user-agent": "conversia-vigilante", ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}) },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`GitHub respondió ${res.status}`);
  const j = (await res.json()) as { sha: string; commit?: { committer?: { date?: string } } };
  return { sha: j.sha, fecha: Date.parse(j.commit?.committer?.date ?? "") || 0 };
}

/**
 * ¿El servicio corre un commit atrás de `main`? PURA. Atrasado = el último despliegue en SUCCESS no
 * es el último commit de `main`, `main` tiene más de 30 min (un merge recién hecho se está
 * desplegando solo) y no hay un despliegue en curso.
 */
export function estaAtrasado(despliegues: DespliegueDeRailway[], cabeza: { sha: string; fecha: number }, ahora: number): { atrasado: boolean; desplegado: string | null; motivo: string } {
  const masNuevo = despliegues[0];
  const vivo = despliegues.find((d) => d.status === "SUCCESS");
  const desplegado = vivo?.commitHash ?? null;
  if (masNuevo && DESPLIEGUE_EN_CURSO.has(masNuevo.status)) return { atrasado: false, desplegado, motivo: "hay un despliegue en curso" };
  if (desplegado && desplegado === cabeza.sha) return { atrasado: false, desplegado, motivo: "al día" };
  if (ahora - cabeza.fecha < 30 * 60_000) return { atrasado: false, desplegado, motivo: "el último merge tiene menos de 30 min" };
  if (!desplegado) return { atrasado: true, desplegado, motivo: "ningún despliegue en SUCCESS con commit conocido" };
  return { atrasado: true, desplegado, motivo: `corre ${desplegado.slice(0, 8)} y main está en ${cabeza.sha.slice(0, 8)}` };
}

/** Lee el kill-switch: solo "true" actúa; cualquier otra cosa (o nada) es EN SECO. PURA. */
export function autofixEncendido(valor: string | undefined): boolean {
  return (valor ?? "").trim().toLowerCase() === "true";
}
