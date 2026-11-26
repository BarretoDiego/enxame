import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  Check,
  Copy,
  LogOut,
  Minus,
  Plus,
  QrCode,
  RefreshCw,
  Server,
  ShieldCheck,
  SlidersHorizontal,
  Smartphone,
  Trash2,
} from "lucide-react";
import {
  formatBytes,
  isTauriDesktop,
  suiteAppLabel,
  type ApiClient,
  type BandwidthSettings,
  type NodeRecord,
  type PairedDevice,
  type PendingClaim,
  type RuleRecord,
  type SessionConfig,
} from "../lib/api";
import { describeRequestError, hostOf } from "../lib/errors";
import { categoryLabel, relativeTime } from "../lib/jobs";
import { copyText, type ConfirmRequest, type ToastInput } from "./ui";

interface Shared {
  client: ApiClient;
  refresh: () => Promise<void> | void;
  toast: (toast: ToastInput) => void;
  confirm: (request: ConfirmRequest) => Promise<boolean>;
}

function ViewHeader({ title, subtitle, children }: { title: string; subtitle?: ReactNode; children?: ReactNode }) {
  return (
    <div className="view-header">
      <div>
        <h1>{title}</h1>
        {subtitle && <p className="muted">{subtitle}</p>}
      </div>
      {children && <div className="row">{children}</div>}
    </div>
  );
}

function errorToast(toast: Shared["toast"], error: unknown) {
  toast({ tone: "error", message: describeRequestError(error).message });
}

/* -------------------------------------------------------------------- nodes */

const NODE_STATUS: Record<string, string> = { online: "Online", offline: "Offline", drained: "Drenado" };

