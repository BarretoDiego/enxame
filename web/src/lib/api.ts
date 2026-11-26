import brand from "../../../internal/brand/brand.json";

export const APP_BRAND = brand;

export interface NodeRecord {
  id: string;
  name: string;
  baseUrl: string;
  status: "online" | "offline" | "drained";
  engine: string;
  freeBytes: number;
  totalBytes: number;
  activeJobs: number;
  maxConcurrent: number;
  rxBps: number;
  txBps: number;
  capabilities: string[];
  tags: string[];
  suiteDataRoot?: string;
  lastSeenAt: string;
}

export interface JobRecord {
  id: string;
  parentJobId?: string;
  sourceType: "http" | "magnet" | "torrent" | "ytdlp";
  sourceUri: string;
  name: string;
  category?: string;
  placementMode: "manual" | "freest" | "fanout";
  targetNodeId?: string;
  assignedNodeId?: string;
  destType: "local" | "node" | "mount" | "rclone" | "suite_inbox";
  destTarget?: string;
  destSubpath?: string;
  suiteApp?: string;
  state: string;
  progress: number;
  totalBytes: number;
  downloadedBytes: number;
  uploadedBytes: number;
  downloadBps: number;
  uploadBps: number;
  peers: number;
  seedRatio: number;
  maxSeedRatio: number;
  /** Per-job limits in bytes/s (0 = sem limite). Optional on older controllers. */
  maxDownBps?: number;
  maxUpBps?: number;
  /** 1 alta, 0 normal, -1 baixa. Absent on controllers without queue priority. */
  priority?: number;
  sha256?: string;
  finalPath?: string;
  errorMsg?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

/** Fields accepted by PATCH /v1/jobs/{id}; every field is optional. */
export interface JobPatch {
  priority?: number;
  name?: string;
  category?: string;
  maxDownBps?: number;
  maxUpBps?: number;
  maxSeedRatio?: number;
}

export interface JobInspection {
  sourceType: "http" | "magnet" | "torrent" | "ytdlp";
  name: string;
  category?: string;
  categoryAuto: boolean;
  matchedRuleId?: string;
  matchedRuleName?: string;
  destType: "local" | "node" | "mount" | "rclone" | "suite_inbox";
  suiteApp?: string;
  destTarget?: string;
  destSubpath?: string;
  placementMode: "manual" | "freest" | "fanout";
  assignedNodeId?: string;
  assignedNodeName?: string;
  maxSeedRatio: number;
}

export interface JobEvent {
  id: number;
  jobId: string;
  state: string;
  message: string;
  createdAt: string;
}

export interface RuleRecord {
  id: string;
  name: string;
  priority: number;
  enabled: boolean;
  matchCategory?: string;
  matchExt?: string;
  matchSourceType?: string;
  matchRegex?: string;
  placementMode?: string;
  targetNodeId?: string;
  destType: string;
  destTarget?: string;
  suiteApp?: string;
  destSubpath?: string;
  maxSeedRatio?: number;
}

export interface BandwidthSettings {
  globalMaxDownBps: number;
  globalMaxUpBps: number;
  scheduleEnabled: boolean;
  scheduleStart: string;
  scheduleEnd: string;
  scheduleDownBps: number;
  scheduleUpBps: number;
  defaultSeedRatio: number;
  tempCleanupHours: number;
  defaultDestType: string;
  diskSafetyMarginBytes: number;
  /** Simultaneous active downloads across the mesh (0 = sem limite). */
  maxActiveJobs?: number;
}

export interface PairedDevice {
  id: string;
  name: string;
  platform?: string;
  role: string;
  createdAt: string;
  lastSeenAt?: string;
}

export interface PendingClaim {
  requestId: string;
  device: string;
  platform?: string;
  code: string;
  expiresAt: string;
}

export interface SessionConfig {
  baseUrl: string;
  token: string;
  mode: "paired" | "loopback";
}

interface TauriInternals {
  invoke: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
}

export function isTauriDesktop(): boolean {
  return typeof window !== "undefined" && Boolean((window as unknown as { __TAURI_INTERNALS__?: TauriInternals }).__TAURI_INTERNALS__);
}

export async function tauriInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const internals = (window as unknown as { __TAURI_INTERNALS__?: TauriInternals }).__TAURI_INTERNALS__;
  if (!internals) {
    throw new Error("Tauri runtime unavailable");
  }
  return internals.invoke<T>(cmd, args);
}

