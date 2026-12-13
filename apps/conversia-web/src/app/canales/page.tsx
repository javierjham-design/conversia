"use client";
import { useEffect, useRef, useState } from "react";
import { AlertTriangle, ArrowRight, Check, CheckCircle2, HelpCircle, Loader2, QrCode, RefreshCw } from "lucide-react";
import { AppShell } from "@/components/AppShell";
import { EncabezadoSeccion } from "@/components/EncabezadoSeccion";
import { ReporteDeCanal } from "@/components/ReporteDeCanal";
import { FONDO_DE_RED, type IconProps, InstagramIcon, MessengerIcon, WhatsAppIcon } from "@/components/brand-icons";
import { avisoDeNavegadorInterno, navegadorInterno } from "@/lib/navegador-interno";
import { avisoDeDesconexion } from "@/lib/redes";
import { guardarNonceMeta, mensajeDeVueltaMeta } from "@/lib/oauth-meta";
import { TarjetaTikTok } from "@/components/TarjetaTikTok";
import { api } from "@/lib/api";
import { openAssistant } from "@/lib/assistant";

/* BLOQUE A — Conexión de WhatsApp AUTOSERVICIO desde el panel del cliente (Embedded
 * Signup de Meta). Reusa el backend existente: GET /public/meta-config (config del SDK
 * por marca), POST /channels/embedded-signup (intercambio de code + alta), GET /channels
 * (lista), GET /onboarding (checklist). Errores legibles + reporte a la cola de operación.
 *
 * A2 (nov-2026) — EN CUANTO EXISTE UN CANAL, LO PRIMERO ES EL REPORTE DE CONEXIÓN.
 * Antes la pantalla solo reaccionaba a `status === "active"` y leía el número de la lista de
 * canales, así que recién conectado se veía igual que antes por tres caminos: coexistencia
 * con el número sin publicar (el encabezado quedaba en "Conectado ·"), canal sin asistente
 * (el pie seguía diciendo "conecta tu número") y canal en cualquier otro estado (el bloque
 * de conexión se quedaba arriba). La reproducción de los tres está en el PR de A1. */

type Channel = { id: string; type: string; name: string; status: string; displayPhone: string | null; defaultAgentName: string | null };
type EsConfig = { appId: string; configId: string; graphVersion: string; featureType?: string; ready: boolean; mode?: string; esVersion?: "v4" | "v5"; messagingReviewApproved?: boolean };
/** C2 — una página de Facebook del cliente (para elegir cuál conectar). */
type PaginaMeta = { id: string; name: string; pictureUrl: string | null };
type ConnMode = "coexistence" | "embedded";

/** Pasos que corre el backend al conectar (se animan mientras el POST está en vuelo). */
const STEPS = ["Conectando con Meta…", "Registrando tu número…", "Compartiendo la línea de crédito…", "Creando tus plantillas…"];
/** En coexistencia NO se registra el número (ya está activo en la app) ni hay línea de crédito. */
const COEX_STEPS = ["Conectando con Meta…", "Vinculando el número que ya usas…", "Activando tu asistente…"];

/** Abre el Asistente Conversia (Bloque B) con el contexto ya cargado. Si la cuenta no tiene
 * asistente (otra marca), cae a un enlace de soporte: nunca un botón muerto ni un error crudo. */
function pedirAyuda(context: string, topic = "canal") {
  openAssistant({ topic, context });
}

/** Traduce el fallo técnico a un mensaje ACCIONABLE (qué pasó + qué hacer). */
function mapConnectError(raw: string): { title: string; help: string } {
  const s = (raw || "").toLowerCase();
  if (/popup|bloque|blocked|ventana/.test(s)) return { title: "Tu navegador bloqueó la ventana de Meta", help: "Permite las ventanas emergentes para este sitio (o desactiva el bloqueador) y vuelve a intentarlo. La conexión abre una ventana de Facebook." };
  if (/dominio|domain|url.*(block|allow)|not allowed|sdk/.test(s)) return { title: "El dominio aún no está autorizado en Meta", help: "Falta habilitar este sitio en la app de Meta (dominios del SDK). Es un ajuste de configuración; pide ayuda al asistente y el equipo lo deja listo." };
  if (/verif|elegib|not eligible|unverified|no verificad/.test(s)) return { title: "Meta necesita verificar tu negocio", help: "Es un trámite único de Meta para confirmar que tu negocio existe. Te acompañamos a dejarlo listo hoy; o conecta el WhatsApp que ya usas, que normalmente no lo requiere." };
  if (/business|portfolio|página|page|no.*cuenta/.test(s)) return { title: "Falta tu cuenta de Meta Business o una página de Facebook", help: "Para WhatsApp Business necesitas una cuenta de Meta Business y una página de Facebook. Créalas en business.facebook.com y reintenta." };
  if (/already|en uso|in use|otra app|registered elsewhere/.test(s)) return { title: "Ese número ya está en uso en la app de WhatsApp", help: "Perfecto: ese es el caso de coexistencia. Vuelve a pulsar Conectar e ingresa ese mismo número — lo conectamos tal cual, manteniendo tu app y tus chats." };
  if (/133005|pin/.test(s)) return { title: "Tu número ya tenía un PIN de verificación", help: "Lo detectamos automáticamente. Si persiste, desactiva la verificación en dos pasos del número en WhatsApp Business y reintenta." };
  if (/cancel|denied|permiso|permission/.test(s)) return { title: "Se canceló o no se autorizó la conexión", help: "En la ventana de Meta hay que ingresar tu número y aceptar los permisos. Vuelve a intentarlo y completa todos los pasos." };
  if (/no devolvió|account|cuenta\/número|number/.test(s)) return { title: "Meta no devolvió la cuenta o el número", help: "Reintenta e ingresa tu número en la ventana de Meta. Si ya lo usas en WhatsApp Business, se conectará en coexistencia automáticamente." };
  return { title: "No se pudo conectar", help: raw || "Ocurrió un error inesperado. Reintenta; si sigue, pide ayuda al asistente y el equipo lo revisa." };
}

