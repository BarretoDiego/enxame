import type { JobRecord } from "./api";

export type SourceKind = JobRecord["sourceType"];

export const JOB_STATES: Record<string, string> = {
  queued: "Na fila",
  dispatching: "Preparando",
  downloading: "Baixando",
  seeding: "Semeando",
  transferring: "Entregando",
  verifying: "Verificando",
  completed: "Concluído",
  paused: "Pausado",
  failed: "Com erro",
  cancelled: "Cancelado",
};

export const SOURCE_LABELS: Record<SourceKind, string> = {
  http: "HTTP",
  magnet: "Magnet",
  torrent: "Torrent",
  ytdlp: "Vídeo",
};

export const TERMINAL_STATES = new Set(["completed", "failed", "cancelled"]);
const TRANSFER_STATES = new Set(["dispatching", "downloading", "verifying", "transferring"]);

export type StateFilter =
  | "all" | "downloading" | "queued" | "seeding" | "paused" | "completed" | "failed" | "cancelled";

export const STATE_FILTERS: Array<[StateFilter, string]> = [
  ["all", "Todos"],
  ["downloading", "Baixando"],
  ["queued", "Na fila"],
  ["seeding", "Semeando"],
  ["paused", "Pausados"],
  ["completed", "Concluídos"],
  ["failed", "Com erro"],
  ["cancelled", "Cancelados"],
];

export function stateBucket(state: string): StateFilter {
  if (TRANSFER_STATES.has(state)) return "downloading";
  if (state === "queued" || state === "seeding" || state === "paused" || state === "completed"
    || state === "failed" || state === "cancelled") return state;
  return "downloading";
}

export function matchesFilter(job: JobRecord, filter: StateFilter) {
  return filter === "all" || stateBucket(job.state) === filter;
}

/** Jobs that are working or waiting for a slot (badge of the queue nav item). */
export function isActive(job: JobRecord) {
  return !TERMINAL_STATES.has(job.state) && job.state !== "paused";
}

export function isFanoutAggregate(job: JobRecord) {
  return job.placementMode === "fanout" && !job.parentJobId && !job.assignedNodeId;
}

export function isTorrentLike(job: Pick<JobRecord, "sourceType">) {
  return job.sourceType === "magnet" || job.sourceType === "torrent";
}

export function progressPercent(job: JobRecord) {
  return Math.round(Math.min(1, Math.max(0, job.progress || 0)) * 100);
}

export function canPause(job: JobRecord) {
  return !isFanoutAggregate(job) && !TERMINAL_STATES.has(job.state) && job.state !== "paused";
}

export function canResume(job: JobRecord) {
  return !isFanoutAggregate(job) && (job.state === "paused" || job.state === "failed");
}

export function canCancel(job: JobRecord) {
  return !isFanoutAggregate(job) && !TERMINAL_STATES.has(job.state);
}

export function canRemove(job: JobRecord) {
  return !isFanoutAggregate(job) && TERMINAL_STATES.has(job.state);
}

