import { useEffect, useState, type ChangeEvent, type DragEvent } from "react";
import { X, Download, ClipboardPaste, Upload, Sparkles } from "lucide-react";
import {
  suiteAppLabel,
  type ApiClient,
  type JobInspection,
  type NodeRecord,
} from "../lib/api";

interface Props {
  client: ApiClient;
  nodes: NodeRecord[];
  initialUri?: string;
  onClose: () => void;
  onSubmit: (payload: Record<string, unknown>) => Promise<void>;
}

const CATEGORY_CHIPS = [
  { id: "", label: "Auto" },
  { id: "filmes", label: "Filmes" },
  { id: "series", label: "Séries" },
  { id: "musica", label: "Música" },
  { id: "livros", label: "Livros" },
  { id: "arquivos", label: "Arquivos" },
];

const SOURCE_LABELS: Record<string, string> = {
  magnet: "Magnet",
  torrent: "Torrent",
  http: "HTTP",
  ytdlp: "Vídeo (yt-dlp)",
};

export function AddJobModal({ client, nodes, initialUri = "", onClose, onSubmit }: Props) {
  const [sourceUri, setSourceUri] = useState(initialUri);
  const [torrentB64, setTorrentB64] = useState("");
  const [torrentFileName, setTorrentFileName] = useState("");
  const [category, setCategory] = useState("");

  // Optional overrides (collapsed under Avançado)
  const [sourceTypeOverride, setSourceTypeOverride] = useState<"" | "http" | "magnet" | "torrent" | "ytdlp">("");
  const [nameOverride, setNameOverride] = useState("");
  const [placementMode, setPlacementMode] = useState<"" | "freest" | "manual" | "fanout">("");
  const [targetNodeId, setTargetNodeId] = useState(nodes[0]?.id || "");
  const [destType, setDestType] = useState<"" | "local" | "node" | "mount" | "rclone" | "suite_inbox">("");
  const [destTarget, setDestTarget] = useState("");
  const [suiteApp, setSuiteApp] = useState("matine");
  const [destSubpath, setDestSubpath] = useState("");

  const [preview, setPreview] = useState<JobInspection | null>(null);
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  function readTorrentFile(file: File) {
    setTorrentFileName(file.name);
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const b64 = result.includes(",") ? result.split(",")[1] : result;
      setTorrentB64(b64);
    };
    reader.readAsDataURL(file);
  }

  function handleTorrentFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (file) readTorrentFile(file);
  }

  function handleDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (file && file.name.toLowerCase().endsWith(".torrent")) {
      readTorrentFile(file);
      return;
    }
    const text = e.dataTransfer.getData("text/plain")?.trim();
    if (text) setSourceUri(text);
  }

  async function pasteFromClipboard() {
    try {
      const text = (await navigator.clipboard.readText()).trim();
      if (text) setSourceUri(text);
    } catch {
      setError("Cole manualmente com Cmd/Ctrl+V (permissão de clipboard negada).");
    }
  }

  useEffect(() => {
    const trimmed = sourceUri.trim();
    if (!trimmed && !torrentB64) {
      setPreview(null);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const payload: Record<string, unknown> = {
          sourceUri: trimmed,
          category: category.trim(),
        };
        if (torrentB64) payload.torrentB64 = torrentB64;
        if (sourceTypeOverride) payload.sourceType = sourceTypeOverride;
        if (nameOverride.trim()) payload.name = nameOverride.trim();
        if (placementMode) payload.placementMode = placementMode;
        if (placementMode === "manual") payload.targetNodeId = targetNodeId;
        if (destType) {
          payload.destType = destType;
          if (destType === "suite_inbox") payload.suiteApp = suiteApp;
          if (destTarget.trim()) payload.destTarget = destTarget.trim();
          if (destSubpath.trim()) payload.destSubpath = destSubpath.trim();
        }
        const ins = await client.inspectJob(payload);
        if (!cancelled) {
          setPreview(ins);
          setError("");
        }
      } catch {
        if (!cancelled) setPreview(null);
      }
    }, 180);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    client,
    sourceUri,
    torrentB64,
    category,
    sourceTypeOverride,
    nameOverride,
    placementMode,
    targetNodeId,
    destType,
    suiteApp,
    destTarget,
    destSubpath,
  ]);

  async function submit() {
    if (!sourceUri.trim() && !torrentB64) {
      setError("Cole um magnet, URL ou selecione um arquivo .torrent.");
      return;
    }
    setError("");
    setBusy(true);
    try {
      const payload: Record<string, unknown> = {};
      if (sourceUri.trim()) payload.sourceUri = sourceUri.trim();
      if (torrentB64) payload.torrentB64 = torrentB64;
      if (sourceTypeOverride) payload.sourceType = sourceTypeOverride;
      if (nameOverride.trim()) payload.name = nameOverride.trim();
      if (category.trim()) payload.category = category.trim();
      if (placementMode) payload.placementMode = placementMode;
      if (placementMode === "manual") payload.targetNodeId = targetNodeId;
      if (destType) {
        payload.destType = destType;
        if (destType === "suite_inbox") payload.suiteApp = suiteApp;
        if (destTarget.trim()) payload.destTarget = destTarget.trim();
        if (destSubpath.trim()) payload.destSubpath = destSubpath.trim();
      }
      await onSubmit(payload);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className={`modal-card ${dragging ? "drop-active" : ""}`}
        onClick={(e) => e.stopPropagation()}
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={handleDrop}
      >
        <div className="row" style={{ justifyContent: "space-between" }}>
          <strong style={{ fontSize: 16 }}>Novo Download</strong>
          <button className="btn btn-sm" onClick={onClose}><X size={14} /></button>
        </div>

        <div className="col">
          <div className="row" style={{ justifyContent: "space-between" }}>
            <label className="field-label">Cole um magnet, link HTTP/vídeo ou solte um .torrent</label>
            <div className="row">
              <button type="button" className="btn btn-sm" onClick={pasteFromClipboard}>
                <ClipboardPaste size={13} /> Colar
              </button>
              <label className="btn btn-sm" style={{ cursor: "pointer" }}>
                <Upload size={13} /> .torrent
                <input type="file" accept=".torrent" onChange={handleTorrentFile} style={{ display: "none" }} />
              </label>
            </div>
          </div>
          <input
            autoFocus
            className="input mono"
            placeholder="magnet:?xt=urn:btih:... ou https://..."
            value={sourceUri}
            onChange={(e) => setSourceUri(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !busy) void submit();
            }}
          />
          {torrentFileName && (
            <div className="row" style={{ justifyContent: "space-between" }}>
              <span className="pill pill-accent">Arquivo: {torrentFileName}</span>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  setTorrentB64("");
                  setTorrentFileName("");
                }}
              >
                Limpar .torrent
              </button>
            </div>
          )}
        </div>

        <div className="col">
          <label className="field-label">Categoria (opcional — preenchida automaticamente)</label>
          <div className="chip-row">
            {CATEGORY_CHIPS.map((c) => {
              const active = category === c.id;
              return (
                <button
                  key={c.id || "auto"}
                  type="button"
                  className={`chip ${active ? "active" : ""}`}
                  onClick={() => setCategory(c.id)}
                >
                  {c.label}
                </button>
              );
            })}
          </div>
        </div>

        {preview && (
          <div className="autofill-preview">
            <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
              <span className="row" style={{ fontSize: 12.5, fontWeight: 600 }}>
                <Sparkles size={14} color="var(--accent)" /> Preenchido automaticamente
              </span>
              <div className="row" style={{ flexWrap: "wrap" }}>
                <span className="pill pill-accent">{SOURCE_LABELS[preview.sourceType] || preview.sourceType}</span>
                {preview.category && (
                  <span className="pill pill-info">
                    {preview.category}{preview.categoryAuto ? " (auto)" : ""}
                  </span>
                )}
              </div>
            </div>
            <div style={{ fontWeight: 600, fontSize: 13.5, wordBreak: "break-word" }}>{preview.name}</div>
            <div className="meta-row">
              <span>
                destino:{" "}
                {preview.destType === "suite_inbox"
                  ? `Inbox ${suiteAppLabel(preview.suiteApp)}`
                  : preview.destType}
              </span>
              {preview.assignedNodeName && <span>nó: {preview.assignedNodeName}</span>}
              {preview.matchedRuleName && <span>regra: {preview.matchedRuleName}</span>}
            </div>
          </div>
        )}

        <details className="advanced">
          <summary>Avançado (nome, nó, destino manual, subpasta)</summary>
          <div className="col" style={{ marginTop: 10, gap: 10 }}>
            <div className="grid-2">
              <div className="col">
                <label className="field-label">Nome personalizado</label>
                <input
                  className="input"
                  placeholder={preview?.name || "Detectado automaticamente"}
                  value={nameOverride}
                  onChange={(e) => setNameOverride(e.target.value)}
                />
              </div>
              <div className="col">
                <label className="field-label">Forçar tipo de origem</label>
                <select
                  className="select"
                  value={sourceTypeOverride}
                  onChange={(e) => setSourceTypeOverride(e.target.value as typeof sourceTypeOverride)}
                >
                  <option value="">Automático</option>
                  <option value="magnet">Magnet URI</option>
                  <option value="torrent">Arquivo .torrent</option>
                  <option value="http">HTTP / HTTPS direto</option>
                  <option value="ytdlp">Vídeo / Link (yt-dlp)</option>
                </select>
              </div>
            </div>

            <div className="grid-2">
              <div className="col">
                <label className="field-label">Escolha de nó na malha</label>
                <select
                  className="select"
                  value={placementMode}
                  onChange={(e) => setPlacementMode(e.target.value as typeof placementMode)}
                >
                  <option value="">Automático (nó mais livre)</option>
                  <option value="manual">Manual — Escolher nó</option>
                  <option value="fanout">Fan-out — Todos os nós online</option>
                </select>
              </div>
              <div className="col">
                <label className="field-label">Destino manual</label>
                <select
                  className="select"
                  value={destType}
                  onChange={(e) => setDestType(e.target.value as typeof destType)}
                >
                  <option value="">Automático (regras de destino)</option>
                  <option value="suite_inbox">Inbox de app da Suite</option>
                  <option value="local">Pasta local do nó</option>
                  <option value="node">Transferir para outro nó</option>
                  <option value="mount">Compartilhamento SMB/NFS</option>
                  <option value="rclone">Remote rclone</option>
                </select>
              </div>
            </div>

            {placementMode === "manual" && (
              <div className="col">
                <label className="field-label">Nó executor</label>
                <select className="select" value={targetNodeId} onChange={(e) => setTargetNodeId(e.target.value)}>
                  {nodes.map((n) => (
                    <option key={n.id} value={n.id}>
                      {n.name} ({n.status})
                    </option>
                  ))}
                </select>
              </div>
            )}

            {destType === "suite_inbox" && (
              <div className="col">
                <label className="field-label">App da Suite</label>
                <select className="select" value={suiteApp} onChange={(e) => setSuiteApp(e.target.value)}>
                  <option value="matine">Matinê (Cinema)</option>
                  <option value="vitrola">Vitrola (Música)</option>
                  <option value="lume-books">Lume Books (Livros)</option>
                  <option value="bau-drive">Baú Drive (Arquivos)</option>
                </select>
              </div>
            )}

            {destType === "node" && (
              <div className="col">
                <label className="field-label">Nó de destino</label>
                <select className="select" value={destTarget} onChange={(e) => setDestTarget(e.target.value)}>
                  <option value="">Selecione...</option>
                  {nodes.map((n) => (
                    <option key={n.id} value={n.id}>{n.name}</option>
                  ))}
                </select>
              </div>
            )}

            {(destType === "mount" || destType === "rclone") && (
              <div className="col">
                <label className="field-label">
                  {destType === "mount" ? "Caminho montado" : "Remote rclone (ex.: gdrive:downloads)"}
                </label>
                <input className="input mono" value={destTarget} onChange={(e) => setDestTarget(e.target.value)} />
              </div>
            )}

            {destType && (
              <div className="col">
                <label className="field-label">Subpasta opcional</label>
                <input
                  className="input mono"
                  placeholder="ex.: documentarios"
                  value={destSubpath}
                  onChange={(e) => setDestSubpath(e.target.value)}
                />
              </div>
            )}
          </div>
        </details>

        {error && <div className="pill pill-err" style={{ whiteSpace: "normal", padding: "8px 10px" }}>{error}</div>}

        <div className="row" style={{ justifyContent: "flex-end" }}>
          <button className="btn" onClick={onClose}>Cancelar</button>
          <button className="btn btn-primary" disabled={busy || (!sourceUri.trim() && !torrentB64)} onClick={submit}>
            <Download size={15} /> {busy ? "Enviando..." : "Baixar Agora"}
          </button>
        </div>
      </div>
    </div>
  );
}