/** Nombres legibles de los pasos del registro insertado (para el mensaje honesto de CANCEL). */
const STEP_LABELS: Record<string, string> = {
  LOGIN: "iniciar sesión en Facebook",
  BUSINESS_SELECTION: "elegir tu cuenta de Meta Business",
  BUSINESS_CREATION: "crear tu cuenta de Meta Business",
  WHATSAPP_BUSINESS_ACCOUNT_SELECTION: "elegir tu cuenta de WhatsApp Business",
  WHATSAPP_BUSINESS_ACCOUNT_CREATION: "crear tu cuenta de WhatsApp Business",
  PHONE_NUMBER_SELECTION: "elegir tu número",
  PHONE_NUMBER_INPUT: "ingresar tu número",
  PHONE_NUMBER_VERIFICATION: "verificar tu número (código SMS)",
  VERIFICATION: "verificación",
  PERMISSIONS: "aceptar los permisos",
};

export default function Canales() {
  const [channels, setChannels] = useState<Channel[] | null>(null);
  const [es, setEs] = useState<EsConfig | null>(null);
  const [coex, setCoex] = useState<EsConfig | null>(null);
  const [fbReady, setFbReady] = useState(false);
  const [whatsappDone, setWhatsappDone] = useState<boolean | null>(null);
  const [phase, setPhase] = useState<"idle" | "connecting" | "error">("idle");
  const [stepIdx, setStepIdx] = useState(0);
  const [err, setErr] = useState<{ title: string; help: string } | null>(null);
  const [okMsg, setOkMsg] = useState<string | null>(null);
  const [needsVerif, setNeedsVerif] = useState(false);
  /**
   * A2.e — id del canal que ACABA de crear el POST de conexión.
   *
   * Sin esto, quedar "conectado" en pantalla dependía de que `load()` encontrara un canal
   * `active` CON número, que es justo lo que no pasa en coexistencia cuando Meta todavía no
   * publica el número: el cliente terminaba de conectar y veía la pantalla de antes.
   */
  const [canalNuevoId, setCanalNuevoId] = useState<string | null>(null);
  /** C2 — vuelta del OAuth de Meta: ok | permisos | error. */
  const [metaRetorno, setMetaRetorno] = useState<string | null>(null);
  const [paginas, setPaginas] = useState<PaginaMeta[] | null>(null);
  const [conectandoPagina, setConectandoPagina] = useState<string | null>(null);
  const [errorPagina, setErrorPagina] = useState<string | null>(null);
  const [conectando, setConectando] = useState(false);
  const [cantidadDePaginas, setCantidadDePaginas] = useState<number | undefined>(undefined);
  const [avisoDesconexion, setAvisoDesconexion] = useState<string | null>(null);
  // 2.3 — id del número PREVERIFICADO asignado a esta org (si la marca lo tiene activo). Si llega,
  // se pasa en setup.preVerifiedPhone para saltar el SMS en el flujo de número nuevo.
  const [preVerifiedId, setPreVerifiedId] = useState<string | null>(null);
  // 2.1 — capturamos también `event` (FINISH / FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING / CANCEL)
  // y `current_step` del postMessage para saber CÓMO terminó la sesión y dar un mensaje honesto.
  const sessionRef = useRef<{ wabaId?: string; phoneNumberId?: string; businessId?: string; event?: string; currentStep?: string }>({});
  const modeRef = useRef<ConnMode>("coexistence");
  const attemptsRef = useRef(0);

  async function load() {
    const [chs, onb] = await Promise.all([
      api<Channel[]>("/channels").catch(() => [] as Channel[]),
      api<{ steps: { key: string; done: boolean }[] }>("/onboarding").catch(() => ({ steps: [] })),
    ]);
    setChannels(chs);
    setWhatsappDone(onb.steps.find((s) => s.key === "whatsapp")?.done ?? chs.some((c) => c.type === "WHATSAPP_CLOUD" && c.status === "active"));
  }
  /**
   * C2 — vuelta del OAuth de Meta (`?meta=ok|permisos|error`). Con `ok` se listan las
   * páginas del cliente: si tiene una sola se conecta sola, y si tiene varias elige.
   */
  async function cargarPaginas() {
    setConectandoPagina("listando");
    setErrorPagina(null);
    try {
      const r = await api<{ pages: PaginaMeta[] } | PaginaMeta[]>("/integrations/meta-crm/pages");
      const lista = Array.isArray(r) ? r : (r.pages ?? []);
      setCantidadDePaginas(lista.length);
      if (lista.length === 1) {
        await conectarPagina(lista[0].id);
        return;
      }
      setPaginas(lista);
    } catch (e) {
      setErrorPagina((e as Error).message);
    } finally {
      setConectandoPagina(null);
    }
  }

  async function conectarPagina(pageId: string) {
    setConectandoPagina(pageId);
    setErrorPagina(null);
    try {
      await api(`/integrations/meta-crm/pages/${pageId}/connect`, { method: "POST", body: JSON.stringify({ purpose: "messaging" }) });
      setPaginas(null);
      setMetaRetorno(null);
      await load();
    } catch (e) {
      setErrorPagina((e as Error).message);
    } finally {
      setConectandoPagina(null);
    }
  }

  /**
   * Abre el diálogo de Meta pidiendo SOLO los permisos de mensajería, y vuelve acá. El nonce que
   * devuelve la API queda en ESTA pestaña: sin él, la vuelta no se puede completar (`/oauth/meta`).
   * Mientras se pide la URL —y hasta que el navegador se va— los dos botones quedan deshabilitados:
   * un doble clic abría dos viajes a Meta y el primero terminaba «vencido».
   */
  async function conectarRed(red: "Instagram" | "Messenger") {
    if (conectando) return;
    setConectando(true);
    setErrorPagina(null);
    setMetaRetorno(null);
    try {
      const r = await api<{ url: string; nonce?: string }>("/integrations/meta-crm/oauth/authorize?purpose=messaging&return=/canales");
      if (r.nonce) guardarNonceMeta(r.nonce);
      window.location.href = r.url;
    } catch {
      setErrorPagina(`No pudimos abrir la conexión con Meta para ${red}. Reintenta en un momento.`);
      setConectando(false);
    }
  }

  async function desconectarCanal(id: string, red: string) {
    setAvisoDesconexion(null);
    try {
      await api(`/channels/${id}`, { method: "DELETE" });
      await load();
      // La tarjeta vuelve a «Conectar» y queda dicho qué hacer si siguen llegando mensajes.
      setAvisoDesconexion(avisoDeDesconexion(red));
    } catch (e) {
      setErrorPagina((e as Error).message);
    }
  }

  /**
   * La tarjeta de una red (Instagram / Messenger): el reporte completo si ya está
   * conectada, o la invitación a conectarla si no. Cada red la invoca por separado para
   * que su `data-copilot` quede ESCRITO en el código y Convi pueda señalarla.
   */
  function tarjetaDeRed({
    label,
    accion,
    Icon,
    fondo,
    canal,
    desc,
    requisito,
  }: {
    label: "Instagram" | "Messenger";
    accion: string;
    Icon: (p: IconProps) => React.ReactElement;
    /** Fondo del cuadrito: el degradado REAL de la red (`FONDO_DE_RED`). */
    fondo: string;
    canal: Channel | null | undefined;
    desc: string;
    requisito: string;
  }) {
    if (canal) {
      return (
        <ReporteDeCanal
          channelId={canal.id}
          titulo={label}
          icono={<Icon size={22} />}
          onCambio={() => void load()}
          onDesconectar={() => void desconectarCanal(canal.id, label)}
          onReconectar={() => void conectarRed(label)}
        />
      );
    }
    return (
      <div className="card" style={{ padding: 18, marginBottom: 12, display: "flex", alignItems: "center", gap: 12 }}>
        {/* El cuadrito es el icono de la app tal cual: su fondo real y el glifo en blanco
            encima (`mono`), que es como está hecho el de verdad. */}
        <span style={{ width: 40, height: 40, borderRadius: 12, background: fondo, color: "#fff", display: "grid", placeItems: "center", flexShrink: 0 }}>
          <Icon size={21} mono />
        </span>
        <div style={{ flex: 1, minWidth: 0 }}>
          <p style={{ margin: 0, fontWeight: 600, fontSize: 15 }}>{label}</p>
          <p className="text-dim" style={{ margin: "2px 0 0", fontSize: 12.5, lineHeight: 1.45 }}>
            {desc} {requisito}
          </p>
        </div>
        <button onClick={() => void conectarRed(label)} disabled={conectando} aria-busy={conectando} data-accion={`conectar-${accion}`} className="btn-accent" style={{ border: "none", cursor: conectando ? "wait" : "pointer", opacity: conectando ? 0.6 : 1, fontSize: 12.5, padding: "7px 13px", whiteSpace: "nowrap" }}>
          Conectar {label}
        </button>
      </div>
    );
  }

  useEffect(() => {
    void load();
    // C2 — ¿volvemos del diálogo de Meta?
    if (typeof window !== "undefined") {
      const meta = new URLSearchParams(window.location.search).get("meta");
      if (meta) {
        setMetaRetorno(meta);
        // La marca se limpia de la URL: recargar no debe repetir la conexión.
        window.history.replaceState(null, "", "/canales");
        if (meta === "ok") void cargarPaginas();
      }
    }
    // COP 1 — cuando el copiloto completa un paso del montaje emite esta señal y la pantalla
    // se refresca sola. Antes había que recargar a mano para ver el estado real del canal.
    const onRefresh = () => void load();
    window.addEventListener("conversia:checklist:refresh", onRefresh);
    return () => window.removeEventListener("conversia:checklist:refresh", onRefresh);
  }, []);

  /**
   * M3.5 — ¿ESTAMOS DENTRO DE LA APP DE INSTAGRAM O DE FACEBOOK?
   *
   * Casi todo el tráfico de los anuncios llega ahí, y ahí la ventana de Meta no funciona: la
   * persona aprieta «Conectar WhatsApp» y no pasa nada. Es el último paso del embudo y el más
   * caro de perder, porque ya se registró y ya armó su bot.
   *
   * Se lee en un efecto y no en el render: `navigator` no existe durante el render del servidor,
   * y leerlo ahí rompe la hidratación (el React #418 que ya costó una pantalla).
   */
  const [dentroDeApp, setDentroDeApp] = useState<{ titulo: string; detalle: string } | null>(null);
  const [enlaceCopiado, setEnlaceCopiado] = useState(false);
  useEffect(() => {
    const ua = typeof navigator !== "undefined" ? navigator.userAgent : null;
    setDentroDeApp(avisoDeNavegadorInterno(navegadorInterno(ua), ua));
  }, []);

  // Config del SDK por marca (sin hardcodear nada en el build) + listener del popup.
  // Dos configs: coexistencia (recomendado) y número dedicado (Embedded Signup normal).
  useEffect(() => {
    api<EsConfig>("/public/meta-config?brand=conversia&mode=coexistence").then(setCoex).catch(() => undefined);
    api<EsConfig>("/public/meta-config?brand=conversia").then(setEs).catch(() => undefined);
    // 2.3 — número preverificado asignado a la org (endpoint autenticado; vacío si la marca no
    // tiene el pool activo). No usa /public/meta-config (público) para no filtrar datos por org.
    api<{ preVerifiedPhoneId: string | null }>("/channels/connection-extras").then((r) => setPreVerifiedId(r.preVerifiedPhoneId ?? null)).catch(() => undefined);
    function onMsg(event: MessageEvent) {
      if (typeof event.origin !== "string" || !event.origin.endsWith("facebook.com")) return;
      let d: any = event.data;
      if (typeof d === "string") { try { d = JSON.parse(d); } catch { return; } }
      if (d?.type && d.type !== "WA_EMBEDDED_SIGNUP") return;
      const data = d?.data ?? d;
      // `event` es hermano de `data`; `current_step` vive dentro de `data`.
      if (d?.event) sessionRef.current.event = d.event;
      if (data?.current_step) sessionRef.current.currentStep = data.current_step;
      if (data?.waba_id) sessionRef.current.wabaId = data.waba_id;
      if (data?.phone_number_id) sessionRef.current.phoneNumberId = data.phone_number_id;
      if (data?.business_id) sessionRef.current.businessId = data.business_id;
    }
    window.addEventListener("message", onMsg);
    return () => window.removeEventListener("message", onMsg);
  }, []);

  // Carga el SDK de Facebook apenas haya config (para que FB.login sea SÍNCRONO en el click).
  // Ambas vías comparten appId + versión (misma app de Meta); inicializa con la que esté lista.
  useEffect(() => {
    const cfg = coex?.ready ? coex : es?.ready ? es : null;
    if (!cfg) return;
    const w = window as any;
    if (w.FB) { setFbReady(true); return; }
    w.fbAsyncInit = () => { w.FB.init({ appId: cfg.appId, autoLogAppEvents: true, xfbml: true, version: cfg.graphVersion }); setFbReady(true); };
    const sc = document.createElement("script");
    sc.async = true; sc.defer = true; sc.crossOrigin = "anonymous";
    sc.src = "https://connect.facebook.net/en_US/sdk.js";
    document.body.appendChild(sc);
  }, [es, coex]);

  async function reportFailure(detail: string) {
    // La vía coexistencia levanta su propia excepción en el backend; aquí solo reportamos
    // la vía de número dedicado (el backend de coexistencia ya deja constancia).
    if (attemptsRef.current < 2 || modeRef.current === "coexistence") return;
    // PELDAÑO 2: el backend clasifica si el fallo es por VERIFICACIÓN DE NEGOCIO de Meta
    // (excepción de mayor toque; operación acompaña hoy) y nos lo devuelve para explicarlo.
    const r = await api<{ needsVerification?: boolean }>("/channels/connect-report", {
      method: "POST",
      body: JSON.stringify({ detail, attempts: attemptsRef.current }),
    }).catch(() => null);
    if (r?.needsVerification) setNeedsVerif(true);
  }

  function fail(raw: string) {
    attemptsRef.current += 1;
    setPhase("error");
    // Detección temprana en cliente (antes de que vuelva el reporte) para el copy correcto.
    if (/verif|elegib|not eligible|unverified/i.test(raw)) setNeedsVerif(true);
    setErr(mapConnectError(raw));
    void reportFailure(raw);
  }

  async function finish(code: string) {
    // "Phone Number First" (Meta, sep-2026): en COEXISTENCIA el evento final trae SOLO waba_id
    // (sin phone_number_id — el número se resuelve en el backend desde la WABA). Para número nuevo
    // sí llega el phone_number_id. Exigimos solo lo mínimo de cada vía.
    const coexistence = modeRef.current === "coexistence";
    if (!sessionRef.current.wabaId || (!coexistence && !sessionRef.current.phoneNumberId)) {
      fail("Meta no devolvió la cuenta/número.");
      return;
    }
    const endpoint = coexistence ? "/channels/coexistence" : "/channels/embedded-signup";
    setPhase("connecting"); setStepIdx(0); setErr(null); setOkMsg(null);
    const steps = coexistence ? COEX_STEPS : STEPS;
    const timer = setInterval(() => setStepIdx((i) => Math.min(i + 1, steps.length - 1)), 1600);
    try {
      const r = await api<{ id?: string; displayPhone: string; businessName?: string | null; coexistence?: boolean; pendingNumber?: boolean }>(endpoint, {
        method: "POST",
        // 2.1 — enviamos también el `event` (cómo terminó la sesión: FINISH estándar vs
        // coexistencia) para que el backend lo persista en el canal.
        body: JSON.stringify({ code, wabaId: sessionRef.current.wabaId, phoneNumberId: sessionRef.current.phoneNumberId, businessId: sessionRef.current.businessId, event: sessionRef.current.event, currentStep: sessionRef.current.currentStep }),
      });
      clearInterval(timer);
      attemptsRef.current = 0;
      setPhase("idle");
      // A2.e — la pantalla pasa a "conectado" con la respuesta del POST, sin esperar a que
      // `load()` encuentre el canal: el reporte ya sabe contar un número que se está activando.
      if (r.id) setCanalNuevoId(r.id);
      setOkMsg(
        coexistence
          ? `¡Listo! Conectamos el WhatsApp que ya usas${r.pendingNumber ? "" : `: ${r.displayPhone}`}. Sigues respondiendo desde tu teléfono y tu asistente también.`
          : `¡Listo! WhatsApp conectado: ${r.displayPhone}${r.businessName ? ` · ${r.businessName}` : ""}.`,
      );
      await load();
    } catch (e) {
      clearInterval(timer);
      fail((e as Error).message);
    }
  }

  function connect(mode: ConnMode = "coexistence") {
    setErr(null); setOkMsg(null); setNeedsVerif(false);
    modeRef.current = mode;
    const cfg = mode === "coexistence" ? coex : es;
    if (!cfg?.ready) { fail("La conexión aún no está configurada para esta marca en el servidor."); return; }
    const w = window as any;
    if (!fbReady || !w.FB) { fail("No se pudo cargar el SDK de Facebook (¿bloqueador?) o el dominio aún no está autorizado en Meta."); return; }
    sessionRef.current = {};
    w.FB.login(
      (response: any) => {
        const code = response?.authResponse?.code;
        if (!code) {
          // 2.1 — sin code: o canceló (postMessage event=CANCEL con current_step) o falló. Mensaje
          // HONESTO con el paso donde quedó, nunca un error genérico.
          if (sessionRef.current.event === "CANCEL" || sessionRef.current.currentStep) {
            const step = sessionRef.current.currentStep ? STEP_LABELS[sessionRef.current.currentStep] ?? sessionRef.current.currentStep : null;
            setNeedsVerif(false);
            setPhase("error");
            setErr({
              title: "Cerraste la ventana de Meta",
              help: step
                ? `Quedó pendiente en el paso: ${step}. No pasa nada — puedes retomar cuando quieras pulsando Conectar de nuevo.`
                : "No se completó la conexión. Puedes retomar cuando quieras pulsando Conectar de nuevo.",
            });
            return;
          }
          fail("Se canceló la conexión.");
          return;
        }
        void finish(code);
      },
      // extras.version "v4" EXPLÍCITO (hallazgo del panel "Registro insertado" del App
      // Dashboard, 18-oct-2026): la página de lanzamiento alojada por Meta manda
      // {"version":"v4"} en los extras y su verificador trata `version` como clave del
      // launch config. Sin ella, el lanzamiento puede caer al comportamiento v2/v3
      // (deprecado el 15-oct-2026) donde el featureType de coexistencia no corre.
      // SIN extras.features (corrección 23-oct-2026): App-Only Install es OTRO producto
      // (compartir cuentas de API existentes) y NO incorpora usuarios de la app de
      // WhatsApp Business — enviarlo bloqueaba el enrutamiento a coexistencia. El snippet
      // oficial de coexistencia lleva solo setup/featureType/sessionInfoVersion. Con
      // "Phone Number First" (Meta, sep-2026) el diálogo pide el número al inicio y
      // enruta a coexistencia AUTOMÁTICAMENTE si el número usa la app de WhatsApp Business.
      //
      // MIGRACIÓN v5 PREPARADA (apagada): cuando el backend sirva esVersion="v5"
      // (flag META_ES_V5_ENABLED_CONVERSIA), los extras pasan a {version:"v5",
      // sessionInfoVersion:5} SIN featureType — v5 enruta solo por "Phone Number First".
      // Mientras esVersion sea "v4" (default) se mantiene el flujo vigente. Un solo punto de verdad.
      (() => {
        const v5 = cfg.esVersion === "v5";
        // 2.3 — número preverificado del pool (solo flujo de número NUEVO): salta el SMS. El
        // launcher oficial lo pasa en setup.preVerifiedPhone.ids. Apagado salvo que la org tenga uno.
        const setup = preVerifiedId && mode !== "coexistence" ? { preVerifiedPhone: { ids: [preVerifiedId] } } : {};
        return {
          config_id: cfg.configId,
          response_type: "code",
          override_default_response_type: true,
          extras: v5
            ? { version: "v5", setup, sessionInfoVersion: 5 }
            : { version: "v4", setup, featureType: cfg.featureType ?? "", sessionInfoVersion: "3" },
        };
      })(),
    );
  }

  const waChannels = (channels ?? []).filter((c) => c.type === "WHATSAPP_CLOUD");
  // Canal caído por TOKEN (lo marca el worker ante un 190 de Meta): aviso humano al dueño.
  const waDown = waChannels.find((c) => c.status === "error");
  /**
   * A2.a — el canal del que se muestra el reporte: CUALQUIERA que exista (activo, pendiente
   * o en error), no solo `active`. Esa condición era la que dejaba la pantalla igual que
   * antes de conectar cuando el canal quedaba en otro estado.
   */
  const canalReporte = waChannels.find((c) => c.status === "active") ?? waChannels[0] ?? null;
  const idReporte = canalReporte?.id ?? canalNuevoId;
  const igCanal = (channels ?? []).find((c) => c.type === "INSTAGRAM") ?? null;
  const msgrCanal = (channels ?? []).find((c) => c.type === "MESSENGER") ?? null;
  /** Conectado pero sin asistente: el caso en que el pie decía "conecta tu número". */
  const faltaAsistente = waChannels.some((c) => c.status === "active" && !c.defaultAgentName);
  const activeSteps = modeRef.current === "coexistence" ? COEX_STEPS : STEPS;
  // Al menos una vía disponible habilita el botón principal.
  const canConnect = Boolean(coex?.ready || es?.ready);

  return (
    <AppShell>
      <main style={{ maxWidth: 680, margin: "0 auto", padding: "28px 20px 44px" }}>
        <EncabezadoSeccion ruta="/canales" />

        {waDown ? (
          <div className="card" style={{ padding: 14, marginBottom: 16, display: "flex", gap: 10, alignItems: "flex-start", borderColor: "var(--danger)", background: "color-mix(in srgb, var(--danger) 8%, transparent)" }}>
            <AlertTriangle size={18} style={{ color: "var(--danger)", flexShrink: 0, marginTop: 1 }} />
            <span style={{ fontSize: 14, lineHeight: 1.5 }}>
              <b>Conexión con WhatsApp interrumpida.</b> Tu número dejó de responder (el acceso con Meta venció).
              Nuestro equipo ya fue avisado y lo estamos reponiendo. No necesitas hacer nada.
            </span>
          </div>
        ) : null}

        {okMsg ? (
          <div className="card" style={{ padding: 14, marginBottom: 16, display: "flex", gap: 10, alignItems: "center", borderColor: "var(--ok)" }}>
            <CheckCircle2 size={18} style={{ color: "var(--ok)", flexShrink: 0 }} />
            <span style={{ fontSize: 14 }}>{okMsg}</span>
          </div>
        ) : null}

        {/* ---------- WhatsApp: el reporte manda cuando ya hay canal ---------- */}
        {idReporte ? (
          <ReporteDeCanal channelId={idReporte} onCambio={() => void load()} />
        ) : (
          <div className="card" style={{ padding: 20, marginBottom: 14 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
              <span style={{ width: 44, height: 44, borderRadius: 13, background: FONDO_DE_RED.whatsapp, color: "#fff", display: "grid", placeItems: "center", flexShrink: 0 }}><WhatsAppIcon size={23} mono /></span>
              <div style={{ flex: 1, minWidth: 0 }}>
                <p style={{ margin: 0, fontWeight: 600, fontSize: 16 }}>WhatsApp</p>
                <p className="text-dim" style={{ margin: "2px 0 0", fontSize: 13 }}>Tu asistente atiende por tu número de WhatsApp Business.</p>
              </div>
            </div>

            {/* Acción primaria (si no está conectado y no estamos en medio de algo) */}
            {phase === "idle" ? (
              <div style={{ marginTop: 16, display: "flex", flexDirection: "column", gap: 12 }}>
                {/* Vía 1 (recomendada): tu número. Con "Phone Number First" el diálogo de Meta pide
                    el número al inicio y, si ya lo usas en la app de WhatsApp Business, lo conecta en
                    coexistencia automáticamente (sin selector de "cuenta existente"). */}
                <div data-copilot="conectar-whatsapp" style={{ padding: 15, borderRadius: 13, border: "1px solid var(--acc)", background: "var(--acc-dim)" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
                    <WhatsAppIcon size={17} />
                    <span style={{ fontWeight: 600, fontSize: 14.5 }}>Conecta tu WhatsApp</span>
                    <span style={{ fontSize: 11, fontWeight: 600, padding: "2px 8px", borderRadius: 999, background: "var(--acc-deep)", color: "#fff" }}>Recomendado</span>
                  </div>
                  <p className="text-dim" style={{ margin: "0 0 11px", fontSize: 13, lineHeight: 1.5 }}>
                    Ingresa tu número en la ventana de Meta. Si ya lo usas en la app de <strong>WhatsApp Business</strong>, lo conectamos tal cual: sigues respondiendo desde tu teléfono con tus chats de siempre y tu asistente atiende en paralelo. <strong>No necesitas página web ni cuenta de Facebook.</strong>
                  </p>
                  <button onClick={() => connect("coexistence")} disabled={!canConnect} className="btn-accent" style={{ border: "none", cursor: canConnect ? "pointer" : "not-allowed", fontSize: 14, padding: "10px 18px", display: "inline-flex", alignItems: "center", gap: 8, opacity: canConnect ? 1 : 0.6 }}>
                    <WhatsAppIcon size={16} mono /> Conectar mi WhatsApp <ArrowRight size={15} />
                  </button>
                </div>

                {/* Vía 2: número NUEVO dedicado (Embedded Signup de número nuevo) */}
                <div style={{ padding: 15, borderRadius: 13, border: "1px solid var(--line)" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
                    <QrCode size={16} style={{ color: "var(--ink-dim)" }} />
                    <span style={{ fontWeight: 600, fontSize: 14 }}>Prefiero un número nuevo dedicado</span>
                  </div>
                  <p className="text-dim" style={{ margin: "0 0 11px", fontSize: 12.5, lineHeight: 1.5 }}>
                    ¿No usas WhatsApp Business o quieres un número aparte solo para el asistente, sin tocar el tuyo? Te guiamos para crearlo en la misma ventana de Meta.
                  </p>
                  <button onClick={() => connect("embedded")} disabled={es ? !es.ready : true} className="card" style={{ cursor: es?.ready ? "pointer" : "not-allowed", fontSize: 13, padding: "8px 14px", display: "inline-flex", alignItems: "center", gap: 6, opacity: es?.ready ? 1 : 0.6 }}>
                    <QrCode size={14} /> Usar un número nuevo
                  </button>
                </div>

                {!canConnect ? (
                  <p className="text-dim" style={{ margin: 0, fontSize: 12 }}>La conexión se habilita en breve; mientras, pide ayuda al asistente y el equipo la deja lista.</p>
                ) : null}
              </div>
            ) : null}
          </div>
        )}

        {/* Estado: conectando (stepper animado). Vive FUERA de la tarjeta para que también se
            vea al reconectar un canal que ya existe. */}
        {phase === "connecting" ? (
          <div className="card" style={{ padding: 16, marginBottom: 14, display: "flex", flexDirection: "column", gap: 9 }}>
            {activeSteps.map((label, i) => (
              <div key={i} style={{ display: "flex", alignItems: "center", gap: 9, fontSize: 13.5, opacity: i > stepIdx ? 0.4 : 1 }}>
                {i < stepIdx ? <Check size={16} style={{ color: "var(--ok)" }} /> : i === stepIdx ? <Loader2 size={16} className="lp-spin" style={{ color: "var(--acc-txt)" }} /> : <span style={{ width: 16, height: 16, borderRadius: "50%", border: "1.5px solid var(--line)" }} />}
                <span style={{ color: i === stepIdx ? "var(--ink)" : "var(--ink-dim)" }}>{label}</span>
              </div>
            ))}
          </div>
        ) : null}

        {/* Estado: error accionable */}
        {phase === "error" && err ? (
          <div className="card" style={{ marginBottom: 14, padding: 14, background: "color-mix(in srgb, var(--warn) 9%, transparent)", border: "1px solid color-mix(in srgb, var(--warn) 40%, transparent)" }}>
            <p style={{ margin: 0, fontSize: 14, fontWeight: 600, display: "flex", alignItems: "center", gap: 8 }}><AlertTriangle size={16} style={{ color: "var(--warn)", flexShrink: 0 }} /> {err.title}</p>
            <p className="text-dim" style={{ margin: "7px 0 12px", fontSize: 13, lineHeight: 1.5 }}>{err.help}</p>
            {needsVerif ? (
              <div style={{ margin: "0 0 12px", padding: 12, borderRadius: 10, background: "var(--acc-dim)" }}>
                <p style={{ margin: 0, fontSize: 13, fontWeight: 600 }}>Meta pide verificar tu negocio</p>
                <p className="text-dim" style={{ margin: "5px 0 0", fontSize: 12.5, lineHeight: 1.5 }}>
                  Es un trámite de Meta para confirmar que tu negocio existe (una sola vez). Nosotros te acompañamos hoy para dejarlo listo. Si solo quieres empezar ya, conectar el WhatsApp <strong>que ya usas</strong> normalmente no lo necesita.
                </p>
              </div>
            ) : null}
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <button onClick={() => connect(modeRef.current)} className="btn-accent" style={{ border: "none", cursor: "pointer", fontSize: 13, padding: "8px 14px", display: "inline-flex", alignItems: "center", gap: 6 }}><RefreshCw size={14} /> Reintentar</button>
              {needsVerif ? (
                <button onClick={() => connect("coexistence")} className="card" style={{ cursor: "pointer", fontSize: 13, padding: "8px 14px", display: "inline-flex", alignItems: "center", gap: 6 }}><QrCode size={14} /> Usar el que ya tengo</button>
              ) : null}
              <button onClick={() => pedirAyuda(needsVerif ? `Me piden verificación de negocio en Meta al conectar un número nuevo. Quiero que una persona me acompañe hoy. (${err.title})` : `Error al conectar WhatsApp: ${err.title}. ${err.help}`)} className="card" style={{ cursor: "pointer", fontSize: 13, padding: "8px 14px", display: "inline-flex", alignItems: "center", gap: 6 }}><HelpCircle size={14} /> {needsVerif ? "Que me acompañe una persona" : "Pedir ayuda al asistente"}</button>
            </div>
          </div>
        ) : null}

        {/* M3.5 — EL AVISO DEL NAVEGADOR INTERNO.
            Va ANTES del botón de conectar y NO lo reemplaza: la detección es por user agent y no
            es perfecta, así que a un falso positivo le cuesta un aviso de más, no la conexión.
            Lo que sí hace es darle salida: copiar el enlace y pedir ayuda para seguir en otro
            equipo. */}
        {dentroDeApp ? (
          <div className="card" style={{ padding: 14, marginBottom: 12, fontSize: 13.5, lineHeight: 1.5, borderColor: "var(--warn, var(--line))" }} data-testid="aviso-navegador-interno">
            <p style={{ margin: "0 0 6px", fontWeight: 600 }}>{dentroDeApp.titulo}</p>
            <p className="text-dim" style={{ margin: "0 0 10px" }}>{dentroDeApp.detalle}</p>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <button
                type="button"
                className="btn-accent"
                style={{ border: "none", cursor: "pointer", fontSize: 13, padding: "8px 14px" }}
                onClick={async () => {
                  const url = typeof location !== "undefined" ? location.href : "";
                  try {
                    await navigator.clipboard.writeText(url);
                    setEnlaceCopiado(true);
                  } catch {
                    // Sin permiso de portapapeles (pasa justamente en estos navegadores): se
                    // selecciona el enlace en un campo para que lo copie a mano. Decir «copiado»
                    // sin haberlo copiado es peor que no ofrecerlo.
                    setEnlaceCopiado(false);
                    window.prompt("Copia este enlace y ábrelo en tu navegador:", url);
                  }
                }}
              >
                {enlaceCopiado ? "¡Enlace copiado!" : "Copiar el enlace"}
              </button>
              <button
                type="button"
                className="card"
                style={{ cursor: "pointer", fontSize: 13, padding: "8px 14px" }}
                onClick={() => pedirAyuda(`Estoy intentando conectar mi WhatsApp desde ${dentroDeApp.titulo.replace(/^.*dentro de /, "")} y la ventana de Meta no abre. Mándame el enlace por correo o por WhatsApp para seguir en otro equipo.`)}
              >
                Que me lo manden por correo o WhatsApp
              </button>
            </div>
          </div>
        ) : null}

        {/* A2.a — conectar otro número / reconectar: en pequeño, debajo del reporte */}
        {idReporte && phase === "idle" ? (
          <div style={{ margin: "0 0 14px", display: "flex", gap: 14, flexWrap: "wrap", fontSize: 12.5 }}>
            <button onClick={() => connect("embedded")} style={{ background: "none", border: "none", padding: 0, cursor: "pointer", color: "var(--acc-txt)", textDecoration: "underline" }}>
              Conectar otro número
            </button>
            <button onClick={() => connect("coexistence")} style={{ background: "none", border: "none", padding: 0, cursor: "pointer", color: "var(--acc-txt)", textDecoration: "underline" }}>
              Reconectar
            </button>
          </div>
        ) : null}

        {/* ---------- Instagram + Messenger (C2) ---------- */}
        {/* Toda vuelta de Meta tiene su frase: antes, cancelar (`denied`), volver vencido (`invalid`) o
            volver bien pero sin páginas no mostraba NADA y el cliente no sabía qué había pasado. */}
        {mensajeDeVueltaMeta(metaRetorno, cantidadDePaginas) ? (
          <div className="card" role="status" style={{ padding: 14, marginBottom: 12, fontSize: 13.5, lineHeight: 1.5 }}>
            {mensajeDeVueltaMeta(metaRetorno, cantidadDePaginas)}
          </div>
        ) : null}
        {errorPagina ? (
          <div className="card" style={{ padding: 14, marginBottom: 12, fontSize: 13.5, borderColor: "var(--warn)" }}>{errorPagina}</div>
        ) : null}
        {avisoDesconexion ? (
          <div className="card" role="status" style={{ padding: 14, marginBottom: 12, fontSize: 13.5 }}>{avisoDesconexion}</div>
        ) : null}

        {/* Varias páginas: el cliente elige cuál conectar. */}
        {paginas?.length ? (
          <div className="card" data-seleccion="paginas" style={{ padding: 18, marginBottom: 12 }}>
            <p style={{ margin: "0 0 4px", fontWeight: 600, fontSize: 15 }}>¿Cuál de tus páginas conectamos?</p>
            <p className="text-dim" style={{ margin: "0 0 12px", fontSize: 12.5 }}>De esa página salen los mensajes de Messenger, y su Instagram vinculado.</p>
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {paginas.map((p) => (
                <button key={p.id} onClick={() => void conectarPagina(p.id)} disabled={Boolean(conectandoPagina)} className="card" style={{ cursor: "pointer", display: "flex", alignItems: "center", gap: 10, padding: "9px 12px", textAlign: "left" }}>
                  {p.pictureUrl ? <img src={p.pictureUrl} alt="" width={28} height={28} style={{ borderRadius: 8 }} /> : null}
                  <span style={{ fontSize: 13.5 }}>{p.name}</span>
                  {conectandoPagina === p.id ? <Loader2 size={14} className="lp-spin" style={{ marginLeft: "auto" }} /> : null}
                </button>
              ))}
            </div>
          </div>
        ) : null}

        {/* Instagram y Messenger. Los `data-copilot` van ESCRITOS tal cual, no calculados:
            el guardián del copiloto los busca como texto en el código y un `{variable}` lo
            deja ciego — Convi diría «mira acá» y no se resaltaría nada. */}
        <div data-copilot="conectar-instagram">
          {tarjetaDeRed({
            label: "Instagram",
            accion: "ig",
            Icon: InstagramIcon,
            fondo: FONDO_DE_RED.instagram,
            canal: igCanal,
            desc: "Responde los DM de tu Instagram con el mismo asistente.",
            requisito: "Necesitas una página de Facebook vinculada a tu cuenta de Instagram profesional.",
          })}
        </div>
        <div data-copilot="conectar-messenger">
          {tarjetaDeRed({
            label: "Messenger",
            accion: "msj",
            Icon: MessengerIcon,
            fondo: FONDO_DE_RED.messenger,
            canal: msgrCanal,
            desc: "Atiende los mensajes de tu página de Facebook desde la misma bandeja.",
            requisito: "Necesitas ser administrador de la página.",
          })}
        </div>

        {/* ---------- TikTok ----------
            Va acá, con las otras redes, porque es donde el dueño lo busca. La tarjeta
            separa lo que funciona hoy (devolverle las ventas a sus anuncios) de lo que
            depende de un permiso de TikTok (los DM). */}
        <TarjetaTikTok />

        {/* ---------- Checklist: conectar número ----------
            A2.d — tres estados, no dos. La clave `whatsapp` del checklist NO cambia (la usan
            Convi y el copiloto): lo que cambia es lo que se le dice al dueño. */}
        <div style={{ marginTop: 10, display: "flex", alignItems: "center", gap: 9, fontSize: 13, flexWrap: "wrap" }}>
          {whatsappDone ? <CheckCircle2 size={17} style={{ color: "var(--ok)" }} /> : <span style={{ width: 17, height: 17, borderRadius: "50%", border: "1.5px solid var(--line)" }} />}
          <span className="text-dim">
            {whatsappDone
              ? "Tu número está conectado — ¡listo para atender!"
              : faltaAsistente
                ? "Conectado, falta asignar el asistente."
                : "Paso pendiente: conecta tu número de WhatsApp."}
          </span>
          {!whatsappDone && faltaAsistente ? (
            <button
              onClick={() => {
                // El botón que hace el trabajo vive en el reporte, justo arriba: esto lleva
                // al dueño hasta él y lo pulsa, para que el pie no sea un callejón sin salida.
                const b = document.querySelector<HTMLButtonElement>('[data-accion="asignar-asistente"]');
                b?.scrollIntoView({ behavior: "smooth", block: "center" });
                b?.click();
              }}
              className="btn-accent"
              style={{ border: "none", cursor: "pointer", fontSize: 12.5, padding: "5px 11px" }}
            >
              Asignar asistente
            </button>
          ) : null}
        </div>

      </main>
    </AppShell>
  );
}
