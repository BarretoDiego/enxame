import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  AlertTriangle,
  ArrowDownToLine,
  ArrowUpFromLine,
  CheckCircle2,
  ChevronDown,
  Copy,
  FolderOpen,
  HardDrive,
  Link2,
  Pause,
  Play,
  RotateCcw,
  Server,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import { formatBytes, suiteAppLabel, type JobEvent, type JobPatch, type JobRecord, type NodeRecord } from "../lib/api";
import {
  CATEGORY_LABELS,
  JOB_STATES,
  PRIORITIES,
  SOURCE_LABELS,
  bpsToKbps,
  canCancel,
  canPause,
  canRemove,
  canResume,
  categoryLabel,
  diagnoseError,
  etaSeconds,
  formatDuration,
  isFanoutAggregate,
  isTorrentLike,
  jobPriority,
  kbpsToBps,
  progressPercent,
  relativeTime,
  type RecoveryAction,
} from "../lib/jobs";
import type { BulkAction } from "./QueueView";

export interface Inspection {
  id: string;
  events: JobEvent[];
  children: JobRecord[];
}

interface Props {
  job: JobRecord;
  jobs: JobRecord[];
  nodes: NodeRecord[];
  inspection?: Inspection;
  inspectionError: string;
  pending: boolean;
  onClose: () => void;
  onSelectJob: (id: string) => void;
  onAction: (action: BulkAction, jobs: JobRecord[]) => void;
  onRecovery: (action: RecoveryAction, job: JobRecord) => void;
  onSave: (job: JobRecord, patch: JobPatch) => Promise<boolean>;
}

const STATE_TONES: Record<string, string> = {
  completed: "ok", failed: "err", seeding: "info", paused: "muted", cancelled: "muted", queued: "muted",
};

function destination(job: JobRecord) {
  switch (job.destType) {
    case "suite_inbox": return { title: `Inbox do ${suiteAppLabel(job.suiteApp) || "app da Suite"}`, detail: job.destSubpath || "" };
    case "node": return { title: "Transferir para outro nó", detail: job.destTarget || "" };
    case "mount": return { title: "Compartilhamento de rede", detail: [job.destTarget, job.destSubpath].filter(Boolean).join("/") };
    case "rclone": return { title: "Remoto rclone", detail: [job.destTarget, job.destSubpath].filter(Boolean).join("/") };
    default: return { title: "Pasta local do nó", detail: job.destSubpath || "" };
  }
}

function shortSource(uri: string) {
  if (uri.startsWith("magnet:")) {
    const hash = /btih:([a-z0-9]+)/i.exec(uri)?.[1];
    return hash ? `magnet · ${hash.slice(0, 12)}…${hash.slice(-6)}` : uri.slice(0, 60);
  }
  try {
    const url = new URL(uri);
    const path = url.pathname.length > 38 ? `${url.pathname.slice(0, 18)}…${url.pathname.slice(-16)}` : url.pathname;
    return `${url.host}${path}`;
  } catch {
    return uri.length > 60 ? `${uri.slice(0, 40)}…` : uri;
  }
}

