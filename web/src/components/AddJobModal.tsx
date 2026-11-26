import { useEffect, useMemo, useRef, useState, type ChangeEvent, type ClipboardEvent, type DragEvent } from "react";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ClipboardPaste,
  Clapperboard,
  CopyX,
  Download,
  FileDown,
  Globe,
  Magnet,
  Sparkles,
  Upload,
  X,
} from "lucide-react";
import { suiteAppLabel, type ApiClient, type JobInspection, type JobRecord, type NodeRecord } from "../lib/api";
import { describeRequestError } from "../lib/errors";
import {
  CATEGORY_LABELS,
  PRIORITIES,
  categoryLabel,
  extractLinks,
  linkIdentity,
  parseLinks,
  type LinkKind,
  type ParsedLink,
  type Priority,
} from "../lib/jobs";
import { MOD_KEY } from "./ui";

export interface TorrentFile {
  id: string;
  name: string;
  b64: string;
  size: number;
}

export interface AddJobPreset {
  text?: string;
  files?: File[];
  /** Preselect a node (used by "Trocar de nó"). */
  targetNodeId?: string;
  name?: string;
  category?: string;
  /** Re-adding a link that is already in the queue (retry elsewhere, new link) is intended. */
  allowExisting?: boolean;
}

interface Props {
  client: ApiClient;
  nodes: NodeRecord[];
  jobs: JobRecord[];
  preset: AddJobPreset;
  onClose: () => void;
  onAdded: (added: JobRecord[]) => void;
}

const CATEGORY_CHIPS = [{ id: "", label: "Automática" }, ...Object.entries(CATEGORY_LABELS).map(([id, label]) => ({ id, label }))];

const KIND_LABEL: Record<LinkKind | "torrent", string> = {
  magnet: "Magnet", http: "HTTP", ytdlp: "Vídeo", torrent: "Arquivo .torrent", invalid: "Inválido",
};

function KindIcon({ kind }: { kind: LinkKind | "torrent" }) {
  if (kind === "magnet") return <Magnet size={15} />;
  if (kind === "torrent") return <FileDown size={15} />;
  if (kind === "ytdlp") return <Clapperboard size={15} />;
  if (kind === "invalid") return <AlertTriangle size={15} />;
  return <Globe size={15} />;
}

function readTorrent(file: File) {
  return new Promise<TorrentFile>((resolve, reject) => {
    if (!file.name.toLowerCase().endsWith(".torrent") || file.size === 0 || file.size > 8 * 1024 * 1024) {
      reject(new Error(`“${file.name}” não é um arquivo .torrent válido.`));
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const data = typeof reader.result === "string" ? reader.result.split(",")[1] : "";
      if (data) resolve({ id: `${file.name}-${file.size}-${file.lastModified}`, name: file.name, b64: data, size: file.size });
      else reject(new Error(`Não foi possível ler “${file.name}”.`));
    };
    reader.onerror = () => reject(new Error(`Não foi possível ler “${file.name}”.`));
    reader.readAsDataURL(file);
  });
}

function destinationText(inspection?: JobInspection) {
  if (!inspection) return "";
  const dest = inspection.destType === "suite_inbox" ? `Inbox ${suiteAppLabel(inspection.suiteApp)}`
    : inspection.destType === "local" ? "Pasta local" : inspection.destType === "node" ? "Outro nó"
      : inspection.destType === "mount" ? "Rede" : "rclone";
  return inspection.assignedNodeName ? `${dest} · ${inspection.assignedNodeName}` : dest;
}