const STORAGE_KEY = `${brand.slug}.session.v1`;

export function loadSession(): SessionConfig | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as SessionConfig;
  } catch {
    return null;
  }
}

export async function loadNativeSession(): Promise<SessionConfig | null> {
  if (!isTauriDesktop()) return loadSession();
  try {
    const saved = await tauriInvoke<SessionConfig | null>("enxame_load_session");
    if (saved && saved.baseUrl) {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(saved));
      return saved;
    }
  } catch {
    // fall back to localStorage
  }
  return loadSession();
}

export function saveSession(s: SessionConfig | null) {
  if (!s) {
    localStorage.removeItem(STORAGE_KEY);
    if (isTauriDesktop()) {
      void tauriInvoke("enxame_save_session", { session: null }).catch(() => {});
    }
    return;
  }
  localStorage.setItem(STORAGE_KEY, JSON.stringify(s));
  if (isTauriDesktop()) {
    void tauriInvoke("enxame_save_session", { session: s }).catch(() => {});
  }
}

function parseBody<T>(text: string): T {
  if (!text) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    // Proxies and older controllers may answer 404/405 with plain text.
    return { message: text.trim().slice(0, 200) } as T;
  }
}

export async function smartFetchJson<T>(
  url: string,
  options?: { method?: string; headers?: Record<string, string>; body?: string },
): Promise<{ ok: boolean; status: number; data: T }> {
  if (isTauriDesktop()) {
    const res = await tauriInvoke<{ status: number; body: string }>("enxame_http_request", {
      url,
      method: options?.method || "GET",
      headers: options?.headers || {},
      body: options?.body ?? null,
    });
    const parsed = parseBody<T>(res.body);
    return { ok: res.status >= 200 && res.status < 300, status: res.status, data: parsed };
  }
  const res = await fetch(url, {
    method: options?.method || "GET",
    headers: options?.headers,
    body: options?.body,
  });
  const text = await res.text();
  const parsed = parseBody<T>(text);
  return { ok: res.ok, status: res.status, data: parsed };
}

/** Error raised by ApiClient with the HTTP status, so callers can detect old controllers (404/405). */
export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "ApiError";
  }
}

export class ApiClient {
  constructor(private session: SessionConfig) {}

  private headers(extra?: Record<string, string>): Record<string, string> {
    const h: Record<string, string> = { ...(extra || {}) };
    if (this.session.token) {
      h["Authorization"] = `Bearer ${this.session.token}`;
    }
    return h;
  }

  private url(path: string): string {
    return `${this.session.baseUrl.replace(/\/$/, "")}${path}`;
  }

  async request<T>(path: string, init?: RequestInit): Promise<T> {
    const body = typeof init?.body === "string" ? init.body : undefined;
    const headers = this.headers(body ? { "Content-Type": "application/json" } : undefined);
    const res = await smartFetchJson<T & { message?: string; error?: string }>(this.url(path), {
      method: init?.method || "GET",
      headers,
      body,
    });
    if (!res.ok) {
      throw new ApiError(res.data?.message || res.data?.error || `HTTP ${res.status}`, res.status);
    }
    return res.data as T;
  }

  listNodes() {
    return this.request<{ nodes: NodeRecord[] }>("/v1/nodes");
  }
  registerNode(body: Record<string, unknown>) {
    return this.request<{ node: NodeRecord; heartbeatToken: string }>("/v1/nodes", {
      method: "POST",
      body: JSON.stringify(body),
    });
  }
  refreshNode(id: string) {
    return this.request<{ node: NodeRecord }>(`/v1/nodes/${id}/refresh`, { method: "POST" });
  }
  deleteNode(id: string) {
    return this.request<{ ok: boolean }>(`/v1/nodes/${id}`, { method: "DELETE" });
  }