function EditForm({ job, onSave }: { job: JobRecord; onSave: Props["onSave"] }) {
  const [name, setName] = useState(job.name);
  const [category, setCategory] = useState(job.category || "");
  const [priority, setPriority] = useState(jobPriority(job));
  const [downKbps, setDownKbps] = useState(bpsToKbps(job.maxDownBps));
  const [upKbps, setUpKbps] = useState(bpsToKbps(job.maxUpBps));
  const [ratio, setRatio] = useState(job.maxSeedRatio || 0);
  const [busy, setBusy] = useState(false);
  const torrent = isTorrentLike(job);

  const patch: JobPatch = {};
  if (name.trim() && name.trim() !== job.name) patch.name = name.trim();
  if (category.trim() !== (job.category || "")) patch.category = category.trim();
  if (priority !== jobPriority(job)) patch.priority = priority;
  if (kbpsToBps(downKbps) !== (job.maxDownBps || 0)) patch.maxDownBps = kbpsToBps(downKbps);
  if (kbpsToBps(upKbps) !== (job.maxUpBps || 0)) patch.maxUpBps = kbpsToBps(upKbps);
  if (torrent && Number(ratio.toFixed(2)) !== Number((job.maxSeedRatio || 0).toFixed(2))) patch.maxSeedRatio = ratio;
  const dirty = Object.keys(patch).length > 0;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!dirty || busy) return;
    setBusy(true);
    try {
      await onSave(job, patch);
    } finally {
      setBusy(false);
    }
  }

  function reset() {
    setName(job.name);
    setCategory(job.category || "");
    setPriority(jobPriority(job));
    setDownKbps(bpsToKbps(job.maxDownBps));
    setUpKbps(bpsToKbps(job.maxUpBps));
    setRatio(job.maxSeedRatio || 0);
  }

  return (
    <form className="edit-form" onSubmit={submit}>
      <div className="field">
        <label htmlFor="edit-name">Nome</label>
        <input id="edit-name" className="input" value={name} onChange={(event) => setName(event.target.value)} />
      </div>
      <div className="field-row">
        <div className="field">
          <label htmlFor="edit-category">Categoria</label>
          <input id="edit-category" className="input" list="edit-category-options" placeholder="Automática" value={category}
            onChange={(event) => setCategory(event.target.value)} />
          <datalist id="edit-category-options">
            {Object.entries(CATEGORY_LABELS).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </datalist>
        </div>
        <div className="field">
          <span className="field-label" id="edit-priority-label">Prioridade</span>
          <div className="segmented" role="radiogroup" aria-labelledby="edit-priority-label">
            {PRIORITIES.map((option) => (
              <button key={option.value} type="button" role="radio" aria-checked={priority === option.value}
                className={priority === option.value ? "active" : ""} onClick={() => setPriority(option.value)}>
                {option.label}
              </button>
            ))}
          </div>
        </div>
      </div>
      <div className="field-row">
        <div className="field">
          <label htmlFor="edit-down">Limite de download</label>
          <div className="input-unit">
            <input id="edit-down" className="input num" type="number" min={0} step={64} value={downKbps}
              onChange={(event) => setDownKbps(Math.max(0, Number(event.target.value) || 0))} />
            <span>KB/s</span>
          </div>
        </div>
        <div className="field">
          <label htmlFor="edit-up">Limite de upload</label>
          <div className="input-unit">
            <input id="edit-up" className="input num" type="number" min={0} step={64} value={upKbps}
              onChange={(event) => setUpKbps(Math.max(0, Number(event.target.value) || 0))} />
            <span>KB/s</span>
          </div>
        </div>
      </div>
      {torrent && (
        <div className="field">
          <label htmlFor="edit-ratio">Parar de semear na taxa</label>
          <div className="input-unit">
            <input id="edit-ratio" className="input num" type="number" min={0} step={0.1} value={ratio}
              onChange={(event) => setRatio(Math.max(0, Number(event.target.value) || 0))} />
            <span>× enviado</span>
          </div>
        </div>
      )}
      <p className="hint">0 significa sem limite próprio: valem os limites globais.</p>
      <div className="form-actions">
        <button type="button" className="btn btn-sm" disabled={!dirty || busy} onClick={reset}>Descartar</button>
        <button type="submit" className="btn btn-sm btn-primary" disabled={!dirty || busy}>{busy ? "Salvando…" : "Salvar alterações"}</button>
      </div>
    </form>
  );
}

