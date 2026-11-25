import { useState } from "react";
import { QrCode, ShieldCheck, Server } from "lucide-react";
import { APP_BRAND, isTauriDesktop, smartFetchJson, type SessionConfig } from "../lib/api";
import {
  computeVerificationCode,
  formatCode,
  generateNonceHex,
  parsePairingURI,
} from "../lib/pairing";

interface Props {
  onConnected: (session: SessionConfig) => void;
}

export function PairingScreen({ onConnected }: Props) {
  const [qrUri, setQrUri] = useState("");
  const [deviceName, setDeviceName] = useState(() =>
    isTauriDesktop() ? "Enxame Desktop" : "Navegador Web",
  );
  const [manualUrl, setManualUrl] = useState(() =>
    isTauriDesktop() ? "http://127.0.0.1:4640" : window.location.origin,
  );
  const [manualToken, setManualToken] = useState("");
  const [status, setStatus] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const isLoopback =
    !isTauriDesktop() &&
    (window.location.hostname === "127.0.0.1" || window.location.hostname === "localhost");

  async function startPairing() {
    setError("");
    setBusy(true);
    setCode("");
    try {
      const parsed = parsePairingURI(qrUri);
      const baseUrl = parsed.urls[0].replace(/\/$/, "");
      const nonce = generateNonceHex();
      const expectedCode = await computeVerificationCode(parsed.pair, nonce);

      const claimRes = await smartFetchJson<{
        requestId: string;
        code: string;
        message?: string;
        error?: string;
      }>(`${baseUrl}/v1/pair/claim`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          secret: parsed.pair,
          device: deviceName || (isTauriDesktop() ? "Enxame Desktop" : "Web Client"),
          platform: isTauriDesktop() ? "desktop" : "web",
          nonce,
        }),
      });
      if (!claimRes.ok) {
        throw new Error(claimRes.data.message || claimRes.data.error || `HTTP ${claimRes.status}`);
      }
      if (claimRes.data.code !== expectedCode) {
        throw new Error("Código de confirmação HMAC-SHA256 divergente! Conexão abortada.");
      }

      setCode(claimRes.data.code);
      setStatus(`Aguardando aprovação em "${parsed.name}"…`);

      for (let i = 0; i < 80; i++) {
        await new Promise((r) => setTimeout(r, 1500));
        const pollRes = await smartFetchJson<{ status: string; token?: string }>(
          `${baseUrl}/v1/pair/claim/${claimRes.data.requestId}`,
          { headers: { "X-Pair-Secret": parsed.pair } },
        );
        const poll = pollRes.data;
        if (poll.status === "approved" && poll.token) {
          await smartFetchJson(`${baseUrl}/v1/pair/claim/${claimRes.data.requestId}/ack`, {
            method: "POST",
            headers: { "X-Pair-Secret": parsed.pair },
          });
          onConnected({ baseUrl, token: poll.token, mode: "paired" });
          return;
        }
        if (poll.status === "denied" || poll.status === "expired") {
          throw new Error(`Pareamento ${poll.status === "denied" ? "recusado" : "expirado"}.`);
        }
      }
      throw new Error("Tempo esgotado aguardando aprovação.");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  function connectLoopback() {
    onConnected({ baseUrl: window.location.origin, token: "", mode: "loopback" });
  }

  function connectManual() {
    if (!manualUrl.trim()) return;
    onConnected({
      baseUrl: manualUrl.trim().replace(/\/$/, ""),
      token: manualToken.trim(),
      mode: manualToken.trim() ? "paired" : "loopback",
    });
  }

  return (
    <div className="pairing-shell">
      <div className="pairing-card">
        <div className="row">
          <img src="/icon.svg" alt={APP_BRAND.displayName} width={36} height={36} />
          <div className="col" style={{ gap: 2 }}>
            <strong style={{ fontSize: 18 }}>{APP_BRAND.displayName}</strong>
            <span className="muted">{APP_BRAND.tagline}</span>
          </div>
        </div>

        {isLoopback && (
          <button className="btn btn-primary" onClick={connectLoopback} style={{ justifyContent: "center" }}>
            <Server size={16} /> Abrir Controlador Local (127.0.0.1)
          </button>
        )}

        <div className="col">
          <label className="field-label">Parear com QR Code / Link de Convite ({APP_BRAND.scheme}://pair)</label>
          <input
            className="input mono"
            placeholder={`${APP_BRAND.scheme}://pair?v=2&name=HomeLab&pair=...`}
            value={qrUri}
            onChange={(e) => setQrUri(e.target.value)}
          />
          <input
            className="input"
            placeholder="Nome deste aparelho"
            value={deviceName}
            onChange={(e) => setDeviceName(e.target.value)}
          />
          <button
            className="btn btn-primary"
            disabled={busy || !qrUri.trim()}
            onClick={startPairing}
            style={{ justifyContent: "center" }}
          >
            <QrCode size={16} /> {busy ? "Pareando..." : "Iniciar Pareamento v2"}
          </button>
        </div>

        {code && (
          <div className="code-banner">
            <div className="muted">Confirme este código no servidor</div>
            <div className="code-digits">{formatCode(code)}</div>
            <div className="muted">{status}</div>
          </div>
        )}

        {error && <div className="pill pill-err" style={{ whiteSpace: "normal", padding: "8px 10px" }}>{error}</div>}

        <details className="advanced">
          <summary>Avançado (URL manual / Token)</summary>
          <div className="col" style={{ marginTop: 10 }}>
            <label className="field-label">URL do Controlador</label>
            <input className="input mono" value={manualUrl} onChange={(e) => setManualUrl(e.target.value)} />
            <label className="field-label">Bearer Token do Aparelho (opcional em 127.0.0.1)</label>
            <input
              className="input mono"
              type="password"
              placeholder="64 hex chars"
              value={manualToken}
              onChange={(e) => setManualToken(e.target.value)}
            />
            <button className="btn" onClick={connectManual} style={{ justifyContent: "center" }}>
              <ShieldCheck size={15} /> Conectar Manualmente
            </button>
          </div>
        </details>
      </div>
    </div>
  );
}
