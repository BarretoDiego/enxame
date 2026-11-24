import { useState, type ChangeEvent } from "react";
import { X, Download } from "lucide-react";
import type { NodeRecord } from "../lib/api";

interface Props {
  nodes: NodeRecord[];
  onClose: () => void;
  onSubmit: (payload: Record<string, unknown>) => Promise<void>;
}

export function AddJobModal({ nodes, onClose, onSubmit }: Props) {
  const [sourceType, setSourceType] = useState<"http" | "magnet" | "torrent" | "ytdlp">("magnet");
  const [sourceUri, setSourceUri] = useState("");
  const [torrentB64, setTorrentB64] = useState("");
  const [name, setName] = useState("");
  const [category, setCategory] = useState("");
  const [placementMode, setPlacementMode] = useState<"freest" | "manual" | "fanout">("freest");
  const [targetNodeId, setTargetNodeId] = useState(nodes[0]?.id || "");
  const [destType, setDestType] = useState<"" | "local" | "node" | "mount" | "rclone" | "suite_inbox">("");
  const [destTarget, setDestTarget] = useState("");
  const [suiteApp, setSuiteApp] = useState("matine");
  const [destSubpath, setDestSubpath] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  function handleTorrentFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!name) setName(file.name.replace(/\.torrent$/i, ""));
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const b64 = result.includes(",") ? result.split(",")[1] : result;
      setTorrentB64(b64);
      setSourceType("torrent");
    };
    reader.readAsDataURL(file);
  }

  async function submit() {
    setError("");
    setBusy(true);
    try {
      const payload: Record<string, unknown> = {
        sourceType,
        sourceUri: sourceUri.trim(),
        name: name.trim(),
        category: category.trim(),
        placementMode,
      };
      if (torrentB64) payload.torrentB64 = torrentB64;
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
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="row" style={{ justifyContent: "space-between" }}>
          <strong style={{ fontSize: 16 }}>Novo Download na Malha</strong>
          <button className="btn btn-sm" onClick={onClose}><X size={14} /></button>
        </div>

        <div className="grid-2">
          <div className="col">
            <label className="field-label">Tipo de origem</label>
            <select className="select" value={sourceType} onChange={(e) => setSourceType(e.target.value as typeof sourceType)}>
              <option value="magnet">Magnet URI</option>
              <option value="torrent">Arquivo .torrent</option>
              <option value="http">HTTP / HTTPS direto</option>
              <option value="ytdlp">Vídeo / Link direto (yt-dlp)</option>
            </select>
          </div>
          <div className="col">
            <label className="field-label">Categoria (ativa regras de destino)</label>
            <input className="input" placeholder="filme, musica, livro, iso..." value={category} onChange={(e) => setCategory(e.target.value)} />
          </div>
        </div>

        {sourceType === "torrent" ? (
          <div className="col">
            <label className="field-label">Arquivo .torrent ou URL</label>
            <input type="file" accept=".torrent" onChange={handleTorrentFile} />
            <input className="input mono" placeholder="ou URL https://.../arquivo.torrent" value={sourceUri} onChange={(e) => setSourceUri(e.target.value)} />
          </div>
        ) : (
          <div className="col">
            <label className="field-label">URL / Magnet</label>
            <input className="input mono" placeholder={sourceType === "magnet" ? "magnet:?xt=urn:btih:..." : "https://..."} value={sourceUri} onChange={(e) => setSourceUri(e.target.value)} />
          </div>
        )}

        <div className="grid-2">
          <div className="col">
            <label className="field-label">Nome (opcional)</label>
            <input className="input" placeholder="Detectado automaticamente" value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="col">
            <label className="field-label">Escolha de nó na malha</label>
            <select className="select" value={placementMode} onChange={(e) => setPlacementMode(e.target.value as typeof placementMode)}>
              <option value="freest">Automático — Nó mais livre</option>
              <option value="manual">Manual — Escolher nó</option>
              <option value="fanout">Fan-out — Todos os nós online</option>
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

        <div className="grid-2">
          <div className="col">
            <label className="field-label">Destino (vazio = aplicar regras)</label>
            <select className="select" value={destType} onChange={(e) => setDestType(e.target.value as typeof destType)}>
              <option value="">Automático (regras de destino)</option>
              <option value="local">Pasta local do nó</option>
              <option value="suite_inbox">Inbox de app da Suite</option>
              <option value="node">Transferir para outro nó</option>
              <option value="mount">Compartilhamento SMB/NFS montado</option>
              <option value="rclone">Remote rclone</option>
            </select>
          </div>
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
              <label className="field-label">{destType === "mount" ? "Caminho montado" : "Remote rclone (ex.: gdrive:downloads)"}</label>
              <input className="input mono" value={destTarget} onChange={(e) => setDestTarget(e.target.value)} />
            </div>
          )}
        </div>

        {destType && (
          <div className="col">
            <label className="field-label">Subpasta opcional</label>
            <input className="input mono" placeholder="ex.: documentarios" value={destSubpath} onChange={(e) => setDestSubpath(e.target.value)} />
          </div>
        )}

        {error && <div className="pill pill-err" style={{ whiteSpace: "normal", padding: "8px 10px" }}>{error}</div>}

        <div className="row" style={{ justifyContent: "flex-end" }}>
          <button className="btn" onClick={onClose}>Cancelar</button>
          <button className="btn btn-primary" disabled={busy} onClick={submit}>
            <Download size={15} /> {busy ? "Enviando..." : "Adicionar à Fila"}
          </button>
        </div>
      </div>
    </div>
  );
}