export function JobDetails({ job, jobs, nodes, inspection, inspectionError, pending, onClose, onSelectJob, onAction, onRecovery, onSave }: Props) {
  const ref = useRef<HTMLElement>(null);
  const [editOpen, setEditOpen] = useState(false);
  const pct = progressPercent(job);
  const tone = STATE_TONES[job.state] || "accent";
  const node = nodes.find((item) => item.id === job.assignedNodeId);
  const dest = destination(job);
  const fanout = isFanoutAggregate(job);
  const torrent = isTorrentLike(job);
  const eta = formatDuration(etaSeconds(job));
  const diagnosis = job.state === "failed" ? diagnoseError(job.errorMsg) : null;
  const loadedInspection = inspection?.id === job.id ? inspection : undefined;
  const ratioPct = job.maxSeedRatio > 0 ? Math.min(100, (job.seedRatio / job.maxSeedRatio) * 100) : 0;

  useEffect(() => {
    ref.current?.focus({ preventScroll: true });
  }, [job.id]);

  return (
    <aside
      ref={ref}
      tabIndex={-1}
      className="viewer-pane"
      id="download-inspector"
      aria-labelledby="inspector-title"
      onKeyDown={(event) => {
        if (event.key === "Escape" && !(event.target as HTMLElement).closest("input, textarea, select")) {
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <header className="viewer-heading">
        <span className={`status-pill tone-${tone}`}>{JOB_STATES[job.state] || job.state}</span>
        <span className="pill">{SOURCE_LABELS[job.sourceType]}</span>
        {jobPriority(job) !== 0 && <span className={`pill prio-pill prio-${jobPriority(job) > 0 ? "high" : "low"}`}>Prioridade {jobPriority(job) > 0 ? "alta" : "baixa"}</span>}
        <button className="icon-btn viewer-close" aria-label="Fechar detalhes (Esc)" title="Fechar (Esc)" onClick={onClose}><X size={17} /></button>
      </header>
      <h2 id="inspector-title" className="viewer-title">{job.name}</h2>

      <div className="viewer-progress">
        <div className="viewer-progress-top">
          <strong className="num">{pct}%</strong>
          <span className="num muted">
            {job.totalBytes > 0 ? `${formatBytes(job.downloadedBytes)} de ${formatBytes(job.totalBytes)}` : formatBytes(job.downloadedBytes)}
          </span>
        </div>
        <div className="progress-track lg" role="progressbar" aria-label="Progresso" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
          <div className={`progress-fill tone-${tone}`} style={{ transform: `scaleX(${pct / 100})` }} />
        </div>
      </div>

      <div className="stat-grid">
        <div className="stat"><span className="stat-label"><ArrowDownToLine size={12} aria-hidden="true" /> Download</span><span className="stat-value num">{job.downloadBps > 0 ? `${formatBytes(job.downloadBps)}/s` : "—"}</span></div>
        <div className="stat"><span className="stat-label"><ArrowUpFromLine size={12} aria-hidden="true" /> Upload</span><span className="stat-value num">{job.uploadBps > 0 ? `${formatBytes(job.uploadBps)}/s` : "—"}</span></div>
        <div className="stat"><span className="stat-label">Restante</span><span className="stat-value num">{eta || "—"}</span></div>
        {torrent && <div className="stat"><span className="stat-label">Pares</span><span className="stat-value num">
          {!fanout && job.state === "downloading" && job.peers === 0 && job.downloadBps <= 0 ? "Procurando pares…" : job.peers}
        </span></div>}
        {torrent && (
          <div className="stat stat-wide">
            <span className="stat-label">Taxa de envio</span>
            <span className="stat-value num">{(job.seedRatio || 0).toFixed(2)} <span className="muted">/ {job.maxSeedRatio > 0 ? job.maxSeedRatio.toFixed(2) : "sem limite"}</span></span>
            {job.maxSeedRatio > 0 && <div className="mini-track" aria-hidden="true"><div style={{ transform: `scaleX(${ratioPct / 100})` }} /></div>}
            <span className="stat-foot num">{formatBytes(job.uploadedBytes)} enviados</span>
          </div>
        )}
        {!torrent && <div className="stat"><span className="stat-label">Enviado</span><span className="stat-value num">{formatBytes(job.uploadedBytes)}</span></div>}
      </div>

      {!fanout && (
        <div className="viewer-actions">
          {canPause(job) && <button className="btn btn-sm" disabled={pending} onClick={() => onAction("pause", [job])}><Pause size={14} /> Pausar</button>}
          {canResume(job) && job.state === "paused" && <button className="btn btn-sm btn-primary" disabled={pending} onClick={() => onAction("resume", [job])}><Play size={14} /> Retomar</button>}
          {canCancel(job) && <button className="btn btn-sm btn-danger" disabled={pending} onClick={() => onAction("cancel", [job])}><XCircle size={14} /> Cancelar…</button>}
          {canRemove(job) && <button className="btn btn-sm btn-danger" disabled={pending} onClick={() => onAction("remove", [job])}><Trash2 size={14} /> Remover…</button>}
        </div>
      )}

      {diagnosis && (
        <section className="diagnosis" aria-labelledby="diagnosis-title">
          <div className="diagnosis-head">
            <AlertTriangle size={17} aria-hidden="true" />
            <h3 id="diagnosis-title">{diagnosis.title}</h3>
          </div>
          <p>{diagnosis.explanation}</p>
          <div className="diagnosis-actions">
            {diagnosis.actions
              .filter((item) => !["switch-node", "edit-link", "copy-link"].includes(item.action) || job.sourceUri)
              .map((item, index) => (
                <button key={item.action} className={`btn btn-sm ${index === 0 ? "btn-primary" : ""}`} disabled={pending && item.action === "retry"}
                  onClick={() => onRecovery(item.action, job)}>
                  {item.action === "retry" && <RotateCcw size={14} />}
                  {item.action === "switch-node" && <Server size={14} />}
                  {item.action === "copy-link" && <Copy size={14} />}
                  {item.label}
                </button>
              ))}
          </div>
          {job.errorMsg && (
            <details className="tech-details">
              <summary>Detalhes técnicos</summary>
              <code>{job.errorMsg}</code>
            </details>
          )}
        </section>
      )}

      <section className="viewer-section">
        <h3>Onde</h3>
        <div className="info-row">
          <Server size={15} aria-hidden="true" />
          <div>
            <div className="info-title">
              {fanout ? "Vários nós (fan-out)" : node?.name || job.assignedNodeId || "Aguardando um nó"}
              {node && <span className={`node-status ${node.status}`}><span className="dot" />{node.status === "online" ? "Online" : node.status === "drained" ? "Drenado" : "Offline"}</span>}
            </div>
            {node && <div className="info-detail num">{formatBytes(node.freeBytes)} livres de {formatBytes(node.totalBytes)} · {node.activeJobs}/{node.maxConcurrent} tarefas</div>}
          </div>
        </div>
        <div className="info-row">
          <FolderOpen size={15} aria-hidden="true" />
          <div>
            <div className="info-title">{dest.title}{job.category && <span className="pill">{categoryLabel(job.category)}</span>}</div>
            {dest.detail && <div className="info-detail mono">{dest.detail}</div>}
            {job.finalPath && <div className="info-detail mono" title={job.finalPath}>{job.finalPath}</div>}
          </div>
        </div>
        {job.sourceUri && (
          <div className="info-row">
            <Link2 size={15} aria-hidden="true" />
            <div className="info-grow">
              <div className="info-title">Origem</div>
              <div className="info-detail mono truncate" title={job.sourceUri}>{shortSource(job.sourceUri)}</div>
            </div>
            <button className="icon-btn" aria-label="Copiar link de origem" title="Copiar link" onClick={() => onRecovery("copy-link", job)}><Copy size={15} /></button>
          </div>
        )}
        {job.sha256 && (
          <div className="info-row">
            <CheckCircle2 size={15} aria-hidden="true" className="ok-icon" />
            <div className="info-grow">
              <div className="info-title">Integridade verificada (SHA-256)</div>
              <div className="info-detail mono truncate" title={job.sha256}>{job.sha256}</div>
            </div>
          </div>
        )}
      </section>

      {!fanout && (
        <section className="viewer-section">
          <button className="section-toggle" aria-expanded={editOpen} aria-controls="job-edit" onClick={() => setEditOpen((open) => !open)}>
            <h3>Editar download</h3>
            <ChevronDown size={16} aria-hidden="true" className={editOpen ? "rotated" : ""} />
          </button>
          {editOpen && <div id="job-edit"><EditForm key={job.id} job={job} onSave={onSave} /></div>}
        </section>
      )}

      {loadedInspection && loadedInspection.children.length > 0 && (
        <section className="viewer-section">
          <h3>Cópias na malha</h3>
          {loadedInspection.children.map((copy) => {
            const current = jobs.find((item) => item.id === copy.id) || copy;
            const copyNode = nodes.find((item) => item.id === current.assignedNodeId);
            return (
              <button className="copy-link" key={current.id} onClick={() => onSelectJob(current.id)}>
                <HardDrive size={14} aria-hidden="true" />
                <span className="copy-name">{copyNode?.name || current.name}</span>
                <span className="num muted">{progressPercent(current)}%</span>
                <span className={`status-pill tone-${STATE_TONES[current.state] || "accent"}`}>{JOB_STATES[current.state] || current.state}</span>
              </button>
            );
          })}
        </section>
      )}

      <section className="viewer-section">
        <h3>Linha do tempo</h3>
        {inspectionError && <p className="muted" role="alert">Não foi possível carregar o histórico: {inspectionError}</p>}
        {!inspectionError && !loadedInspection && (
          <div className="timeline-skeleton" aria-label="Carregando histórico"><span className="sk sk-line" /><span className="sk sk-line short" /><span className="sk sk-line" /></div>
        )}
        {loadedInspection && loadedInspection.events.length === 0 && <p className="muted">Nenhum evento registrado ainda.</p>}
        {loadedInspection && loadedInspection.events.length > 0 && (
          <ol className="timeline">
            {[...loadedInspection.events].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id - a.id).map((event) => (
              <li key={event.id} className={`timeline-item tone-${STATE_TONES[event.state] || "accent"}`}>
                <div className="timeline-top">
                  <strong>{JOB_STATES[event.state] || event.state}</strong>
                  <time dateTime={event.createdAt} title={new Date(event.createdAt).toLocaleString("pt-BR")}>{relativeTime(event.createdAt)}</time>
                </div>
                {event.message && <span className="timeline-msg">{event.message}</span>}
              </li>
            ))}
          </ol>
        )}
        <p className="hint">Adicionado {relativeTime(job.createdAt)} · {new Date(job.createdAt).toLocaleString("pt-BR")}</p>
      </section>
    </aside>
  );
}