export function AddJobModal({ client, nodes, jobs, preset, onClose, onAdded }: Props) {
  const [text, setText] = useState(() => (preset.text ? extractLinks(preset.text) : ""));
  const [torrents, setTorrents] = useState<TorrentFile[]>([]);
  const [category, setCategory] = useState(preset.category || "");
  const [priority, setPriority] = useState<Priority>(0);
  const [includeExisting, setIncludeExisting] = useState(Boolean(preset.allowExisting));

  const [nameOverride, setNameOverride] = useState(preset.name || "");
  const [placementMode, setPlacementMode] = useState<"" | "manual" | "fanout">(preset.targetNodeId ? "manual" : "");
  const [targetNodeId, setTargetNodeId] = useState(preset.targetNodeId || nodes.find((n) => n.status === "online")?.id || nodes[0]?.id || "");
  const [destType, setDestType] = useState<"" | "local" | "node" | "mount" | "rclone" | "suite_inbox">("");
  const [destTarget, setDestTarget] = useState("");
  const [suiteApp, setSuiteApp] = useState("matine");
  const [destSubpath, setDestSubpath] = useState("");
  const [advancedOpen, setAdvancedOpen] = useState(Boolean(preset.targetNodeId));

  const [inspections, setInspections] = useState<Record<string, JobInspection | null>>({});
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [error, setError] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const closed = useRef(false);

  const existing = useMemo(() => {
    const map = new Map<string, string>();
    for (const job of jobs) if (job.sourceUri && !job.parentJobId) map.set(linkIdentity(job.sourceUri), job.name);
    return map;
  }, [jobs]);
  const entries = useMemo(() => parseLinks(text, existing), [text, existing]);
  const toAdd = entries.filter((entry) => entry.kind !== "invalid" && !entry.duplicateInBatch && (includeExisting || !entry.existingJobName));
  const invalidCount = entries.filter((entry) => entry.kind === "invalid").length;
  const duplicateCount = entries.filter((entry) => entry.duplicateInBatch).length;
  const existingCount = entries.filter((entry) => entry.existingJobName && !entry.duplicateInBatch && entry.kind !== "invalid").length;
  const totalToAdd = toAdd.length + torrents.length;
  const single = totalToAdd === 1;

  const commonPayload = useMemo(() => {
    const payload: Record<string, unknown> = {};
    if (category) payload.category = category;
    if (priority !== 0) payload.priority = priority;
    if (placementMode) payload.placementMode = placementMode;
    if (placementMode === "manual") payload.targetNodeId = targetNodeId;
    if (destType) {
      payload.destType = destType;
      if (destType === "suite_inbox") payload.suiteApp = suiteApp;
      if (destTarget.trim()) payload.destTarget = destTarget.trim();
      if (destSubpath.trim()) payload.destSubpath = destSubpath.trim();
    }
    return payload;
  }, [category, priority, placementMode, targetNodeId, destType, suiteApp, destTarget, destSubpath]);
  const optionsKey = JSON.stringify(commonPayload) + (single ? nameOverride : "");

  useEffect(() => {
    const current = dialog.current;
    current?.showModal();
    textarea.current?.focus();
    return () => {
      closed.current = true;
      current?.close();
    };
  }, []);

  useEffect(() => {
    if (preset.files?.length) void addFiles(preset.files);
    // Preset files are consumed once on open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Server-side preview (name, category, rule, destination, node) for each link, debounced and cached by options.
  const inspectTargets = useMemo(() => [
    ...toAdd.slice(0, 40).map((entry) => ({ key: `${entry.uri}|${optionsKey}`, body: { sourceUri: entry.uri } as Record<string, unknown> })),
    ...torrents.slice(0, 10).map((file) => ({ key: `${file.id}|${optionsKey}`, body: { torrentB64: file.b64 } as Record<string, unknown> })),
  ], [toAdd, torrents, optionsKey]);

  const requested = useRef(new Set<string>());
  useEffect(() => {
    const missing = inspectTargets.filter((target) => !requested.current.has(target.key));
    if (!missing.length) return;
    let cancelled = false;
    const pendingKeys = new Set(missing.map((target) => target.key));
    pendingKeys.forEach((key) => requested.current.add(key));
    const overrides = { ...commonPayload, ...(single && nameOverride.trim() ? { name: nameOverride.trim() } : {}) };
    const timer = setTimeout(async () => {
      const queue = [...missing];
      const worker = async () => {
        while (queue.length && !cancelled) {
          const target = queue.shift()!;
          let result: JobInspection | null = null;
          try {
            result = await client.inspectJob({ ...target.body, ...overrides });
          } catch {
            result = null;
          }
          pendingKeys.delete(target.key);
          if (!cancelled) setInspections((current) => ({ ...current, [target.key]: result }));
        }
      };
      await Promise.all([worker(), worker(), worker()]);
    }, 260);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      // Unfinished lookups may be retried by the next run.
      pendingKeys.forEach((key) => requested.current.delete(key));
    };
  }, [inspectTargets, client, commonPayload, single, nameOverride]);

  async function addFiles(files: File[]) {
    const results = await Promise.allSettled(files.map(readTorrent));
    if (closed.current) return;
    const ok = results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
    const failed = results.flatMap((result) => (result.status === "rejected" ? [(result.reason as Error).message] : []));
    if (ok.length) setTorrents((current) => [...current, ...ok.filter((file) => !current.some((item) => item.id === file.id))]);
    setError(failed.join(" "));
  }

  function appendText(raw: string) {
    const links = extractLinks(raw);
    if (!links) return;
    setText((current) => [current.trimEnd(), links].filter(Boolean).join("\n"));
    setError("");
  }

  function removeLine(entry: ParsedLink) {
    setText((current) => current.split(/\r?\n/).filter((_, index) => index !== entry.line).join("\n"));
  }

  function removeDuplicates() {
    const drop = new Set(entries.filter((entry) => entry.duplicateInBatch || entry.kind === "invalid" || (entry.existingJobName && !includeExisting)).map((entry) => entry.line));
    setText((current) => current.split(/\r?\n/).filter((_, index) => !drop.has(index)).join("\n"));
  }

  async function pasteFromClipboard() {
    try {
      const clip = await navigator.clipboard.readText();
      if (clip.trim()) appendText(clip);
      else setError("A área de transferência está vazia.");
    } catch {
      setError(`O navegador bloqueou a leitura da área de transferência. Use ${MOD_KEY}+V no campo de links.`);
      textarea.current?.focus();
    }
  }

  function onTextPaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const files = [...event.clipboardData.files].filter((file) => file.name.toLowerCase().endsWith(".torrent"));
    if (files.length) {
      event.preventDefault();
      void addFiles(files);
      return;
    }
    const pasted = event.clipboardData.getData("text");
    const links = extractLinks(pasted);
    if (links && links !== pasted.trim()) {
      event.preventDefault();
      appendText(pasted);
    }
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setDragging(false);
    if (busy) return;
    const files = [...event.dataTransfer.files];
    if (files.length) {
      void addFiles(files);
      return;
    }
    const dropped = event.dataTransfer.getData("text/uri-list") || event.dataTransfer.getData("text/plain");
    if (dropped.trim()) appendText(dropped);
  }

  async function submit() {
    if (busy) return;
    if (!totalToAdd) {
      setError(entries.length ? "Nenhum link válido para adicionar. Revise os itens marcados." : "Cole um magnet, um link HTTP(S) ou escolha um arquivo .torrent.");
      return;
    }
    setBusy(true);
    setError("");
    const added: JobRecord[] = [];
    const failedLines = new Set<number>();
    const failedTorrents: TorrentFile[] = [];
    const messages: string[] = [];
    const total = totalToAdd;
    setProgress({ done: 0, total });
    const extra = single && nameOverride.trim() ? { name: nameOverride.trim() } : {};
    for (const entry of toAdd) {
      try {
        const res = await client.createJob({ sourceUri: entry.uri, ...commonPayload, ...extra });
        added.push(res.job);
      } catch (err) {
        failedLines.add(entry.line);
        messages.push(`${entry.name}: ${describeRequestError(err).message}`);
      }
      if (closed.current) return;
      setProgress({ done: added.length + failedLines.size, total });
    }
    for (const file of torrents) {
      try {
        const res = await client.createJob({ torrentB64: file.b64, sourceType: "torrent", ...commonPayload, ...extra });
        added.push(res.job);
      } catch (err) {
        failedTorrents.push(file);
        messages.push(`${file.name}: ${describeRequestError(err).message}`);
      }
      if (closed.current) return;
      setProgress({ done: added.length + failedLines.size + failedTorrents.length, total });
    }
    setBusy(false);
    setProgress(null);
    if (added.length) onAdded(added);
    if (!messages.length) {
      onClose();
      return;
    }
    // Keep only what failed so the user can fix and resend.
    const lines = text.split(/\r?\n/);
    setText(lines.filter((_, index) => failedLines.has(index)).join("\n"));
    setTorrents(failedTorrents);
    setError(`${added.length ? `${added.length} adicionado(s). ` : ""}Não foi possível adicionar ${messages.length}: ${messages.slice(0, 3).join(" · ")}${messages.length > 3 ? "…" : ""}`);
  }

  const firstInspection = inspectTargets[0] ? inspections[inspectTargets[0].key] : undefined;

  return (
    <dialog
      ref={dialog}
      className="download-dialog"
      aria-labelledby="download-dialog-title"
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <div
        className={`modal-card ${dragging ? "drop-active" : ""}`}
        onDragOver={(event) => {
          event.preventDefault();
          if (!dragging) setDragging(true);
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node)) setDragging(false);
        }}
        onDrop={handleDrop}
      >
        <header className="modal-head">
          <div>
            <h2 id="download-dialog-title">Adicionar downloads</h2>
            <p className="muted">Magnets, links HTTP(S), vídeos e arquivos .torrent — um por linha.</p>
          </div>
          <button className="icon-btn" aria-label="Fechar" disabled={busy} onClick={onClose}><X size={17} /></button>
        </header>

        <div className="grabber-input">
          <textarea
            ref={textarea}
            autoFocus
            className="input mono"
            rows={entries.length > 3 ? 4 : 3}
            aria-label="Links para baixar, um por linha"
            placeholder={"magnet:?xt=urn:btih:…\nhttps://exemplo.org/arquivo.iso"}
            value={text}
            disabled={busy}
            spellCheck={false}
            onChange={(event) => {
              setText(event.target.value);
              setError("");
            }}
            onPaste={onTextPaste}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                void submit();
              }
            }}
          />
          <div className="grabber-tools">
            <button type="button" className="btn btn-sm" disabled={busy} onClick={pasteFromClipboard}>
              <ClipboardPaste size={14} /> Colar da área de transferência
            </button>
            <label className={`btn btn-sm file-btn ${busy ? "disabled" : ""}`}>
              <Upload size={14} /> Escolher .torrent
              <input
                type="file"
                accept=".torrent,application/x-bittorrent"
                multiple
                aria-label="Escolher arquivos .torrent"
                disabled={busy}
                onChange={(event: ChangeEvent<HTMLInputElement>) => {
                  const files = [...(event.target.files || [])];
                  event.target.value = "";
                  if (files.length) void addFiles(files);
                }}
              />
            </label>
            <span className="drop-hint">ou arraste arquivos e links para cá</span>
          </div>
        </div>

        {(entries.length > 0 || torrents.length > 0) && (
          <div className="grabber-list" role="list" aria-label="Itens detectados">
            {torrents.map((file) => {
              const inspection = inspections[`${file.id}|${optionsKey}`] || undefined;
              return (
                <div className="grab-item" role="listitem" key={file.id}>
                  <span className="grab-kind kind-torrent" title={KIND_LABEL.torrent}><KindIcon kind="torrent" /></span>
                  <div className="grab-main">
                    <span className="grab-name">{inspection?.name || file.name}</span>
                    <span className="grab-meta">
                      {KIND_LABEL.torrent}
                      {inspection?.category && <span className="tag">{categoryLabel(inspection.category)}</span>}
                      {inspection && <span>→ {destinationText(inspection)}</span>}
                    </span>
                  </div>
                  <button className="icon-btn icon-btn-sm" aria-label={`Remover ${file.name}`} disabled={busy}
                    onClick={() => setTorrents((current) => current.filter((item) => item.id !== file.id))}><X size={14} /></button>
                </div>
              );
            })}
            {entries.map((entry) => {
              const inspection = inspections[`${entry.uri}|${optionsKey}`] || undefined;
              const skipped = entry.kind === "invalid" || entry.duplicateInBatch || (entry.existingJobName && !includeExisting);
              const cat = inspection?.category || category || entry.category;
              return (
                <div className={`grab-item ${skipped ? "skipped" : ""} ${entry.kind === "invalid" ? "invalid" : ""}`} role="listitem" key={`${entry.line}-${entry.uri}`}>
                  <span className={`grab-kind kind-${entry.kind}`} title={KIND_LABEL[entry.kind]}><KindIcon kind={entry.kind} /></span>
                  <div className="grab-main">
                    <span className="grab-name" title={entry.uri}>{entry.kind === "invalid" ? entry.uri : (single && nameOverride.trim()) || inspection?.name || entry.name}</span>
                    <span className="grab-meta">
                      {entry.kind === "invalid" ? (
                        <span className="flag flag-err">Não parece um magnet nem um link HTTP(S)</span>
                      ) : (
                        <>
                          {KIND_LABEL[entry.kind]}
                          {cat && <span className="tag">{categoryLabel(cat)}</span>}
                          {inspection && <span>→ {destinationText(inspection)}</span>}
                          {entry.duplicateInBatch && <span className="flag flag-warn">Repetido na lista</span>}
                          {!entry.duplicateInBatch && entry.existingJobName && (
                            <span className="flag flag-warn" title={entry.existingJobName}>Já está na fila{includeExisting ? " (será adicionado de novo)" : ""}</span>
                          )}
                        </>
                      )}
                    </span>
                  </div>
                  <button className="icon-btn icon-btn-sm" aria-label={`Remover ${entry.name}`} disabled={busy} onClick={() => removeLine(entry)}><X size={14} /></button>
                </div>
              );
            })}
          </div>
        )}

        {(invalidCount > 0 || duplicateCount > 0 || existingCount > 0) && (
          <div className="grabber-summary">
            <span>
              {[invalidCount && `${invalidCount} inválido(s)`, duplicateCount && `${duplicateCount} repetido(s)`, existingCount && `${existingCount} já na fila`]
                .filter(Boolean).join(" · ")}
            </span>
            {existingCount > 0 && (
              <label className="inline-check">
                <input type="checkbox" checked={includeExisting} onChange={(event) => setIncludeExisting(event.target.checked)} />
                Adicionar os que já estão na fila
              </label>
            )}
            <button type="button" className="btn btn-sm" disabled={busy} onClick={removeDuplicates}><CopyX size={14} /> Limpar ignorados</button>
          </div>
        )}

        {single && firstInspection && (
          <div className="autofill-preview">
            <Sparkles size={15} aria-hidden="true" />
            <span>
              {firstInspection.matchedRuleName ? <>Regra <strong>{firstInspection.matchedRuleName}</strong> → </> : "Destino: "}
              <strong>{destinationText(firstInspection)}</strong>
            </span>
          </div>
        )}

        <div className="option-grid">
          <div className="field">
            <span className="field-label" id="add-category-label">Categoria</span>
            <div className="chip-row" role="radiogroup" aria-labelledby="add-category-label">
              {CATEGORY_CHIPS.map((chip) => (
                <button key={chip.id || "auto"} type="button" role="radio" aria-checked={category === chip.id}
                  className={`chip ${category === chip.id ? "active" : ""}`} onClick={() => setCategory(chip.id)}>
                  {chip.label}
                </button>
              ))}
            </div>
          </div>
          <div className="field">
            <span className="field-label" id="add-priority-label">Prioridade</span>
            <div className="segmented" role="radiogroup" aria-labelledby="add-priority-label">
              {PRIORITIES.map((option) => (
                <button key={option.value} type="button" role="radio" aria-checked={priority === option.value}
                  className={priority === option.value ? "active" : ""} onClick={() => setPriority(option.value)}>
                  {option.value > 0 && <ArrowUp size={13} aria-hidden="true" />}
                  {option.value < 0 && <ArrowDown size={13} aria-hidden="true" />}
                  {option.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        <details className="advanced" open={advancedOpen} onToggle={(event) => setAdvancedOpen(event.currentTarget.open)}>
          <summary>Avançado: nó, destino{single ? ", nome" : ""} e subpasta</summary>
          <div className="advanced-body">
            {single && (
              <div className="field">
                <label htmlFor="add-name">Nome</label>
                <input id="add-name" className="input" placeholder={firstInspection?.name || "Detectado automaticamente"}
                  value={nameOverride} onChange={(event) => setNameOverride(event.target.value)} />
              </div>
            )}
            <div className="field-row">
              <div className="field">
                <label htmlFor="add-placement">Nó da malha</label>
                <select id="add-placement" className="select" value={placementMode}
                  onChange={(event) => setPlacementMode(event.target.value as typeof placementMode)}>
                  <option value="">Automático (o nó com mais espaço)</option>
                  <option value="manual">Escolher um nó</option>
                  <option value="fanout">Todos os nós online (cópias)</option>
                </select>
              </div>
              {placementMode === "manual" && (
                <div className="field">
                  <label htmlFor="add-node">Nó</label>
                  <select id="add-node" className="select" value={targetNodeId} onChange={(event) => setTargetNodeId(event.target.value)}>
                    {nodes.map((node) => (
                      <option key={node.id} value={node.id}>{node.name}{node.status !== "online" ? " (offline)" : ""}</option>
                    ))}
                  </select>
                </div>
              )}
            </div>
            <div className="field-row">
              <div className="field">
                <label htmlFor="add-dest">Destino</label>
                <select id="add-dest" className="select" value={destType} onChange={(event) => setDestType(event.target.value as typeof destType)}>
                  <option value="">Automático (regras de destino)</option>
                  <option value="suite_inbox">Inbox de um app da Suite</option>
                  <option value="local">Pasta local do nó</option>
                  <option value="node">Transferir para outro nó</option>
                  <option value="mount">Compartilhamento SMB/NFS</option>
                  <option value="rclone">Remoto rclone</option>
                </select>
              </div>
              {destType === "suite_inbox" && (
                <div className="field">
                  <label htmlFor="add-app">App da Suite</label>
                  <select id="add-app" className="select" value={suiteApp} onChange={(event) => setSuiteApp(event.target.value)}>
                    <option value="matine">Matinê (filmes e séries)</option>
                    <option value="vitrola">Vitrola (música)</option>
                    <option value="lume-books">Lume Books (livros)</option>
                    <option value="bau-drive">Baú Drive (arquivos)</option>
                  </select>
                </div>
              )}
              {destType === "node" && (
                <div className="field">
                  <label htmlFor="add-dest-node">Nó de destino</label>
                  <select id="add-dest-node" className="select" value={destTarget} onChange={(event) => setDestTarget(event.target.value)}>
                    <option value="">Selecione…</option>
                    {nodes.map((node) => <option key={node.id} value={node.id}>{node.name}</option>)}
                  </select>
                </div>
              )}
              {(destType === "mount" || destType === "rclone") && (
                <div className="field">
                  <label htmlFor="add-target">{destType === "mount" ? "Caminho montado" : "Remoto (ex.: gdrive:downloads)"}</label>
                  <input id="add-target" className="input mono" value={destTarget} onChange={(event) => setDestTarget(event.target.value)} />
                </div>
              )}
            </div>
            {destType && (
              <div className="field">
                <label htmlFor="add-subpath">Subpasta (opcional)</label>
                <input id="add-subpath" className="input mono" placeholder="ex.: documentarios" value={destSubpath}
                  onChange={(event) => setDestSubpath(event.target.value)} />
              </div>
            )}
          </div>
        </details>

        {error && <div className="inline-banner tone-err" role="alert"><AlertTriangle size={15} aria-hidden="true" /><span>{error}</span></div>}

        <footer className="modal-foot">
          <span className="muted">
            {progress ? `Adicionando ${progress.done} de ${progress.total}…` : <><kbd>{MOD_KEY}</kbd>+<kbd>↵</kbd> adiciona</>}
          </span>
          <div className="row">
            <button className="btn" disabled={busy} onClick={onClose}>Cancelar</button>
            <button className="btn btn-primary" disabled={busy || totalToAdd === 0} onClick={() => void submit()}>
              <Download size={15} />
              {busy ? "Adicionando…" : totalToAdd > 1 ? `Adicionar ${totalToAdd} downloads` : "Adicionar download"}
            </button>
          </div>
        </footer>
        {dragging && <div className="drop-overlay" aria-hidden="true"><Upload size={22} /> Solte para adicionar</div>}
      </div>
    </dialog>
  );
}
