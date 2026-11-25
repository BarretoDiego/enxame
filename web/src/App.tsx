import { useEffect, useMemo, useState } from "react";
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
  const [selectedEvents, setSelectedEvents] = useState<JobEvent[]>([]);
  const [showAddJob, setShowAddJob] = useState(false);
  const [modalInitialUri, setModalInitialUri] = useState("");
  const [quickUri, setQuickUri] = useState("");
  const [quickBusy, setQuickBusy] = useState(false);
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
    try {
      const [j, n, r, s] = await Promise.all([
        api.listJobs(),
        api.listNodes(),
        api.listRules(),
        api.getSettings(),
      ]);
      setJobs(j.jobs || []);
      setNodes(n.nodes || []);
      setRules(r.rules || []);
      setSettings(s);
    } catch (e) {
      setToast(e instanceof Error ? e.message : String(e));
    }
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
    refreshAll(client);
    const es = client.openEventStream();
    if (!es) {
      const interval = setInterval(() => {
        void refreshAll(client);
      }, 3000);
      return () => clearInterval(interval);
    }
    es.addEventListener("job.created", () => refreshAll(client));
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

  useEffect(() => {
    if (!client || !selectedJobId) return;
    client.getJob(selectedJobId).then((res) => setSelectedEvents(res.events || [])).catch(() => {});
  }, [client, selectedJobId, jobs]);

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
    if (!client) return;
    const uri = quickUri.trim();
    if (!uri) return;
    setQuickBusy(true);
    try {
      const res = await client.createJob({ sourceUri: uri });
      setQuickUri("");
      const destLabel = res.job.destType === "suite_inbox"
        ? `Inbox ${suiteAppLabel(res.job.suiteApp)}`
        : res.job.destType;
      setToast(`Adicionado: ${res.job.name} → ${destLabel}`);
      await refreshAll(client);
    } catch (e) {
      setToast(e instanceof Error ? e.message : String(e));
    } finally {
      setQuickBusy(false);
    }
  }

  const filteredJobs = jobs.filter((j) => {
    if (filterState === "all") return true;
    if (filterState === "active") return !["completed", "failed", "cancelled"].includes(j.state);
    return j.state === filterState;
  });

  const selectedJob = jobs.find((j) => j.id === selectedJobId) || filteredJobs[0] || null;
  const nodeNameMap = new Map(nodes.map((n) => [n.id, n.name]));
  const totalFreeBytes = nodes.reduce((acc, n) => acc + (n.freeBytes || 0), 0);

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <img src="/icon.svg" alt={APP_BRAND.displayName} width={28} height={28} />
          <span>{APP_BRAND.displayName}</span>
          <span className="brand-badge">v{APP_BRAND.version}</span>
        </div>
        {toast && (
          <span className="pill pill-accent" onClick={() => setToast("")} style={{ cursor: "pointer" }}>
            {toast}
          </span>
        )}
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
          <button className="btn" onClick={() => refreshAll(client)} title="Atualizar">
            <RefreshCw size={15} />
          </button>
          <button
            className="btn"
            onClick={() => {
              saveSession(null);
              setSession(null);
            }}
            title="Desconectar"
          >
            <LogOut size={15} />
          </button>
        </div>
      </header>

      <aside className="sidebar">
        <div>
          <div className="nav-section-title">Navegação</div>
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

        {view === "queue" && (
          <div>
            <div className="nav-section-title">Filtros</div>
            {[
              ["all", "Todos"],
              ["active", "Ativos"],
              ["completed", "Concluídos"],
              ["paused", "Pausados"],
              ["failed", "Com erro"],
            ].map(([key, label]) => (
              <button
                key={key}
                className={`nav-item ${filterState === key ? "active" : ""}`}
                onClick={() => setFilterState(key)}
              >
                {label}
              </button>
            ))}
          </div>
        )}

        <div className="storage-card">
          <div className="row" style={{ justifyContent: "space-between" }}>
            <strong>Malha Mesh</strong>
            <span className="mono">{nodes.filter((n) => n.status === "online").length} online</span>
          </div>
          <div className="muted">Espaço livre somado: <span className="mono">{formatBytes(totalFreeBytes)}</span></div>
          <div className="muted">Sessão: <span className="mono">{isTauriDesktop() ? "desktop" : session.mode}</span></div>
        </div>
      </aside>

      <main className="main-pane">
        {view === "queue" && (
          <>
            <div className="main-header">
              <h2>Fila de Downloads</h2>
              <span className="muted">{filteredJobs.length} item(ns)</span>
            </div>
            <div className="quick-add-bar">
              <Sparkles size={15} color="var(--accent)" />
              <input
                className="input mono"
                placeholder="Cole um magnet, link HTTP ou vídeo e aperte Enter (tudo preenchido automaticamente)…"
                value={quickUri}
                onChange={(e) => setQuickUri(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !quickBusy) void handleQuickAdd();
                }}
              />
              <button
                className="btn btn-primary"
                disabled={quickBusy || !quickUri.trim()}
                onClick={handleQuickAdd}
              >
                <Download size={14} /> {quickBusy ? "Enviando…" : "Baixar"}
              </button>
            </div>
            <div className="scroll-list">
              {filteredJobs.length === 0 && (
                <div className="empty-state">
                  Nenhum download na fila. Cole um magnet ou URL acima — tipo, nome, categoria, regra de destino e nó são preenchidos automaticamente.
                </div>
              )}
              {filteredJobs.map((job) => {
                const pct = Math.round((job.progress || 0) * 100);
                const statusClass =
                  job.state === "completed" ? "pill-ok" : job.state === "failed" ? "pill-err" : "pill-accent";
                return (
                  <div
                    key={job.id}
                    className={`card clickable ${selectedJob?.id === job.id ? "selected" : ""}`}
                    onClick={() => setSelectedJobId(job.id)}
                  >
                    <div className="card-top">
                      <span className="card-title">{job.name}</span>
                      <span className={`pill ${statusClass}`}>{job.state}</span>
                      <span className="pill">{job.sourceType}</span>
                    </div>
                    <div className="progress-track">
                      <div
                        className={`progress-fill ${job.state === "completed" ? "done" : job.state === "failed" ? "err" : ""}`}
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                    <div className="meta-row">
                      <span>{pct}%</span>
                      <span>{formatBytes(job.downloadedBytes)} / {formatBytes(job.totalBytes)}</span>
                      {job.downloadBps > 0 && <span>↓ {formatBytes(job.downloadBps)}/s</span>}
                      {job.uploadBps > 0 && <span>↑ {formatBytes(job.uploadBps)}/s</span>}
                      {job.assignedNodeId && <span>nó: {nodeNameMap.get(job.assignedNodeId) || job.assignedNodeId}</span>}
                      <span>
                        destino: {job.destType === "suite_inbox" ? `inbox:${suiteAppLabel(job.suiteApp)}` : job.destType}
                      </span>
                    </div>
                    <div className="row" onClick={(e) => e.stopPropagation()}>
                      {job.state === "downloading" && (
                        <button className="btn btn-sm" onClick={() => client.pauseJob(job.id).then(() => refreshAll(client))}>
                          <Pause size={13} /> Pausar
                        </button>
                      )}
                      {(job.state === "paused" || job.state === "failed") && (
                        <button className="btn btn-sm" onClick={() => client.resumeJob(job.id).then(() => refreshAll(client))}>
                          <Play size={13} /> Retomar
                        </button>
                      )}
                      {!["completed", "cancelled", "failed"].includes(job.state) && (
                        <button className="btn btn-sm btn-danger" onClick={() => client.cancelJob(job.id).then(() => refreshAll(client))}>
                          <XCircle size={13} /> Cancelar
                        </button>
                      )}
                      <button className="btn btn-sm" onClick={() => client.deleteJob(job.id).then(() => refreshAll(client))}>
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </div>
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

      <aside className="viewer-pane">
        <strong>Inspector</strong>
        {selectedJob ? (
          <>
            <div className="col">
              <div style={{ fontWeight: 650, wordBreak: "break-word" }}>{selectedJob.name}</div>
              <span className="muted mono">{selectedJob.id}</span>
            </div>
            <div className="col" style={{ fontSize: 12.5 }}>
              <div><strong>Estado:</strong> {selectedJob.state}</div>
              <div><strong>Nó:</strong> {nodeNameMap.get(selectedJob.assignedNodeId || "") || selectedJob.assignedNodeId || "—"}</div>
              <div><strong>Destino:</strong> {selectedJob.destType}{selectedJob.suiteApp ? ` (${suiteAppLabel(selectedJob.suiteApp)})` : ""}</div>
              {selectedJob.finalPath && <div className="mono" style={{ wordBreak: "break-all" }}><strong>Arquivo:</strong> {selectedJob.finalPath}</div>}
              {selectedJob.sha256 && (
                <div className="row" style={{ fontSize: 11.5 }}>
                  <CheckCircle2 size={14} color="var(--success)" />
                  <span className="mono" style={{ wordBreak: "break-all" }}>SHA-256: {selectedJob.sha256}</span>
                </div>
              )}
              {selectedJob.errorMsg && <div className="pill pill-err" style={{ whiteSpace: "normal" }}>{selectedJob.errorMsg}</div>}
            </div>
            <div className="col">
              <div className="nav-section-title">Histórico</div>
              {selectedEvents.map((ev) => (
                <div key={ev.id} style={{ fontSize: 12, borderLeft: "2px solid var(--border)", paddingLeft: 8 }}>
                  <div className="mono" style={{ color: "var(--accent)" }}>{ev.state}</div>
                  <div className="muted">{ev.message}</div>
                </div>
              ))}
            </div>
          </>
        ) : (
          <div className="muted">Selecione um download para ver detalhes, integridade SHA-256 e histórico de eventos.</div>
        )}
      </aside>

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
