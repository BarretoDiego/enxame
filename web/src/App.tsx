import { useEffect, useMemo, useRef, useState } from "react";
import {
  Download,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Server,
  Settings,
  SlidersHorizontal,
  Trash2,
  XCircle,
  LogOut,
  CheckCircle2,
  QrCode,
  Sparkles,
  Search,
  ArrowDownToLine,
  ArrowUpFromLine,
  X,
} from "lucide-react";
import {
  APP_BRAND,
  ApiClient,
  formatBytes,
  isTauriDesktop,
  loadNativeSession,
  loadSession,
  saveSession,
  suiteAppLabel,
  type BandwidthSettings,
  type JobEvent,
  type JobRecord,
  type NodeRecord,
  type PairedDevice,
  type PendingClaim,
  type RuleRecord,
  type SessionConfig,
} from "./lib/api";
import { PairingScreen } from "./components/PairingScreen";
import { AddJobModal } from "./components/AddJobModal";

type ActiveView = "queue" | "nodes" | "rules" | "settings";

const JOB_STATES: Record<string, string> = {
  queued: "Na fila", dispatching: "Preparando", downloading: "Baixando",
  seeding: "Semeando", transferring: "Entregando", verifying: "Verificando",
  completed: "Concluído", paused: "Pausado", failed: "Com erro", cancelled: "Cancelado",
};

const SOURCE_LABELS: Record<JobRecord["sourceType"], string> = {
  http: "HTTP", magnet: "Magnet", torrent: "Torrent", ytdlp: "Vídeo",
};

const TERMINAL_STATES = ["completed", "failed", "cancelled"];
const FILTERS = [
  ["all", "Todos"], ["active", "Ativos"], ["seeding", "Semeando"],
  ["completed", "Concluídos"], ["paused", "Pausados"], ["failed", "Com erro"],
  ["cancelled", "Cancelados"],
];

function matchesState(job: JobRecord, filter: string) {
  if (filter === "all") return true;
  if (filter === "active") return ![...TERMINAL_STATES, "paused"].includes(job.state);
  return job.state === filter;
}

function isFanoutAggregate(job: JobRecord) {
  return job.placementMode === "fanout" && !job.parentJobId && !job.assignedNodeId;
}

function progressPercent(job: JobRecord) {
  return Math.round(Math.min(1, Math.max(0, job.progress || 0)) * 100);
}

function eta(job: JobRecord) {
  if (job.state !== "downloading" || job.downloadBps <= 0 || job.totalBytes <= job.downloadedBytes) return null;
  const seconds = Math.ceil((job.totalBytes - job.downloadedBytes) / job.downloadBps);
  if (seconds < 60) return `${seconds} s`;
  if (seconds < 3600) return `${Math.ceil(seconds / 60)} min`;
  return `${Math.floor(seconds / 3600)} h ${Math.floor(seconds / 60) % 60} min`;
}

function queueSort(left: JobRecord, right: JobRecord, order: string) {
  if (order === "name") return left.name.localeCompare(right.name, "pt-BR");
  if (order === "speed") return right.downloadBps - left.downloadBps;
  if (order === "progress") return right.progress - left.progress;
  return Date.parse(right.createdAt) - Date.parse(left.createdAt);
}


const RULE_PRESETS: Array<Partial<RuleRecord> & { label: string }> = [
  { label: "Filmes → Matinê", name: "Filmes → Matinê", priority: 30, matchCategory: "filmes", destType: "suite_inbox", suiteApp: "matine" },
  { label: "Séries → Matinê", name: "Séries → Matinê", priority: 31, matchCategory: "series", destType: "suite_inbox", suiteApp: "matine" },
  { label: "Música → Vitrola", name: "Música → Vitrola", priority: 10, matchCategory: "musica", destType: "suite_inbox", suiteApp: "vitrola" },
  { label: "Livros → Lume Books", name: "Livros → Lume Books", priority: 40, matchCategory: "livros", destType: "suite_inbox", suiteApp: "lume-books" },
  { label: "Arquivos/ISOs → Baú Drive", name: "Arquivos e ISOs → Baú Drive", priority: 50, matchCategory: "arquivos", destType: "suite_inbox", suiteApp: "bau-drive" },
];

