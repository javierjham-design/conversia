"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { AppShell } from "@/components/AppShell";
import { EncabezadoSeccion } from "@/components/EncabezadoSeccion";
import { api } from "@/lib/api";
import { leerRetorno, pagoConfirmado, type FacturaReciente, type Retorno } from "@/lib/cobros-retorno";
import { estaEnPrueba, planesParaCambiar, planesQueSeMuestran, textoDePrueba } from "@/lib/cobros-planes";
import { condicionesParaMostrar, fichasDePlanes, type CondicionesDeCobro } from "@/lib/cobros-ficha";
import { estadoDelTope } from "@/lib/recarga-tope";

/**
 * COBROS — la pantalla de dinero del cliente de Conversia (su plan, sus créditos y su
 * método de pago). Es también la pantalla de RETORNO de la pasarela: la API manda los
 * `successUrl`/`cancelUrl`/`urlReturn` de una org Conversia a `/cobros` (antes iban al
 * `/billing` de TuBot, que acá no existe → el cliente terminaba en un 404 después de
 * pagar). Lee:
 *   - `?pago=ok`        → volvió de pagar (lo confirma el webhook de la pasarela).
 *   - `?pago=cancelado` → abandonó el pago; no se le cobró nada.
 *   - `?card=1`         → volvió de registrar la tarjeta en Flow → confirma con la API.
 *
 * Flujo de tarjeta (mismo contrato que TuBot, apps/web/.../subscription-self-service.tsx):
 *   POST /billing/subscription/start {planCode, billingInterval} → {url, token}
 *   → guardamos el token en sessionStorage y vamos a la página segura de Flow
 *   → Flow devuelve a /cobros?card=1
 *   → POST /billing/subscription/confirm-card {token} → {registered}
 * Nunca pasan datos de tarjeta por acá: solo el token de la operación.
 */

// Estado de suscripción en español (es-CL), sin anglicismos técnicos. La API devuelve el
// estado en MAYÚSCULAS (TRIALING/ACTIVE/PAST_DUE/…) → se busca en minúsculas.
const SUB_ESTADO: Record<string, string> = {
  active: "activa",
  trialing: "en prueba",
  past_due: "pago pendiente",
  paused: "en pausa",
  suspended: "suspendida",
  canceled: "cancelada",
  cancelled: "cancelada",
  incomplete: "incompleta",
  unpaid: "impaga",
};
const subEstado = (s: string) => SUB_ESTADO[s.toLowerCase()] ?? s;

type MetaCostos = { mensajes: number; usd: number; clpAprox: number; clpPorUsd: number; porCategoria: Record<string, { mensajes: number; usd: number }>; desde: string };
type Medidor = { conversaciones: number; dias: number | null; creditosPorConversacion: number; base: "org" | "rubro" | "defecto"; frase: string; explicacion: string };
/** v3 — el período que el cliente ya pagó (30/60/90 días) y si su saldo llega al final. */
type Periodo = {
  inicio: string;
  fin: string;
  diasDelPeriodo: number;
  diaActual: number;
  diasRestantes: number;
  alcanzaHastaDia: number | null;
  faltanProyectados: number | null;
  llegaAlFin: boolean | null;
};
type Recomendacion = { que: "cambiar_plan" | "subir_tope"; porque: string; planCode?: string };
type Summary = { unit?: string; balance: number; included: number; consumed: number; byCategory: Record<string, number>; projected: number; pctUsed: number; over80: boolean; medidor?: Medidor; periodo?: Periodo | null; recomendacion?: Recomendacion | null };
type Me = {
  organization: { currency: string };
  /** La prueba gratis: cuándo termina y cuántos días le quedan (la manda /billing/me). */
  billing?: { trial?: { state?: string | null; endsAt?: string | null; daysLeft?: number | null } | null } | null;
  plan: { code: string; name: string; interval: string } | null;
  subscription: {
    status: string;
    periodEnd: string | null;
    interval: string;
    periodDays?: number | null;
    nextPlanCode?: string | null;
    renovacionAutomatica?: boolean;
  } | null;
  paymentMethod: { provider: string; brand: string | null; last4: string | null; autoChargeable?: boolean | null } | null;
  /** Pasarela con la que pagaría hoy esta cuenta ("flow" en Chile). */
  paymentProvider: string;
};
type Pkg = { code: string; name: string; credits: number; priceClp: number; priceUsd: number; bonoPct?: number };
type Plan = { code: string; name: string; priceClp: number; priceUsd: number; priceClpYearly: number | null; priceUsdYearly: number | null; custom: boolean; periodDays?: number | null; highlight?: boolean; isPublic?: boolean; recarga?: { code: string; name: string; credits: number; priceClp: number } | null; topeRecargaClp?: number | null; consentTexto?: string | null; consentTextVersion?: string; features?: Record<string, unknown> | null };
/** v3 — la recarga más barata del catálogo, si no es la del plan del cliente (la manda `/billing/wallet`). */
type RecargaMasBarata = { code: string; name: string; credits: number; priceClp: number; planName: string };

const CAT_LABEL: Record<string, string> = { utility: "Utilidad", authentication: "Autenticación", marketing: "Marketing", service: "Servicio", otro: "Otro" };

/** Token de la operación de registro de tarjeta mientras el cliente está en Flow. */
const CARD_TOKEN_KEY = "conversia_card_token";
function ssGet(k: string): string | null {
  try {
    return sessionStorage.getItem(k);
  } catch {
    return null; // modo privado / almacenamiento bloqueado
  }
}
function ssSet(k: string, v: string): void {
  try {
    sessionStorage.setItem(k, v);
  } catch {
    /* noop */
  }
}
function ssDel(k: string): void {
  try {
    sessionStorage.removeItem(k);
  } catch {
    /* noop */
  }
}

function barColor(pct: number): string {
  if (pct >= 100) return "var(--danger)";
  if (pct >= 80) return "var(--warn)";
  return "var(--ok)";
}

/** Aviso único de la pantalla (retorno de la pasarela, tarjeta, errores). */
type Aviso = { kind: "ok" | "info" | "warn" | "error"; text: string };
const AVISO_COLOR: Record<Aviso["kind"], string> = { ok: "var(--ok)", info: "var(--acc-txt)", warn: "var(--warn)", error: "var(--danger)" };

/**
 * El retorno de la pasarela se captura al CARGAR EL MÓDULO, no dentro de un efecto.
 *
 * Por qué: la pasarela devuelve al cliente con una navegación COMPLETA
 * (`/cobros?pago=ok`), y leer la URL recién en un efecto es frágil — si algo la limpia
 * antes, o si el subárbol se vuelve a montar después de que ya la limpiamos nosotros, el
 * aviso se pierde y el cliente queda mirando una pantalla que no le dice si pagó o no.
 * Eso es justamente lo que detectó la jornada G en CI: la región de estado quedaba vacía.
 * Al capturarlo acá queda fijado antes de que corra cualquier efecto.
 *
 * Solo aplica a navegaciones completas (que es como vuelve la pasarela); si alguien llega
 * a /cobros navegando dentro de la app, no hay retorno que leer.
 */
const RETORNO_AL_CARGAR: Retorno = typeof window === "undefined" ? null : leerRetorno(window.location.search);

