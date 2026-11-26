import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  Download,
  HardDrive,
  Plus,
  RefreshCw,
  Server,
  Settings,
  SlidersHorizontal,
  Upload,
  WifiOff,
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
  type JobPatch,
  type JobRecord,
  type NodeRecord,
  type RuleRecord,
  type SessionConfig,
} from "./lib/api";
import { describeRequestError, hostOf, retryDelay, type RequestFailure } from "./lib/errors";
import {
  canRemove,
  containsLinks,
  detectKind,
  isActive,
  isFanoutAggregate,
  linkIdentity,
  type RecoveryAction,
} from "./lib/jobs";
import { PairingScreen } from "./components/PairingScreen";
import { AddJobModal, type AddJobPreset } from "./components/AddJobModal";
import { QueueView, type BulkAction, type NodeInfo } from "./components/QueueView";
import { JobDetails, type Inspection } from "./components/JobDetails";
import { NodesView, RulesView, SettingsView } from "./components/Views";
import {
  ConfirmDialog,
  ToastStack,
  copyText,
  isEditableTarget,
  isOverlayOpen,
  useConfirm,
  useToasts,
} from "./components/ui";

type ActiveView = "queue" | "nodes" | "rules" | "settings";

type Connection =
  | { status: "connecting" }
  | { status: "online" }
  | { status: "offline" | "error"; failure: RequestFailure; nextRetryAt: number };

const UNDO_MS = 7000;

function initialSession(): SessionConfig | null {
  const saved = loadSession();
  if (saved) return saved;
  if (!isTauriDesktop() && (window.location.hostname === "127.0.0.1" || window.location.hostname === "localhost")) {
    return { baseUrl: window.location.origin, token: "", mode: "loopback" };
  }
  return null;
}

function plural(count: number, one: string, many: string) {
  return count === 1 ? one : many;
}

