import {
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type MouseEvent,
} from "react";
import {
  AlertTriangle,
  ArrowDown,
  ArrowDownToLine,
  ArrowUp,
  ArrowUpDown,
  ArrowUpFromLine,
  Check,
  ChevronDown,
  CircleSlash,
  Clapperboard,
  ClipboardPaste,
  Copy,
  FileDown,
  Flag,
  Globe,
  Info,
  Magnet,
  MoreHorizontal,
  Pause,
  Play,
  Plus,
  RotateCcw,
  Search,
  Trash2,
  WifiOff,
  X,
  XCircle,
} from "lucide-react";
import { formatBytes, suiteAppLabel, type JobRecord } from "../lib/api";
import {
  JOB_STATES,
  PRIORITIES,
  SORT_OPTIONS,
  SOURCE_LABELS,
  STATE_FILTERS,
  canCancel,
  canPause,
  canRemove,
  canResume,
  categoryLabel,
  compareJobs,
  containsLinks,
  diagnoseError,
  etaSeconds,
  formatDuration,
  isFanoutAggregate,
  jobPriority,
  matchesFilter,
  priorityLabel,
  progressPercent,
  stateBucket,
  type SortKey,
  type StateFilter,
} from "../lib/jobs";
import {
  MOD_KEY,
  PopoverMenu,
  isEditableTarget,
  isOverlayOpen,
  type MenuAnchor,
  type MenuEntry,
} from "./ui";

export type BulkAction = "pause" | "resume" | "retry" | "cancel" | "remove" | "priority";

export interface NodeInfo {
  name: string;
  online: boolean;
}

interface Props {
  jobs: JobRecord[];
  nodes: Map<string, NodeInfo>;
  loaded: boolean;
  error: string;
  pendingIds: ReadonlySet<string>;
  openJobId: string;
  onOpenJob: (id: string) => void;
  onCloseJob: () => void;
  onBulk: (action: BulkAction, jobs: JobRecord[], priority?: number) => void;
  onCopyLink: (job: JobRecord) => void;
  onRetryLoad: () => void;
  onAdd: (text?: string) => void;
  onQuickAdd: (uri: string) => Promise<boolean>;
}

const SORT_STORAGE_KEY = "enxame.queue.sort.v1";

function loadSort(): { key: SortKey; desc: boolean } {
  try {
    const raw = localStorage.getItem(SORT_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as { key?: string; desc?: boolean };
      if (SORT_OPTIONS.some(([key]) => key === parsed.key)) return { key: parsed.key as SortKey, desc: parsed.desc !== false };
    }
  } catch {
    // storage unavailable: use defaults
  }
  return { key: "added", desc: true };
}

function sourceIcon(job: JobRecord) {
  switch (job.sourceType) {
    case "magnet": return <Magnet size={15} />;
    case "torrent": return <FileDown size={15} />;
    case "ytdlp": return <Clapperboard size={15} />;
    default: return <Globe size={15} />;
  }
}

function statusTone(state: string) {
  if (state === "completed") return "ok";
  if (state === "failed") return "err";
  if (state === "seeding") return "info";
  if (state === "paused" || state === "cancelled" || state === "queued") return "muted";
  return "accent";
}

function destinationLabel(job: JobRecord) {
  if (job.destType === "suite_inbox") return `Inbox ${suiteAppLabel(job.suiteApp)}`;
  if (job.destType === "node") return "Outro nó";
  if (job.destType === "mount") return "Rede (SMB/NFS)";
  if (job.destType === "rclone") return "Remoto rclone";
  return "Pasta local";
}

type RowEvent =
  | { kind: "open"; id: string; event: MouseEvent }
  | { kind: "check"; id: string; event: MouseEvent }
  | { kind: "toggle"; id: string }
  | { kind: "focus"; id: string }
  | { kind: "menu"; id: string; anchor: MenuAnchor };

interface RowProps {
  job: JobRecord;
  node?: NodeInfo;
  checked: boolean;
  focused: boolean;
  open: boolean;
  pending: boolean;
  onEvent: (event: RowEvent) => void;
  registerRow: (id: string, el: HTMLDivElement | null) => void;
}

