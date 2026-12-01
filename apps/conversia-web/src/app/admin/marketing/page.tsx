"use client";
import { useCallback, useEffect, useState } from "react";
import { padmin, PlatformApiError } from "@/lib/platform-api";

/**
 * Super admin — **Marketing › Meta**: la medición del embudo de Conversia (M1).
 *
 * Acá se carga el Pixel, el conjunto de datos, el token de la API de conversiones y el código de
 * prueba. Es la ÚNICA forma de configurarlo: el token no puede vivir en el repo —que es público—
 * ni en una variable de entorno que haya que desplegar para cambiar.
 *
 * ## Las tres cosas que esta pantalla tiene que dejar claras
 *
 * **El token no se muestra nunca.** Se guarda cifrado y el servidor devuelve solo una máscara.
 * Un formulario que devuelve el secreto que acaba de guardar es la forma más fácil de que un
 * token de Meta termine en el registro de un proxy o en la consola del navegador.
 *
 * **Hacen falta DOS interruptores en ON.** El de esta pantalla y la variable de entorno
 * `FUNNEL_CAPI_ENABLED` del servicio. Si solo se ve uno, se pierde media hora buscando por qué
 * no sale nada: por eso el estado del cortafuegos de entorno se muestra acá, aunque desde acá no
 * se pueda cambiar.
 *
 * **El botón "Enviar evento de prueba" muestra la respuesta de Meta TAL CUAL.** El 90 % de los
 * problemas de CAPI son un mensaje de Meta («el token no tiene permiso», «ese conjunto de datos
 * no existe») que, resumido a «no se pudo enviar», deja a cualquiera adivinando.
 *
 * Mandar eventos a Meta es IRREVERSIBLE: entrenan el modelo del conjunto de anuncios y no se
 * pueden borrar. De ahí que la pantalla insista tanto en el código de prueba.
 */

interface Estado {
  pixelId: string | null;
  datasetId: string | null;
  testEventCode: string | null;
  enabled: boolean;
  dominiosInternos: string[];
  token: string | null;
  tieneToken: boolean;
  listoParaEnviar: boolean;
  envHabilitado: boolean;
  ultimoEnvio: unknown;
}

interface Prueba {
  ok: boolean;
  status: number;
  respuesta: unknown;
  enviado: unknown;
}

type Status = { kind: "ok" | "error"; text: string } | null;

const errMsg = (e: unknown) => (e instanceof PlatformApiError ? e.message : (e as Error).message);

const field: React.CSSProperties = {
  width: "100%",
  maxWidth: 380,
  padding: "10px 12px",
  marginTop: 5,
  borderRadius: 10,
  border: "1px solid var(--line)",
  background: "var(--surface-solid)",
  color: "var(--ink)",
  fontSize: 14,
};
const labelStyle: React.CSSProperties = { fontSize: 12, color: "var(--ink-dim)", display: "block", marginTop: 14 };