async function settleAll<T>(items: T[], run: (item: T) => Promise<unknown>, limit = 4) {
  const failures: Array<{ item: T; error: unknown }> = [];
  const queue = [...items];
  const worker = async () => {
    while (queue.length) {
      const item = queue.shift()!;
      try {
        await run(item);
      } catch (error) {
        failures.push({ item, error });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return failures;
}

function ConnectionBanner({ connection, host, onRetry }: { connection: Connection; host: string; onRetry: () => void }) {
  const [now, setNow] = useState(Date.now());
  const active = connection.status === "offline" || connection.status === "error";
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  if (connection.status !== "offline" && connection.status !== "error") return null;
  const seconds = Math.max(0, Math.ceil((connection.nextRetryAt - now) / 1000));
  return (
    <div className={`connection-banner tone-${connection.status === "offline" ? "warn" : "err"}`} role="alert">
      <WifiOff size={17} aria-hidden="true" />
      <div className="grow">
        <strong>{connection.status === "offline" ? "Sem conexão com o servidor do Enxame" : "O controlador não respondeu como esperado"}</strong>
        <span className="muted">
          {connection.status === "offline" ? `${host} · ` : `${connection.failure.message} `}
          {seconds > 0 ? `Tentando de novo em ${seconds} s…` : "Tentando de novo…"} Os dados abaixo podem estar desatualizados.
        </span>
        {connection.failure.detail && (
          <details className="tech-details">
            <summary>Detalhes</summary>
            <code>{connection.failure.detail}</code>
          </details>
        )}
      </div>
      <button className="btn btn-sm" onClick={onRetry}><RefreshCw size={14} /> Tentar agora</button>
    </div>
  );
}

export function App() {
  const [session, setSession] = useState<SessionConfig | null>(initialSession);

  useEffect(() => {
    if (!isTauriDesktop()) return;
    void loadNativeSession().then((saved) => {
      if (saved) setSession(saved);
    });
  }, []);

  const client = useMemo(() => (session ? new ApiClient(session) : null), [session]);

  const [view, setView] = useState<ActiveView>("queue");
  const [jobs, setJobs] = useState<JobRecord[]>([]);
  const [nodes, setNodes] = useState<NodeRecord[]>([]);
  const [rules, setRules] = useState<RuleRecord[]>([]);
  const [settings, setSettings] = useState<BandwidthSettings | null>(null);
  const [loaded, setLoaded] = useState({ jobs: false, nodes: false, rules: false });
  const [connection, setConnection] = useState<Connection>({ status: "connecting" });
  const [openJobId, setOpenJobId] = useState("");
  const [inspection, setInspection] = useState<Inspection>();
  const [inspectionError, setInspectionError] = useState("");
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [hiddenIds, setHiddenIds] = useState<ReadonlySet<string>>(() => new Set());
  const [addPreset, setAddPreset] = useState<AddJobPreset | null>(null);
  const [windowDrag, setWindowDrag] = useState(false);
  const { toasts, push: toast, dismiss: dismissToast, clear: clearToasts } = useToasts();
  const { request: confirmRequest, ask: confirm, settle: settleConfirm } = useConfirm();
  const refreshNow = useRef<() => Promise<void>>(async () => undefined);
  const removalTimers = useRef(new Map<number, { timer: ReturnType<typeof setTimeout>; flush: () => void }>());

  /* ------------------------------------------------------------ sync loop */

  useEffect(() => {
    if (!client) return;
    const api = client;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    let inflight: Promise<void> | null = null;
    let again = false;
    const stream = api.openEventStream();
    const polling = !stream;

    async function load(): Promise<RequestFailure | null> {
      const [j, n, r, s] = await Promise.allSettled([api.listJobs(), api.listNodes(), api.listRules(), api.getSettings()]);
      if (disposed) return null;
      if (j.status === "fulfilled") setJobs(j.value.jobs || []);
      if (n.status === "fulfilled") setNodes(n.value.nodes || []);
      if (r.status === "fulfilled") setRules(r.value.rules || []);
      if (s.status === "fulfilled") setSettings(s.value);
      setLoaded((current) => ({
        jobs: current.jobs || j.status === "fulfilled",
        nodes: current.nodes || n.status === "fulfilled",
        rules: current.rules || r.status === "fulfilled",
      }));
      return j.status === "rejected" ? describeRequestError(j.reason) : null;
    }

    async function tick(): Promise<void> {
      if (inflight) {
        again = true;
        return inflight;
      }
      clearTimeout(timer);
      inflight = (async () => {
        const failure = await load();
        if (disposed) return;
        if (failure) {
          attempt += 1;
          const delay = retryDelay(attempt);
          setConnection({ status: failure.network ? "offline" : "error", failure, nextRetryAt: Date.now() + delay });
          timer = setTimeout(() => void tick(), delay);
        } else {
          attempt = 0;
          setConnection((current) => (current.status === "online" ? current : { status: "online" }));
          timer = setTimeout(() => void tick(), polling ? 3000 : 30000);
        }
      })();
      await inflight;
      inflight = null;
      if (again && !disposed) {
        again = false;
        await tick();
      }
    }

    refreshNow.current = () => {
      attempt = 0;
      return tick();
    };
    void tick();

    const onWake = () => void refreshNow.current();
    window.addEventListener("focus", onWake);
    window.addEventListener("online", onWake);
    const onVisible = () => {
      if (document.visibilityState === "visible") onWake();
    };
    document.addEventListener("visibilitychange", onVisible);

    if (stream) {
      stream.addEventListener("open", onWake);
      stream.addEventListener("error", () => void tick());
      stream.addEventListener("job.created", onWake);
      stream.addEventListener("job.deleted", onWake);
      stream.addEventListener("job.updated", (event) => {
        try {
          const job = (JSON.parse((event as MessageEvent).data) as { payload: JobRecord }).payload;
          setJobs((current) => {
            const index = current.findIndex((item) => item.id === job.id);
            if (index < 0) return [job, ...current];
            const next = [...current];
            next[index] = { ...current[index], ...job };
            return next;
          });
        } catch {
          // malformed frame: the next refresh corrects the list
        }
      });
      stream.addEventListener("node.updated", (event) => {
        try {
          const node = (JSON.parse((event as MessageEvent).data) as { payload: NodeRecord }).payload;
          setNodes((current) => {
            const index = current.findIndex((item) => item.id === node.id);
            if (index < 0) return [...current, node];
            const next = [...current];
            next[index] = node;
            return next;
          });
        } catch {
          // ignore
        }
      });
    }

    return () => {
      disposed = true;
      clearTimeout(timer);
      stream?.close();
      window.removeEventListener("focus", onWake);
      window.removeEventListener("online", onWake);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [client]);

  const refresh = useCallback(() => refreshNow.current(), []);

  /* ------------------------------------------------------------ derived */

  const visibleJobs = useMemo(() => (hiddenIds.size ? jobs.filter((job) => !hiddenIds.has(job.id)) : jobs), [jobs, hiddenIds]);
  const nodeInfo = useMemo(() => new Map<string, NodeInfo>(nodes.map((node) => [node.id, { name: node.name, online: node.status === "online" }])), [nodes]);
  const mesh = useMemo(() => {
    let down = 0;
    let up = 0;
    let active = 0;
    for (const job of jobs) {
      if (hiddenIds.has(job.id)) continue;
      if (isActive(job)) active++;
      if (isFanoutAggregate(job)) continue;
      down += job.downloadBps;
      up += job.uploadBps;
    }
    const online = nodes.filter((node) => node.status === "online");
    return { down, up, active, online: online.length, free: online.reduce((sum, node) => sum + (node.freeBytes || 0), 0) };
  }, [jobs, nodes, hiddenIds]);
  const openJob = openJobId ? visibleJobs.find((job) => job.id === openJobId) : undefined;
  const openState = openJob?.state;

  useEffect(() => {
    document.title = mesh.down > 0 ? `↓ ${formatBytes(mesh.down)}/s · ${APP_BRAND.displayName}` : `${APP_BRAND.displayName} — SelfStream Hub`;
  }, [mesh.down]);

  useEffect(() => {
    if (!client || !openJobId || !openState) return;
    let active = true;
    setInspectionError("");
    client.getJob(openJobId).then((details) => {
      if (active) setInspection({ id: openJobId, events: details.events || [], children: details.children || [] });
    }).catch((error: unknown) => {
      if (active) setInspectionError(describeRequestError(error).message);
    });
    return () => {
      active = false;
    };
  }, [client, openJobId, openState]);

  /* --------------------------------------------------------- add flows */

  const openAdd = useCallback((preset: AddJobPreset = {}) => {
    if (document.querySelector("dialog[open]")) return;
    setAddPreset(preset);
  }, []);

  useEffect(() => {
    function onDeepLink(event: Event) {
      const uri = (event as CustomEvent<string>).detail?.trim();
      if (uri && containsLinks(uri)) openAdd({ text: uri });
    }
    window.addEventListener("enxame:deep-link", onDeepLink);
    return () => window.removeEventListener("enxame:deep-link", onDeepLink);
  }, [openAdd]);

  // Cmd/Ctrl+V anywhere (outside fields) opens the link grabber prefilled.
  useEffect(() => {
    if (!session) return;
    function onPaste(event: ClipboardEvent) {
      if (isEditableTarget(event.target) || isOverlayOpen() || !event.clipboardData) return;
      const files = [...event.clipboardData.files].filter((file) => file.name.toLowerCase().endsWith(".torrent"));
      const text = event.clipboardData.getData("text");
      if (files.length) {
        event.preventDefault();
        openAdd({ files });
      } else if (text && containsLinks(text)) {
        event.preventDefault();
        openAdd({ text });
      }
    }
    document.addEventListener("paste", onPaste);
    return () => document.removeEventListener("paste", onPaste);
  }, [session, openAdd]);

  // Dragging files or links onto the window.
  useEffect(() => {
    if (!session) return;
    let depth = 0;
    const accepts = (event: DragEvent) => {
      const types = [...(event.dataTransfer?.types || [])];
      return types.includes("Files") || types.includes("text/uri-list") || types.includes("text/plain");
    };
    function onEnter(event: DragEvent) {
      if (!accepts(event) || document.querySelector("dialog[open]")) return;
      depth += 1;
      setWindowDrag(true);
    }
    function onOver(event: DragEvent) {
      if (!accepts(event) || document.querySelector("dialog[open]")) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    }
    function onLeave() {
      depth = Math.max(0, depth - 1);
      if (depth === 0) setWindowDrag(false);
    }
    function onDrop(event: DragEvent) {
      depth = 0;
      setWindowDrag(false);
      if (document.querySelector("dialog[open]") || !event.dataTransfer) return;
      event.preventDefault();
      const files = [...event.dataTransfer.files];
      const text = event.dataTransfer.getData("text/uri-list") || event.dataTransfer.getData("text/plain");
      if (files.length) openAdd({ files });
      else if (text && containsLinks(text)) openAdd({ text });
      else if (text) toast({ tone: "error", message: "Não encontrei magnet nem link HTTP(S) no que foi solto." });
    }
    window.addEventListener("dragenter", onEnter);
    window.addEventListener("dragover", onOver);
    window.addEventListener("dragleave", onLeave);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragenter", onEnter);
      window.removeEventListener("dragover", onOver);
      window.removeEventListener("dragleave", onLeave);
      window.removeEventListener("drop", onDrop);
    };
  }, [session, openAdd, toast]);

  const quickAdd = useCallback(async (uri: string) => {
    if (!client) return false;
    if (detectKind(uri) === "invalid") {
      toast({ tone: "error", message: "Isso não parece um magnet nem um link HTTP(S). Confira o endereço." });
      return false;
    }
    const identity = linkIdentity(uri);
    if (jobs.some((job) => job.sourceUri && linkIdentity(job.sourceUri) === identity)) {
      openAdd({ text: uri });
      return true;
    }
    try {
      const res = await client.createJob({ sourceUri: uri });
      const dest = res.job.destType === "suite_inbox" ? `Inbox ${suiteAppLabel(res.job.suiteApp)}` : "pasta do nó";
      toast({ tone: "success", message: `Adicionado: ${res.job.name} → ${dest}`, action: { label: "Ver", run: () => setOpenJobId(res.job.id) } });
      void refresh();
      return true;
    } catch (error) {
      toast({ tone: "error", message: describeRequestError(error).message });
      return false;
    }
  }, [client, jobs, openAdd, refresh, toast]);

  /* ------------------------------------------------------------ actions */

  const markPending = useCallback((ids: string[], on: boolean) => {
    setPendingIds((current) => {
      const next = new Set(current);
      ids.forEach((id) => (on ? next.add(id) : next.delete(id)));
      return next;
    });
  }, []);

  const runMany = useCallback(async (
    items: JobRecord[],
    run: (job: JobRecord) => Promise<unknown>,
    verbs: { one: string; many: string },
  ) => {
    if (!items.length) return;
    const ids = items.map((job) => job.id);
    markPending(ids, true);
    const failures = await settleAll(items, run);
    markPending(ids, false);
    const ok = items.length - failures.length;
    if (failures.length) {
      const reason = describeRequestError(failures[0].error).message;
      toast({
        tone: "error",
        message: items.length === 1 ? `Não foi possível concluir: ${reason}` : `${ok} de ${items.length} ${verbs.many}. ${reason}`,
      });
    } else {
      toast({ tone: "success", message: items.length === 1 ? `${verbs.one}: ${items[0].name}` : `${items.length} downloads ${verbs.many}.` });
    }
    void refresh();
  }, [markPending, refresh, toast]);

  const removeWithUndo = useCallback((items: JobRecord[]) => {
    if (!client) return;
    const ids = items.map((job) => job.id);
    setHiddenIds((current) => new Set([...current, ...ids]));
    setOpenJobId((current) => (ids.includes(current) ? "" : current));
    const unhide = (only?: Set<string>) => setHiddenIds((current) => {
      const next = new Set(current);
      ids.forEach((id) => (!only || only.has(id)) && next.delete(id));
      return next;
    });
    let toastId = 0;
    const flush = async () => {
      removalTimers.current.delete(toastId);
      const failures = await settleAll(items, (job) => client.deleteJob(job.id));
      if (failures.length) {
        unhide(new Set(failures.map((failure) => failure.item.id)));
        toast({ tone: "error", message: `Não foi possível remover ${failures.length}: ${describeRequestError(failures[0].error).message}` });
      }
      await refresh();
      // The deleted jobs are gone from the list now; release the hidden ids.
      setHiddenIds((current) => {
        const next = new Set(current);
        ids.forEach((id) => next.delete(id));
        return next;
      });
    };
    toastId = toast({
      tone: "info",
      message: items.length === 1 ? `Removido do histórico: ${items[0].name}` : `${items.length} downloads removidos do histórico.`,
      duration: UNDO_MS,
      action: {
        label: "Desfazer",
        run: () => {
          const pending = removalTimers.current.get(toastId);
          if (pending) clearTimeout(pending.timer);
          removalTimers.current.delete(toastId);
          unhide();
        },
      },
    });
    const timer = setTimeout(() => void flush(), UNDO_MS + 300);
    removalTimers.current.set(toastId, { timer, flush: () => void flush() });
  }, [client, refresh, toast]);

  // Finish pending removals if the window is closing.
  useEffect(() => {
    const timers = removalTimers.current;
    const onHide = () => {
      timers.forEach((entry) => {
        clearTimeout(entry.timer);
        entry.flush();
      });
      timers.clear();
    };
    window.addEventListener("pagehide", onHide);
    return () => window.removeEventListener("pagehide", onHide);
  }, []);

  const setPriority = useCallback(async (items: JobRecord[], priority: number) => {
    if (!client || !items.length) return;
    const previous = new Map(items.map((job) => [job.id, job.priority]));
    setJobs((current) => current.map((job) => (previous.has(job.id) ? { ...job, priority } : job)));
    const failures = await settleAll(items, async (job) => {
      const res = await client.patchJob(job.id, { priority });
      if (res?.job?.id) setJobs((current) => current.map((item) => (item.id === res.job.id ? { ...item, ...res.job } : item)));
    });
    if (failures.length) {
      const failed = new Set(failures.map((failure) => failure.item.id));
      setJobs((current) => current.map((job) => (failed.has(job.id) ? { ...job, priority: previous.get(job.id) } : job)));
      toast({ tone: "error", message: `Prioridade não alterada: ${describeRequestError(failures[0].error).message}` });
      return;
    }
    const label = priority > 0 ? "alta" : priority < 0 ? "baixa" : "normal";
    toast({ tone: "success", message: items.length === 1 ? `Prioridade ${label}: ${items[0].name}` : `${items.length} downloads com prioridade ${label}.` });
  }, [client, toast]);

  const handleBulk = useCallback(async (action: BulkAction, items: JobRecord[], priority?: number) => {
    if (!client || !items.length) return;
    const many = items.length > 1;
    const subject = many ? `${items.length} downloads` : `“${items[0].name}”`;
    switch (action) {
      case "pause":
        return runMany(items, (job) => client.pauseJob(job.id), { one: "Pausado", many: "pausados" });
      case "resume":
        return runMany(items, (job) => client.resumeJob(job.id), { one: "Retomado", many: "retomados" });
      case "retry":
        return runMany(items, (job) => client.resumeJob(job.id), { one: "Tentando de novo", many: "enviados de novo" });
      case "priority":
        return setPriority(items, priority ?? 0);
      case "cancel": {
        const ok = await confirm({
          title: `Cancelar ${subject}?`,
          body: "O download para e os arquivos temporários são apagados dos nós. Depois, só dá para recomeçar do zero.",
          confirmLabel: many ? `Cancelar ${items.length}` : "Cancelar download",
          danger: true,
        });
        if (ok) await runMany(items, (job) => client.cancelJob(job.id), { one: "Cancelado", many: "cancelados" });
        return;
      }
      case "remove": {
        const removable = items.filter(canRemove);
        if (!removable.length) return;
        const ok = await confirm({
          title: `Remover ${removable.length > 1 ? `${removable.length} downloads` : `“${removable[0].name}”`} do histórico?`,
          body: "Os arquivos já baixados continuam no destino. Você poderá desfazer por alguns segundos.",
          confirmLabel: "Remover",
          danger: true,
        });
        if (ok) removeWithUndo(removable);
        return;
      }
      default:
    }
  }, [client, confirm, removeWithUndo, runMany, setPriority]);

  const saveJob = useCallback(async (job: JobRecord, patch: JobPatch) => {
    if (!client) return false;
    try {
      const res = await client.patchJob(job.id, patch);
      const updated = res?.job?.id ? res.job : { ...job, ...patch };
      setJobs((current) => current.map((item) => (item.id === job.id ? { ...item, ...updated } : item)));
      toast({ tone: "success", message: "Alterações salvas." });
      return true;
    } catch (error) {
      toast({ tone: "error", message: `Não foi possível salvar: ${describeRequestError(error).message}` });
      return false;
    }
  }, [client, toast]);

  const copyLink = useCallback((job: JobRecord) => {
    void copyText(job.sourceUri).then((ok) => toast(ok
      ? { tone: "success", message: "Link de origem copiado." }
      : { tone: "error", message: "Não foi possível copiar o link." }));
  }, [toast]);

  const recover = useCallback((action: RecoveryAction, job: JobRecord) => {
    switch (action) {
      case "retry":
        void handleBulk("retry", [job]);
        break;
      case "switch-node": {
        const other = nodes.find((node) => node.status === "online" && node.id !== job.assignedNodeId);
        if (!other) {
          toast({ tone: "error", message: "Nenhum outro nó está online agora. Confira a malha." });
          setView("nodes");
          return;
        }
        openAdd({ text: job.sourceUri, targetNodeId: other.id, name: job.name, category: job.category, allowExisting: true });
        break;
      }
      case "edit-link":
        openAdd({ text: job.sourceUri, name: job.name, category: job.category, allowExisting: true });
        break;
      case "copy-link":
        copyLink(job);
        break;
      case "open-nodes":
        setView("nodes");
        break;
      case "open-rules":
        setView("rules");
        break;
      default:
    }
  }, [copyLink, handleBulk, nodes, openAdd, toast]);

  const closeJob = useCallback(() => setOpenJobId(""), []);
  const openJobDetails = useCallback((id: string) => setOpenJobId(id), []);
  const openAddFromQueue = useCallback((text?: string) => openAdd(text ? { text } : {}), [openAdd]);

  const disconnect = useCallback(() => {
    saveSession(null);
    setSession(null);
    setJobs([]);
    setNodes([]);
    setRules([]);
    setSettings(null);
    setLoaded({ jobs: false, nodes: false, rules: false });
    setConnection({ status: "connecting" });
    setOpenJobId("");
    setInspection(undefined);
    clearToasts();
  }, [clearToasts]);

  if (!session || !client) {
    return (
      <PairingScreen
        onConnected={(next) => {
          saveSession(next);
          setSession(next);
        }}
      />
    );
  }

  const host = hostOf(session.baseUrl);
  const offline = connection.status === "offline" || connection.status === "error";
  const statusLabel = offline ? "Sem conexão" : connection.status === "connecting" ? "Conectando…" : mesh.online > 0 ? "Malha ativa" : "Sem nós online";
  const statusTone = offline ? "err" : connection.status === "connecting" ? "muted" : mesh.online > 0 ? "ok" : "warn";

  const navItems: Array<{ key: ActiveView; label: string; short: string; icon: typeof Download; badge?: number; badgeTone?: string }> = [
    { key: "queue", label: "Downloads", short: "Fila", icon: Download, badge: mesh.active, badgeTone: "accent" },
    { key: "nodes", label: "Nós da malha", short: "Nós", icon: Server, badge: mesh.online, badgeTone: mesh.online ? "ok" : "muted" },
    { key: "rules", label: "Regras", short: "Regras", icon: SlidersHorizontal, badge: rules.length, badgeTone: "muted" },
    { key: "settings", label: "Ajustes", short: "Ajustes", icon: Settings },
  ];

  const navButton = (item: (typeof navItems)[number], variant: "side" | "dock") => {
    const Icon = item.icon;
    const active = view === item.key;
    return (
      <button
        key={item.key}
        className={`${variant === "side" ? "nav-item" : "dock-item"} ${active ? "active" : ""}`}
        aria-current={active ? "page" : undefined}
        onClick={() => setView(item.key)}
      >
        <span className="nav-icon">
          <Icon size={variant === "side" ? 17 : 21} aria-hidden="true" />
          {variant === "dock" && item.badge !== undefined && item.badge > 0 && (
            <span className={`nav-badge tone-${item.badgeTone}`}>{item.badge > 99 ? "99+" : item.badge}</span>
          )}
        </span>
        <span className="nav-label">{variant === "side" ? item.label : item.short}</span>
        {variant === "side" && item.badge !== undefined && item.badge > 0 && (
          <span className={`nav-count tone-${item.badgeTone}`} aria-label={`${item.badge}`}>{item.badge}</span>
        )}
      </button>
    );
  };

  return (
    <div className={`app-shell ${view === "queue" && openJob ? "has-inspector" : ""}`}>
      <header className="topbar" data-tauri-drag-region>
        <div className="brand" data-tauri-drag-region>
          <img src="/icon.svg" alt="" width={26} height={26} />
          <span>{APP_BRAND.displayName}</span>
        </div>
        <div className={`mesh-status ${offline ? "stale" : ""}`} aria-label="Estado da malha">
          <button className={`status-chip tone-${statusTone}`} onClick={() => (offline ? void refresh() : setView("nodes"))}
            title={offline ? "Tentar reconectar" : "Ver nós da malha"}>
            <span className="dot" aria-hidden="true" />
            <span>{statusLabel}</span>
            {!offline && connection.status === "online" && <span className="status-sub num">{mesh.online}/{nodes.length}</span>}
          </button>
          <span className="metric" title="Download agregado"><ArrowDownToLine size={14} aria-hidden="true" /><span className="num">{formatBytes(mesh.down)}/s</span><span className="sr-only">de download</span></span>
          <span className="metric metric-up" title="Upload agregado"><ArrowUpFromLine size={14} aria-hidden="true" /><span className="num">{formatBytes(mesh.up)}/s</span><span className="sr-only">de upload</span></span>
          <span className="metric metric-free" title="Espaço livre nos nós online"><HardDrive size={14} aria-hidden="true" /><span className="num">{formatBytes(mesh.free)}</span><span className="metric-label">livres</span></span>
        </div>
        <div className="topbar-actions">
          <button className="icon-btn" onClick={() => void refresh()} title="Atualizar agora" aria-label="Atualizar agora">
            <RefreshCw size={16} />
          </button>
          <button className="btn btn-primary add-btn" onClick={() => openAdd()}>
            <Plus size={16} /> <span>Novo download</span>
          </button>
        </div>
      </header>

      <nav className="sidebar" aria-label="Seções">
        <div className="nav-list">{navItems.map((item) => navButton(item, "side"))}</div>
        <div className="sidebar-foot">
          <span className="muted small">Conectado a</span>
          <span className="mono small truncate" title={session.baseUrl}>{host}</span>
        </div>
      </nav>

      <main className="main-pane" id="main">
        <ConnectionBanner connection={connection} host={host} onRetry={() => void refresh()} />
        {view === "queue" && (
          <QueueView
            jobs={visibleJobs}
            nodes={nodeInfo}
            loaded={loaded.jobs}
            error={!loaded.jobs && (connection.status === "offline" || connection.status === "error") ? connection.failure.message : ""}
            pendingIds={pendingIds}
            openJobId={openJob ? openJobId : ""}
            onOpenJob={openJobDetails}
            onCloseJob={closeJob}
            onBulk={handleBulk}
            onCopyLink={copyLink}
            onRetryLoad={() => void refresh()}
            onAdd={openAddFromQueue}
            onQuickAdd={quickAdd}
          />
        )}
        {view === "nodes" && <NodesView client={client} refresh={refresh} toast={toast} confirm={confirm} nodes={nodes} loaded={loaded.nodes} />}
        {view === "rules" && <RulesView client={client} refresh={refresh} toast={toast} confirm={confirm} rules={rules} loaded={loaded.rules} />}
        {view === "settings" && (
          <SettingsView client={client} refresh={refresh} toast={toast} confirm={confirm} settings={settings}
            onSettingsSaved={setSettings} session={session} onDisconnect={disconnect} />
        )}
      </main>

      {view === "queue" && openJob && (
        <JobDetails
          job={openJob}
          jobs={jobs}
          nodes={nodes}
          inspection={inspection}
          inspectionError={inspectionError}
          pending={pendingIds.has(openJob.id)}
          onClose={closeJob}
          onSelectJob={openJobDetails}
          onAction={(action, items) => void handleBulk(action, items)}
          onRecovery={recover}
          onSave={saveJob}
        />
      )}

      <nav className="dock" aria-label="Seções">
        {navItems.slice(0, 2).map((item) => navButton(item, "dock"))}
        <button className="dock-fab" aria-label="Novo download" onClick={() => openAdd()}><Plus size={26} strokeWidth={2.4} /></button>
        {navItems.slice(2).map((item) => navButton(item, "dock"))}
      </nav>

      {windowDrag && (
        <div className="window-drop" aria-hidden="true">
          <div className="window-drop-card"><Upload size={28} /> Solte arquivos .torrent ou links para adicionar</div>
        </div>
      )}

      <ToastStack toasts={toasts} onDismiss={dismissToast} />
      <ConfirmDialog request={confirmRequest} onSettle={settleConfirm} />

      {addPreset && (
        <AddJobModal
          client={client}
          nodes={nodes}
          jobs={jobs}
          preset={addPreset}
          onClose={() => setAddPreset(null)}
          onAdded={(added) => {
            const first = added[0];
            const dest = first.destType === "suite_inbox" ? `Inbox ${suiteAppLabel(first.suiteApp)}` : "pasta do nó";
            toast({
              tone: "success",
              message: added.length === 1 ? `Adicionado: ${first.name} → ${dest}` : `${added.length} ${plural(added.length, "download adicionado", "downloads adicionados")}.`,
              action: added.length === 1 ? { label: "Ver", run: () => { setView("queue"); setOpenJobId(first.id); } } : undefined,
            });
            setView("queue");
            void refresh();
          }}
        />
      )}
    </div>
  );
}
