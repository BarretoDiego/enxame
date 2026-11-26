import * as SecureStore from "expo-secure-store";

export interface SessionConfig {
  baseUrl: string;
  token: string;
  mode: "paired" | "loopback";
}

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
  tags?: string[];
}

export interface JobRecord {
  id: string;
  sourceType: "http" | "magnet" | "torrent" | "ytdlp";
  sourceUri: string;
  name: string;
  category?: string;
  assignedNodeId?: string;
  parentJobId?: string;
  placementMode?: string;
  destType: string;
  suiteApp?: string;
  state: string;
  progress: number;
  totalBytes: number;
  downloadedBytes: number;
  downloadBps: number;
  uploadBps: number;
  peers: number;
  seedRatio: number;
  destSubpath?: string;
  finalPath?: string;
  sha256?: string;
  errorMsg?: string;
  /** 1 alta, 0 normal, -1 baixa. Absent on controllers older than the priority queue. */
  priority?: number;
  uploadedBytes?: number;
  maxSeedRatio?: number;
  maxDownBps?: number;
  maxUpBps?: number;
  targetNodeId?: string;
  createdAt?: string;
  updatedAt?: string;
  completedAt?: string;
}

export interface JobPatch {
  priority?: number;
  name?: string;
  category?: string;
  maxDownBps?: number;
  maxUpBps?: number;
  maxSeedRatio?: number;
}

export interface ControllerSettings {
  /** 0 = sem limite. Absent on controllers older than the concurrency limit. */
  maxActiveJobs?: number;
  [key: string]: unknown;
}

export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "ApiError";
  }
}

export interface JobDetails {
  job: JobRecord;
  events: { id: number; state: string; message: string; createdAt: string }[] | null;
  children: JobRecord[] | null;
}

export interface JobInspection {
  sourceType: "http" | "magnet" | "torrent" | "ytdlp";
  name: string;
  category?: string;
  categoryAuto: boolean;
  matchedRuleName?: string;
  destType: string;
  suiteApp?: string;
  placementMode: string;
  assignedNodeName?: string;
}

export interface RuleRecord {
  id: string;
  name: string;
  priority: number;
  enabled: boolean;
  matchCategory?: string;
  matchExt?: string;
  destType: string;
  suiteApp?: string;
}

export interface PendingClaim {
  requestId: string;
  device: string;
  code: string;
}

export interface PairedDevice {
  id: string;
  name: string;
  role: string;
}

const SESSION_KEY = "enxame.session.v1";

export async function loadSession(): Promise<SessionConfig | null> {
  try {
    const raw = await SecureStore.getItemAsync(SESSION_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as SessionConfig;
  } catch {
    return null;
  }
}

export async function saveSession(session: SessionConfig | null): Promise<void> {
  if (!session) {
    await SecureStore.deleteItemAsync(SESSION_KEY);
    return;
  }
  await SecureStore.setItemAsync(SESSION_KEY, JSON.stringify(session));
}

export class EnxameApi {
  constructor(private session: SessionConfig) {}

  private url(path: string): string {
    return `${this.session.baseUrl.replace(/\/$/, "")}${path}`;
  }

  async request<T>(path: string, init?: RequestInit): Promise<T> {
    const headers: Record<string, string> = {};
    if (this.session.token) headers["Authorization"] = `Bearer ${this.session.token}`;
    if (init?.body) headers["Content-Type"] = "application/json";
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 20_000);
    try {
      const res = await fetch(this.url(path), { ...init, headers, signal: controller.signal });
      const body = await res.text();
      let json;
      try {
        json = body ? JSON.parse(body) : {};
      } catch {
        throw new ApiError(res.ok ? "Resposta inválida do servidor Enxame." : `HTTP ${res.status}`, res.status);
      }
      if (!res.ok) {
        throw new ApiError(json?.message || json?.error || `HTTP ${res.status}`, res.status);
      }
      return json as T;
    } catch (error) {
      if (controller.signal.aborted) throw new ApiError("O servidor demorou para responder.", 0);
      if (error instanceof ApiError) throw error;
      throw new ApiError("Não foi possível alcançar o servidor Enxame.", 0);
    } finally {
      clearTimeout(timeout);
    }
  }

  listJobs() {
    return this.request<{ jobs: JobRecord[] }>("/v1/jobs");
  }
  getJob(id: string) {
    return this.request<JobDetails>(`/v1/jobs/${encodeURIComponent(id)}`);
  }
  inspectJob(body: Record<string, unknown>) {
    return this.request<JobInspection>("/v1/jobs/inspect", {
      method: "POST",
      body: JSON.stringify(body),
    });
  }
  createJob(body: Record<string, unknown>) {
    return this.request<{ job: JobRecord }>("/v1/jobs", {
      method: "POST",
      body: JSON.stringify(body),
    });
  }
  async patchJob(id: string, body: JobPatch): Promise<JobRecord> {
    const res = await this.request<{ job?: JobRecord } & Partial<JobRecord>>(`/v1/jobs/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
    return (res.job ?? res) as JobRecord;
  }
  getSettings() {
    return this.request<ControllerSettings>("/v1/settings");
  }
  updateSettings(settings: ControllerSettings) {
    return this.request<ControllerSettings>("/v1/settings", { method: "PUT", body: JSON.stringify(settings) });
  }
  pauseJob(id: string) {
    return this.request(`/v1/jobs/${id}/pause`, { method: "POST" });
  }
  resumeJob(id: string) {
    return this.request(`/v1/jobs/${id}/resume`, { method: "POST" });
  }
  cancelJob(id: string) {
    return this.request(`/v1/jobs/${id}/cancel`, { method: "POST" });
  }
  deleteJob(id: string) {
    return this.request(`/v1/jobs/${id}`, { method: "DELETE" });
  }
  listNodes() {
    return this.request<{ nodes: NodeRecord[] }>("/v1/nodes");
  }
  refreshNode(id: string) {
    return this.request(`/v1/nodes/${id}/refresh`, { method: "POST" });
  }
  listRules() {
    return this.request<{ rules: RuleRecord[] }>("/v1/rules");
  }
  createRule(body: Partial<RuleRecord>) {
    return this.request("/v1/rules", { method: "POST", body: JSON.stringify(body) });
  }
  deleteRule(id: string) {
    return this.request(`/v1/rules/${id}`, { method: "DELETE" });
  }
  triggerCleanup() {
    return this.request<{ ok: boolean; nodesNotified: number }>("/v1/maintenance/cleanup", {
      method: "POST",
    });
  }
  createPairSecret() {
    return this.request<{ secret: string; uri?: string }>("/v1/admin/pair/secret", { method: "POST" });
  }
  listPendingClaims() {
    return this.request<{ pending: PendingClaim[] }>("/v1/admin/pair/pending");
  }
  approveClaim(id: string) {
    return this.request(`/v1/admin/pair/approve/${id}`, {
      method: "POST",
      body: JSON.stringify({ role: "owner" }),
    });
  }
  denyClaim(id: string) {
    return this.request(`/v1/admin/pair/deny/${id}`, { method: "POST" });
  }
  listDevices() {
    return this.request<{ devices: PairedDevice[] }>("/v1/admin/devices");
  }
}

export function formatBytes(n: number): string {
  if (!n || n <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let idx = 0;
  let val = n;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val.toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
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
    default:
      return slug || "";
  }
}