export default function MarketingPage() {
  const [estado, setEstado] = useState<Estado | null>(null);
  const [pixelId, setPixelId] = useState("");
  const [datasetId, setDatasetId] = useState("");
  const [testEventCode, setTestEventCode] = useState("");
  const [dominios, setDominios] = useState("");
  const [token, setToken] = useState("");
  const [enabled, setEnabled] = useState(false);
  const [status, setStatus] = useState<Status>(null);
  const [prueba, setPrueba] = useState<Prueba | null>(null);
  const [probando, setProbando] = useState(false);
  const [guardando, setGuardando] = useState(false);

  const cargar = useCallback(async () => {
    try {
      const e = await padmin<Estado>("/marketing/meta");
      setEstado(e);
      setPixelId(e.pixelId ?? "");
      setDatasetId(e.datasetId ?? "");
      setTestEventCode(e.testEventCode ?? "");
      setDominios(e.dominiosInternos.join(", "));
      setEnabled(e.enabled);
      setToken("");
    } catch (e) {
      setStatus({ kind: "error", text: errMsg(e) });
    }
  }, []);

  useEffect(() => {
    void cargar();
  }, [cargar]);

  async function guardar() {
    setGuardando(true);
    setStatus(null);
    try {
      await padmin("/marketing/meta", {
        method: "PUT",
        body: JSON.stringify({
          pixelId: pixelId.trim(),
          datasetId: datasetId.trim(),
          testEventCode: testEventCode.trim(),
          enabled,
          dominiosInternos: dominios
            .split(",")
            .map((d) => d.trim())
            .filter(Boolean),
          // Vacío = conservar el token que ya estaba. No se manda "" para no borrarlo sin querer.
          ...(token.trim() ? { token: token.trim() } : {}),
        }),
      });
      await cargar();
      setStatus({ kind: "ok", text: "Guardado." });
    } catch (e) {
      setStatus({ kind: "error", text: errMsg(e) });
    } finally {
      setGuardando(false);
    }
  }

  async function probar() {
    setProbando(true);
    setPrueba(null);
    setStatus(null);
    try {
      setPrueba(await padmin<Prueba>("/marketing/meta/probar", { method: "POST" }));
    } catch (e) {
      setStatus({ kind: "error", text: errMsg(e) });
    } finally {
      setProbando(false);
    }
  }

  const faltaParaEncender = enabled && (!datasetId.trim() || !(estado?.tieneToken || token.trim()));

  return (
    <div style={{ maxWidth: 820 }}>
      <h1 style={{ fontSize: 22, margin: "0 0 4px" }}>Marketing › Meta</h1>
      <p className="text-dim" style={{ margin: "0 0 20px", fontSize: 13 }}>
        La medición del embudo de Conversia: quién llega de un anuncio, quién crea su cuenta y
        quién paga. Es del conjunto de datos de la PLATAFORMA; no toca la configuración de Meta de
        ningún cliente.
      </p>

      {/* ESTADO PRIMERO: es la pregunta que se hace al entrar («¿está midiendo o no?»). */}
      <section className="card" style={{ padding: 18, marginBottom: 16 }}>
        <h2 style={{ fontSize: 16, margin: "0 0 12px" }}>Ahora mismo</h2>
        {!estado ? (
          <p className="text-dim" style={{ fontSize: 13, margin: 0 }}>Cargando…</p>
        ) : (
          <dl style={{ display: "grid", gridTemplateColumns: "auto 1fr", gap: "8px 16px", margin: 0, fontSize: 13.5 }}>
            <dt className="text-dim">¿Está midiendo?</dt>
            <dd style={{ margin: 0 }}>
              {estado.listoParaEnviar && estado.envHabilitado ? (
                <strong>Sí</strong>
              ) : (
                <span style={{ color: "var(--danger)" }}>
                  No
                  {!estado.envHabilitado
                    ? " — falta FUNNEL_CAPI_ENABLED=true en el servicio api y worker"
                    : !estado.enabled
                      ? " — el interruptor de abajo está apagado"
                      : !estado.datasetId
                        ? " — falta el conjunto de datos"
                        : !estado.tieneToken
                          ? " — falta el token"
                          : ""}
                </span>
              )}
            </dd>
            <dt className="text-dim">Token de CAPI</dt>
            <dd style={{ margin: 0 }}>
              {estado.tieneToken ? (
                <>
                  <code>{estado.token}</code>{" "}
                  <span className="text-dim" style={{ fontSize: 12 }}>(guardado cifrado; no se puede volver a ver)</span>
                </>
              ) : (
                <span style={{ color: "var(--danger)" }}>sin token</span>
              )}
            </dd>
            <dt className="text-dim">Cortafuegos del servicio</dt>
            <dd style={{ margin: 0 }}>
              {estado.envHabilitado ? "FUNNEL_CAPI_ENABLED=true" : "FUNNEL_CAPI_ENABLED apagado"}{" "}
              <span className="text-dim" style={{ fontSize: 12 }}>(se cambia en las variables del servicio, no acá)</span>
            </dd>
            <dt className="text-dim">Último envío</dt>
            <dd style={{ margin: 0 }}>
              {estado.ultimoEnvio ? (
                <code style={{ fontSize: 12, wordBreak: "break-all" }}>{JSON.stringify(estado.ultimoEnvio)}</code>
              ) : (
                <span className="text-dim">todavía ninguno</span>
              )}
            </dd>
          </dl>
        )}
      </section>

      <section className="card" style={{ padding: 18, marginBottom: 16 }}>
        <h2 style={{ fontSize: 16, margin: "0 0 4px" }}>Configuración</h2>
        <p className="text-dim" style={{ margin: "0 0 8px", fontSize: 12.5 }}>
          El Pixel es público (va en el HTML de las páginas de marketing). El token es un secreto:
          se guarda cifrado y no se vuelve a mostrar.
        </p>

        <label style={labelStyle}>
          Pixel ID (navegador)
          <input style={field} value={pixelId} onChange={(e) => setPixelId(e.target.value)} placeholder="1234567890" inputMode="numeric" />
        </label>

        <label style={labelStyle}>
          Conjunto de datos (API de conversiones)
          <input style={field} value={datasetId} onChange={(e) => setDatasetId(e.target.value)} placeholder="1234567890" inputMode="numeric" />
        </label>

        <label style={labelStyle}>
          Token de la API de conversiones
          <input
            style={field}
            type="password"
            value={token}
            onChange={(e) => setToken(e.target.value)}
            autoComplete="off"
            placeholder={estado?.tieneToken ? "dejar vacío para no cambiarlo" : "pegá el token acá"}
          />
        </label>

        <label style={labelStyle}>
          Código de prueba (Events Manager › Probar eventos)
          <input style={field} value={testEventCode} onChange={(e) => setTestEventCode(e.target.value)} placeholder="TEST12345" />
        </label>

        <label style={labelStyle}>
          Dominios internos que NO se miden
          <input style={field} value={dominios} onChange={(e) => setDominios(e.target.value)} placeholder="conversia.cl, tubot.cl" />
        </label>
        <p className="text-dim" style={{ margin: "6px 0 0", fontSize: 12.5 }}>
          Las cuentas con un correo de estos dominios no generan eventos: le enseñarían a Meta a
          buscar gente como nosotros. Separá con comas.
        </p>

        <label style={{ display: "flex", alignItems: "flex-start", gap: 9, marginTop: 18, fontSize: 13.5, cursor: "pointer" }}>
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} style={{ marginTop: 3 }} />
          <span>
            Medir el embudo y enviar eventos a Meta.
            <span className="text-dim" style={{ display: "block", fontSize: 12.5 }}>
              Los eventos entrenan el modelo del conjunto de anuncios y NO se pueden borrar.
              Probá antes con el código de prueba.
            </span>
          </span>
        </label>
        {faltaParaEncender ? (
          <p style={{ color: "var(--danger)", fontSize: 12.5, margin: "8px 0 0" }}>
            Para activarlo hacen falta el conjunto de datos y el token.
          </p>
        ) : null}

        <div style={{ display: "flex", gap: 10, marginTop: 18, flexWrap: "wrap" }}>
          <button type="button" className="btn" onClick={guardar} disabled={guardando}>
            {guardando ? "Guardando…" : "Guardar"}
          </button>
          <button type="button" className="btn-ghost" onClick={probar} disabled={probando || !estado?.tieneToken || !estado?.testEventCode}>
            {probando ? "Enviando…" : "Enviar evento de prueba"}
          </button>
        </div>
        {!estado?.testEventCode ? (
          <p className="text-dim" style={{ fontSize: 12.5, margin: "8px 0 0" }}>
            El evento de prueba necesita el código de Events Manager: sin él, el evento entraría
            como real en el conjunto de datos.
          </p>
        ) : null}
        {status ? (
          <p style={{ marginTop: 12, fontSize: 13, color: status.kind === "ok" ? "var(--ink)" : "var(--danger)" }}>{status.text}</p>
        ) : null}
      </section>

      {prueba ? (
        <section className="card" style={{ padding: 18 }}>
          <h2 style={{ fontSize: 16, margin: "0 0 8px" }}>
            Respuesta de Meta {prueba.ok ? "✓" : "✖"} <span className="text-dim" style={{ fontSize: 12 }}>HTTP {prueba.status}</span>
          </h2>
          <p className="text-dim" style={{ margin: "0 0 8px", fontSize: 12.5 }}>
            Tal cual la devolvió Meta. Si dice que lo recibió, aparece en Events Manager › Probar
            eventos con el código que cargaste arriba.
          </p>
          <pre style={{ fontSize: 12, overflowX: "auto", background: "var(--surface)", padding: 12, borderRadius: 10, margin: 0 }}>
            {JSON.stringify(prueba.respuesta, null, 2)}
          </pre>
          <h3 style={{ fontSize: 13.5, margin: "14px 0 6px" }}>Lo que se envió</h3>
          <pre style={{ fontSize: 12, overflowX: "auto", background: "var(--surface)", padding: 12, borderRadius: 10, margin: 0 }}>
            {JSON.stringify(prueba.enviado, null, 2)}
          </pre>
        </section>
      ) : null}
    </div>
  );
}
