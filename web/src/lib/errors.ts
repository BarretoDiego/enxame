import { ApiError } from "./api";

export interface RequestFailure {
  /** The controller could not be reached (offline, timeout, gateway). Retrying later may work. */
  network: boolean;
  /** Readable pt-BR sentence, safe to show to the user. */
  message: string;
  /** Raw text kept for the "Detalhes" disclosure. */
  detail: string;
  status?: number;
}

const NETWORK_PATTERN = /transport error|timeout|timed out|failed to fetch|load failed|networkerror|network error|network request failed|connection (refused|reset|closed)|econnrefused|econnreset|enotfound|ehostunreach|dns|unreachable|tauri runtime unavailable|socket|io error|broken pipe/i;

export function describeRequestError(error: unknown): RequestFailure {
  const detail = error instanceof Error ? error.message : String(error ?? "");
  const status = error instanceof ApiError ? error.status : undefined;
  // A gateway/dev proxy answering 5xx with no body means the controller itself is unreachable.
  const bareGatewayError = Boolean(status && status >= 500 && /^(HTTP \d+)?$/.test(detail.trim()));
  if (status === 502 || status === 503 || status === 504 || bareGatewayError || (!status && (error instanceof TypeError || NETWORK_PATTERN.test(detail)))) {
    return { network: true, message: "Sem conexão com o servidor do Enxame.", detail, status };
  }
  if (status === 401 || status === 403) {
    return { network: false, message: "Este aparelho não tem mais acesso ao controlador. Pareie de novo.", detail, status };
  }
  if (status === 404 || status === 405 || /unsupported HTTP method/i.test(detail)) {
    return { network: false, message: "O controlador ainda não oferece este recurso. Atualize o Enxame no servidor e no app.", detail, status };
  }
  if (status && status >= 500) {
    return { network: false, message: "O controlador encontrou um erro interno. Tente de novo em instantes.", detail, status };
  }
  if (!detail) return { network: false, message: "Algo deu errado. Tente de novo.", detail, status };
  // Controller validation messages are already short and pt-BR friendly; keep them but cap length.
  return { network: false, message: detail.length > 160 ? `${detail.slice(0, 157)}…` : detail, detail, status };
}

export function hostOf(baseUrl: string) {
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl;
  }
}

/** Backoff schedule for automatic reconnection: 2 s, 5 s, then every 15 s. */
export function retryDelay(attempt: number) {
  return attempt <= 1 ? 2000 : attempt === 2 ? 5000 : 15000;
}
