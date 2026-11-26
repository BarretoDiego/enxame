import { useEffect, useRef, useState, type ChangeEvent, type DragEvent } from "react";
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
  const dialog = useRef<HTMLDialogElement>(null);
  const torrentRead = useRef<FileReader | null>(null);
  const [readingTorrent, setReadingTorrent] = useState(false);

  useEffect(() => {
    const current = dialog.current;
    current?.showModal();
    return () => {
      current?.close();
      torrentRead.current?.abort();
    };
  }, []);

  function readTorrentFile(file: File) {
    if (busy) return;
    if (!file.name.toLowerCase().endsWith(".torrent") || file.size === 0) {
      setError("Escolha um arquivo .torrent válido.");
      return;
    }
    torrentRead.current?.abort();
    setTorrentB64("");
    setTorrentFileName("");
    setReadingTorrent(true);
    setError("");
    const reader = new FileReader();
    torrentRead.current = reader;
    reader.onload = () => {
      const data = typeof reader.result === "string" ? reader.result.split(",")[1] : "";
      if (data) {
        setTorrentB64(data);
        setTorrentFileName(file.name);
        setSourceUri("");
      } else {
        setError("Não foi possível ler o arquivo .torrent.");
      }
      setReadingTorrent(false);
    };
    reader.onerror = () => {
      setError("Não foi possível ler o arquivo .torrent.");
      setReadingTorrent(false);
    };
    reader.readAsDataURL(file);
  }

  function handleTorrentFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (file) readTorrentFile(file);
    e.target.value = "";
  }

  function handleDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (busy) return;
    if (file) {
      readTorrentFile(file);
      return;
    }
    const text = e.dataTransfer.getData("text/plain")?.trim();
    if (text) useSourceLink(text);
  }

  function useSourceLink(text: string) {
    torrentRead.current?.abort();
    setReadingTorrent(false);
    setSourceUri(text);
    setTorrentFileName("");
    setTorrentB64("");
    setError("");
  }

  async function pasteFromClipboard() {
    try {
      const text = (await navigator.clipboard.readText()).trim();
      if (text) useSourceLink(text);
    } catch {
      setError("Cole manualmente com Cmd/Ctrl+V (permissão de clipboard negada).");
    }
  }

  useEffect(() => {
    const trimmed = sourceUri.trim();
    setPreview(null);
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
    if (busy || readingTorrent) return;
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
    <dialog ref={dialog} className="download-dialog" aria-labelledby="download-dialog-title"
      onCancel={(event) => { event.preventDefault(); if (!busy) onClose(); }}
      onClick={(event) => { if (!busy && event.target === event.currentTarget) onClose(); }}>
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
          <strong id="download-dialog-title" style={{ fontSize: 16 }}>Novo Download</strong>
          <button className="btn btn-sm" aria-label="Fechar" disabled={busy} onClick={onClose}><X size={14} /></button>
        </div>

        <div className="col">
          <div className="row" style={{ justifyContent: "space-between" }}>
            <label className="field-label" htmlFor="download-source">Link ou arquivo .torrent</label>
            <div className="row">
              <button type="button" className="btn btn-sm" disabled={busy} onClick={pasteFromClipboard}>
                <ClipboardPaste size={13} /> Colar
              </button>
              <label className="btn btn-sm" style={{ cursor: "pointer" }}>
                <Upload size={13} /> .torrent
                <input type="file" accept=".torrent" aria-label="Selecionar arquivo .torrent" disabled={busy} onChange={handleTorrentFile} className="torrent-file" />
              </label>
            </div>
          </div>
          <input
            autoFocus
            id="download-source"
            disabled={busy}
            className="input mono"
            placeholder="magnet:?xt=urn:btih:... ou https://..."
            value={sourceUri}
            onChange={(e) => useSourceLink(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !busy) void submit();
            }}
          />
          {readingTorrent && <span className="muted" role="status">Lendo arquivo .torrent…</span>}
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
                  aria-pressed={active}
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

        {error && <div className="pill pill-err" role="alert" style={{ whiteSpace: "normal", padding: "8px 10px" }}>{error}</div>}

        <div className="row" style={{ justifyContent: "flex-end" }}>
          <button className="btn" disabled={busy} onClick={onClose}>Cancelar</button>
          <button className="btn btn-primary" disabled={busy || readingTorrent || (!sourceUri.trim() && !torrentB64)} onClick={submit}>
            <Download size={15} /> {busy ? "Enviando..." : "Baixar Agora"}
          </button>
        </div>
      </div>
    </dialog>
  );
}
