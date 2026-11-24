import brand from "../../../internal/brand/brand.json";

export interface ParsedPairingURI {
  scheme: string;
  version: number;
  name: string;
  pair: string;
  urls: string[];
  fp?: string;
}

const SECRET_HEX_RE = /^[0-9a-f]{32}$/i;

export function parsePairingURI(raw: string): ParsedPairingURI {
  const trimmed = raw.trim();
  const match = /^([a-z][a-z0-9+.-]*):\/\/pair\?(.+)$/i.exec(trimmed);
  if (!match) {
    throw new Error(`URI inválida. Esperado ${brand.scheme}://pair?v=2&...`);
  }
  const scheme = match[1].toLowerCase();
  const params = new URLSearchParams(match[2]);
  for (const forbidden of ["token", "mastertoken", "apikey", "api_key", "password", "secret"]) {
    if (params.has(forbidden)) {
      throw new Error(`Parâmetro proibido no QR: ${forbidden}`);
    }
  }
  if (params.get("v") !== "2") {
    throw new Error("Apenas Pareamento v2 (v=2) é suportado.");
  }
  const name = (params.get("name") || "").trim();
  const pair = (params.get("pair") || "").trim().toLowerCase();
  const urls = params.getAll("url").filter((u) => u.startsWith("https://"));
  const fp = (params.get("fp") || "").trim().toLowerCase() || undefined;
  if (!name || !SECRET_HEX_RE.test(pair) || urls.length === 0) {
    throw new Error("QR de pareamento incompleto ou malformado.");
  }
  return { scheme, version: 2, name, pair, urls, fp };
}

export function generateNonceHex(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function computeVerificationCode(secretHex: string, nonce: string): Promise<string> {
  const keyBytes = new Uint8Array(secretHex.length / 2);
  for (let i = 0; i < keyBytes.length; i++) {
    keyBytes[i] = parseInt(secretHex.slice(i * 2, i * 2 + 2), 16);
  }
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = new Uint8Array(
    await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(nonce)),
  );
  const view = new DataView(sig.buffer);
  const code = view.getUint32(0, false) % 1_000_000;
  return String(code).padStart(6, "0");
}

export function formatCode(code: string): string {
  return code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : code;
}