export function NodesView({ client, refresh, toast, confirm, nodes, loaded }: Shared & { nodes: NodeRecord[]; loaded: boolean }) {
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [tags, setTags] = useState("");
  const [busy, setBusy] = useState(false);
  const [heartbeatToken, setHeartbeatToken] = useState("");
  const [probing, setProbing] = useState("");
  const online = nodes.filter((node) => node.status === "online").length;

  async function register(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    let inferred = name.trim();
    try {
      inferred ||= new URL(url).hostname.split(".")[0];
    } catch {
      toast({ tone: "error", message: "Informe o endereço do nó, por exemplo https://rpi.sua-malha.ts.net:4641." });
      return;
    }
    setBusy(true);
    try {
      const res = await client.registerNode({
        name: inferred,
        baseUrl: url.trim(),
        agentToken: token.trim(),
        tags: tags.split(",").map((tag) => tag.trim()).filter(Boolean),
      });
      setHeartbeatToken(res.heartbeatToken);
      setName("");
      setToken("");
      toast({ tone: "success", message: `Nó “${res.node.name}” registrado.` });
      await refresh();
    } catch (error) {
      errorToast(toast, error);
    } finally {
      setBusy(false);
    }
  }

  async function probe(node: NodeRecord) {
    setProbing(node.id);
    try {
      const res = await client.refreshNode(node.id);
      toast({ tone: res.node.status === "online" ? "success" : "info", message: `${node.name}: ${NODE_STATUS[res.node.status] || res.node.status}.` });
      await refresh();
    } catch (error) {
      errorToast(toast, error);
    } finally {
      setProbing("");
    }
  }

  async function remove(node: NodeRecord) {
    const ok = await confirm({
      title: `Remover o nó “${node.name}”?`,
      body: "Os downloads em andamento nele deixam de ser acompanhados. O agente no aparelho continua instalado e pode ser registrado de novo.",
      confirmLabel: "Remover nó",
      danger: true,
    });
    if (!ok) return;
    try {
      await client.deleteNode(node.id);
      toast({ tone: "success", message: `Nó “${node.name}” removido.` });
      await refresh();
    } catch (error) {
      errorToast(toast, error);
    }
  }

  return (
    <div className="view">
      <ViewHeader title="Nós da malha" subtitle={loaded ? `${online} de ${nodes.length} online` : "Carregando…"} />
      <div className="view-body">
        {loaded && nodes.length === 0 && (
          <div className="empty-state compact">
            <div className="empty-icon"><Server size={24} /></div>
            <h3>Nenhum nó registrado</h3>
            <p>Instale o enxame-node em um aparelho da malha e registre-o abaixo para começar a baixar.</p>
          </div>
        )}
        <div className="node-grid">
          {nodes.map((node) => {
            const used = node.totalBytes > 0 ? Math.min(100, ((node.totalBytes - node.freeBytes) / node.totalBytes) * 100) : 0;
            return (
              <article className="panel node-card" key={node.id}>
                <header className="node-head">
                  <span className={`node-status ${node.status}`}><span className="dot" />{NODE_STATUS[node.status] || node.status}</span>
                  <h2>{node.name}</h2>
                </header>
                <div className="mono muted small truncate" title={node.baseUrl}>{node.baseUrl}</div>
                <div className="storage">
                  <div className="storage-top">
                    <span>Armazenamento</span>
                    <span className="num">{formatBytes(node.freeBytes)} livres de {formatBytes(node.totalBytes)}</span>
                  </div>
                  <div className={`mini-track ${used > 90 ? "warn" : ""}`} aria-hidden="true"><div style={{ transform: `scaleX(${used / 100})` }} /></div>
                </div>
                <dl className="node-stats">
                  <div><dt>Tarefas</dt><dd className="num">{node.activeJobs}/{node.maxConcurrent}</dd></div>
                  <div><dt><ArrowDownToLine size={11} aria-hidden="true" /> Recebendo</dt><dd className="num">{node.rxBps > 0 ? `${formatBytes(node.rxBps)}/s` : "—"}</dd></div>
                  <div><dt><ArrowUpFromLine size={11} aria-hidden="true" /> Enviando</dt><dd className="num">{node.txBps > 0 ? `${formatBytes(node.txBps)}/s` : "—"}</dd></div>
                  <div><dt>Visto</dt><dd>{node.lastSeenAt ? relativeTime(node.lastSeenAt) : "—"}</dd></div>
                </dl>
                {(node.tags?.length > 0 || node.engine) && (
                  <div className="tag-row">
                    {node.engine && <span className="tag">motor {node.engine}</span>}
                    {node.tags?.map((tag) => <span className="tag" key={tag}>{tag}</span>)}
                  </div>
                )}
                <footer className="row">
                  <button className="btn btn-sm" disabled={probing === node.id} onClick={() => void probe(node)}>
                    <RefreshCw size={14} className={probing === node.id ? "spin" : ""} /> {probing === node.id ? "Sondando…" : "Sondar agora"}
                  </button>
                  <button className="btn btn-sm btn-danger" onClick={() => void remove(node)}><Trash2 size={14} /> Remover…</button>
                </footer>
              </article>
            );
          })}
        </div>

        <details className="panel disclosure" open={loaded && nodes.length === 0}>
          <summary><Plus size={15} aria-hidden="true" /> Registrar um nó</summary>
          <form className="form-grid" onSubmit={register}>
            <div className="field">
              <label htmlFor="node-url">Endereço do agente</label>
              <input id="node-url" className="input mono" required placeholder="https://rpi.sua-malha.ts.net:4641" value={url} onChange={(event) => setUrl(event.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="node-name">Nome</label>
              <input id="node-name" className="input" placeholder="Usa o nome do host se vazio" value={name} onChange={(event) => setName(event.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="node-token">Token do agente</label>
              <input id="node-token" className="input mono" required placeholder="ENXAME_AGENT_TOKEN do nó" value={token} onChange={(event) => setToken(event.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="node-tags">Etiquetas</label>
              <input id="node-tags" className="input" placeholder="ex.: homelab, arm64" value={tags} onChange={(event) => setTags(event.target.value)} />
            </div>
            <div className="form-actions span-2">
              {heartbeatToken && (
                <button type="button" className="btn btn-sm" onClick={() => void copyText(heartbeatToken).then(() => toast({ tone: "success", message: "Token de heartbeat copiado." }))}>
                  <Copy size={14} /> Copiar token de heartbeat
                </button>
              )}
              <button className="btn btn-primary btn-sm" disabled={busy}>{busy ? "Registrando…" : "Registrar nó"}</button>
            </div>
          </form>
        </details>
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------- rules */

const RULE_PRESETS: Array<Partial<RuleRecord> & { label: string }> = [
  { label: "Filmes → Matinê", name: "Filmes → Matinê", priority: 30, matchCategory: "filmes", destType: "suite_inbox", suiteApp: "matine" },
  { label: "Séries → Matinê", name: "Séries → Matinê", priority: 31, matchCategory: "series", destType: "suite_inbox", suiteApp: "matine" },
  { label: "Música → Vitrola", name: "Música → Vitrola", priority: 10, matchCategory: "musica", destType: "suite_inbox", suiteApp: "vitrola" },
  { label: "Livros → Lume Books", name: "Livros → Lume Books", priority: 40, matchCategory: "livros", destType: "suite_inbox", suiteApp: "lume-books" },
  { label: "Arquivos e ISOs → Baú Drive", name: "Arquivos e ISOs → Baú Drive", priority: 50, matchCategory: "arquivos", destType: "suite_inbox", suiteApp: "bau-drive" },
];

function ruleDestination(rule: RuleRecord) {
  if (rule.destType === "suite_inbox") return `Inbox ${suiteAppLabel(rule.suiteApp)}`;
  if (rule.destType === "local") return "Pasta local do nó";
  if (rule.destType === "node") return "Outro nó";
  if (rule.destType === "mount") return rule.destTarget ? `Rede · ${rule.destTarget}` : "Compartilhamento de rede";
  if (rule.destType === "rclone") return rule.destTarget ? `rclone · ${rule.destTarget}` : "Remoto rclone";
  return rule.destType;
}

export function RulesView({ client, refresh, toast, confirm, rules, loaded }: Shared & { rules: RuleRecord[]; loaded: boolean }) {
  const [name, setName] = useState("");
  const [category, setCategory] = useState("");
  const [extensions, setExtensions] = useState("");
  const [destType, setDestType] = useState("suite_inbox");
  const [suiteApp, setSuiteApp] = useState("matine");
  const [destTarget, setDestTarget] = useState("");
  const [busy, setBusy] = useState(false);
  const sorted = [...rules].sort((a, b) => a.priority - b.priority);
  const existingPresets = new Set(rules.map((rule) => `${rule.matchCategory}|${rule.suiteApp}`));

  async function create(rule: Partial<RuleRecord>, label: string) {
    setBusy(true);
    try {
      await client.createRule({ enabled: true, ...rule });
      toast({ tone: "success", message: `Regra criada: ${label}.` });
      await refresh();
      return true;
    } catch (error) {
      errorToast(toast, error);
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!category.trim() && !extensions.trim()) {
      toast({ tone: "error", message: "Informe uma categoria ou extensões para a regra reconhecer os downloads." });
      return;
    }
    const destLabel = destType === "suite_inbox" ? suiteAppLabel(suiteApp) : destType === "local" ? "pasta local" : destTarget || destType;
    const autoName = name.trim() || `${categoryLabel(category.trim()) || extensions.trim()} → ${destLabel}`;
    const ok = await create({
      name: autoName,
      priority: 50,
      matchCategory: category.trim(),
      matchExt: extensions.trim(),
      destType,
      destTarget: destType === "mount" || destType === "rclone" ? destTarget.trim() : "",
      suiteApp: destType === "suite_inbox" ? suiteApp : "",
    }, autoName);
    if (ok) {
      setName("");
      setCategory("");
      setExtensions("");
      setDestTarget("");
    }
  }

  async function remove(rule: RuleRecord) {
    const ok = await confirm({ title: `Excluir a regra “${rule.name}”?`, body: "Downloads novos deixam de usar este destino. Os que já terminaram não mudam.", confirmLabel: "Excluir regra", danger: true });
    if (!ok) return;
    try {
      await client.deleteRule(rule.id);
      toast({ tone: "success", message: "Regra excluída." });
      await refresh();
    } catch (error) {
      errorToast(toast, error);
    }
  }

  return (
    <div className="view">
      <ViewHeader title="Regras de destino" subtitle="Definem para onde cada download vai, na ordem abaixo. A primeira regra que combinar vence." />
      <div className="view-body">
        <section className="panel">
          <h2 className="panel-title">Atalhos para os apps da Suite</h2>
          <div className="chip-row">
            {RULE_PRESETS.map((preset) => {
              const exists = existingPresets.has(`${preset.matchCategory}|${preset.suiteApp}`);
              return (
                <button key={preset.label} className={`chip ${exists ? "active" : ""}`} disabled={busy || exists}
                  onClick={() => void create({ name: preset.name, priority: preset.priority, matchCategory: preset.matchCategory, destType: preset.destType, suiteApp: preset.suiteApp }, preset.label)}>
                  {exists ? <Check size={13} aria-hidden="true" /> : <Plus size={13} aria-hidden="true" />} {preset.label}
                </button>
              );
            })}
          </div>
        </section>

        {loaded && rules.length === 0 && (
          <div className="empty-state compact">
            <div className="empty-icon"><SlidersHorizontal size={24} /></div>
            <h3>Nenhuma regra ainda</h3>
            <p>Sem regras, os downloads ficam na pasta local do nó. Use um atalho acima para enviar direto aos apps da Suite.</p>
          </div>
        )}

        {sorted.length > 0 && (
          <ol className="rule-list">
            {sorted.map((rule, index) => (
              <li className="panel rule-row" key={rule.id}>
                <span className="rule-order num" title={`Ordem ${rule.priority}`}>{index + 1}</span>
                <div className="rule-main">
                  <div className="rule-name">{rule.name}{!rule.enabled && <span className="pill">Desativada</span>}</div>
                  <div className="rule-when">
                    {rule.matchCategory && <span className="tag">Categoria: {categoryLabel(rule.matchCategory)}</span>}
                    {rule.matchExt && <span className="tag mono">{rule.matchExt}</span>}
                    {rule.matchSourceType && <span className="tag">Origem: {rule.matchSourceType}</span>}
                    {rule.matchRegex && <span className="tag mono">/{rule.matchRegex}/</span>}
                    <span className="rule-arrow" aria-hidden="true">→</span>
                    <strong>{ruleDestination(rule)}</strong>
                    {rule.destSubpath && <span className="muted mono">/{rule.destSubpath}</span>}
                  </div>
                </div>
                <button className="icon-btn" aria-label={`Excluir regra ${rule.name}`} onClick={() => void remove(rule)}><Trash2 size={15} /></button>
              </li>
            ))}
          </ol>
        )}

        <details className="panel disclosure">
          <summary><Plus size={15} aria-hidden="true" /> Criar regra personalizada</summary>
          <form className="form-grid" onSubmit={submit}>
            <div className="field">
              <label htmlFor="rule-category">Quando a categoria for</label>
              <input id="rule-category" className="input" list="rule-categories" placeholder="ex.: filmes" value={category} onChange={(event) => setCategory(event.target.value)} />
              <datalist id="rule-categories">
                {["filmes", "series", "musica", "livros", "arquivos", "videos"].map((id) => <option key={id} value={id}>{categoryLabel(id)}</option>)}
              </datalist>
            </div>
            <div className="field">
              <label htmlFor="rule-ext">ou a extensão for</label>
              <input id="rule-ext" className="input mono" placeholder="ex.: .mkv, .mp4" value={extensions} onChange={(event) => setExtensions(event.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="rule-dest">Enviar para</label>
              <select id="rule-dest" className="select" value={destType} onChange={(event) => setDestType(event.target.value)}>
                <option value="suite_inbox">Inbox de um app da Suite</option>
                <option value="local">Pasta local do nó</option>
                <option value="mount">Compartilhamento SMB/NFS</option>
                <option value="rclone">Remoto rclone</option>
              </select>
            </div>
            {destType === "suite_inbox" ? (
              <div className="field">
                <label htmlFor="rule-app">App</label>
                <select id="rule-app" className="select" value={suiteApp} onChange={(event) => setSuiteApp(event.target.value)}>
                  <option value="matine">Matinê (filmes e séries)</option>
                  <option value="vitrola">Vitrola (música)</option>
                  <option value="lume-books">Lume Books (livros)</option>
                  <option value="bau-drive">Baú Drive (arquivos)</option>
                </select>
              </div>
            ) : destType === "local" ? <div className="field" /> : (
              <div className="field">
                <label htmlFor="rule-target">{destType === "mount" ? "Caminho montado" : "Remoto"}</label>
                <input id="rule-target" className="input mono" required value={destTarget} onChange={(event) => setDestTarget(event.target.value)} />
              </div>
            )}
            <div className="field span-2">
              <label htmlFor="rule-name">Nome da regra</label>
              <input id="rule-name" className="input" placeholder="Gerado automaticamente se vazio" value={name} onChange={(event) => setName(event.target.value)} />
            </div>
            <div className="form-actions span-2">
              <button className="btn btn-primary btn-sm" disabled={busy}>Criar regra</button>
            </div>
          </form>
        </details>
      </div>
    </div>
  );
}

/* ----------------------------------------------------------------- settings */

const MB = 1024 * 1024;
function toMb(bps: number) {
  return bps > 0 ? Math.round((bps / MB) * 10) / 10 : 0;
}
function fromMb(mb: number) {
  return mb > 0 ? Math.round(mb * MB) : 0;
}

function NumberField({ id, label, value, onChange, unit, step = 1, min = 0, hint }: {
  id: string; label: string; value: number; onChange: (value: number) => void; unit?: string; step?: number; min?: number; hint?: string;
}) {
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <div className="input-unit">
        <input id={id} className="input num" type="number" min={min} step={step} value={value}
          onChange={(event) => onChange(Math.max(min, Number(event.target.value) || 0))} />
        {unit && <span>{unit}</span>}
      </div>
      {hint && <span className="hint">{hint}</span>}
    </div>
  );
}

export function SettingsView({ client, toast, confirm, settings, onSettingsSaved, session, onDisconnect }: Shared & {
  settings: BandwidthSettings | null;
  onSettingsSaved: (settings: BandwidthSettings) => void;
  session: SessionConfig;
  onDisconnect: () => void;
}) {
  const [draft, setDraft] = useState<BandwidthSettings | null>(settings);
  const [saving, setSaving] = useState(false);
  const [secret, setSecret] = useState<{ secret: string; uri?: string; expiresAt: number } | null>(null);
  const [claims, setClaims] = useState<PendingClaim[]>([]);
  const [devices, setDevices] = useState<PairedDevice[]>([]);
  const [adminAvailable, setAdminAvailable] = useState(true);
  const dirty = Boolean(draft && settings && JSON.stringify(draft) !== JSON.stringify(settings));

  useEffect(() => {
    // Adopt server values when they arrive, unless the user is mid-edit.
    setDraft((current) => (!current || !dirty ? settings : current));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings]);

  async function loadAdmin() {
    try {
      const [pending, paired] = await Promise.all([client.listPendingClaims(), client.listDevices()]);
      setClaims(pending.pending || []);
      setDevices(paired.devices || []);
      setAdminAvailable(true);
    } catch {
      setAdminAvailable(false);
    }
  }

  useEffect(() => {
    void loadAdmin();
    const timer = setInterval(() => void loadAdmin(), 5000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client]);

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!draft || saving) return;
    setSaving(true);
    try {
      const saved = await client.saveSettings(draft);
      onSettingsSaved({ ...draft, ...saved });
      toast({ tone: "success", message: "Limites salvos e enviados aos nós." });
    } catch (error) {
      errorToast(toast, error);
    } finally {
      setSaving(false);
    }
  }

  async function cleanup() {
    try {
      const res = await client.triggerCleanup();
      toast({ tone: "success", message: `Limpeza de temporários enviada a ${res.nodesNotified} ${res.nodesNotified === 1 ? "nó" : "nós"}.` });
    } catch (error) {
      errorToast(toast, error);
    }
  }

  async function createSecret() {
    try {
      const res = await client.createPairSecret();
      setSecret({ secret: res.secret, uri: res.uri, expiresAt: Date.now() + (res.expiresInSec || 600) * 1000 });
      void loadAdmin();
    } catch (error) {
      errorToast(toast, error);
    }
  }

  async function decide(claim: PendingClaim, approve: boolean) {
    try {
      if (approve) await client.approveClaim(claim.requestId);
      else await client.denyClaim(claim.requestId);
      toast({ tone: approve ? "success" : "info", message: approve ? `${claim.device} foi pareado.` : `Pedido de ${claim.device} recusado.` });
      void loadAdmin();
    } catch (error) {
      errorToast(toast, error);
    }
  }

  async function revoke(device: PairedDevice) {
    const ok = await confirm({ title: `Revogar o acesso de “${device.name}”?`, body: "O aparelho precisará ser pareado de novo para usar o Enxame.", confirmLabel: "Revogar acesso", danger: true });
    if (!ok) return;
    try {
      await client.revokeDevice(device.id);
      toast({ tone: "success", message: `Acesso de ${device.name} revogado.` });
      void loadAdmin();
    } catch (error) {
      errorToast(toast, error);
    }
  }

  async function disconnect() {
    const ok = await confirm({ title: "Desconectar deste controlador?", body: "Os downloads continuam nos nós. Para voltar, será preciso parear este aparelho de novo.", confirmLabel: "Desconectar", danger: true });
    if (ok) onDisconnect();
  }

  const set = <K extends keyof BandwidthSettings>(key: K, value: BandwidthSettings[K]) => setDraft((current) => (current ? { ...current, [key]: value } : current));
  const maxActive = draft?.maxActiveJobs ?? 0;

  return (
    <div className="view">
      <ViewHeader title="Ajustes" subtitle="Limites da malha, pareamento de aparelhos e sessão." />
      <div className="view-body settings-body">
        {!draft && <div className="panel"><div className="timeline-skeleton"><span className="sk sk-line" /><span className="sk sk-line short" /><span className="sk sk-line" /></div></div>}
        {draft && (
          <form className="panel" onSubmit={save}>
            <h2 className="panel-title">Fila e velocidade</h2>
            <div className="form-grid">
              <div className="field">
                <span className="field-label" id="max-active-label">Downloads simultâneos</span>
                <div className="stepper" role="group" aria-labelledby="max-active-label">
                  <button type="button" className="icon-btn" aria-label="Diminuir" disabled={maxActive <= 0} onClick={() => set("maxActiveJobs", Math.max(0, maxActive - 1))}><Minus size={15} /></button>
                  <input className="input num" type="number" min={0} aria-labelledby="max-active-label" value={maxActive}
                    onChange={(event) => set("maxActiveJobs", Math.max(0, Math.round(Number(event.target.value) || 0)))} />
                  <button type="button" className="icon-btn" aria-label="Aumentar" onClick={() => set("maxActiveJobs", maxActive + 1)}><Plus size={15} /></button>
                  <span className="stepper-note">{maxActive === 0 ? "Sem limite" : `Os demais aguardam “Na fila”`}</span>
                </div>
              </div>
              <NumberField id="seed-ratio" label="Parar de semear na taxa" unit="× enviado" step={0.1} value={draft.defaultSeedRatio}
                onChange={(value) => set("defaultSeedRatio", value)} hint="Vale para torrents sem regra própria." />
              <NumberField id="max-down" label="Download máximo" unit="MB/s" step={0.5} value={toMb(draft.globalMaxDownBps)}
                onChange={(value) => set("globalMaxDownBps", fromMb(value))} hint="0 = sem limite" />
              <NumberField id="max-up" label="Upload máximo" unit="MB/s" step={0.5} value={toMb(draft.globalMaxUpBps)}
                onChange={(value) => set("globalMaxUpBps", fromMb(value))} hint="0 = sem limite" />
            </div>
            <div className="schedule">
              <label className="inline-check">
                <input type="checkbox" checked={draft.scheduleEnabled} onChange={(event) => set("scheduleEnabled", event.target.checked)} />
                Usar limites diferentes em um horário
              </label>
              {draft.scheduleEnabled && (
                <div className="form-grid">
                  <div className="field">
                    <label htmlFor="sched-start">Das</label>
                    <input id="sched-start" className="input num" type="time" value={draft.scheduleStart} onChange={(event) => set("scheduleStart", event.target.value)} />
                  </div>
                  <div className="field">
                    <label htmlFor="sched-end">Até</label>
                    <input id="sched-end" className="input num" type="time" value={draft.scheduleEnd} onChange={(event) => set("scheduleEnd", event.target.value)} />
                  </div>
                  <NumberField id="sched-down" label="Download nesse horário" unit="MB/s" step={0.5} value={toMb(draft.scheduleDownBps)}
                    onChange={(value) => set("scheduleDownBps", fromMb(value))} />
                  <NumberField id="sched-up" label="Upload nesse horário" unit="MB/s" step={0.5} value={toMb(draft.scheduleUpBps)}
                    onChange={(value) => set("scheduleUpBps", fromMb(value))} />
                </div>
              )}
            </div>
            <div className="form-grid">
              <NumberField id="cleanup-hours" label="Apagar temporários parados após" unit="horas" value={draft.tempCleanupHours}
                onChange={(value) => set("tempCleanupHours", Math.round(value))} />
            </div>
            <div className="form-actions">
              <button type="button" className="btn btn-sm" onClick={() => void cleanup()}>Limpar temporários agora</button>
              <span className="spacer" />
              {dirty && <button type="button" className="btn btn-sm" onClick={() => setDraft(settings)}>Descartar</button>}
              <button className="btn btn-sm btn-primary" disabled={!dirty || saving}>{saving ? "Salvando…" : "Salvar ajustes"}</button>
            </div>
          </form>
        )}

        <section className="panel">
          <div className="panel-head">
            <h2 className="panel-title"><ShieldCheck size={16} aria-hidden="true" /> Aparelhos pareados</h2>
            {adminAvailable && <button className="btn btn-sm btn-primary" onClick={() => void createSecret()}><QrCode size={14} /> Parear aparelho</button>}
          </div>
          {!adminAvailable && <p className="muted">Só o aparelho dono do controlador pode gerenciar pareamentos.</p>}
          {secret && secret.expiresAt > Date.now() && (
            <div className="code-banner">
              <span className="muted">Use este código no app do Enxame do outro aparelho. Vale uma vez, por 10 minutos.</span>
              <code className="secret">{secret.uri || secret.secret}</code>
              <button className="btn btn-sm" onClick={() => void copyText(secret.uri || secret.secret).then(() => toast({ tone: "success", message: "Código de pareamento copiado." }))}>
                <Copy size={14} /> Copiar
              </button>
            </div>
          )}
          {claims.map((claim) => (
            <div className="claim-row" key={claim.requestId} role="group" aria-label={`Pedido de ${claim.device}`}>
              <Smartphone size={18} aria-hidden="true" />
              <div className="grow">
                <strong>{claim.device}</strong> quer conectar
                <div className="muted">Confira se o código no aparelho é <span className="code-digits-sm">{claim.code}</span></div>
              </div>
              <button className="btn btn-sm" onClick={() => void decide(claim, false)}>Recusar</button>
              <button className="btn btn-sm btn-primary" onClick={() => void decide(claim, true)}>Aprovar</button>
            </div>
          ))}
          {adminAvailable && devices.length === 0 && claims.length === 0 && <p className="muted">Nenhum outro aparelho pareado.</p>}
          {devices.length > 0 && (
            <ul className="device-list">
              {devices.map((device) => (
                <li key={device.id}>
                  <Smartphone size={16} aria-hidden="true" />
                  <div className="grow">
                    <strong>{device.name}</strong>
                    <div className="muted small">{[device.platform, device.role === "owner" ? "dono" : device.role, device.lastSeenAt && `visto ${relativeTime(device.lastSeenAt)}`].filter(Boolean).join(" · ")}</div>
                  </div>
                  <button className="btn btn-sm btn-danger" onClick={() => void revoke(device)}>Revogar…</button>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="panel">
          <h2 className="panel-title">Sessão</h2>
          <dl className="session-info">
            <div><dt>Controlador</dt><dd className="mono">{hostOf(session.baseUrl)}</dd></div>
            <div><dt>Conexão</dt><dd>{isTauriDesktop() ? "App de desktop" : session.mode === "loopback" ? "Local (este computador)" : "Aparelho pareado"}</dd></div>
          </dl>
          <div className="form-actions">
            <button className="btn btn-sm btn-danger" onClick={() => void disconnect()}><LogOut size={14} /> Desconectar…</button>
          </div>
        </section>
      </div>
    </div>
  );
}
