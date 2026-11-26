import type { Ionicons } from "@expo/vector-icons";
import { suiteAppLabel, type JobRecord } from "./api";
import type { Palette } from "./theme";

export type QueueFilter = "all" | "active" | "queued" | "paused" | "completed" | "problem";
export type JobAction = "pause" | "resume" | "retry" | "cancel" | "remove";
export type SortKey = "added" | "name" | "progress" | "speed" | "size" | "priority";
export interface SortState {
  key: SortKey;
  dir: "asc" | "desc";
}

type IconName = keyof typeof Ionicons.glyphMap;

export const QUEUE_FILTERS: { id: QueueFilter; label: string }[] = [
  { id: "all", label: "Todos" },
  { id: "active", label: "Em andamento" },
  { id: "queued", label: "Na fila" },
  { id: "paused", label: "Pausados" },
  { id: "completed", label: "Concluídos" },
  { id: "problem", label: "Com erro" },
];

export const SORT_OPTIONS: { key: SortKey; label: string; icon: IconName; defaultDir: "asc" | "desc" }[] = [
  { key: "added", label: "Adicionado", icon: "time-outline", defaultDir: "desc" },
  { key: "name", label: "Nome", icon: "text-outline", defaultDir: "asc" },
  { key: "progress", label: "Progresso", icon: "pie-chart-outline", defaultDir: "desc" },
  { key: "speed", label: "Velocidade", icon: "speedometer-outline", defaultDir: "desc" },
  { key: "size", label: "Tamanho", icon: "file-tray-full-outline", defaultDir: "desc" },
  { key: "priority", label: "Prioridade", icon: "flag-outline", defaultDir: "desc" },
];

export const DEFAULT_SORT: SortState = { key: "added", dir: "desc" };

export const STATE_LABELS: Record<string, string> = {
  queued: "Na fila",
  dispatching: "Encaminhando",
  downloading: "Baixando",
  seeding: "Semeando",
  transferring: "Entregando",
  verifying: "Verificando",
  completed: "Concluído",
  paused: "Pausado",
  failed: "Falhou",
  cancelled: "Cancelado",
};

export const SOURCE_LABELS: Record<JobRecord["sourceType"], string> = {
  http: "HTTP",
  magnet: "Magnet",
  torrent: "Torrent",
  ytdlp: "Vídeo",
};

export const SOURCE_ICONS: Record<JobRecord["sourceType"], IconName> = {
  http: "document-outline",
  magnet: "magnet-outline",
  torrent: "magnet-outline",
  ytdlp: "videocam-outline",
};

export const PRIORITIES: { value: number; label: string; icon: IconName }[] = [
  { value: 1, label: "Alta", icon: "arrow-up" },
  { value: 0, label: "Normal", icon: "remove" },
  { value: -1, label: "Baixa", icon: "arrow-down" },
];

export const CATEGORY_CHIPS = [
  { id: "", label: "Auto" },
  { id: "filmes", label: "Filmes" },
  { id: "series", label: "Séries" },
  { id: "musica", label: "Música" },
  { id: "livros", label: "Livros" },
  { id: "arquivos", label: "Arquivos" },
];

const DESTINATION_LABELS: Record<string, string> = {
  local: "Pasta local",
  node: "Outro nó",
  mount: "Pasta de rede",
  rclone: "Rclone",
};

const TERMINAL = new Set(["completed", "failed", "cancelled"]);
const ACTIVE = new Set(["dispatching", "downloading", "transferring", "verifying", "seeding"]);
const PAUSABLE = new Set(["queued", "dispatching", "downloading", "seeding", "verifying"]);

export function isTerminal(job: JobRecord) {
  return TERMINAL.has(job.state);
}

export function isFanoutAggregate(job: JobRecord) {
  return job.placementMode === "fanout" && !job.parentJobId && !job.assignedNodeId;
}

export function isTorrent(job: JobRecord) {
  return job.sourceType === "magnet" || job.sourceType === "torrent";
}