const JobRow = memo(function JobRow({ job, node, checked, focused, open, pending, onEvent, registerRow }: RowProps) {
  const pct = progressPercent(job);
  const tone = statusTone(job.state);
  const eta = formatDuration(etaSeconds(job));
  const priority = jobPriority(job);
  const fanout = isFanoutAggregate(job);
  const toggle = canPause(job) ? "pause" : canResume(job) ? (job.state === "failed" ? "retry" : "resume") : "";
  const sub = [
    fanout ? "Vários nós" : node?.name,
    destinationLabel(job),
    categoryLabel(job.category),
  ].filter(Boolean).join(" · ");
  const lookingForPeers = !fanout && (job.sourceType === "magnet" || job.sourceType === "torrent")
    && job.state === "downloading" && job.peers === 0 && job.downloadBps <= 0;

  return (
    <div
      ref={(el) => registerRow(job.id, el)}
      role="row"
      aria-selected={checked}
      aria-current={open ? "true" : undefined}
      tabIndex={focused ? 0 : -1}
      data-job-id={job.id}
      className={`job-row state-${tone} ${checked ? "checked" : ""} ${focused ? "focused" : ""} ${open ? "open" : ""} ${pending ? "pending" : ""}`}
      onClick={(event) => onEvent({ kind: "open", id: job.id, event })}
      onFocus={(event) => {
        if (event.target === event.currentTarget && !focused) onEvent({ kind: "focus", id: job.id });
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        onEvent({ kind: "menu", id: job.id, anchor: { x: event.clientX, y: event.clientY } });
      }}
    >
      <div role="gridcell" className="cell-check">
        <label className="check" onClick={(event) => event.stopPropagation()}>
          <input
            type="checkbox"
            checked={checked}
            tabIndex={-1}
            aria-label={`Selecionar ${job.name}`}
            onChange={() => undefined}
            onClick={(event) => {
              event.stopPropagation();
              onEvent({ kind: "check", id: job.id, event });
            }}
          />
          <span className="check-box" aria-hidden="true"><Check size={12} strokeWidth={3} /></span>
        </label>
      </div>
      <div role="gridcell" className={`cell-icon kind-${job.sourceType}`} title={SOURCE_LABELS[job.sourceType]}>
        {sourceIcon(job)}
      </div>
      <div role="gridcell" className="cell-name">
        <div className="job-title">
          {priority !== 0 && (
            <span className={`prio-badge prio-${priority > 0 ? "high" : "low"}`} title={`Prioridade ${priorityLabel(priority).toLowerCase()}`}>
              {priority > 0 ? <ArrowUp size={11} strokeWidth={2.6} /> : <ArrowDown size={11} strokeWidth={2.6} />}
              <span className="sr-only">Prioridade {priorityLabel(priority).toLowerCase()}</span>
            </span>
          )}
          <span className="job-name" title={job.name}>{job.name}</span>
        </div>
        <div className="job-sub">
          {node && !node.online && !fanout && <WifiOff size={11} aria-label="Nó offline" className="sub-warn" />}
          {job.state === "failed" && job.errorMsg ? (
            <span className="sub-error" title={job.errorMsg}><AlertTriangle size={11} aria-hidden="true" /> {diagnoseError(job.errorMsg).title}</span>
          ) : sub}
        </div>
      </div>
      <div role="gridcell" className="cell-progress">
        <div
          className="progress-track"
          role="progressbar"
          aria-label={`Progresso de ${job.name}`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={pct}
        >
          <div className={`progress-fill tone-${tone}`} style={{ transform: `scaleX(${pct / 100})` }} />
        </div>
        <span className="num">{pct}%</span>
      </div>
      <div role="gridcell" className="cell-size num">
        {job.totalBytes > 0
          ? (pct >= 100 ? formatBytes(job.totalBytes) : <>{formatBytes(job.downloadedBytes)}<span className="of"> / {formatBytes(job.totalBytes)}</span></>)
          : <span className="muted-cell">—</span>}
      </div>
      <div role="gridcell" className="cell-speed num">
        {job.downloadBps > 0 && <span><ArrowDownToLine size={11} aria-label="Download" /> {formatBytes(job.downloadBps)}/s</span>}
        {job.uploadBps > 0 && <span className="up"><ArrowUpFromLine size={11} aria-label="Upload" /> {formatBytes(job.uploadBps)}/s</span>}
        {job.downloadBps <= 0 && job.uploadBps <= 0 && <span className="muted-cell">{lookingForPeers ? "Procurando pares…" : "—"}</span>}
      </div>
      <div role="gridcell" className="cell-eta num">{eta || <span className="muted-cell">—</span>}</div>
      <div role="gridcell" className="cell-status">
        <span className={`status-pill tone-${tone}`} title={lookingForPeers ? "Procurando pares…" : undefined}>{JOB_STATES[job.state] || job.state}</span>
      </div>
      <div role="gridcell" className="cell-actions">
        {toggle && (
          <button
            className="icon-btn"
            tabIndex={-1}
            disabled={pending}
            aria-label={`${toggle === "pause" ? "Pausar" : toggle === "retry" ? "Tentar de novo" : "Retomar"} ${job.name}`}
            title={toggle === "pause" ? "Pausar (P)" : toggle === "retry" ? "Tentar de novo (P)" : "Retomar (P)"}
            onClick={(event) => {
              event.stopPropagation();
              onEvent({ kind: "toggle", id: job.id });
            }}
          >
            {toggle === "pause" ? <Pause size={15} /> : toggle === "retry" ? <RotateCcw size={15} /> : <Play size={15} />}
          </button>
        )}
        <button
          className="icon-btn"
          tabIndex={-1}
          aria-label={`Mais ações para ${job.name}`}
          aria-haspopup="menu"
          onClick={(event) => {
            event.stopPropagation();
            const rect = event.currentTarget.getBoundingClientRect();
            onEvent({ kind: "menu", id: job.id, anchor: { x: rect.right, y: rect.bottom + 4, alignRight: true } });
          }}
        >
          <MoreHorizontal size={16} />
        </button>
      </div>
    </div>
  );
});

function SkeletonRows() {
  return (
    <div className="skeleton-list" aria-hidden="true">
      {Array.from({ length: 7 }, (_, index) => (
        <div className="skeleton-row" key={index} style={{ animationDelay: `${index * 80}ms` }}>
          <span className="sk sk-box" />
          <span className="sk sk-box" />
          <span className="sk-stack"><span className="sk sk-line" /><span className="sk sk-line short" /></span>
          <span className="sk sk-bar" />
        </div>
      ))}
    </div>
  );
}

export function QueueView(props: Props) {
  const { jobs, nodes, loaded, error, pendingIds, openJobId, onOpenJob, onCloseJob, onBulk, onCopyLink, onRetryLoad, onAdd, onQuickAdd } = props;
  const [filter, setFilter] = useState<StateFilter>("all");
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);
  const [sort, setSort] = useState(loadSort);
  const [checked, setChecked] = useState<ReadonlySet<string>>(() => new Set());
  const [cursorId, setCursorId] = useState("");
  const [anchorId, setAnchorId] = useState("");
  const [menu, setMenu] = useState<{ anchor: MenuAnchor; items: MenuEntry[]; label: string } | null>(null);
  const [quickUri, setQuickUri] = useState("");
  const [quickBusy, setQuickBusy] = useState(false);
  const rows = useRef(new Map<string, HTMLDivElement>());
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    try {
      localStorage.setItem(SORT_STORAGE_KEY, JSON.stringify(sort));
    } catch {
      // ignore storage failures
    }
  }, [sort]);

  const counts = useMemo(() => {
    const result: Record<StateFilter, number> = {
      all: jobs.length, downloading: 0, queued: 0, seeding: 0, paused: 0, completed: 0, failed: 0, cancelled: 0,
    };
    for (const job of jobs) result[stateBucket(job.state)]++;
    return result;
  }, [jobs]);

  const visible = useMemo(() => {
    const search = deferredQuery.trim().toLocaleLowerCase("pt-BR");
    const list = jobs.filter((job) => {
      if (!matchesFilter(job, filter)) return false;
      if (!search) return true;
      return [job.name, job.category, categoryLabel(job.category), SOURCE_LABELS[job.sourceType], nodes.get(job.assignedNodeId || "")?.name,
        job.suiteApp && suiteAppLabel(job.suiteApp), JOB_STATES[job.state]]
        .some((value) => value?.toLocaleLowerCase("pt-BR").includes(search));
    });
    list.sort((a, b) => (sort.desc ? -1 : 1) * compareJobs(a, b, sort.key));
    return list;
  }, [jobs, filter, deferredQuery, sort, nodes]);

  const visibleIndex = useMemo(() => new Map(visible.map((job, index) => [job.id, index])), [visible]);
  const jobsById = useMemo(() => new Map(jobs.map((job) => [job.id, job])), [jobs]);

  // Drop selections for jobs that disappeared (deleted elsewhere or hidden while undoing a removal).
  useEffect(() => {
    setChecked((current) => {
      let changed = false;
      const next = new Set<string>();
      current.forEach((id) => (jobsById.has(id) ? next.add(id) : (changed = true)));
      return changed ? next : current;
    });
  }, [jobsById]);

  const effectiveCursor = visibleIndex.has(cursorId) ? cursorId : visible[0]?.id || "";
  const selectedJobs = useMemo(() => visible.filter((job) => checked.has(job.id)), [visible, checked]);
  const hiddenChecked = checked.size - selectedJobs.length;

  // Live refs so the stable row callback always sees current data without re-rendering every row.
  const live = useRef({ visible, visibleIndex, jobsById, anchorId, checked, effectiveCursor, onOpenJob, onBulk, onCopyLink, openJobId });
  live.current = { visible, visibleIndex, jobsById, anchorId, checked, effectiveCursor, onOpenJob, onBulk, onCopyLink, openJobId };

  const registerRow = useCallback((id: string, el: HTMLDivElement | null) => {
    if (el) rows.current.set(id, el);
    else rows.current.delete(id);
  }, []);

  const focusRow = useCallback((id: string) => {
    setCursorId(id);
    requestAnimationFrame(() => {
      const el = rows.current.get(id);
      el?.focus({ preventScroll: true });
      el?.scrollIntoView({ block: "nearest" });
    });
  }, []);

  const rangeIds = useCallback((fromId: string, toId: string) => {
    const { visible: list, visibleIndex: index } = live.current;
    const from = index.get(fromId) ?? index.get(toId) ?? 0;
    const to = index.get(toId) ?? from;
    const [start, end] = from < to ? [from, to] : [to, from];
    return list.slice(start, end + 1).map((job) => job.id);
  }, []);

  const buildMenu = useCallback((job: JobRecord): MenuEntry[] => {
    const { checked: selection, visible: list, onBulk: bulk, onOpenJob: open, onCopyLink: copy } = live.current;
    const targets = selection.has(job.id) && selection.size > 1 ? list.filter((item) => selection.has(item.id)) : [job];
    const many = targets.length > 1;
    const suffix = many ? ` (${targets.length})` : "";
    const priority = many ? null : jobPriority(job);
    const entries: MenuEntry[] = [];
    if (!many) entries.push({ label: "Ver detalhes", icon: <Info size={15} />, hint: "↵", onSelect: () => open(job.id) });
    const pausable = targets.filter(canPause);
    const resumable = targets.filter((item) => canResume(item) && item.state === "paused");
    const retryable = targets.filter((item) => item.state === "failed" && !isFanoutAggregate(item));
    if (pausable.length) entries.push({ label: `Pausar${many ? ` (${pausable.length})` : ""}`, icon: <Pause size={15} />, hint: "P", onSelect: () => bulk("pause", pausable) });
    if (resumable.length) entries.push({ label: `Retomar${many ? ` (${resumable.length})` : ""}`, icon: <Play size={15} />, hint: "P", onSelect: () => bulk("resume", resumable) });
    if (retryable.length) entries.push({ label: `Tentar de novo${many ? ` (${retryable.length})` : ""}`, icon: <RotateCcw size={15} />, onSelect: () => bulk("retry", retryable) });
    const editable = targets.filter((item) => !isFanoutAggregate(item));
    if (editable.length) {
      entries.push({ separator: true, label: `Prioridade${suffix}` });
      for (const option of PRIORITIES) {
        entries.push({
          label: option.label,
          icon: option.value > 0 ? <ArrowUp size={15} /> : option.value < 0 ? <ArrowDown size={15} /> : <Flag size={15} />,
          checked: priority === option.value,
          onSelect: () => bulk("priority", editable, option.value),
        });
      }
    }
    if (!many && job.sourceUri) {
      entries.push({ separator: true });
      entries.push({ label: "Copiar link de origem", icon: <Copy size={15} />, onSelect: () => copy(job) });
    }
    const cancellable = targets.filter(canCancel);
    const removable = targets.filter(canRemove);
    if (cancellable.length || removable.length) entries.push({ separator: true });
    if (cancellable.length) entries.push({ label: `Cancelar${many ? ` (${cancellable.length})` : ""}…`, icon: <XCircle size={15} />, danger: true, onSelect: () => bulk("cancel", cancellable) });
    if (removable.length) entries.push({ label: `Remover do histórico${many ? ` (${removable.length})` : ""}…`, icon: <Trash2 size={15} />, hint: "⌫", danger: true, onSelect: () => bulk("remove", removable) });
    return entries;
  }, []);

  const onRowEvent = useCallback((event: RowEvent) => {
    const { jobsById: byId, anchorId: anchor, effectiveCursor: cursor } = live.current;
    const job = byId.get(event.id);
    if (!job) return;
    if (event.kind === "focus") {
      setCursorId(job.id);
      return;
    }
    if (event.kind === "toggle") {
      if (canPause(job)) live.current.onBulk("pause", [job]);
      else if (canResume(job)) live.current.onBulk(job.state === "failed" ? "retry" : "resume", [job]);
      return;
    }
    if (event.kind === "menu") {
      setCursorId(job.id);
      setMenu({ anchor: event.anchor, items: buildMenu(job), label: `Ações para ${job.name}` });
      return;
    }
    const { shiftKey, metaKey, ctrlKey } = event.event;
    if (event.kind === "check" || metaKey || ctrlKey || shiftKey) {
      if (shiftKey) {
        const ids = rangeIds(anchor || cursor, job.id);
        setChecked((current) => {
          const next = new Set(current);
          ids.forEach((id) => next.add(id));
          return next;
        });
      } else {
        setChecked((current) => {
          const next = new Set(current);
          if (next.has(job.id)) next.delete(job.id);
          else next.add(job.id);
          return next;
        });
        setAnchorId(job.id);
      }
      setCursorId(job.id);
      return;
    }
    setCursorId(job.id);
    setAnchorId(job.id);
    live.current.onOpenJob(job.id);
  }, [buildMenu, rangeIds]);

  const targets = useCallback(() => {
    const { checked: selection, visible: list, jobsById: byId, effectiveCursor: cursor } = live.current;
    if (selection.size > 0) return list.filter((job) => selection.has(job.id));
    const job = byId.get(cursor);
    return job ? [job] : [];
  }, []);

  // Keyboard shortcuts: active while the queue is on screen and no field, dialog or menu has focus.
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || isEditableTarget(event.target) || isOverlayOpen()) return;
      const target = event.target as HTMLElement;
      if (target.closest(".viewer-pane, .bulk-bar, .queue-toolbar, .sidebar, .topbar, .dock")) return;
      const { visible: list, visibleIndex: index, effectiveCursor: cursor, checked: selection, openJobId: openId } = live.current;
      const mod = event.metaKey || event.ctrlKey;
      const key = event.key;
      if (mod && key.toLowerCase() === "a") {
        event.preventDefault();
        setChecked(new Set(list.map((job) => job.id)));
        return;
      }
      if (mod || event.altKey) return;
      const position = index.get(cursor) ?? -1;
      const move = (delta: number) => {
        if (!list.length) return;
        const nextIndex = Math.min(list.length - 1, Math.max(0, position + delta));
        const nextId = list[nextIndex].id;
        if (event.shiftKey) {
          const ids = rangeIds(live.current.anchorId || cursor, nextId);
          setChecked(new Set(ids));
        } else {
          setAnchorId(nextId);
        }
        focusRow(nextId);
      };
      switch (key) {
        case "ArrowDown": case "j": case "J":
          event.preventDefault(); move(1); break;
        case "ArrowUp": case "k": case "K":
          event.preventDefault(); move(-1); break;
        case "Home":
          event.preventDefault(); move(-list.length); break;
        case "End":
          event.preventDefault(); move(list.length); break;
        case " ":
          if (!cursor) return;
          event.preventDefault();
          setChecked((current) => {
            const next = new Set(current);
            if (next.has(cursor)) next.delete(cursor);
            else next.add(cursor);
            return next;
          });
          setAnchorId(cursor);
          break;
        case "Enter":
          if (!cursor) return;
          event.preventDefault();
          live.current.onOpenJob(cursor);
          break;
        case "Delete": case "Backspace": {
          const removable = targets().filter(canRemove);
          const cancellable = targets().filter(canCancel);
          event.preventDefault();
          if (removable.length) live.current.onBulk("remove", removable);
          else if (cancellable.length) live.current.onBulk("cancel", cancellable);
          break;
        }
        case "p": case "P": {
          const items = targets();
          const pausable = items.filter(canPause);
          event.preventDefault();
          if (pausable.length) live.current.onBulk("pause", pausable);
          else {
            const resumable = items.filter(canResume);
            if (resumable.length) live.current.onBulk(resumable.every((job) => job.state === "failed") ? "retry" : "resume", resumable);
          }
          break;
        }
        case "/":
          event.preventDefault();
          searchRef.current?.focus();
          break;
        case "Escape":
          if (selection.size) {
            event.preventDefault();
            setChecked(new Set());
          } else if (openId) {
            event.preventDefault();
            onCloseJob();
          }
          break;
        default:
      }
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [focusRow, rangeIds, targets, onCloseJob]);

  const closeMenu = useCallback(() => setMenu(null), []);

  function setSortKey(key: SortKey) {
    setSort((current) => current.key === key ? { key, desc: !current.desc } : { key, desc: key !== "name" });
  }

  function openSortMenu(event: MouseEvent<HTMLButtonElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    setMenu({
      label: "Ordenar downloads",
      anchor: { x: rect.right, y: rect.bottom + 4, alignRight: true },
      items: [
        ...SORT_OPTIONS.map(([key, label]): MenuEntry => ({
          label,
          checked: sort.key === key,
          onSelect: () => setSort((current) => ({ key, desc: current.key === key ? current.desc : key !== "name" })),
        })),
        { separator: true },
        { label: "Decrescente", icon: <ArrowDown size={15} />, checked: sort.desc, onSelect: () => setSort((c) => ({ ...c, desc: true })) },
        { label: "Crescente", icon: <ArrowUp size={15} />, checked: !sort.desc, onSelect: () => setSort((c) => ({ ...c, desc: false })) },
      ],
    });
  }

  function openPriorityMenu(event: MouseEvent<HTMLButtonElement>, items: JobRecord[]) {
    const rect = event.currentTarget.getBoundingClientRect();
    setMenu({
      label: "Mudar prioridade",
      anchor: { x: rect.left, y: rect.bottom + 4 },
      items: PRIORITIES.map((option): MenuEntry => ({
        label: option.label,
        icon: option.value > 0 ? <ArrowUp size={15} /> : option.value < 0 ? <ArrowDown size={15} /> : <Flag size={15} />,
        checked: items.length > 0 && items.every((job) => jobPriority(job) === option.value),
        onSelect: () => onBulk("priority", items, option.value),
      })),
    });
  }

  async function submitQuick() {
    const uri = quickUri.trim();
    if (!uri || quickBusy) return;
    setQuickBusy(true);
    try {
      if (await onQuickAdd(uri)) setQuickUri("");
    } finally {
      setQuickBusy(false);
    }
  }

  function onQuickPaste(event: ClipboardEvent<HTMLInputElement>) {
    const pasted = event.clipboardData.getData("text");
    if (pasted.trim().includes("\n") && containsLinks(pasted)) {
      event.preventDefault();
      onAdd([quickUri.trim(), pasted].filter(Boolean).join("\n"));
      setQuickUri("");
    }
  }

  const sortLabel = SORT_OPTIONS.find(([key]) => key === sort.key)?.[1] || "";
  const filtered = filter !== "all" || query.trim() !== "";
  const allVisibleChecked = visible.length > 0 && visible.every((job) => checked.has(job.id));
  const someVisibleChecked = !allVisibleChecked && visible.some((job) => checked.has(job.id));
  const pausable = selectedJobs.filter(canPause);
  const resumable = selectedJobs.filter((job) => job.state === "paused" && canResume(job));
  const retryable = selectedJobs.filter((job) => job.state === "failed" && canResume(job));
  const cancellable = selectedJobs.filter(canCancel);
  const removable = selectedJobs.filter(canRemove);
  const editable = selectedJobs.filter((job) => !isFanoutAggregate(job));

  const columnHeader = (key: SortKey, label: string, className: string) => (
    <div role="columnheader" className={className} aria-sort={sort.key === key ? (sort.desc ? "descending" : "ascending") : "none"}>
      <button className="col-sort" onClick={() => setSortKey(key)}>
        {label}
        {sort.key === key && (sort.desc ? <ArrowDown size={11} aria-hidden="true" /> : <ArrowUp size={11} aria-hidden="true" />)}
      </button>
    </div>
  );

  return (
    <section className="queue-view" aria-label="Fila de downloads">
      <div className="queue-toolbar">
        <form className="quick-add" onSubmit={(event) => { event.preventDefault(); void submitQuick(); }}>
          <ClipboardPaste size={16} aria-hidden="true" className="quick-add-icon" />
          <input
            className="input"
            aria-label="Adicionar link rapidamente"
            placeholder="Cole um magnet ou link e tecle Enter"
            title={`Vários links abrem a lista de captura. Dica: ${MOD_KEY}+V fora de um campo também funciona.`}
            value={quickUri}
            disabled={quickBusy}
            onChange={(event) => setQuickUri(event.target.value)}
            onPaste={onQuickPaste}
          />
          <button className="btn btn-primary" disabled={quickBusy || !quickUri.trim()}>
            {quickBusy ? "Enviando…" : "Baixar"}
          </button>
        </form>
        <div className="queue-filters">
          <div className="search-field">
            <Search size={15} aria-hidden="true" />
            <input
              ref={searchRef}
              className="input"
              type="search"
              aria-label="Buscar downloads"
              placeholder="Buscar por nome, categoria, nó ou app"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape" && query) {
                  event.stopPropagation();
                  setQuery("");
                } else if (event.key === "ArrowDown" && visible.length) {
                  event.preventDefault();
                  focusRow(effectiveCursor || visible[0].id);
                }
              }}
            />
            {query && (
              <button className="icon-btn icon-btn-sm" aria-label="Limpar busca" onClick={() => setQuery("")}><X size={14} /></button>
            )}
          </div>
          <button className="btn sort-btn" aria-haspopup="menu" onClick={openSortMenu}>
            <ArrowUpDown size={14} aria-hidden="true" />
            <span className="sort-label">{sortLabel}</span>
            <ChevronDown size={14} aria-hidden="true" />
          </button>
        </div>
        <div className="filter-tabs" role="toolbar" aria-label="Filtrar por estado">
          {STATE_FILTERS.map(([key, label]) => {
            if (key !== "all" && key !== filter && counts[key] === 0) return null;
            return (
              <button
                key={key}
                className={`filter-tab ${filter === key ? "active" : ""} ${key === "failed" && counts.failed > 0 ? "has-errors" : ""}`}
                aria-pressed={filter === key}
                onClick={() => setFilter(key)}
              >
                {label}
                <span className="count">{counts[key]}</span>
              </button>
            );
          })}
        </div>
      </div>

      {checked.size > 0 && (
        <div className="bulk-bar" role="toolbar" aria-label="Ações em lote">
          <span className="bulk-count">
            <strong>{checked.size}</strong> {checked.size === 1 ? "selecionado" : "selecionados"}
            {hiddenChecked > 0 && <span className="muted"> ({hiddenChecked} fora do filtro)</span>}
          </span>
          <div className="bulk-actions">
            <button className="btn btn-sm" disabled={!pausable.length} onClick={() => onBulk("pause", pausable)}>
              <Pause size={14} /> Pausar{pausable.length > 0 && <span className="count">{pausable.length}</span>}
            </button>
            <button className="btn btn-sm" disabled={!resumable.length} onClick={() => onBulk("resume", resumable)}>
              <Play size={14} /> Retomar{resumable.length > 0 && <span className="count">{resumable.length}</span>}
            </button>
            <button className="btn btn-sm" disabled={!retryable.length} onClick={() => onBulk("retry", retryable)}>
              <RotateCcw size={14} /> Tentar de novo{retryable.length > 0 && <span className="count">{retryable.length}</span>}
            </button>
            <button className="btn btn-sm" disabled={!editable.length} aria-haspopup="menu" onClick={(event) => openPriorityMenu(event, editable)}>
              <Flag size={14} /> Prioridade <ChevronDown size={13} />
            </button>
            <span className="bulk-sep" aria-hidden="true" />
            <button className="btn btn-sm btn-danger" disabled={!cancellable.length} onClick={() => onBulk("cancel", cancellable)}>
              <XCircle size={14} /> Cancelar{cancellable.length > 0 && <span className="count">{cancellable.length}</span>}
            </button>
            <button className="btn btn-sm btn-danger" disabled={!removable.length} onClick={() => onBulk("remove", removable)}>
              <Trash2 size={14} /> Remover{removable.length > 0 && <span className="count">{removable.length}</span>}
            </button>
          </div>
          <button className="icon-btn" aria-label="Limpar seleção (Esc)" title="Limpar seleção (Esc)" onClick={() => setChecked(new Set())}>
            <X size={16} />
          </button>
        </div>
      )}

      <div
        className="job-grid"
        role="grid"
        aria-label="Downloads"
        aria-multiselectable="true"
        aria-rowcount={visible.length + 1}
      >
        <div role="row" className="job-head">
          <div role="columnheader" className="cell-check">
            <label className="check">
              <input
                type="checkbox"
                aria-label={allVisibleChecked ? "Desmarcar todos" : "Selecionar todos os visíveis"}
                checked={allVisibleChecked}
                ref={(el) => {
                  if (el) el.indeterminate = someVisibleChecked;
                }}
                disabled={!visible.length}
                onChange={() => setChecked(allVisibleChecked ? new Set() : new Set(visible.map((job) => job.id)))}
              />
              <span className="check-box" aria-hidden="true">{someVisibleChecked ? <span className="dash" /> : <Check size={12} strokeWidth={3} />}</span>
            </label>
          </div>
          <div role="columnheader" className="cell-icon"><span className="sr-only">Tipo</span></div>
          {columnHeader("name", "Nome", "cell-name")}
          {columnHeader("progress", "Progresso", "cell-progress")}
          {columnHeader("size", "Tamanho", "cell-size")}
          {columnHeader("speed", "Velocidade", "cell-speed")}
          <div role="columnheader" className="cell-eta">Restante</div>
          <div role="columnheader" className="cell-status">Estado</div>
          <div role="columnheader" className="cell-actions"><span className="sr-only">Ações</span></div>
        </div>

        <div className="job-body">
          {!loaded && !error && <SkeletonRows />}
          {!loaded && error && (
            <div className="empty-state">
              <div className="empty-icon tone-err"><WifiOff size={24} /></div>
              <h3>Não foi possível carregar a fila</h3>
              <p>{error} Assim que a conexão voltar, os downloads aparecem aqui.</p>
              <button className="btn" onClick={onRetryLoad}>Tentar agora</button>
            </div>
          )}
          {loaded && jobs.length === 0 && (
            <div className="empty-state">
              <div className="empty-icon"><ArrowDownToLine size={26} /></div>
              <h3>Nenhum download ainda</h3>
              <p>Cole links com <kbd>{MOD_KEY}</kbd>+<kbd>V</kbd> em qualquer lugar, arraste arquivos .torrent para a janela ou use Novo download.</p>
              <button className="btn btn-primary" onClick={() => onAdd()}><Plus size={15} /> Novo download</button>
            </div>
          )}
          {loaded && jobs.length > 0 && visible.length === 0 && (
            <div className="empty-state">
              <div className="empty-icon"><CircleSlash size={24} /></div>
              <h3>Nada por aqui</h3>
              <p>Nenhum download corresponde {query.trim() ? `a “${query.trim()}”` : "a este filtro"}.</p>
              {filtered && <button className="btn" onClick={() => { setQuery(""); setFilter("all"); }}>Limpar filtros</button>}
            </div>
          )}
          {visible.map((job) => (
            <JobRow
              key={job.id}
              job={job}
              node={nodes.get(job.assignedNodeId || "")}
              checked={checked.has(job.id)}
              focused={job.id === effectiveCursor}
              open={job.id === openJobId}
              pending={pendingIds.has(job.id)}
              onEvent={onRowEvent}
              registerRow={registerRow}
            />
          ))}
        </div>
      </div>

      {visible.length > 0 && (
        <footer className="queue-footer" aria-hidden="true">
          <span>{visible.length} de {jobs.length}</span>
          <span className="shortcuts">
            <kbd>↑</kbd><kbd>↓</kbd> mover · <kbd>Espaço</kbd> marcar · <kbd>↵</kbd> detalhes · <kbd>P</kbd> pausar/retomar · <kbd>⌫</kbd> remover · <kbd>{MOD_KEY}</kbd>+<kbd>A</kbd> todos
          </span>
        </footer>
      )}

      {menu && <PopoverMenu anchor={menu.anchor} items={menu.items} label={menu.label} onClose={closeMenu} />}
    </section>
  );
}