export function App() {
  const [session, setSession] = useState<SessionConfig | null>(() => {
    const saved = loadSession();
    if (saved) return saved;
    if (!isTauriDesktop() && (window.location.hostname === "127.0.0.1" || window.location.hostname === "localhost")) {
      return { baseUrl: window.location.origin, token: "", mode: "loopback" };
    }
    return null;
  });

  useEffect(() => {
    if (!isTauriDesktop()) return;
    loadNativeSession().then((saved) => {
      if (saved) setSession(saved);
    });
  }, []);

  const client = useMemo(() => (session ? new ApiClient(session) : null), [session]);

  const [view, setView] = useState<ActiveView>("queue");
  const [jobs, setJobs] = useState<JobRecord[]>([]);
  const [nodes, setNodes] = useState<NodeRecord[]>([]);
  const [rules, setRules] = useState<RuleRecord[]>([]);
  const [settings, setSettings] = useState<BandwidthSettings | null>(null);
  const [selectedJobId, setSelectedJobId] = useState<string>("");
  const [inspection, setInspection] = useState<{ id: string; events: JobEvent[]; children: JobRecord[] }>();
  const [inspectionError, setInspectionError] = useState("");
  const [query, setQuery] = useState("");
  const [order, setOrder] = useState("recent");
  const [pendingJobIds, setPendingJobIds] = useState<string[]>([]);
  const [jobsLoaded, setJobsLoaded] = useState(false);
  const [queueError, setQueueError] = useState("");
  const [showAddJob, setShowAddJob] = useState(false);
  const [modalInitialUri, setModalInitialUri] = useState("");
  const [quickUri, setQuickUri] = useState("");
  const [quickBusy, setQuickBusy] = useState(false);
  const [batchMode, setBatchMode] = useState(false);
  const batchUris = [...new Set(quickUri.split(/\r?\n/).map((uri) => uri.trim()).filter(Boolean))];
  const refreshRevision = useRef(0);
  const appliedRefreshRevision = useRef(0);
  const activeClient = useRef(client);
  activeClient.current = client;
  const [filterState, setFilterState] = useState<string>("all");
  const [toast, setToast] = useState<string>("");

  // Node registration form
  const [nodeName, setNodeName] = useState("");
  const [nodeUrl, setNodeUrl] = useState("http://127.0.0.1:4641");
  const [nodeToken, setNodeToken] = useState("");
  const [nodeTags, setNodeTags] = useState("homelab");
  const [lastHbToken, setLastHbToken] = useState("");

  // Rule creation form
  const [ruleName, setRuleName] = useState("");
  const [ruleCat, setRuleCat] = useState("");
  const [ruleExt, setRuleExt] = useState("");
  const [ruleDest, setRuleDest] = useState("suite_inbox");
  const [ruleSuiteApp, setRuleSuiteApp] = useState("matine");

  // Pairing admin state
  const [qrSecret, setQrSecret] = useState<{ secret: string; uri?: string } | null>(null);
  const [pendingClaims, setPendingClaims] = useState<PendingClaim[]>([]);
  const [devices, setDevices] = useState<PairedDevice[]>([]);

  async function refreshAll(api: ApiClient) {
    const revision = ++refreshRevision.current;
    const [j, n, r, limits] = await Promise.allSettled([
      api.listJobs(),
      api.listNodes(),
      api.listRules(),
      api.getSettings(),
    ]);
    if (revision <= appliedRefreshRevision.current || activeClient.current !== api) return;
    appliedRefreshRevision.current = revision;
    if (j.status === "fulfilled") {
      setJobs(j.value.jobs || []);
      setJobsLoaded(true);
      setQueueError("");
    } else {
      setQueueError(j.reason instanceof Error ? j.reason.message : String(j.reason));
    }
    if (n.status === "fulfilled") setNodes(n.value.nodes || []);
    if (r.status === "fulfilled") setRules(r.value.rules || []);
    if (limits.status === "fulfilled") setSettings(limits.value);
  }

  async function refreshPairingAdmin(api: ApiClient) {
    try {
      const [p, d] = await Promise.all([api.listPendingClaims(), api.listDevices()]);
      setPendingClaims(p.pending || []);
      setDevices(d.devices || []);
    } catch {
      // Non-owner or remote device without admin privileges
    }
  }

  useEffect(() => {
    function onDeepLink(ev: Event) {
      const uri = (ev as CustomEvent<string>).detail?.trim();
      if (!uri) return;
      if (uri.toLowerCase().startsWith("magnet:") || uri.toLowerCase().startsWith("http")) {
        setModalInitialUri(uri);
        setShowAddJob(true);
      }
    }
    window.addEventListener("enxame:deep-link", onDeepLink);
    return () => window.removeEventListener("enxame:deep-link", onDeepLink);
  }, []);

  useEffect(() => {
    if (!client) return;
    const es = client.openEventStream();
    if (!es) {
      let stopped = false;
      let timer: ReturnType<typeof setTimeout>;
      async function poll(api: ApiClient) {
        await refreshAll(api);
        if (!stopped) timer = setTimeout(() => void poll(api), 3000);
      }
      void poll(client);
      return () => {
        stopped = true;
        clearTimeout(timer);
      };
    }
    void refreshAll(client);
    es.addEventListener("open", () => refreshAll(client));
    es.addEventListener("job.created", () => refreshAll(client));
    es.addEventListener("job.deleted", () => refreshAll(client));
    es.addEventListener("job.updated", (ev) => {
      try {
        const parsed = JSON.parse((ev as MessageEvent).data) as { payload: JobRecord };
        setJobs((prev) => {
          const idx = prev.findIndex((j) => j.id === parsed.payload.id);
          if (idx < 0) return [parsed.payload, ...prev];
          const next = [...prev];
          next[idx] = parsed.payload;
          return next;
        });
      } catch {
        // ignore malformed frame
      }
    });
    es.addEventListener("node.updated", (ev) => {
      try {
        const parsed = JSON.parse((ev as MessageEvent).data) as { payload: NodeRecord };
        setNodes((prev) => {
          const idx = prev.findIndex((n) => n.id === parsed.payload.id);
          if (idx < 0) return [...prev, parsed.payload];
          const next = [...prev];
          next[idx] = parsed.payload;
          return next;
        });
      } catch {
        // ignore
      }
    });
    return () => es.close();
  }, [client]);

  const selectedJob = jobs.find((job) => job.id === selectedJobId);
  const selectedState = selectedJob?.state;
  useEffect(() => {
    if (!client || !selectedJobId || !selectedState || view !== "queue") return;
    let active = true;
    setInspectionError("");
    client.getJob(selectedJobId).then((details) => {
      if (active) setInspection({ id: selectedJobId, events: details.events || [], children: details.children || [] });
    }).catch((error: unknown) => {
      if (active) setInspectionError(error instanceof Error ? error.message : String(error));
    });
    return () => { active = false; };
  }, [client, selectedJobId, selectedState, view]);

  useEffect(() => {
    if (client && view === "settings") {
      refreshPairingAdmin(client);
    }
  }, [client, view]);

  if (!session || !client) {
    return (
      <PairingScreen
        onConnected={(s) => {
          saveSession(s);
          setSession(s);
        }}
      />
    );
  }

  async function handleQuickAdd() {
    if (!client || quickBusy || batchUris.length === 0) return;
    const uris = batchMode ? batchUris : [quickUri.trim()];
    const invalid = uris.findIndex((uri) => !/^(?:https?:\/\/[^\s]+|magnet:\?[^\s]+)$/i.test(uri));
    if (invalid !== -1) {
      setToast(`Verifique o link ${invalid + 1}. Use uma URL HTTP(S) ou um magnet.`);
      return;
    }
    setQuickBusy(true);
    const failures: string[] = [];
    let firstError = "";
    let lastJob: JobRecord | undefined;
    try {
      for (const uri of uris) {
        if (activeClient.current !== client) return;
        try {
          const result = await client.createJob({ sourceUri: uri });
          lastJob = result.job;
        } catch (error) {
          failures.push(uri);
          firstError ||= error instanceof Error ? error.message : String(error);
        }
      }
      if (activeClient.current !== client) return;
      setQuickUri(failures.join("\n"));
      const count = uris.length - failures.length;
      if (failures.length) {
        setToast(`${count} de ${uris.length} adicionados. Os links com falha ficaram no campo. ${firstError}`);
      } else {
        setToast(uris.length === 1 ? `Adicionado: ${lastJob?.name}` : `${count} downloads adicionados.`);
        setBatchMode(false);
      }
      await refreshAll(client);
    } finally {
      setQuickBusy(false);
    }
  }

  const nodeNameMap = new Map(nodes.map((n) => [n.id, n.name]));
  const search = query.trim().toLocaleLowerCase("pt-BR");
  const filteredJobs = jobs.filter((job) =>
    matchesState(job, filterState) &&
    [job.name, job.category, SOURCE_LABELS[job.sourceType], nodeNameMap.get(job.assignedNodeId || "")]
      .some((value) => value?.toLocaleLowerCase("pt-BR").includes(search)),
  ).sort((left, right) => queueSort(left, right, order));
  const onlineNodes = nodes.filter((node) => node.status === "online");
  const totalFreeBytes = onlineNodes.reduce((acc, n) => acc + (n.freeBytes || 0), 0);
  const transfers = jobs.reduce((totals, job) => {
    if (isFanoutAggregate(job)) return totals;
    return { down: totals.down + job.downloadBps, up: totals.up + job.uploadBps };
  }, { down: 0, up: 0 });

  async function changeJob(job: JobRecord, action: "pause" | "resume" | "cancel" | "delete") {
    if (!client || pendingJobIds.includes(job.id)) return;
    const confirmation = action === "cancel"
      ? `Cancelar “${job.name}” e solicitar a limpeza dos temporários?`
      : action === "delete" ? `Remover “${job.name}” do histórico?` : "";
    if (confirmation && !window.confirm(confirmation)) return;
    setPendingJobIds((ids) => [...ids, job.id]);
    try {
      switch (action) {
        case "pause": await client.pauseJob(job.id); break;
        case "resume": await client.resumeJob(job.id); break;
        case "cancel": await client.cancelJob(job.id); break;
        case "delete":
          await client.deleteJob(job.id);
          setSelectedJobId((id) => id === job.id ? "" : id);
          break;
      }
      await refreshAll(client);
    } catch (error) {
      setToast(error instanceof Error ? error.message : String(error));
    } finally {
      setPendingJobIds((ids) => ids.filter((id) => id !== job.id));
    }
  }

  return (
    <div className={`app-shell ${view === "queue" && selectedJob ? "has-inspector" : ""}`}>
      <header className="topbar">
        <div className="brand">
          <img src="/icon.svg" alt={APP_BRAND.displayName} width={28} height={28} />
          <span>{APP_BRAND.displayName}</span>
        </div>
        <div className="topbar-actions">
          <button
            className="btn btn-primary"
            onClick={() => {
              setModalInitialUri("");
              setShowAddJob(true);
            }}
          >
            <Plus size={15} /> Novo Download
          </button>
          <button className="btn" onClick={() => refreshAll(client)} title="Atualizar" aria-label="Atualizar">
            <RefreshCw size={15} />
          </button>
          <button
            className="btn"
            onClick={() => {
              saveSession(null);
              setSession(null);
              setJobs([]);
              setNodes([]);
              setRules([]);
              setSettings(null);
              setSelectedJobId("");
              setInspection(undefined);
              setJobsLoaded(false);
              setQueueError("");
              setQuickUri("");
              setBatchMode(false);
              setToast("");
            }}
            title="Desconectar" aria-label="Desconectar"
          >
            <LogOut size={15} />
          </button>
        </div>
      </header>

      <aside className="sidebar">
        <div>

          <button className={`nav-item ${view === "queue" ? "active" : ""}`} onClick={() => setView("queue")}>
            <Download size={16} /> Fila & Histórico
            <span className="nav-count">{jobs.length}</span>
          </button>
          <button className={`nav-item ${view === "nodes" ? "active" : ""}`} onClick={() => setView("nodes")}>
            <Server size={16} /> Nós da Malha
            <span className="nav-count">{nodes.filter((n) => n.status === "online").length}/{nodes.length}</span>
          </button>
          <button className={`nav-item ${view === "rules" ? "active" : ""}`} onClick={() => setView("rules")}>
            <SlidersHorizontal size={16} /> Regras de Destino
            <span className="nav-count">{rules.length}</span>
          </button>
          <button className={`nav-item ${view === "settings" ? "active" : ""}`} onClick={() => setView("settings")}>
            <Settings size={16} /> Limites & Pareamento
          </button>
        </div>

        <div className="storage-card">
          <div className="row" style={{ justifyContent: "space-between" }}>
            <strong>Malha Mesh</strong>
            <span className="mono">{nodes.filter((n) => n.status === "online").length} online</span>
          </div>
          <div className="muted">Espaço livre nos nós online: <span className="mono">{formatBytes(totalFreeBytes)}</span></div>
          <div className="muted">Sessão: <span className="mono">{isTauriDesktop() ? "desktop" : session.mode}</span></div>
        </div>
      </aside>

      <main className="main-pane">
        {view === "queue" && (
          <>
            <div className="main-header queue-header">
              <div>
                <h2>Downloads</h2>
                <span className="muted">{jobs.length} na fila e no histórico</span>
              </div>
              <div className="queue-rates" aria-label="Taxas de transferência">
                <span title="Download"><ArrowDownToLine size={15} /> {formatBytes(transfers.down)}/s</span>
                <span title="Upload"><ArrowUpFromLine size={15} /> {formatBytes(transfers.up)}/s</span>
              </div>
            </div>
            <form className={`quick-add-bar ${batchMode ? "batch-add" : ""}`} onSubmit={(event) => { event.preventDefault(); void handleQuickAdd(); }}>
              <Sparkles size={16} aria-hidden="true" />
              {batchMode ? (
                <textarea className="input" rows={3} aria-label="Links do lote" placeholder="Um magnet ou link HTTP(S) por linha"
                  value={quickUri} disabled={quickBusy} onChange={(event) => setQuickUri(event.target.value)} />
              ) : (
                <input className="input" aria-label="Link do download" placeholder="Cole um magnet, URL de arquivo ou vídeo"
                  value={quickUri} disabled={quickBusy} onChange={(event) => setQuickUri(event.target.value)}
                  onPaste={(event) => {
                    const pasted = event.clipboardData.getData("text").trim();
                    if (!pasted.includes("\n")) return;
                    event.preventDefault();
                    setBatchMode(true);
                    setQuickUri([quickUri.trim(), pasted].filter(Boolean).join("\n"));
                  }} />
              )}
              <div className="row quick-controls">
                <button className="btn" type="button" aria-pressed={batchMode} disabled={quickBusy || (batchMode && batchUris.length > 1)}
                  onClick={() => { if (batchMode) setQuickUri(batchUris[0] || ""); setBatchMode(!batchMode); }}>
                  {batchMode ? "Link único" : "Em lote"}
                </button>
                <button className="btn btn-primary" disabled={quickBusy || batchUris.length === 0}>
                  <Download size={14} /> {quickBusy ? "Enviando…" : batchMode ? `Adicionar ${batchUris.length}` : "Baixar"}
                </button>
              </div>
            </form>
            <div className="queue-controls">
              <div className="row queue-search">
                <Search size={16} aria-hidden="true" />
                <input className="input" type="search" aria-label="Buscar downloads" placeholder="Buscar nome, categoria ou nó"
                  value={query} onChange={(event) => setQuery(event.target.value)} />
                <select className="select" aria-label="Ordenar downloads" value={order} onChange={(event) => setOrder(event.target.value)}>
                  <option value="recent">Mais recentes</option>
                  <option value="name">Nome</option>
                  <option value="speed">Velocidade</option>
                  <option value="progress">Progresso</option>
                </select>
              </div>
              <div className="chip-row" aria-label="Filtrar por estado">
                {FILTERS.map(([key, label]) => (
                  <button key={key} className={`chip ${filterState === key ? "active" : ""}`}
                    aria-pressed={filterState === key} onClick={() => setFilterState(key)}>
                    {label} <span>{jobs.filter((job) => matchesState(job, key)).length}</span>
                  </button>
                ))}
              </div>
            </div>
            <div className="scroll-list queue-list">
              {queueError && (
                <div className="queue-notice" role="alert">
                  <span>Não foi possível atualizar a fila. {queueError}</span>
                  <button className="btn btn-sm" onClick={() => void refreshAll(client)}>Tentar novamente</button>
                </div>
              )}
              {!queueError && filteredJobs.length === 0 && (
                <div className="empty-state">
                  {!jobsLoaded ? "Carregando downloads…" : jobs.length === 0 ? "Cole um link acima ou abra Novo Download para adicionar um .torrent." : "Nenhum download corresponde aos filtros."}
                  {jobsLoaded && jobs.length > 0 && (
                    <button className="btn" onClick={() => { setQuery(""); setFilterState("all"); }}>Limpar filtros</button>
                  )}
                </div>
              )}
              {filteredJobs.map((job) => {
                const pct = progressPercent(job);
                const statusClass = job.state === "completed" ? "pill-ok" : job.state === "failed" ? "pill-err" : "pill-accent";
                const remaining = eta(job);
                const pending = pendingJobIds.includes(job.id);
                const terminal = TERMINAL_STATES.includes(job.state);
                const fanoutParent = isFanoutAggregate(job);
                return (
                  <article key={job.id} className={`card queue-card ${selectedJob?.id === job.id ? "selected" : ""}`}>
                    <button className="queue-card-heading" onClick={() => setSelectedJobId(job.id)}
                      aria-expanded={selectedJob?.id === job.id} aria-controls="download-inspector">
                      <span className="card-title">{job.name}</span>
                      <span className={`pill ${statusClass}`}>{JOB_STATES[job.state] || job.state}</span>
                      <span className="pill">{SOURCE_LABELS[job.sourceType]}</span>
                    </button>
                    <div className="progress-track" role="progressbar" aria-label={`Progresso de ${job.name}`} aria-valuenow={pct}>
                      <div className={`progress-fill ${job.state === "completed" ? "done" : job.state === "failed" ? "err" : ""}`} style={{ width: `${pct}%` }} />
                    </div>
                    <div className="meta-row">
                      <strong>{pct}%</strong>
                      <span>{formatBytes(job.downloadedBytes)}{job.totalBytes > 0 && ` / ${formatBytes(job.totalBytes)}`}</span>
                      {job.downloadBps > 0 && <span>↓ {formatBytes(job.downloadBps)}/s</span>}
                      {job.uploadBps > 0 && <span>↑ {formatBytes(job.uploadBps)}/s</span>}
                      {remaining && <span>~ {remaining}</span>}
                    </div>
                    <div className="queue-card-footer">
                      <span className="muted">
                        {fanoutParent ? "Vários nós · " : job.assignedNodeId && `${nodeNameMap.get(job.assignedNodeId) || job.assignedNodeId} · `}
                        {job.destType === "suite_inbox" ? `Inbox ${suiteAppLabel(job.suiteApp)}` : job.destType}
                        {job.category && ` · ${job.category}`}
                      </span>
                      <div className="row queue-actions">
                        {!fanoutParent && job.state === "downloading" && (
                          <button className="btn btn-sm" disabled={pending} onClick={() => void changeJob(job, "pause")}><Pause size={13} /> Pausar</button>
                        )}
                        {!fanoutParent && (job.state === "paused" || job.state === "failed") && (
                          <button className="btn btn-sm" disabled={pending} onClick={() => void changeJob(job, "resume")}><Play size={13} /> {job.state === "failed" ? "Tentar novamente" : "Retomar"}</button>
                        )}
                        {!fanoutParent && !terminal && (
                          <button className="btn btn-sm btn-danger" disabled={pending} onClick={() => void changeJob(job, "cancel")}><XCircle size={13} /> Cancelar</button>
                        )}
                        {terminal && !fanoutParent && (
                          <button className="btn btn-sm" disabled={pending} aria-label={`Remover ${job.name} do histórico`} onClick={() => void changeJob(job, "delete")}><Trash2 size={13} /></button>
                        )}
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          </>
        )}

        {view === "nodes" && (
          <>
            <div className="main-header">
              <h2>Nós da Malha (enxame-node)</h2>
            </div>
            <div className="scroll-list">
              <details className="advanced" open={nodes.length === 0}>
                <summary>Registrar novo nó agente</summary>
                <div className="col" style={{ marginTop: 10, gap: 10 }}>
                  <div className="grid-2">
                    <input className="input" placeholder="Nome (ex.: Raspberry Pi)" value={nodeName} onChange={(e) => setNodeName(e.target.value)} />
                    <input className="input mono" placeholder="https://rpi.<mesh>:8641" value={nodeUrl} onChange={(e) => setNodeUrl(e.target.value)} />
                    <input className="input mono" placeholder="Token do agente (controller token)" value={nodeToken} onChange={(e) => setNodeToken(e.target.value)} />
                    <input className="input" placeholder="Tags (ex.: arm64,low-power)" value={nodeTags} onChange={(e) => setNodeTags(e.target.value)} />
                  </div>
                  <div className="row">
                    <button
                      className="btn btn-primary btn-sm"
                      onClick={async () => {
                        try {
                          const inferredName = nodeName.trim() || new URL(nodeUrl).hostname.split(".")[0] || "node";
                          const res = await client.registerNode({
                            name: inferredName,
                            baseUrl: nodeUrl,
                            agentToken: nodeToken,
                            tags: nodeTags.split(",").map((t) => t.trim()).filter(Boolean),
                          });
                          setLastHbToken(res.heartbeatToken);
                          setNodeName("");
                          setNodeToken("");
                          refreshAll(client);
                        } catch (e) {
                          setToast(e instanceof Error ? e.message : String(e));
                        }
                      }}
                    >
                      Adicionar Nó
                    </button>
                    {lastHbToken && <span className="muted mono">Heartbeat token: {lastHbToken.slice(0, 16)}…</span>}
                  </div>
                </div>
              </details>

              {nodes.map((n) => (
                <div key={n.id} className="card">
                  <div className="card-top">
                    <span className="card-title">{n.name}</span>
                    <span className={`pill ${n.status === "online" ? "pill-ok" : "pill-err"}`}>{n.status}</span>
                    <span className="pill">{n.engine}</span>
                  </div>
                  <div className="meta-row">
                    <span>{n.baseUrl}</span>
                    <span>livre: {formatBytes(n.freeBytes)} / {formatBytes(n.totalBytes)}</span>
                    <span>jobs: {n.activeJobs}/{n.maxConcurrent}</span>
                    {n.tags?.length > 0 && <span>tags: {n.tags.join(", ")}</span>}
                  </div>
                  <div className="row">
                    <button className="btn btn-sm" onClick={() => client.refreshNode(n.id).then(() => refreshAll(client))}>
                      <RefreshCw size={13} /> Sondar
                    </button>
                    <button className="btn btn-sm btn-danger" onClick={() => client.deleteNode(n.id).then(() => refreshAll(client))}>
                      <Trash2 size={13} /> Remover
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </>
        )}

        {view === "rules" && (
          <>
            <div className="main-header">
              <h2>Regras de Destino & Suite Inbox</h2>
            </div>
            <div className="scroll-list">
              <div className="card">
                <strong>Atalhos rápidos (1 clique)</strong>
                <div className="chip-row">
                  {RULE_PRESETS.map((preset) => (
                    <button
                      key={preset.label}
                      className="chip"
                      onClick={async () => {
                        await client.createRule({
                          name: preset.name,
                          priority: preset.priority,
                          enabled: true,
                          matchCategory: preset.matchCategory,
                          destType: preset.destType,
                          suiteApp: preset.suiteApp,
                        });
                        setToast(`Regra criada: ${preset.label}`);
                        refreshAll(client);
                      }}
                    >
                      + {preset.label}
                    </button>
                  ))}
                </div>
              </div>

              <details className="advanced">
                <summary>Criar regra personalizada</summary>
                <div className="col" style={{ marginTop: 10, gap: 10 }}>
                  <div className="grid-2">
                    <input className="input" placeholder="Nome (auto se vazio)" value={ruleName} onChange={(e) => setRuleName(e.target.value)} />
                    <input className="input" placeholder="Categoria (ex.: filmes, musica)" value={ruleCat} onChange={(e) => setRuleCat(e.target.value)} />
                    <input className="input mono" placeholder="Extensões (ex.: .mkv,.mp4)" value={ruleExt} onChange={(e) => setRuleExt(e.target.value)} />
                    <select className="select" value={ruleDest} onChange={(e) => setRuleDest(e.target.value)}>
                      <option value="suite_inbox">Inbox de app da Suite</option>
                      <option value="local">Pasta local do nó</option>
                      <option value="mount">Montagem SMB/NFS</option>
                    </select>
                  </div>
                  {ruleDest === "suite_inbox" && (
                    <select className="select" value={ruleSuiteApp} onChange={(e) => setRuleSuiteApp(e.target.value)}>
                      <option value="matine">Matinê (cinemateca/inbox)</option>
                      <option value="vitrola">Vitrola (discoteca/inbox)</option>
                      <option value="lume-books">Lume Books (biblioteca/inbox)</option>
                      <option value="bau-drive">Baú Drive (arquivoteca/inbox)</option>
                    </select>
                  )}
                  <button
                    className="btn btn-primary btn-sm"
                    style={{ width: "fit-content" }}
                    onClick={async () => {
                      const autoName =
                        ruleName.trim() ||
                        `${ruleCat || ruleExt || "Regra"} → ${ruleDest === "suite_inbox" ? suiteAppLabel(ruleSuiteApp) : ruleDest}`;
                      await client.createRule({
                        name: autoName,
                        enabled: true,
                        priority: 50,
                        matchCategory: ruleCat,
                        matchExt: ruleExt,
                        destType: ruleDest,
                        suiteApp: ruleDest === "suite_inbox" ? ruleSuiteApp : "",
                      });
                      setRuleName("");
                      setRuleCat("");
                      setRuleExt("");
                      refreshAll(client);
                    }}
                  >
                    Salvar Regra
                  </button>
                </div>
              </details>

              {rules.map((r) => (
                <div key={r.id} className="card">
                  <div className="card-top">
                    <span className="card-title">{r.name}</span>
                    <span className="pill pill-info">prio {r.priority}</span>
                    <span className="pill">
                      {r.destType === "suite_inbox" ? `inbox:${suiteAppLabel(r.suiteApp)}` : r.destType}
                    </span>
                    <button className="btn btn-sm btn-danger" onClick={() => client.deleteRule(r.id).then(() => refreshAll(client))}>
                      <Trash2 size={13} />
                    </button>
                  </div>
                  <div className="meta-row">
                    {r.matchCategory && <span>cat={r.matchCategory}</span>}
                    {r.matchExt && <span>ext={r.matchExt}</span>}
                    {r.matchRegex && <span>regex={r.matchRegex}</span>}
                  </div>
                </div>
              ))}
            </div>
          </>
        )}

        {view === "settings" && settings && (
          <>
            <div className="main-header">
              <h2>Limites de Banda, Horários & Pareamento v2</h2>
            </div>
            <div className="scroll-list">
              <div className="card">
                <strong>Limites & Agendamento</strong>
                <div className="grid-2">
                  <div className="col">
                    <label className="field-label">Download máximo global (bytes/s, 0=ilimitado)</label>
                    <input
                      className="input mono"
                      type="number"
                      value={settings.globalMaxDownBps}
                      onChange={(e) => setSettings({ ...settings, globalMaxDownBps: Number(e.target.value) })}
                    />
                  </div>
                  <div className="col">
                    <label className="field-label">Upload máximo global (bytes/s)</label>
                    <input
                      className="input mono"
                      type="number"
                      value={settings.globalMaxUpBps}
                      onChange={(e) => setSettings({ ...settings, globalMaxUpBps: Number(e.target.value) })}
                    />
                  </div>
                  <div className="col">
                    <label className="field-label">Seed ratio padrão</label>
                    <input
                      className="input mono"
                      type="number"
                      step="0.1"
                      value={settings.defaultSeedRatio}
                      onChange={(e) => setSettings({ ...settings, defaultSeedRatio: Number(e.target.value) })}
                    />
                  </div>
                  <div className="col">
                    <label className="field-label">Limpeza de temporários (horas)</label>
                    <input
                      className="input mono"
                      type="number"
                      value={settings.tempCleanupHours}
                      onChange={(e) => setSettings({ ...settings, tempCleanupHours: Number(e.target.value) })}
                    />
                  </div>
                </div>
                <label className="row" style={{ fontSize: 13 }}>
                  <input
                    type="checkbox"
                    checked={settings.scheduleEnabled}
                    onChange={(e) => setSettings({ ...settings, scheduleEnabled: e.target.checked })}
                  />
                  Ativar limite por horário ({settings.scheduleStart} – {settings.scheduleEnd})
                </label>
                <div className="row">
                  <button
                    className="btn btn-primary btn-sm"
                    onClick={() =>
                      client.saveSettings(settings).then(() => setToast("Limites salvos e aplicados aos nós."))
                    }
                  >
                    Salvar Configurações
                  </button>
                  <button
                    className="btn btn-sm"
                    onClick={() =>
                      client.triggerCleanup().then((r) => setToast(`Limpeza enviada para ${r.nodesNotified} nó(s).`))
                    }
                  >
                    Limpar Temporários Agora
                  </button>
                </div>
              </div>

              <div className="card">
                <div className="row" style={{ justifyContent: "space-between" }}>
                  <strong>Pareamento v2 (Aparelhos)</strong>
                  <button
                    className="btn btn-primary btn-sm"
                    onClick={async () => {
                      const s = await client.createPairSecret();
                      setQrSecret(s);
                      refreshPairingAdmin(client);
                    }}
                  >
                    <QrCode size={14} /> Gerar Segredo / QR
                  </button>
                </div>
                {qrSecret && (
                  <div className="code-banner">
                    <div className="muted">Segredo efêmero (uso único, 10 min)</div>
                    <div className="mono" style={{ fontSize: 12, wordBreak: "break-all", marginTop: 4 }}>
                      {qrSecret.uri || qrSecret.secret}
                    </div>
                  </div>
                )}
                {pendingClaims.map((p) => (
                  <div key={p.requestId} className="row" style={{ justifyContent: "space-between" }}>
                    <span>
                      <strong>{p.device}</strong> quer conectar — código <span className="mono">{p.code}</span>
                    </span>
                    <div className="row">
                      <button className="btn btn-sm btn-danger" onClick={() => client.denyClaim(p.requestId).then(() => refreshPairingAdmin(client))}>
                        Recusar
                      </button>
                      <button className="btn btn-sm btn-primary" onClick={() => client.approveClaim(p.requestId).then(() => refreshPairingAdmin(client))}>
                        Aprovar
                      </button>
                    </div>
                  </div>
                ))}
                {devices.map((d) => (
                  <div key={d.id} className="row" style={{ justifyContent: "space-between", fontSize: 13 }}>
                    <span>{d.name} <span className="pill">{d.role}</span></span>
                    <button className="btn btn-sm btn-danger" onClick={() => client.revokeDevice(d.id).then(() => refreshPairingAdmin(client))}>
                      Revogar
                    </button>
                  </div>
                ))}
              </div>
            </div>
          </>
        )}
      </main>

      {view === "queue" && selectedJob && (
        <aside className="viewer-pane" id="download-inspector" aria-label="Detalhes do download">
          <div className="viewer-heading">
            <strong>Detalhes do download</strong>
            <button className="btn btn-sm" aria-label="Fechar detalhes" onClick={() => setSelectedJobId("")}><X size={15} /></button>
          </div>
          <h3>{selectedJob.name}</h3>
          <dl className="viewer-stats">
            <dt>Estado</dt><dd>{JOB_STATES[selectedJob.state] || selectedJob.state}</dd>
            <dt>Nó executor</dt><dd>{nodeNameMap.get(selectedJob.assignedNodeId || "") || selectedJob.assignedNodeId || "—"}</dd>
            <dt>Destino</dt><dd>{selectedJob.suiteApp ? suiteAppLabel(selectedJob.suiteApp) : selectedJob.destType}</dd>
            {(selectedJob.sourceType === "magnet" || selectedJob.sourceType === "torrent") && (
              <>
                <dt>Pares</dt><dd>{selectedJob.peers}</dd>
                <dt>Enviado</dt><dd>{formatBytes(selectedJob.uploadedBytes)}</dd>
                <dt>Taxa de envio</dt><dd>{selectedJob.seedRatio.toFixed(2)} / {selectedJob.maxSeedRatio.toFixed(2)}</dd>
              </>
            )}
            {selectedJob.finalPath && <><dt>Arquivo</dt><dd>{selectedJob.finalPath}</dd></>}
            {selectedJob.sha256 && <><dt><CheckCircle2 size={13} aria-hidden="true" /> SHA-256</dt><dd className="mono">{selectedJob.sha256}</dd></>}
          </dl>
          {selectedJob.errorMsg && <div className="queue-notice">{selectedJob.errorMsg}</div>}
          {inspection?.id === selectedJob.id && inspection.children.length > 0 && (
            <div className="viewer-section">
              <h4>Cópias na malha</h4>
              {inspection.children.map((copy) => {
                const current = jobs.find((job) => job.id === copy.id) || copy;
                return (
                  <button className="btn copy-link" key={current.id} onClick={() => setSelectedJobId(current.id)}>
                    <span>{nodeNameMap.get(current.assignedNodeId || "") || current.name}</span>
                    <span className="pill">{JOB_STATES[current.state] || current.state} · {progressPercent(current)}%</span>
                  </button>
                );
              })}
            </div>
          )}
          <div className="viewer-section">
            <h4>Histórico</h4>
            {inspectionError && <span className="muted" role="alert">{inspectionError}</span>}
            {!inspectionError && inspection?.id !== selectedJob.id && <span className="muted">Carregando histórico…</span>}
            {inspection?.id === selectedJob.id && inspection.events.length === 0 && <span className="muted">Nenhum evento registrado.</span>}
            {inspection?.id === selectedJob.id && inspection.events.map((event) => (
              <div className="viewer-event" key={event.id}>
                <strong>{JOB_STATES[event.state] || event.state}</strong>
                <time dateTime={event.createdAt}>{new Date(event.createdAt).toLocaleString("pt-BR")}</time>
                <span className="muted">{event.message}</span>
              </div>
            ))}
          </div>
        </aside>
      )}

      {toast && (
        <div className="app-notice">
          <span role="status">{toast}</span>
          <button className="btn btn-sm" aria-label="Fechar aviso" onClick={() => setToast("")}><X size={14} /></button>
        </div>
      )}

      {showAddJob && (
        <AddJobModal
          client={client}
          nodes={nodes}
          initialUri={modalInitialUri}
          onClose={() => setShowAddJob(false)}
          onSubmit={async (payload) => {
            const res = await client.createJob(payload);
            const destLabel = res.job.destType === "suite_inbox"
              ? `Inbox ${suiteAppLabel(res.job.suiteApp)}`
              : res.job.destType;
            setToast(`Adicionado: ${res.job.name} → ${destLabel}`);
            await refreshAll(client);
          }}
        />
      )}
    </div>
  );
}