export function queueGroup(state: string): Exclude<QueueFilter, "all"> {
  if (state === "completed") return "completed";
  if (state === "queued") return "queued";
  if (state === "paused") return "paused";
  if (state === "failed" || state === "cancelled") return "problem";
  return "active";
}

export function isActive(job: JobRecord) {
  return ACTIVE.has(job.state);
}

export function priorityOf(job: JobRecord): number {
  return typeof job.priority === "number" ? Math.max(-1, Math.min(1, Math.round(job.priority))) : 0;
}

export function priorityLabel(value: number) {
  return PRIORITIES.find((p) => p.value === value)?.label ?? "Normal";
}

export function canApply(job: JobRecord, action: JobAction): boolean {
  if (isFanoutAggregate(job)) return action === "remove" && isTerminal(job);
  switch (action) {
    case "pause":
      return PAUSABLE.has(job.state);
    case "resume":
      return job.state === "paused";
    case "retry":
      return job.state === "failed" || job.state === "cancelled";
    case "cancel":
      return !isTerminal(job);
    case "remove":
      return true;
  }
}

/** The single most useful one-tap action for a row. */
export function primaryAction(job: JobRecord): JobAction | null {
  if (canApply(job, "pause")) return "pause";
  if (canApply(job, "resume")) return "resume";
  if (canApply(job, "retry")) return "retry";
  return null;
}

export const ACTION_LABELS: Record<JobAction, string> = {
  pause: "Pausar",
  resume: "Retomar",
  retry: "Tentar de novo",
  cancel: "Cancelar",
  remove: "Remover",
};

export const ACTION_ICONS: Record<JobAction, IconName> = {
  pause: "pause",
  resume: "play",
  retry: "refresh",
  cancel: "close-circle-outline",
  remove: "trash-outline",
};

export const ACTION_DONE: Record<JobAction, [string, string]> = {
  pause: ["download pausado", "downloads pausados"],
  resume: ["download retomado", "downloads retomados"],
  retry: ["download reiniciado", "downloads reiniciados"],
  cancel: ["download cancelado", "downloads cancelados"],
  remove: ["download removido", "downloads removidos"],
};

export function stateColor(job: JobRecord, c: Palette): string {
  switch (job.state) {
    case "completed":
      return c.success;
    case "failed":
      return c.danger;
    case "cancelled":
    case "paused":
      return c.subtle;
    case "queued":
      return c.info;
    default:
      return c.accent;
  }
}

export function destinationLabel(type: string, app?: string) {
  return type === "suite_inbox" ? `Inbox ${suiteAppLabel(app) || "da Suite"}` : DESTINATION_LABELS[type] ?? type;
}

export function etaSeconds(job: JobRecord): number {
  const remaining = job.totalBytes - job.downloadedBytes;
  if (job.state !== "downloading" || job.downloadBps <= 0 || remaining <= 0) return 0;
  return remaining / job.downloadBps;
}

export function progressPct(job: JobRecord): number {
  return Math.min(100, Math.max(0, Math.round((job.progress || 0) * 100)));
}

function createdTime(job: JobRecord) {
  const t = job.createdAt ? new Date(job.createdAt).getTime() : NaN;
  return Number.isNaN(t) ? 0 : t;
}

export function sortJobs(jobs: JobRecord[], sort: SortState): JobRecord[] {
  const dir = sort.dir === "asc" ? 1 : -1;
  const indexed = jobs.map((job, index) => ({ job, index }));
  const compare = (a: JobRecord, b: JobRecord): number => {
    switch (sort.key) {
      case "name":
        return a.name.localeCompare(b.name, "pt-BR", { sensitivity: "base", numeric: true });
      case "progress":
        return (a.progress || 0) - (b.progress || 0);
      case "speed":
        return (a.downloadBps || 0) - (b.downloadBps || 0);
      case "size":
        return (a.totalBytes || 0) - (b.totalBytes || 0);
      case "priority":
        return priorityOf(a) - priorityOf(b);
      case "added":
        return createdTime(a) - createdTime(b);
    }
  };
  indexed.sort((x, y) => compare(x.job, y.job) * dir || x.index - y.index);
  return indexed.map((entry) => entry.job);
}