  listJobs() {
    return this.request<{ jobs: JobRecord[] }>("/v1/jobs");
  }
  getJob(id: string) {
    return this.request<{ job: JobRecord; events: JobEvent[]; children: JobRecord[] }>(`/v1/jobs/${id}`);
  }
  inspectJob(body: Record<string, unknown>) {
    return this.request<JobInspection>("/v1/jobs/inspect", {
      method: "POST",
      body: JSON.stringify(body),
    });
  }
  createJob(body: Record<string, unknown>) {
    return this.request<{ job: JobRecord; children?: JobRecord[] }>("/v1/jobs", {
      method: "POST",
      body: JSON.stringify(body),
    });
  }
  pauseJob(id: string) {
    return this.request<{ job: JobRecord }>(`/v1/jobs/${id}/pause`, { method: "POST" });
  }
  resumeJob(id: string) {
    return this.request<{ job: JobRecord }>(`/v1/jobs/${id}/resume`, { method: "POST" });
  }
  cancelJob(id: string) {
    return this.request<{ job: JobRecord }>(`/v1/jobs/${id}/cancel`, { method: "POST" });
  }
  patchJob(id: string, body: JobPatch) {
    return this.request<{ job: JobRecord }>(`/v1/jobs/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  }
  deleteJob(id: string) {
    return this.request<{ ok: boolean }>(`/v1/jobs/${id}`, { method: "DELETE" });
  }

  listRules() {
    return this.request<{ rules: RuleRecord[] }>("/v1/rules");
  }
  createRule(body: Partial<RuleRecord>) {
    return this.request<{ rule: RuleRecord }>("/v1/rules", {
      method: "POST",
      body: JSON.stringify(body),
    });
  }
  deleteRule(id: string) {
    return this.request<{ ok: boolean }>(`/v1/rules/${id}`, { method: "DELETE" });
  }

  getSettings() {
    return this.request<BandwidthSettings>("/v1/settings");
  }
  saveSettings(body: BandwidthSettings) {
    return this.request<BandwidthSettings>("/v1/settings", {
      method: "PUT",
      body: JSON.stringify(body),
    });
  }
  triggerCleanup() {
    return this.request<{ ok: boolean; nodesNotified: number }>("/v1/maintenance/cleanup", {
      method: "POST",
    });
  }

  createPairSecret() {
    return this.request<{ secret: string; uri?: string; expiresInSec: number }>(
      "/v1/admin/pair/secret",
      { method: "POST" },
    );
  }
  listPendingClaims() {
    return this.request<{ pending: PendingClaim[] }>("/v1/admin/pair/pending");
  }
  approveClaim(id: string) {
    return this.request<{ device: PairedDevice }>(`/v1/admin/pair/approve/${id}`, {
      method: "POST",
      body: JSON.stringify({ role: "owner" }),
    });
  }
  denyClaim(id: string) {
    return this.request<{ ok: boolean }>(`/v1/admin/pair/deny/${id}`, { method: "POST" });
  }
  listDevices() {
    return this.request<{ devices: PairedDevice[] }>("/v1/admin/devices");
  }
  revokeDevice(id: string) {
    return this.request<{ ok: boolean }>(`/v1/admin/devices/${id}`, { method: "DELETE" });
  }

  openEventStream(): EventSource | null {
    if (isTauriDesktop()) return null;
    const qs = this.session.token ? `?token=${encodeURIComponent(this.session.token)}` : "";
    return new EventSource(this.url(`/v1/events/stream${qs}`));
  }
}

const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB"];
const decimalFormat = new Intl.NumberFormat("pt-BR", { minimumFractionDigits: 1, maximumFractionDigits: 1 });

export function formatBytes(n: number): string {
  if (!n || n <= 0) return "0 B";
  let idx = 0;
  let val = n;
  while (val >= 1024 && idx < BYTE_UNITS.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${idx === 0 ? Math.round(val) : decimalFormat.format(val)} ${BYTE_UNITS[idx]}`;
}

export function suiteAppLabel(slug?: string): string {
  switch (slug) {
    case "matine":
      return "Matinê";
    case "vitrola":
      return "Vitrola";
    case "lume-books":
      return "Lume Books";
    case "bau-drive":
      return "Baú Drive";
    case "revela-photos":
      return "Revela Photos";
    case "folio":
      return "Folio";
    default:
      return slug || "";
  }
}