export function formatDuration(seconds: number) {
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  if (seconds < 60) return `${Math.ceil(seconds)} s`;
  if (seconds < 3600) return `${Math.ceil(seconds / 60)} min`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} h ${Math.floor(seconds / 60) % 60} min`;
  return `${Math.floor(seconds / 86400)} d ${Math.floor(seconds / 3600) % 24} h`;
}

export function etaSeconds(job: JobRecord) {
  if (job.state !== "downloading" || job.downloadBps <= 0 || job.totalBytes <= job.downloadedBytes) return 0;
  return (job.totalBytes - job.downloadedBytes) / job.downloadBps;
}

const relative = new Intl.RelativeTimeFormat("pt-BR", { numeric: "auto" });
export function relativeTime(iso: string, now = Date.now()) {
  const diff = (Date.parse(iso) - now) / 1000;
  if (!Number.isFinite(diff)) return "";
  const abs = Math.abs(diff);
  if (abs < 45) return "agora";
  if (abs < 3600) return relative.format(Math.round(diff / 60), "minute");
  if (abs < 86400) return relative.format(Math.round(diff / 3600), "hour");
  return relative.format(Math.round(diff / 86400), "day");
}

/* ------------------------------------------------------------------ priority */

export type Priority = 1 | 0 | -1;
export const PRIORITIES: Array<{ value: Priority; label: string }> = [
  { value: 1, label: "Alta" },
  { value: 0, label: "Normal" },
  { value: -1, label: "Baixa" },
];

export function jobPriority(job: JobRecord): Priority {
  const p = job.priority ?? 0;
  return p > 0 ? 1 : p < 0 ? -1 : 0;
}

export function priorityLabel(p: number) {
  return p > 0 ? "Alta" : p < 0 ? "Baixa" : "Normal";
}

/* ---------------------------------------------------------------------- sort */

export type SortKey = "added" | "name" | "progress" | "speed" | "size" | "priority";
export const SORT_OPTIONS: Array<[SortKey, string]> = [
  ["added", "Adicionado"],
  ["name", "Nome"],
  ["progress", "Progresso"],
  ["speed", "Velocidade"],
  ["size", "Tamanho"],
  ["priority", "Prioridade"],
];

export function compareJobs(a: JobRecord, b: JobRecord, key: SortKey) {
  switch (key) {
    case "name": return a.name.localeCompare(b.name, "pt-BR", { numeric: true, sensitivity: "base" });
    case "progress": return (a.progress || 0) - (b.progress || 0);
    case "speed": return (a.downloadBps + a.uploadBps) - (b.downloadBps + b.uploadBps);
    case "size": return (a.totalBytes || 0) - (b.totalBytes || 0);
    case "priority": return jobPriority(a) - jobPriority(b) || Date.parse(b.createdAt) - Date.parse(a.createdAt);
    default: return Date.parse(a.createdAt) - Date.parse(b.createdAt);
  }
}

/* ------------------------------------------------------------ link grabbing */

export type LinkKind = "magnet" | "http" | "ytdlp" | "invalid";

export interface ParsedLink {
  /** Line index in the textarea (0-based), used to remove a single line. */
  line: number;
  raw: string;
  uri: string;
  kind: LinkKind;
  name: string;
  category: string;
  /** Repeated earlier in the same paste. */
  duplicateInBatch: boolean;
  /** Same magnet hash or URL already exists in the queue. */
  existingJobName?: string;
}

const VIDEO_HOSTS = /(^|\.)(youtube\.com|youtu\.be|vimeo\.com|twitch\.tv|dailymotion\.com|soundcloud\.com|bandcamp\.com|tiktok\.com|instagram\.com|x\.com|twitter\.com|reddit\.com|peertube\.[a-z]+)$/i;
const LINK_PATTERN = /^(?:magnet:\?\S+|https?:\/\/\S+)$/i;
const EXTRACT_PATTERN = /(magnet:\?[^\s"'<>]+|https?:\/\/[^\s"'<>]+)/gi;

export const CATEGORY_LABELS: Record<string, string> = {
  filmes: "Filmes",
  series: "Séries",
  musica: "Música",
  livros: "Livros",
  arquivos: "Arquivos",
  videos: "Vídeos",
};

export function categoryLabel(category?: string) {
  if (!category) return "";
  return CATEGORY_LABELS[category] || category.charAt(0).toLocaleUpperCase("pt-BR") + category.slice(1);
}

function safeDecode(value: string) {
  try {
    return decodeURIComponent(value.replace(/\+/g, " "));
  } catch {
    return value;
  }
}

export function magnetHash(uri: string) {
  const match = /xt=urn:btih:([a-z0-9]+)/i.exec(uri);
  return match ? match[1].toLowerCase() : "";
}

/** Stable identity used to flag duplicates (magnet info-hash or URL without hash fragment). */
export function linkIdentity(uri: string) {
  const hash = magnetHash(uri);
  if (hash) return `btih:${hash}`;
  return uri.trim().replace(/#.*$/, "").toLowerCase();
}

export function guessCategory(name: string, kind: LinkKind) {
  const lower = name.toLowerCase();
  if (/\bs\d{1,2}e\d{1,3}\b|\btemporada\b|\bseason\b|\bcomplete series\b/.test(lower)) return "series";
  if (/\.(mkv|mp4|avi|m4v|mov|webm)$/.test(lower) || /\b(1080p|2160p|720p|4k|bluray|web-?dl|hdrip|x26[45])\b/.test(lower)) return "filmes";
  if (/\.(flac|mp3|m4a|ogg|opus|wav|aac)$/.test(lower) || /\b(flac|discography|album|320kbps)\b/.test(lower)) return "musica";
  if (/\.(epub|pdf|mobi|azw3|cbz|cbr)$/.test(lower) || /\bepub\b/.test(lower)) return "livros";
  if (/\.(iso|img|zip|7z|rar|tar|gz|xz|zst|dmg|pkg|deb|rpm|exe|msi|appimage)$/.test(lower) || /\b(iso|x86_64|amd64|arm64)\b/.test(lower)) return "arquivos";
  if (kind === "ytdlp") return "videos";
  return "";
}

export function inferLinkName(uri: string, kind: LinkKind) {
  if (kind === "magnet") {
    const dn = /[?&]dn=([^&]+)/i.exec(uri);
    if (dn) return safeDecode(dn[1]);
    const hash = magnetHash(uri);
    return hash ? `Magnet ${hash.slice(0, 10)}…` : "Magnet sem nome";
  }
  try {
    const url = new URL(uri);
    if (kind === "ytdlp") {
      const host = url.hostname.replace(/^www\./, "");
      const id = url.searchParams.get("v") || url.pathname.split("/").filter(Boolean).pop() || "";
      return id ? `Vídeo de ${host} (${id})` : `Vídeo de ${host}`;
    }
    const last = url.pathname.split("/").filter(Boolean).pop();
    return last ? safeDecode(last) : url.hostname;
  } catch {
    return uri;
  }
}

export function detectKind(uri: string): LinkKind {
  if (!LINK_PATTERN.test(uri)) return "invalid";
  if (/^magnet:/i.test(uri)) return /xt=urn:btih:/i.test(uri) ? "magnet" : "invalid";
  try {
    const url = new URL(uri);
    if (!url.hostname || !url.hostname.includes(".") && url.hostname !== "localhost") return "invalid";
    return VIDEO_HOSTS.test(url.hostname) ? "ytdlp" : "http";
  } catch {
    return "invalid";
  }
}

/** True when a pasted text carries at least one magnet or HTTP(S) link. */
export function containsLinks(text: string) {
  EXTRACT_PATTERN.lastIndex = 0;
  return EXTRACT_PATTERN.test(text);
}

/**
 * Normalizes free text (a pasted page, a list, a uri-list) into one link per line.
 * Text that has no link at all is kept as-is so the user sees why it is invalid.
 */
export function extractLinks(text: string) {
  const found = text.match(EXTRACT_PATTERN);
  if (!found) return text.trim();
  return found.map((uri) => uri.replace(/[),.;\]]+$/, "")).join("\n");
}

export function parseLinks(text: string, existing: Map<string, string>): ParsedLink[] {
  const seen = new Set<string>();
  const out: ParsedLink[] = [];
  text.split(/\r?\n/).forEach((raw, line) => {
    const uri = raw.trim();
    if (!uri || uri.startsWith("#")) return;
    const kind = detectKind(uri);
    const id = kind === "invalid" ? "" : linkIdentity(uri);
    const name = kind === "invalid" ? uri : inferLinkName(uri, kind);
    out.push({
      line,
      raw,
      uri,
      kind,
      name,
      category: kind === "invalid" ? "" : guessCategory(name, kind),
      duplicateInBatch: Boolean(id) && seen.has(id),
      existingJobName: id ? existing.get(id) : undefined,
    });
    if (id) seen.add(id);
  });
  return out;
}

/* -------------------------------------------------------- error diagnosis */

export type RecoveryAction = "retry" | "switch-node" | "open-nodes" | "open-rules" | "edit-link" | "copy-link";

export interface Diagnosis {
  title: string;
  explanation: string;
  actions: Array<{ action: RecoveryAction; label: string }>;
}

const RETRY = { action: "retry" as const, label: "Tentar de novo" };

const DIAGNOSES: Array<{ test: RegExp; diagnosis: Diagnosis }> = [
  {
    test: /no space left|disk full|enospc|insufficient (disk )?space|not enough (free )?space|espa[cç]o insuficiente|sem espa[cç]o|disk quota/i,
    diagnosis: {
      title: "Sem espaço em disco",
      explanation: "O nó ficou sem espaço livre para gravar o arquivo. Libere espaço, limpe os temporários ou baixe em outro nó.",
      actions: [{ action: "switch-node", label: "Baixar em outro nó" }, { action: "open-nodes", label: "Ver nós" }, RETRY],
    },
  },
  {
    test: /permission denied|eacces|eperm|read-only file system|operation not permitted|access is denied/i,
    diagnosis: {
      title: "Sem permissão para gravar",
      explanation: "O nó não consegue escrever na pasta de destino. Confira as permissões da pasta ou ajuste a regra de destino.",
      actions: [{ action: "open-rules", label: "Abrir regras" }, RETRY],
    },
  },
  {
    test: /checksum|sha-?256 mismatch|hash mismatch|verification failed|corrupt/i,
    diagnosis: {
      title: "Arquivo corrompido",
      explanation: "A verificação de integridade falhou: o conteúdo recebido não confere com o esperado. Baixar de novo costuma resolver.",
      actions: [{ action: "retry", label: "Baixar de novo" }],
    },
  },
  {
    test: /node_at_capacity|node reached maxconcurrent|n[oó] ocupado/i,
    diagnosis: {
      title: "Nó ocupado",
      explanation: "O nó atingiu o limite de downloads simultâneos. Aguarde uma vaga ou escolha outro nó.",
      actions: [RETRY, { action: "switch-node", label: "Trocar de nó" }, { action: "open-nodes", label: "Ver nós" }],
    },
  },
  {
    test: /node .*offline|offline node|dispatch to .* failed|rejected task|connection refused|no route to host|no such host|unreachable|no online nodes|nenhum n[oó]|assigned node not found/i,
    diagnosis: {
      title: "O nó não respondeu",
      explanation: "O nó escolhido está offline ou recusou a tarefa. Tente de novo para o controlador escolher um nó disponível, ou escolha outro.",
      actions: [{ action: "switch-node", label: "Trocar de nó" }, RETRY, { action: "open-nodes", label: "Ver nós" }],
    },
  },
  {
    test: /\b416\b|range not satisfiable|invalid range/i,
    diagnosis: {
      title: "Retomada recusada pelo servidor",
      explanation: "O servidor não aceitou continuar de onde o download parou, geralmente porque o arquivo mudou na origem. Tente de novo para recomeçar.",
      actions: [RETRY, { action: "copy-link", label: "Copiar link" }],
    },
  },
  {
    test: /\b403\b|forbidden|\b401\b|unauthori[sz]ed/i,
    diagnosis: {
      title: "Acesso negado pela origem",
      explanation: "O site recusou o download (HTTP 401/403). O link pode exigir login, ter expirado ou bloquear downloads diretos.",
      actions: [{ action: "edit-link", label: "Usar outro link" }, RETRY],
    },
  },
  {
    test: /\b410\b|\bgone\b|link expired|expirad/i,
    diagnosis: {
      title: "Link expirado",
      explanation: "A origem informa que o arquivo não está mais disponível neste endereço (HTTP 410). Gere um link novo no site de origem.",
      actions: [{ action: "edit-link", label: "Usar outro link" }, { action: "copy-link", label: "Copiar link" }],
    },
  },
  {
    test: /\b404\b|not found|no such file/i,
    diagnosis: {
      title: "Arquivo não encontrado",
      explanation: "O endereço não aponta para um arquivo existente (HTTP 404). Confira se o link está completo ou se foi movido.",
      actions: [{ action: "edit-link", label: "Usar outro link" }, { action: "copy-link", label: "Copiar link" }],
    },
  },
  {
    test: /\b5\d\d\b.*(error|unavailable|gateway)|internal server error|service unavailable|bad gateway/i,
    diagnosis: {
      title: "Servidor de origem indisponível",
      explanation: "O site de origem respondeu com erro interno. Costuma ser temporário; tente de novo em alguns minutos.",
      actions: [RETRY],
    },
  },
  {
    test: /no peers|no seeds|tracker|dht|metadata|stalled/i,
    diagnosis: {
      title: "Sem pares disponíveis",
      explanation: "Ninguém está compartilhando este torrent agora ou os trackers não responderam. Tente mais tarde ou procure outro magnet.",
      actions: [RETRY, { action: "edit-link", label: "Usar outro link" }],
    },
  },
  {
    test: /timeout|timed out|deadline exceeded|connection reset|broken pipe|\beof\b/i,
    diagnosis: {
      title: "Conexão interrompida",
      explanation: "A conexão com a origem caiu ou demorou demais. Tentar de novo continua de onde parou quando a origem permite.",
      actions: [RETRY],
    },
  },
  {
    test: /cancel/i,
    diagnosis: {
      title: "Download cancelado",
      explanation: "O download foi interrompido antes de terminar. Você pode tentar de novo quando quiser.",
      actions: [RETRY],
    },
  },
];

export function diagnoseError(message: string | undefined): Diagnosis {
  const text = message || "";
  for (const entry of DIAGNOSES) {
    if (entry.test.test(text)) return entry.diagnosis;
  }
  return {
    title: "O download falhou",
    explanation: text
      ? "O nó informou um erro que o Enxame não reconhece. Veja os detalhes técnicos abaixo e tente de novo."
      : "O nó não informou o motivo. Tente de novo; se continuar, confira o estado do nó.",
    actions: [RETRY, { action: "open-nodes", label: "Ver nós" }],
  };
}

/* ------------------------------------------------------------- units */

/** Converts bytes/s to a human-friendly KB/s value for form inputs (0 stays 0). */
export function bpsToKbps(bps?: number) {
  return bps && bps > 0 ? Math.round(bps / 1024) : 0;
}

export function kbpsToBps(kbps: number) {
  return kbps > 0 ? Math.round(kbps * 1024) : 0;
}