export default function Cobros() {
  const [me, setMe] = useState<Me | null>(null);
  const [s, setS] = useState<Summary | null>(null);
  const [pkgs, setPkgs] = useState<Pkg[]>([]);
  const [plans, setPlans] = useState<Plan[]>([]);
  const [recargaMasBarata, setRecargaMasBarata] = useState<RecargaMasBarata | null>(null);
  /** Las condiciones de cobro, con los números que hace cumplir el servidor. */
  const [condiciones, setCondiciones] = useState<CondicionesDeCobro | null>(null);
  // v3 — NO HAY SELECTOR DE CADENCIA. El catálogo de Conversia son tres planes prepagados de
  // 30, 60 y 90 días: la duración se elige eligiendo el plan, no con un interruptor aparte.
  // Un «Mensual / Anual» encima de un Trimestral era, directamente, una pregunta sin sentido.
  // El valor se manda igual porque la API conserva la cadencia anual legada para TuBot.
  const interval = "monthly" as const;
  /**
   * v3 (§8 D6) — la casilla de recarga automática arranca MARCADA. Es legal con el texto
   * explícito, el monto y el tope a la vista y la confirmación por correo; lo que el SERNAC
   * mira mal son las casillas escondidas, no las visibles. Si el dueño la quiere desmarcada,
   * es cambiar el `?? true` de abajo por `?? false`.
   *
   * El servidor NO lo infiere: si esto no se manda, no se activa nada. Una pantalla con un
   * bug no puede terminar autorizando cobros a una tarjeta por omisión.
   */
  const [recargaAuto, setRecargaAuto] = useState<Record<string, boolean>>({});
  const quiereRecarga = (code: string) => recargaAuto[code] ?? true;
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [aviso, setAviso] = useState<Aviso | null>(null);

  const load = useCallback(async () => {
    const m = await api<Me>("/billing/me").catch((e) => {
      setError((e as Error).message);
      return null;
    });
    if (m) setMe(m);
    await Promise.all([
      api<Summary>("/billing/wallet/summary").then(setS).catch(() => {}),
      api<{ packages: Pkg[]; recargaMasBarata?: RecargaMasBarata | null }>("/billing/wallet")
        .then((r) => {
          setPkgs(r.packages);
          setRecargaMasBarata(r.recargaMasBarata ?? null);
        })
        .catch(() => {}),
      api<Plan[]>("/billing/plans").then(setPlans).catch(() => {}),
      api<CondicionesDeCobro>("/billing/condiciones").then(setCondiciones).catch(() => {}),
    ]);
  }, []);

  /**
   * Al volver de pagar, espera la confirmación de la pasarela y refresca la pantalla sola: el
   * plan pasa a activo y aparece el botón de recarga de SU plan sin que el cliente tenga que
   * recargar (dueño, 7-dic-2026). Cada 4 s, hasta ~1 minuto; la regla está en `pagoConfirmado`.
   */
  const montada = useRef(true);
  useEffect(() => {
    // Se vuelve a poner en true al montar: en desarrollo React monta, desmonta y vuelve a montar.
    montada.current = true;
    return () => {
      montada.current = false;
    };
  }, []);
  async function esperarConfirmacion() {
    const ultimaFactura = () =>
      api<{ invoices?: FacturaReciente[] }>("/billing/me")
        .then((m) => m.invoices?.[0] ?? null)
        .catch(() => null);
    const alVolver = await ultimaFactura();
    for (let intento = 0; intento <= 15 && montada.current; intento++) {
      if (intento > 0) await new Promise((r) => setTimeout(r, 4000));
      const ahora = intento === 0 ? alVolver : await ultimaFactura();
      if (pagoConfirmado(alVolver, ahora)) {
        await load();
        if (montada.current) setAviso({ kind: "ok", text: "Pago recibido y confirmado: tu plan y tus créditos ya están activos." });
        return;
      }
    }
    if (montada.current) {
      setAviso({
        kind: "warn",
        text: "Pago recibido, pero la pasarela todavía no nos lo confirma. Si el cobro se hizo, se activa solo: vuelve a abrir esta pantalla en unos minutos.",
      });
    }
  }

  // ───────────── Retorno de la pasarela (una sola vez por carga) ─────────────
  const retornoLeido = useRef(false);
  useEffect(() => {
    void load();
    if (retornoLeido.current) return;
    retornoLeido.current = true;
    const retorno = RETORNO_AL_CARGAR;
    if (!retorno) return;
    // Limpia la URL para que un refresco no repita el aviso ni la confirmación.
    window.history.replaceState(null, "", window.location.pathname);
    if (retorno === "tarjeta") {
      void confirmarTarjeta();
    } else if (retorno === "pago-ok") {
      setAviso({
        kind: "ok",
        text: "Pago recibido. Lo estamos confirmando con la pasarela: tu plan y tus créditos quedan activos en cuanto nos lo confirme (suele ser cuestión de segundos).",
      });
      void esperarConfirmacion();
    } else {
      setAviso({ kind: "warn", text: "Cancelaste el pago, así que no te cobramos nada. Puedes volver a intentarlo cuando quieras." });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load]);

  const currency = me?.organization.currency ?? "CLP";
  const money = (clpV: number, usdV: number) =>
    currency === "CLP" ? "$" + Math.round(clpV).toLocaleString("es-CL") : "US$" + Math.round(usdV).toLocaleString("en-US");

  /** Plan de pago vigente (el de prueba/gratis no está en el catálogo → no sirve para la tarjeta). */
  const planContratado = me?.plan && plans.some((p) => p.code === me.plan!.code && !p.custom) ? me.plan.code : null;
  const conFlow = me?.paymentProvider === "flow" || !!me?.paymentMethod;
  /** En la prueba gratis no hay nada que «renovar»: lo que corresponde es elegir un plan. */
  const enPrueba = estaEnPrueba(me, plans);
  /** Solo el catálogo vigente (más el plan que ya tiene, aunque esté retirado). */
  const planesVisibles = planesQueSeMuestran(plans, me?.plan?.code);
  /**
   * EL PLAN ELEGIDO. Las tarjetas son para ELEGIR; el texto de la recarga automática y el botón
   * de pago van UNA vez, debajo, con las cifras de ESE plan. Antes cada tarjeta traía su propio
   * párrafo legal con su casilla (tres veces casi el mismo texto, y cinco con los retirados), y
   * no se sabía cuál casilla iba con qué botón.
   */
  const [elegidoCode, setElegidoCode] = useState<string | null>(null);
  const elegido = planesVisibles.find((p) => p.code === elegidoCode && p.code !== me?.plan?.code && !p.custom) ?? null;
  /**
   * Lo que dice cada tarjeta de plan: créditos incluidos, vigencia, SU recarga (el precio cambia
   * con el plan) y el ahorro, con el mismo cálculo que la página pública. Solo en pesos: las
   * cifras de la recarga son en CLP (se cobra con Flow).
   */
  const fichas = currency === "CLP" ? fichasDePlanes(planesVisibles) : {};
  const fichaElegido = elegido ? fichas[elegido.code] : undefined;
  const condicionesLista = condicionesParaMostrar(condiciones, planesVisibles.filter((p) => p.isPublic !== false && !p.custom));
  /** Hay una operación de tarjeta en vuelo (abriendo Flow o confirmando el retorno). */
  const tarjetaEnCurso = busy === "card" || !!busy?.startsWith("card:");

  // ───────────── Registro de tarjeta (Flow) ─────────────

  async function confirmarTarjeta() {
    const token = ssGet(CARD_TOKEN_KEY);
    if (!token) {
      setAviso({
        kind: "warn",
        text: "Volviste del registro de tarjeta, pero no pudimos retomar la operación en este navegador. Si tu tarjeta quedó registrada la verás más abajo; si no, vuelve a intentarlo.",
      });
      return;
    }
    setBusy("card");
    setAviso({ kind: "info", text: "Estamos confirmando tu tarjeta…" });
    try {
      const r = await api<{ registered: boolean }>("/billing/subscription/confirm-card", { method: "POST", body: JSON.stringify({ token }) });
      ssDel(CARD_TOKEN_KEY);
      setAviso(
        r.registered
          ? {
              kind: "ok",
              text: "Tarjeta registrada ✔ Estamos procesando el primer cobro de tu plan. Se renovará solo en cada fecha y puedes cambiar la tarjeta cuando quieras.",
            }
          : { kind: "error", text: "No pudimos registrar tu tarjeta y no te cobramos nada. Revisa los datos o prueba con otra tarjeta." },
      );
      await load();
    } catch (e) {
      setAviso({ kind: "error", text: (e as Error).message });
    } finally {
      setBusy(null);
    }
  }

  /**
   * Activa el cobro automático: registra la tarjeta en la página segura de Flow (el token
   * de la operación queda en sessionStorage para confirmarlo al volver). Si la cuenta de
   * Flow todavía no tiene cobro automático —o no hay Flow configurado— no dejamos al
   * cliente sin poder pagar: cae al checkout de pago único.
   */
  async function registrarTarjeta(planCode: string) {
    setBusy("card:" + planCode);
    setError(null);
    try {
      const r = await api<{ url: string; token: string }>("/billing/subscription/start", {
        method: "POST",
        body: JSON.stringify({
          planCode,
          billingInterval: interval,
          autoRecharge: { enabled: quiereRecarga(planCode), consentTextVersion: plans.find((x) => x.code === planCode)?.consentTextVersion },
        }),
      });
      ssSet(CARD_TOKEN_KEY, r.token);
      setAviso({ kind: "info", text: "Te llevamos a la página segura de Flow para registrar tu tarjeta…" });
      window.location.href = r.url;
    } catch (e) {
      const m = (e as Error).message;
      if (/FLOW_NO_AUTO_CHARGE|Flow no est[áa] configurado/i.test(m)) {
        setAviso({ kind: "info", text: "El cobro automático todavía no está disponible: lo procesamos como un pago único." });
        await checkout(planCode);
        return;
      }
      setAviso({ kind: "error", text: m });
      setBusy(null);
    }
  }

  // ───────────── Checkout (pago único / mock en desarrollo) ─────────────

  async function checkout(planCode: string) {
    setBusy("plan:" + planCode);
    try {
      const r = await api<{ url?: string; mock?: boolean }>("/billing/checkout", {
        method: "POST",
        body: JSON.stringify({
          planCode,
          billingInterval: interval,
          autoRecharge: { enabled: quiereRecarga(planCode), consentTextVersion: plans.find((x) => x.code === planCode)?.consentTextVersion },
        }),
      });
      if (r.mock) {
        // Sin pasarela real (desarrollo): se confirma simulado, SIN cobro.
        await api("/billing/mock-confirm", { method: "POST", body: JSON.stringify({ planCode, billingInterval: interval }) });
        setAviso({ kind: "ok", text: "Pago de PRUEBA confirmado (no hubo cobro real). Tu plan quedó activo." });
        await load();
      } else if (r.url) {
        window.location.href = r.url;
      } else {
        setAviso({ kind: "error", text: "No pudimos abrir el pago. Inténtalo de nuevo en un momento." });
      }
    } catch (e) {
      setAviso({ kind: "error", text: (e as Error).message });
    } finally {
      setBusy(null);
    }
  }

  /** Puerta única de pago del plan: con Flow va por tarjeta (recurrente); si no, checkout. */
  function contratar(planCode: string) {
    setAviso(null);
    if (me?.paymentProvider === "flow") return void registrarTarjeta(planCode);
    return void checkout(planCode);
  }

  async function buyPackage(code: string) {
    setBusy("pkg:" + code);
    setAviso(null);
    try {
      const r = await api<{ url?: string; mock?: boolean }>("/billing/buy-package", { method: "POST", body: JSON.stringify({ code }) });
      if (r.mock) {
        await api("/billing/mock-confirm", { method: "POST", body: JSON.stringify({ planCode: `pkg:${code}` }) });
        setAviso({ kind: "ok", text: "Créditos acreditados (pago de PRUEBA, sin cobro real)." });
        await load();
      } else if (r.url) {
        window.location.href = r.url;
      } else {
        setAviso({ kind: "error", text: "No pudimos abrir el pago. Inténtalo de nuevo en un momento." });
      }
    } catch (e) {
      setAviso({ kind: "error", text: (e as Error).message });
    } finally {
      setBusy(null);
    }
  }

  /**
   * v3 — APAGAR O VOLVER A ENCENDER LA RENOVACIÓN AUTOMÁTICA.
   *
   * El endpoint existía desde siempre y NINGUNA pantalla lo llamaba, así que las páginas públicas
   * tenían prohibido decir «la cancelas cuando quieras» —lo vigilaba un test— porque habría sido
   * falso. Con el botón acá, la frase pasa a ser verdad.
   *
   * Cancelar NO corta nada hoy: el período que el cliente ya pagó sigue corriendo hasta el final
   * y sus créditos se siguen usando. Lo único que cambia es que al terminar no se vuelve a
   * cobrar. El texto lo dice así porque es lo que la gente teme al apretar «cancelar».
   */
  async function cambiarRenovacion(activar: boolean) {
    setBusy("renovacion");
    setAviso(null);
    try {
      // Las dos rutas ESCRITAS, no armadas con una plantilla: hay un guardián
      // (`textos-prohibidos.test.ts`) que detecta la existencia del botón buscando
      // `subscription/cancel` en el fuente, y con la URL interpolada no la encuentra — así que
      // las páginas públicas no podrían prometer «la cancelas cuando quieras». Además se lee
      // mejor: las dos rutas quedan a la vista.
      await api(activar ? "/billing/subscription/reactivate" : "/billing/subscription/cancel", { method: "POST" });
      setAviso({
        kind: "ok",
        text: activar
          ? "Listo: tu plan vuelve a renovarse automáticamente."
          : "Listo: no volveremos a cobrarte. Sigues usando tus créditos hasta que termine el período que ya pagaste.",
      });
      await load();
    } catch (e) {
      setAviso({ kind: "error", text: (e as Error).message });
    } finally {
      setBusy(null);
    }
  }

  /**
   * v3 — pedir otro plan para el PRÓXIMO período. Mandar el plan actual cancela el cambio: es
   * la forma natural de deshacerlo desde la pantalla, sin un botón aparte que haya que buscar.
   */
  async function cambiarProximoPlan(planCode: string) {
    if (!planCode) return;
    setBusy("next");
    setAviso(null);
    try {
      const r = await api<{ nextPlanCode: string | null; desde: string | null }>("/billing/subscription/next-plan", {
        method: "PUT",
        body: JSON.stringify({ planCode }),
      });
      setAviso({
        kind: "ok",
        text: r.nextPlanCode
          ? "Listo: desde tu próximo período pasas al plan nuevo. El período que ya pagaste no cambia."
          : "Cancelamos el cambio: sigues en tu plan actual.",
      });
      await load();
    } catch (e) {
      setAviso({ kind: "error", text: (e as Error).message });
    } finally {
      setBusy(null);
    }
  }

  function planPrice(p: Plan): number | null {
    if (p.custom) return null;
    return currency === "CLP" ? p.priceClp : p.priceUsd;
  }

  /** «por 30 días», «por 60 días»… Sale del plan, no de una cadencia elegida aparte. */
  function duracionDelPlan(p: Plan): string {
    const d = p.periodDays;
    if (!d || d <= 0) return "al mes";
    if (d === 30) return "por 30 días";
    return `por ${d} días`;
  }

  return (
    <AppShell>
      <main style={{ maxWidth: 860, margin: "0 auto", padding: "28px 20px 40px" }}>
        {/* Pantalla larga (saldo, packs, planes, tarjeta, recarga automática): el índice son
            atajos a lo que YA está en la página. A propósito no son pestañas que esconden:
            Convi resalta por `data-copilot` y un elemento dentro de una pestaña cerrada lo
            dejaría fallando en silencio. Cada atajo se muestra solo si su bloque existe —
            un enlace a un ancla que no está no lleva a ninguna parte. */}
        <EncabezadoSeccion
          ruta="/cobros"
          indice={[
            ...(s ? [{ id: "saldo", label: "Saldo" }] : []),
            ...(pkgs.length ? [{ id: "comprar", label: "Comprar" }] : []),
            ...(plans.length ? [{ id: "plan", label: enPrueba ? "Elegir plan" : "Mi plan" }] : []),
            ...(!enPrueba && me?.subscription?.periodEnd ? [{ id: "renovacion", label: "Renovación" }] : []),
            // En la prueba la recarga automática se elige al contratar (junto al botón de pago).
            ...(conFlow && !enPrueba ? [{ id: "recarga", label: "Recarga automática" }] : []),
            ...(conFlow ? [{ id: "pago", label: "Método de pago" }] : []),
            ...(condicionesLista.length ? [{ id: "condiciones", label: "Condiciones" }] : []),
          ]}
        />

        {/* Aviso del retorno de la pasarela / de la tarjeta. Siempre arriba y anunciado. */}
        <div aria-live="polite" role="status">
          {aviso ? (
            <div
              className="card"
              data-cobros-aviso={aviso.kind}
              style={{ padding: "14px 16px", marginBottom: 16, borderLeft: `4px solid ${AVISO_COLOR[aviso.kind]}`, display: "flex", gap: 12, alignItems: "flex-start" }}
            >
              <p style={{ margin: 0, fontSize: 14, flex: 1 }}>{aviso.text}</p>
              <button
                onClick={() => setAviso(null)}
                aria-label="Cerrar aviso"
                style={{ background: "none", border: "none", cursor: "pointer", color: "var(--ink-dim)", fontSize: 18, lineHeight: 1 }}
              >
                ×
              </button>
            </div>
          ) : null}
        </div>
        {error ? <p style={{ color: "var(--danger-txt)" }}>{error}</p> : null}

        {/* Créditos */}
        {s ? (
          <div className="card" id="saldo" style={{ padding: 22, marginBottom: 16 }}>
            <p className="text-dim" style={{ margin: 0, fontSize: 13 }}>{s.unit === "conversation" ? "Conversaciones disponibles" : "Créditos disponibles"}</p>
            <p className="display" style={{ margin: "4px 0 6px", fontSize: 40 }}>{s.balance.toLocaleString("es-CL")}</p>
            {/* CRE 3 — EL MEDIDOR, la misma traducción que se ve en Inicio y que usa el
                copiloto: un saldo en créditos no significa nada hasta decirle a cuántas
                conversaciones y cuántos días equivale a SU ritmo. La explicación de dónde
                sale el número va visible, no escondida en un tooltip: una estimación que no
                se puede auditar es una cifra que el dueño no va a creer. */}
            {s.medidor ? (
              <div style={{ margin: "0 0 14px" }}>
                <p style={{ margin: 0, fontSize: 14.5 }}>
                  ≈ <b style={{ fontVariantNumeric: "tabular-nums" }}>{s.medidor.conversaciones.toLocaleString("es-CL")}</b> conversaciones
                  {s.medidor.dias != null && s.medidor.dias > 0 ? <> · ≈ <b style={{ fontVariantNumeric: "tabular-nums" }}>{s.medidor.dias.toLocaleString("es-CL")}</b> días a tu ritmo</> : null}
                </p>
                <p className="text-dim" style={{ margin: "3px 0 0", fontSize: 12 }}>{s.medidor.explicacion}</p>
              </div>
            ) : null}
            {s.included > 0 ? (
              <>
                <div style={{ height: 10, borderRadius: 999, background: "var(--acc-dim)", overflow: "hidden" }}>
                  <div style={{ height: "100%", width: `${Math.min(100, s.pctUsed)}%`, background: barColor(s.pctUsed) }} />
                </div>
                {/* v3 — EL PERÍODO, no «este mes». El cliente paga 30, 60 o 90 días de una
                    vez, así que «consumidos 530 de 1.200 este mes» era directamente falso para
                    un trimestral: ese saldo es de tres meses. Y lo único que quiere saber es si
                    le alcanza hasta el final de lo que YA pagó. */}
                <p className="text-dim" style={{ fontSize: 13, margin: "8px 0 0" }}>
                  Consumidos {s.consumed.toLocaleString("es-CL")} de {s.included.toLocaleString("es-CL")}
                  {s.periodo ? ` en este período de ${s.periodo.diasDelPeriodo} días` : " este mes"} ({s.pctUsed}%)
                </p>
                {s.periodo ? (
                  <p style={{ fontSize: 13.5, margin: "6px 0 0" }}>
                    Día <b style={{ fontVariantNumeric: "tabular-nums" }}>{s.periodo.diaActual}</b> de {s.periodo.diasDelPeriodo}
                    {s.periodo.alcanzaHastaDia != null ? (
                      <>
                        {" · "}
                        {s.periodo.llegaAlFin ? (
                          <span style={{ color: "var(--ok-txt)" }}>a este ritmo te alcanza hasta el final</span>
                        ) : (
                          <span style={{ color: "var(--danger-txt)" }}>
                            a este ritmo te alcanza hasta el día <b>{s.periodo.alcanzaHastaDia}</b>
                          </span>
                        )}
                      </>
                    ) : null}
                  </p>
                ) : null}
                {/* QUÉ CONVIENE HACER. Solo aparece cuando de verdad falta saldo para llegar al
                    fin del período, y el texto lo redacta el SERVIDOR con los precios vivos del
                    catálogo: escrito acá, cada cambio de precio dejaría la pantalla mintiendo. */}
                {s.recomendacion ? (
                  <div className="card" data-cobros-recomendacion={s.recomendacion.que} style={{ padding: "12px 14px", marginTop: 12, borderLeft: "4px solid var(--acc)" }}>
                    <p style={{ margin: 0, fontSize: 13.5 }}>{s.recomendacion.porque}</p>
                    <a href={s.recomendacion.que === "cambiar_plan" ? "#renovacion" : "#recarga"} style={{ fontSize: 13, fontWeight: 600, display: "inline-block", marginTop: 8 }}>
                      {s.recomendacion.que === "cambiar_plan" ? "Cambiar de plan" : "Revisar el tope de recargas"}
                    </a>
                  </div>
                ) : null}
              </>
            ) : (
              <p className="text-dim" style={{ fontSize: 13, margin: 0 }}>Consumidos este mes: {s.consumed.toLocaleString("es-CL")}</p>
            )}
            {Object.keys(s.byCategory).length ? (
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 14 }}>
                {Object.entries(s.byCategory).map(([cat, n]) => (
                  <span key={cat} className="text-dim" style={{ fontSize: 12, padding: "4px 10px", borderRadius: 999, border: "1px solid var(--line)" }}>{CAT_LABEL[cat] ?? cat}: {n.toLocaleString("es-CL")}</span>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}

        {/* Comprar créditos */}
        {pkgs.length ? (
          <>
            <h2 className="display" id="comprar" style={{ fontSize: 18, margin: "22px 0 4px" }} data-copilot="comprar-creditos">Comprar créditos</h2>
            {/* La recarga es la de SU plan, y el precio cambia con el plan: dicho, no supuesto. */}
            <p className="text-dim" style={{ fontSize: 13, margin: "0 0 12px" }}>
              {s?.unit === "credit" ? "Esta es la recarga de tu plan: su precio depende del plan que tengas." : "Saldo adicional para tu cuenta."}
              {recargaMasBarata && currency === "CLP" ? (
                <> Con el plan {recargaMasBarata.planName} la recarga de {recargaMasBarata.credits.toLocaleString("es-CL")} créditos cuesta {money(recargaMasBarata.priceClp, 0)}.</>
              ) : null}
            </p>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))", gap: 12 }}>
              {pkgs.map((p) => (
                <div key={p.code} className="card" style={{ padding: 18, display: "flex", flexDirection: "column" }}>
                  <p style={{ margin: 0, fontWeight: 700, fontSize: 15 }}>{p.name}</p>
                  <p className="display" style={{ margin: "6px 0 0", fontSize: 24 }}>{p.credits.toLocaleString("es-CL")}</p>
                  {/* §1 — el bono lo manda el servidor YA CALCULADO desde el precio y los
                      créditos. Es la misma cifra que la página pública, porque sale del mismo
                      cálculo y no de un número escrito en cada pantalla. */}
                  {(p.bonoPct ?? 0) > 0 ? (
                    <p style={{ fontSize: 12, fontWeight: 700, color: "var(--ok-txt)", margin: "2px 0 0" }}>+{p.bonoPct}% de créditos extra</p>
                  ) : null}
                  <p className="text-dim" style={{ fontSize: 12, margin: "0 0 12px" }}>
                    créditos · {money(p.priceClp, p.priceUsd)} · IVA incluido
                    {s?.unit === "credit" && condiciones ? ` · duran ${condiciones.mesesDeLoComprado} meses` : ""}
                  </p>
                  <button className="btn-accent" onClick={() => buyPackage(p.code)} disabled={busy === "pkg:" + p.code} style={{ marginTop: "auto", opacity: busy === "pkg:" + p.code ? 0.6 : 1 }}>
                    {busy === "pkg:" + p.code ? "Abriendo pago…" : "Comprar"}
                  </button>
                </div>
              ))}
            </div>
          </>
        ) : null}

        {/* Plan */}
        {plans.length ? (
          <>
            <div id="plan" data-copilot="plan" style={{ margin: "28px 0 12px" }}>
              <h2 className="display" style={{ fontSize: 18, margin: 0 }}>{enPrueba ? "Elige tu plan" : "Plan"}</h2>
              {/* En la prueba ESTO es lo que hay que hacer: no hay nada que «renovar» (antes se
                  le prometía volver a cobrarle la «Prueba», un plan de $0). */}
              {enPrueba ? (
                <p data-cobros-prueba style={{ margin: "6px 0 0", fontSize: 14, lineHeight: 1.5 }}>{textoDePrueba(me)}</p>
              ) : null}
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 12 }}>
              {planesVisibles.map((p) => {
                const current = me?.plan?.code === p.code;
                const price = planPrice(p);
                const unavailable = !p.custom && (price == null || price <= 0);
                const esElegido = elegido?.code === p.code;
                // El destacado del catálogo (`highlight`, hoy el Trimestral) se ve: la API lo
                // marcaba y la pantalla lo ignoraba.
                const destacado = Boolean(p.highlight) && !current;
                const ficha = p.custom ? undefined : fichas[p.code];
                const ventaja = ficha ? [ficha.porMes, ficha.ahorro].filter(Boolean).join(" · ") : "";
                return (
                  <div
                    key={p.code}
                    className="card"
                    data-copilot={`cobros-plan-${p.code}`}
                    data-plan-destacado={destacado ? "1" : undefined}
                    style={{
                      padding: 18,
                      display: "flex",
                      flexDirection: "column",
                      border: current || esElegido || destacado ? "none" : undefined,
                      boxShadow: current || esElegido ? "inset 0 0 0 2px var(--acc)" : destacado ? "inset 0 0 0 1.5px var(--acc)" : undefined,
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <p style={{ margin: 0, fontWeight: 700, fontSize: 16 }}>{p.name}</p>
                      {current ? <span style={{ fontSize: 11, fontWeight: 700, color: "var(--acc-txt)", background: "var(--acc-dim)", borderRadius: 999, padding: "2px 8px" }}>Actual</span> : null}
                      {destacado ? <span style={{ fontSize: 11, fontWeight: 700, color: "var(--acc-ink)", background: "var(--acc)", borderRadius: 999, padding: "2px 8px" }}>Más conveniente</span> : null}
                    </div>
                    <p className="display" style={{ margin: "8px 0 0", fontSize: 24 }}>{p.custom ? "A medida" : price != null && price > 0 ? money(p.priceClp === 0 ? 0 : price, price) : "—"}</p>
                    <p className="text-dim" style={{ fontSize: 12, margin: "2px 0 0" }}>{p.custom ? "según tu caso" : ficha ? ficha.duracion : duracionDelPlan(p)}</p>
                    {ventaja ? (
                      <p style={{ fontSize: 12.5, fontWeight: 600, color: "var(--ok-txt)", margin: "4px 0 0" }}>{ventaja.charAt(0).toUpperCase() + ventaja.slice(1)}</p>
                    ) : null}
                    {/* LO QUE INCLUYE. Antes la tarjeta decía nombre, precio y «por 30 días»: ni
                        los créditos, ni cuánto dura cada uno, ni el precio de SU recarga, que es
                        distinto en cada plan (6-dic-2026). */}
                    {ficha ? (
                      <ul data-cobros-ficha={p.code} style={{ listStyle: "none", padding: 0, margin: "12px 0 0", display: "grid", gap: 7, fontSize: 13, lineHeight: 1.4 }}>
                        {ficha.lineas.map((linea) => (
                          <li key={linea} style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
                            <span aria-hidden style={{ color: "var(--acc-txt)", fontWeight: 700, flexShrink: 0 }}>✓</span>
                            <span>{linea}</span>
                          </li>
                        ))}
                      </ul>
                    ) : null}
                    <div style={{ marginTop: "auto", paddingTop: 16 }}>
                      {current ? (
                        <button disabled className="btn-accent" style={{ width: "100%", opacity: 0.5, cursor: "default" }}>Tu plan</button>
                      ) : p.custom ? (
                        <a href="/conversaciones" className="btn-accent" style={{ display: "block", textAlign: "center", textDecoration: "none" }}>Hablar con nosotros</a>
                      ) : (
                        <button
                          className={esElegido ? "btn-accent" : "btn"}
                          data-copilot={`cobros-elegir-${p.code}`}
                          aria-pressed={esElegido}
                          onClick={() => {
                            setElegidoCode(p.code);
                            // En el teléfono el bloque de pago queda abajo de las tres tarjetas.
                            setTimeout(() => document.getElementById("contratar")?.scrollIntoView({ behavior: "smooth", block: "nearest" }), 30);
                          }}
                          disabled={unavailable}
                          style={{ width: "100%", opacity: unavailable ? 0.5 : 1 }}
                        >
                          {unavailable ? "Sin precio" : esElegido ? "Elegido ✓" : `Elegir ${p.name}`}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            {/* EL PAGO, UNA SOLA VEZ, con las cifras del plan elegido. El texto de la recarga lo
                redacta el SERVIDOR (`consentTexto`) y acá solo se muestra: es el que se guarda al
                aceptar, con el monto y el tope de ESTE plan. */}
            {elegido ? (
              <div className="card" id="contratar" data-copilot="cobros-contratar" style={{ padding: 18, marginTop: 12, borderLeft: "4px solid var(--acc)" }}>
                <p style={{ margin: "0 0 12px", fontSize: 14.5 }}>
                  Vas a contratar el plan <b>{elegido.name}</b>: <b>{money(elegido.priceClp, elegido.priceUsd)}</b> {duracionDelPlan(elegido)}.
                </p>
                {fichaElegido ? (
                  <p className="text-dim" style={{ margin: "-6px 0 12px", fontSize: 13 }} data-cobros-contratar-incluye>
                    {fichaElegido.resumen}
                  </p>
                ) : null}
                {elegido.consentTexto ? (
                  <label style={{ display: "flex", gap: 10, alignItems: "flex-start", fontSize: 13, cursor: "pointer", margin: "0 0 14px", minHeight: 40 }}>
                    <input
                      type="checkbox"
                      checked={quiereRecarga(elegido.code)}
                      onChange={(e) => setRecargaAuto((prev) => ({ ...prev, [elegido.code]: e.target.checked }))}
                      data-copilot={`cobros-consent-recarga-${elegido.code}`}
                      style={{ marginTop: 2, width: 18, height: 18, flexShrink: 0 }}
                    />
                    <span className="text-dim">{elegido.consentTexto}</span>
                  </label>
                ) : null}
                <button
                  className="btn-accent"
                  data-copilot={`cobros-contratar-${elegido.code}`}
                  onClick={() => contratar(elegido.code)}
                  disabled={busy === "plan:" + elegido.code || busy === "card:" + elegido.code}
                  style={{ minHeight: 44, opacity: busy === "plan:" + elegido.code || busy === "card:" + elegido.code ? 0.5 : 1 }}
                >
                  {busy === "plan:" + elegido.code || busy === "card:" + elegido.code ? "Abriendo pago…" : `Pagar ${money(elegido.priceClp, elegido.priceUsd)}`}
                </button>
              </div>
            ) : null}

            {me?.subscription && !enPrueba ? (
              <p className="text-dim" style={{ fontSize: 12, margin: "12px 0 0" }}>
                Suscripción: {subEstado(me.subscription.status)}{me.subscription.periodEnd ? ` · próximo período ${new Date(me.subscription.periodEnd).toLocaleDateString("es-CL")}` : ""}
              </p>
            ) : null}

            {/* v3 — RENOVACIÓN AUTOMÁTICA, con su propio nombre y separada de la RECARGA
                automática. Son dos cosas distintas que el cliente confundía porque compartían
                pantalla y nombre parecido: una vuelve a cobrar el PLAN al terminar el período;
                la otra compra CRÉDITOS si se agotan antes. Mezcladas, desactivar una por miedo
                a la otra deja al cliente sin lo que sí quería. */}
            {!enPrueba && me?.subscription && me.subscription.periodEnd ? (
              <div className="card" id="renovacion" data-copilot="cobros-renovacion-automatica" style={{ padding: 22, marginTop: 24 }}>
                <h2 className="display" style={{ fontSize: 18, margin: "0 0 6px" }}>Renovación automática</h2>
                <p className="text-dim" style={{ fontSize: 13, margin: "0 0 12px" }}>
                  {me.subscription.renovacionAutomatica === false
                    ? `Tu plan NO se renueva. Puedes seguir usando tus créditos hasta el ${new Date(me.subscription.periodEnd).toLocaleDateString("es-CL")}.`
                    : `Al terminar tu período, el ${new Date(me.subscription.periodEnd).toLocaleDateString("es-CL")}, volvemos a cobrar tu ${me.plan?.name ?? "plan"} y entra un cupo nuevo de créditos. Te avisamos 10 días antes.`}
                </p>
                {me.subscription.nextPlanCode ? (
                  <p style={{ fontSize: 13.5, margin: "0 0 12px" }}>
                    Pediste cambiarte al <b>{plans.find((x) => x.code === me.subscription?.nextPlanCode)?.name ?? me.subscription.nextPlanCode}</b> desde el próximo período.
                    {" "}
                    <button
                      onClick={() => cambiarProximoPlan(me.plan?.code ?? "")}
                      disabled={busy === "next" || !me.plan?.code}
                      style={{ background: "none", border: "none", padding: 0, cursor: "pointer", color: "var(--acc-txt)", font: "inherit", fontWeight: 600 }}
                    >
                      Cancelar el cambio
                    </button>
                  </p>
                ) : null}
                {/* Solo planes del catálogo VIGENTE: ofrecía también los retirados («Pasarme al
                    Funcionando»). Y son botones de verdad (`.btn-ghost` no existía: se veían como
                    texto de 20px de alto). */}
                <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
                  {planesParaCambiar(plans, me.plan?.code, me.subscription?.nextPlanCode)
                    .map((x) => (
                      <button
                        key={x.code}
                        className="btn-ghost"
                        onClick={() => cambiarProximoPlan(x.code)}
                        disabled={busy === "next"}
                        data-copilot={`cobros-proximo-plan-${x.code}`}
                        style={{ fontSize: 13 }}
                      >
                        Pasarme al {x.name} el próximo período
                      </button>
                    ))}
                </div>
                <div style={{ display: "flex", gap: 10, flexWrap: "wrap", marginTop: 14, alignItems: "center" }}>
                  {me.subscription.renovacionAutomatica === false ? (
                    <button
                      className="btn-accent"
                      onClick={() => cambiarRenovacion(true)}
                      disabled={busy === "renovacion"}
                      data-copilot="cobros-reactivar-renovacion"
                      style={{ fontSize: 13 }}
                    >
                      {busy === "renovacion" ? "Guardando…" : "Volver a renovar automáticamente"}
                    </button>
                  ) : (
                    <button
                      onClick={() => cambiarRenovacion(false)}
                      disabled={busy === "renovacion"}
                      data-copilot="cobros-cancelar-renovacion"
                      style={{ background: "none", border: "none", padding: 0, cursor: "pointer", color: "var(--ink-dim)", font: "inherit", fontSize: 13, textDecoration: "underline" }}
                    >
                      {busy === "renovacion" ? "Guardando…" : "No renovar automáticamente"}
                    </button>
                  )}
                </div>
                <p className="text-dim" style={{ fontSize: 12, margin: "12px 0 0" }}>
                  Cambiar de plan no toca el período que ya pagaste: sigue igual hasta el final. Y si apagas la
                  renovación, sigues usando tus créditos hasta que ese período termine.
                </p>
              </div>
            ) : null}
            <p className="text-dim" style={{ fontSize: 12, margin: "6px 0 0" }}>Pagas con {currency === "CLP" ? "Flow (tarjetas chilenas)" : "tarjeta internacional"}. Al confirmar te llevamos a la pasarela.</p>
          </>
        ) : null}

        {/* CRE 2 (§6) — recarga automática: solo con Flow (tarjeta guardada). En la prueba no:
            ahí se elige al contratar, junto al botón de pago, y la tarjeta decía «Todavía no hay
            packs disponibles» al lado de tres planes que prometían su recarga de 400. */}
        {conFlow && !enPrueba ? <RecargaAutomatica tieneTarjeta={Boolean(me?.paymentMethod)} /> : null}

        {/* CRE 3 — lo que cobra Meta, informativo (Conversia no lo cobra). */}
        <CostosDeMeta />

        {/* Método de pago (cobro automático con tarjeta en Flow) */}
        {conFlow ? (
          <div className="card" id="pago" data-copilot="cobros-metodo-pago" style={{ padding: 22, marginTop: 24 }}>
            <h2 className="display" style={{ fontSize: 18, margin: "0 0 6px" }}>Método de pago</h2>
            {me?.paymentMethod ? (
              <>
                {/* §4 — EL ESTADO DE LA TARJETA, SIEMPRE VISIBLE, y con TRES estados porque
                    "todavía no sabemos" es distinto de "no sirve". Las de débito y prepago no
                    permiten cargos automáticos y en la pasarela el cobro queda pendiente para
                    siempre; hasta ahora el cliente no se enteraba de nada y se le cortaba el
                    bot. Al registrar no se puede distinguir (la pasarela informa la marca, no
                    el tipo), así que el primer cobro es la prueba. */}
                <p style={{ margin: "0 0 4px", fontSize: 14 }}>
                  <span style={{ color: me.paymentMethod.autoChargeable === false ? "var(--warn, #c90)" : "var(--ok)", fontWeight: 700 }}>●</span>{" "}
                  {me.paymentMethod.autoChargeable === false ? "Tarjeta no apta para cobro automático" : "Tarjeta registrada"}
                  {me.paymentMethod.brand ? ` · ${me.paymentMethod.brand}` : ""}
                  {me.paymentMethod.last4 ? ` ···· ${me.paymentMethod.last4}` : ""}
                  {me.paymentMethod.autoChargeable === true ? " — cobro automático activo ✅" : ""}
                  {me.paymentMethod.autoChargeable === false ? " ⚠️" : ""}
                </p>
                <p className="text-dim" style={{ fontSize: 13, margin: "0 0 14px" }}>
                  {me.paymentMethod.autoChargeable === false
                    ? "Las tarjetas de débito y prepago (incluida Redcompra) no permiten cobros automáticos: el cargo queda sin procesar. Cámbiala por una de CRÉDITO para que tu plan y tus recargas se cobren solos; mientras tanto te mandamos un link cada vez."
                    : me.paymentMethod.autoChargeable === true
                      ? "Tu plan y tus recargas se cobran solos en cada fecha. Nunca guardamos los datos de tu tarjeta."
                      : "Tu plan se renueva solo en cada fecha; no tienes que pagar a mano. Lo confirmamos con el primer cobro: si tu tarjeta fuera de débito o prepago te avisamos acá mismo. Nunca guardamos los datos de tu tarjeta."}
                </p>
                <button
                  className="btn-accent"
                  data-copilot="cobros-registrar-tarjeta"
                  onClick={() => { if (planContratado) void registrarTarjeta(planContratado); }}
                  disabled={!planContratado || tarjetaEnCurso}
                  style={{ opacity: !planContratado || tarjetaEnCurso ? 0.5 : 1 }}
                >
                  {tarjetaEnCurso ? "Abriendo Flow…" : "Cambiar tarjeta"}
                </button>
              </>
            ) : (
              <>
                <p className="text-dim" style={{ fontSize: 13, margin: "0 0 10px" }}>
                  Registra tu tarjeta una sola vez en la página segura de Flow (nunca guardamos sus datos) y tu plan se
                  cobra solo en cada fecha de renovación. Puedes cambiarla o cancelar cuando quieras.
                </p>
                {/* §4(a) — EL AVISO VA ANTES, no después. Es el único momento en que el
                    cliente elige qué tarjeta usar: enterarse al primer cobro fallido ya es
                    tarde, porque entre eso y que se le corte el bot solo queda la gracia. */}
                <p style={{ fontSize: 13, margin: "0 0 14px", padding: "10px 12px", borderRadius: 10, background: "var(--acc-dim)", lineHeight: 1.5 }}>
                  Usa una <b>tarjeta de CRÉDITO</b>. Las de débito y prepago (incluida Redcompra) no permiten cobros
                  automáticos, y tu asistente podría pausarse al quedarse sin créditos. Si solo tienes de débito, igual
                  puedes pagar: te mandamos un link cada vez.
                </p>
                <button
                  className="btn-accent"
                  data-copilot="cobros-registrar-tarjeta"
                  onClick={() => { if (planContratado) void registrarTarjeta(planContratado); }}
                  disabled={!planContratado || tarjetaEnCurso}
                  style={{ opacity: !planContratado || tarjetaEnCurso ? 0.5 : 1 }}
                >
                  {busy === "card" ? "Confirmando tarjeta…" : tarjetaEnCurso ? "Abriendo Flow…" : "Registrar mi tarjeta"}
                </button>
                {!planContratado ? (
                  <p className="text-dim" style={{ fontSize: 12, margin: "10px 0 0" }}>
                    Primero elige tu plan aquí arriba: al contratarlo registras la tarjeta en el mismo paso.
                  </p>
                ) : null}
              </>
            )}
          </div>
        ) : null}

        {/* LAS CONDICIONES, a la vista y no escondidas en pestañas: lo que el cliente necesita
            saber antes de pagar (cuánto duran los créditos, qué pasa si se acaban, la recarga
            automática, la renovación, lo que cobra Meta). Los números los manda el servidor. */}
        {condicionesLista.length ? (
          <div className="card" id="condiciones" data-copilot="cobros-condiciones" style={{ padding: 22, marginTop: 24 }}>
            <h2 className="display" style={{ fontSize: 18, margin: "0 0 4px" }}>Condiciones</h2>
            <p className="text-dim" style={{ fontSize: 13, margin: "0 0 14px" }}>Cómo funcionan tus créditos, las recargas y la renovación de tu plan.</p>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))", gap: "14px 22px" }}>
              {condicionesLista.map((x) => (
                <div key={x.id} data-cobros-condicion={x.id}>
                  <p style={{ margin: 0, fontWeight: 700, fontSize: 14 }}>{x.titulo}</p>
                  <p className="text-dim" style={{ margin: "4px 0 0", fontSize: 13, lineHeight: 1.55 }}>{x.texto}</p>
                </div>
              ))}
            </div>
            <p className="text-dim" style={{ fontSize: 12.5, margin: "16px 0 0" }}>
              Las condiciones completas están en los <a href="/legal/terminos">Términos del servicio</a>.
            </p>
          </div>
        ) : null}
      </main>
    </AppShell>
  );
}

/* ─────────────────────── CRE 2 (§6) — RECARGA AUTOMÁTICA ───────────────────────
 * Cuando el saldo baja del umbral, cobramos un pack a la tarjeta guardada para que el bot
 * no se corte. Es plata del cliente saliendo sin que él apriete nada, así que la pantalla
 * es explícita en las tres cosas que la decisión del dueño (§6) exige: qué se cobra, con
 * qué tope, y una casilla de consentimiento que hay que marcar para activarla.
 *
 * Hasta este PR esta pantalla no existía (y nada disparaba la recarga): el cliente no
 * tenía forma de activarla ni de saber que existía.
 */
type AutoRecargaCfg = {
  unit?: "conversation" | "credit";
  enabled: boolean;
  thresholdRemaining: number;
  packCode: string | null;
  monthlyCapClp: number;
  consentAt: string | null;
  packs: Array<{ code: string; name: string; credits: number; priceClp: number; bonoPct?: number; topeMaximoClp?: number }>;
  /** Cuántas recargas del pack elegido acepta el servidor como tope mensual. */
  maxRecargasMes?: number;
};

/** La recarga automática es solo con Flow, o sea CLP: formateador local y explícito. */
const clpRec = (n: number) => "$" + Math.round(n).toLocaleString("es-CL");

/**
 * CRE 3 — LO QUE COBRA META, informativo.
 *
 * Decisión del dueño (27-oct): cada cliente paga a Meta con SU tarjeta. Al cliente le
 * llegan dos cobros y hasta ahora el panel solo le mostraba uno: veía su plan de Conversia
 * y no tenía dónde enterarse de cuánto le está cobrando Meta por los mensajes. Un cargo que
 * aparece en la tarjeta sin explicación en ninguna parte termina en un reclamo.
 *
 * Si no hay mensajes cobrados en el mes la tarjeta NO aparece: mostrar "$0" invita a
 * preguntarse por un cobro que no existe.
 */
function CostosDeMeta() {
  const [c, setC] = useState<MetaCostos | null>(null);
  useEffect(() => {
    api<MetaCostos>("/billing/meta-costs").then(setC).catch(() => setC(null));
  }, []);
  if (!c || c.mensajes === 0) return null;
  const cats = Object.entries(c.porCategoria).sort((a, b) => b[1].usd - a[1].usd);
  return (
    <div className="card" data-copilot="costos-meta" style={{ padding: 22, marginTop: 24 }}>
      <h2 className="display" style={{ fontSize: 18, margin: "0 0 6px" }}>Lo que te cobra Meta este mes</h2>
      <p className="text-dim" style={{ fontSize: 13, margin: "0 0 14px", lineHeight: 1.5 }}>
        Son dos cobros distintos: <b>Conversia te cobra el plan</b> y <b>Meta te cobra aparte</b> ciertos mensajes
        de WhatsApp, directo a la tarjeta que tengas cargada en tu cuenta de Meta. Esto es solo informativo —
        nosotros no cobramos este monto.
      </p>
      <p className="display" style={{ margin: 0, fontSize: 30 }}>
        US${c.usd.toLocaleString("es-CL", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
      </p>
      <p className="text-dim" style={{ fontSize: 12.5, margin: "2px 0 0" }}>
        ≈ ${c.clpAprox.toLocaleString("es-CL")} aproximados ({c.mensajes.toLocaleString("es-CL")} mensajes cobrados).
        Meta factura en dólares, así que el monto en pesos depende del cambio del día.
      </p>
      {cats.length ? (
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 14 }}>
          {cats.map(([cat, v]) => (
            <span key={cat} className="text-dim" style={{ fontSize: 12, padding: "4px 10px", borderRadius: 999, border: "1px solid var(--line)" }}>
              {CAT_LABEL[cat] ?? cat}: US${v.usd.toLocaleString("es-CL", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} · {v.mensajes.toLocaleString("es-CL")}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function RecargaAutomatica({ tieneTarjeta }: { tieneTarjeta: boolean }) {
  const [cfg, setCfg] = useState<AutoRecargaCfg | null>(null);
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  // Tope que está GUARDADO en el servidor. Subir el tope es autorizar más plata, así que la
  // pantalla vuelve a pedir la casilla (y el servidor lo exige igual). Sin esto, el
  // consentimiento dado por $249.900 valía para cualquier cifra que se escribiera después.
  const [topeGuardado, setTopeGuardado] = useState<number | null>(null);
  // La casilla de ESTA edición: la que cuenta cuando el tope sube (empieza sin marcar).
  const [consentEstaEdicion, setConsentEstaEdicion] = useState(false);

  useEffect(() => {
    api<AutoRecargaCfg>("/billing/auto-recharge")
      .then((r) => { setCfg(r); setConsent(Boolean(r.consentAt)); setTopeGuardado(r.monthlyCapClp); })
      .catch(() => setCfg(null));
  }, []);

  if (!cfg) return null;
  const unidad = cfg.unit === "credit" ? "créditos" : "conversaciones";
  const pack = cfg.packs.find((p) => p.code === cfg.packCode) ?? cfg.packs[0] ?? null;
  const topeVeces = pack && pack.priceClp > 0 ? Math.floor(cfg.monthlyCapClp / pack.priceClp) : 0;
  const topeMaximo = pack?.topeMaximoClp ?? (pack ? pack.priceClp * (cfg.maxRecargasMes ?? 10) : 0);
  // Si el tope SUBE, la casilla que cuenta es la de ESTA edición, que empieza sin marcar: antes
  // seguía marcada desde el consentimiento anterior y Guardar quedaba habilitado.
  const { subeElTope, sobreElTecho, casillaMarcada, puedeGuardar } = estadoDelTope({
    topeGuardado,
    topeNuevo: cfg.monthlyCapClp,
    topeMaximo,
    consent,
    consentEstaEdicion,
  });

  async function guardar(enabled: boolean, cambios: Partial<AutoRecargaCfg> = {}) {
    setBusy(true);
    setMsg(null);
    try {
      const body = {
        enabled,
        consent: casillaMarcada,
        thresholdRemaining: cambios.thresholdRemaining ?? cfg!.thresholdRemaining,
        packCode: (cambios.packCode ?? cfg!.packCode ?? pack?.code) || undefined,
        monthlyCapClp: cambios.monthlyCapClp ?? cfg!.monthlyCapClp,
      };
      const r = await api<AutoRecargaCfg & { ok: boolean }>("/billing/auto-recharge", { method: "PUT", body: JSON.stringify(body) });
      setCfg({ ...cfg!, ...r });
      setTopeGuardado(r.monthlyCapClp ?? body.monthlyCapClp);
      // Lo guardado ya es el tope autorizado: la próxima subida vuelve a pedir la casilla.
      setConsent(Boolean((r as { consentAt?: string | null }).consentAt));
      setConsentEstaEdicion(false);
      setMsg(enabled ? "Recarga automática activada." : "Recarga automática desactivada.");
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card" id="recarga" data-copilot="cobros-recarga-automatica" style={{ padding: 22, marginTop: 24 }}>
      <h2 className="display" style={{ fontSize: 18, margin: "0 0 6px" }}>Recarga automática</h2>
      <p className="text-dim" style={{ fontSize: 13, margin: "0 0 14px" }}>
        {pack
          ? `Cuando te queden menos de ${cfg.thresholdRemaining} ${unidad}, cobramos ${pack.name.toLowerCase()} (${clpRec(pack.priceClp)}) a tu tarjeta para que tu asistente no se corte. Se dispara antes de llegar a cero, mientras el pago se procesa.`
          : "Tu plan no trae una recarga automática. Puedes comprar créditos cuando quieras desde «Comprar»."}
      </p>

      {!tieneTarjeta ? (
        <p className="text-dim" style={{ fontSize: 12.5, margin: 0 }}>
          Primero registra tu tarjeta más abajo: sin tarjeta guardada no podemos recargar solos.
        </p>
      ) : !pack ? null : (
        <>
          <label style={{ display: "flex", gap: 10, alignItems: "flex-start", fontSize: 13.5, cursor: "pointer", marginBottom: 12 }}>
            <input
              type="checkbox"
              checked={casillaMarcada}
              onChange={(e) => (subeElTope ? setConsentEstaEdicion(e.target.checked) : setConsent(e.target.checked))}
              disabled={busy}
              style={{ marginTop: 3 }}
            />
            <span>
              Autorizo a cobrar <b>{clpRec(pack.priceClp)}</b> a mi tarjeta cuando mis {unidad} se estén agotando,
              con un tope de <b>{clpRec(cfg.monthlyCapClp)}</b> al mes{topeVeces > 0 ? ` (hasta ${topeVeces} ${topeVeces === 1 ? "recarga" : "recargas"})` : ""}.
              Puedo desactivarlo cuando quiera.
            </span>
          </label>

          <div style={{ display: "flex", gap: 14, flexWrap: "wrap", alignItems: "flex-end", marginBottom: 14 }}>
            {cfg.packs.length > 1 ? (
              <label style={{ fontSize: 12.5 }}>
                <span className="text-dim" style={{ display: "block", marginBottom: 4 }}>Qué recargar</span>
                <select
                  value={pack.code}
                  onChange={(e) => setCfg({ ...cfg, packCode: e.target.value })}
                  disabled={busy}
                  style={{ padding: "7px 10px", borderRadius: 8, border: "1px solid var(--hairline)", background: "var(--surface)", color: "var(--ink)" }}
                >
                  {cfg.packs.map((p) => (
                    <option key={p.code} value={p.code}>
                      {p.credits.toLocaleString("es-CL")} {unidad} · {clpRec(p.priceClp)}
                      {(p.bonoPct ?? 0) > 0 ? ` (+${p.bonoPct}% extra)` : ""}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            <label style={{ fontSize: 12.5 }}>
              <span className="text-dim" style={{ display: "block", marginBottom: 4 }}>Avisar y recargar bajo</span>
              <input
                type="number"
                min={1}
                value={cfg.thresholdRemaining}
                onChange={(e) => setCfg({ ...cfg, thresholdRemaining: Math.max(1, Number(e.target.value) || 1) })}
                disabled={busy}
                style={{ width: 110, padding: "7px 10px", borderRadius: 8, border: "1px solid var(--hairline)", background: "var(--surface)", color: "var(--ink)" }}
              />
            </label>
            <label style={{ fontSize: 12.5 }}>
              <span className="text-dim" style={{ display: "block", marginBottom: 4 }}>Tope mensual (CLP)</span>
              <input
                type="number"
                min={pack.priceClp}
                step={pack.priceClp}
                max={topeMaximo || undefined}
                value={cfg.monthlyCapClp}
                onChange={(e) => setCfg({ ...cfg, monthlyCapClp: Math.max(0, Number(e.target.value) || 0) })}
                disabled={busy}
                style={{ width: 140, padding: "7px 10px", borderRadius: 8, border: `1px solid ${sobreElTecho ? "var(--danger, #c33)" : "var(--hairline)"}`, background: "var(--surface)", color: "var(--ink)" }}
              />
              {/* El techo lo manda el servidor (10 recargas del pack elegido) y acá se dice,
                  para que la pantalla no ofrezca un número que la API va a rechazar. */}
              <span className="text-dim" style={{ display: "block", fontSize: 11.5, marginTop: 4 }}>
                {sobreElTecho
                  ? `Máximo ${clpRec(topeMaximo)} (${cfg.maxRecargasMes ?? 10} recargas de este pack).`
                  : `Hasta ${clpRec(topeMaximo)}.`}
              </span>
            </label>
          </div>
          {subeElTope ? (
            <p className="text-dim" style={{ fontSize: 12.5, margin: "0 0 12px" }}>
              Estás <b>subiendo el tope</b>: vuelve a marcar la autorización de arriba, porque autoriza más gasto que el
              que habías aceptado.
            </p>
          ) : null}

          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            {cfg.enabled ? (
              <>
                <span style={{ fontSize: 13, color: "var(--ok-txt)", fontWeight: 600 }}>● Activada</span>
                <button onClick={() => void guardar(true)} disabled={busy || !puedeGuardar} className="card" style={{ cursor: "pointer", fontSize: 13, padding: "8px 14px" }}>
                  Guardar cambios
                </button>
                <button onClick={() => void guardar(false)} disabled={busy} className="card" style={{ cursor: "pointer", fontSize: 13, padding: "8px 14px" }}>
                  Desactivar
                </button>
              </>
            ) : (
              <button onClick={() => void guardar(true)} disabled={busy || !puedeGuardar} className="btn-accent" style={{ border: "none", cursor: busy || !puedeGuardar ? "not-allowed" : "pointer", fontSize: 13, padding: "8px 14px", opacity: busy || !puedeGuardar ? 0.5 : 1 }}>
                {busy ? "Guardando…" : "Activar recarga automática"}
              </button>
            )}
          </div>
          {!consent && !cfg.enabled ? (
            <p className="text-dim" style={{ fontSize: 12, margin: "10px 0 0" }}>Marca la autorización para poder activarla.</p>
          ) : null}
          {msg ? <p className="text-dim" style={{ fontSize: 12.5, margin: "10px 0 0" }}>{msg}</p> : null}
        </>
      )}
    </div>
  );
}
