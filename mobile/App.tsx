import "react-native-url-polyfill/auto";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Alert, AppState, BackHandler, Platform, RefreshControl, ScrollView, View } from "react-native";
import { StatusBar } from "expo-status-bar";
import { SafeAreaProvider, useSafeAreaInsets } from "react-native-safe-area-context";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as Clipboard from "expo-clipboard";
import * as Linking from "expo-linking";
import {
  EnxameApi,
  loadSession,
  saveSession,
  type JobDetails,
  type JobPatch,
  type JobRecord,
  type NodeRecord,
  type PairedDevice,
  type PendingClaim,
  type RuleRecord,
  type SessionConfig,
} from "./src/api";
import { diagnose, type RecoveryKind } from "./src/diagnostics";
import { pluralize } from "./src/format";
import {
  ACTION_DONE,
  ACTION_ICONS,
  ACTION_LABELS,
  DEFAULT_SORT,
  PRIORITIES,
  QUEUE_FILTERS,
  SORT_OPTIONS,
  canApply,
  isActive,
  isFanoutAggregate,
  isTerminal,
  priorityOf,
  queueGroup,
  sortJobs,
  type JobAction,
  type QueueFilter,
  type SortState,
} from "./src/jobs";
import { appendLinks, sourceIdentity } from "./src/links";
import { ThemeProvider, animateNextLayout, useTheme } from "./src/theme";
import { ActionMenu, type MenuSection } from "./src/components/action-menu";
import { AddSheet, EMPTY_DRAFT, type AddDraft } from "./src/components/add-sheet";
import { AppHeader, Dock, SelectionBar, SelectionHeader, type DockItem, type Tab } from "./src/components/chrome";
import { JobDetailSheet } from "./src/components/job-detail-sheet";
import { NodesTab } from "./src/components/nodes-tab";
import { PairingFlow } from "./src/components/pairing-flow";
import { QueueList } from "./src/components/queue-list";
import { RulesTab } from "./src/components/rules-tab";
import { SettingsTab } from "./src/components/settings-tab";
import { Snackbar, type SnackbarMessage } from "./src/components/snackbar";
import { SortSheet } from "./src/components/sort-sheet";

const SORT_KEY = "enxame.queue.sort.v1";
const UNDO_MS = 6000;
/** iOS cannot present a modal while another one is still dismissing. */
const MODAL_HANDOFF_MS = Platform.OS === "ios" ? 380 : 40;

type Tone = "info" | "error" | "success";

interface RemovalBatch {
  jobs: JobRecord[];
  timer: ReturnType<typeof setTimeout>;
}

export default function App() {
  return (
    <SafeAreaProvider>
      <ThemeProvider>
        <EnxameApp />
      </ThemeProvider>
    </SafeAreaProvider>
  );
}

function EnxameApp() {
  const { c, s, dark, reduceMotion } = useTheme();
  const insets = useSafeAreaInsets();
  const [booting, setBooting] = useState(true);
  const [session, setSession] = useState<SessionConfig | null>(null);
  const api = useMemo(() => (session ? new EnxameApi(session) : null), [session]);

  const [tab, setTab] = useState<Tab>("queue");
  const [jobs, setJobs] = useState<JobRecord[]>([]);
  const [nodes, setNodes] = useState<NodeRecord[]>([]);
  const [rules, setRules] = useState<RuleRecord[]>([]);
  const [pendingClaims, setPendingClaims] = useState<PendingClaim[]>([]);
  const [devices, setDevices] = useState<PairedDevice[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [nodesLoaded, setNodesLoaded] = useState(false);
  const [syncError, setSyncError] = useState("");
  const [lastSync, setLastSync] = useState<Date | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const refreshRequest = useRef(0);
  const appliedRefresh = useRef(0);

  const [filter, setFilter] = useState<QueueFilter>("all");
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<SortState>(DEFAULT_SORT);
  const [showSort, setShowSort] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [busy, setBusy] = useState<Record<string, JobAction>>({});
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const [pendingRemoval, setPendingRemoval] = useState<Set<string>>(() => new Set());
  const removalBatch = useRef<RemovalBatch | null>(null);
  const [snackbar, setSnackbar] = useState<SnackbarMessage | null>(null);
  const snackbarId = useRef(0);

  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [jobDetails, setJobDetails] = useState<JobDetails | null>(null);
  const [detailsError, setDetailsError] = useState("");
  const [detailsAttempt, setDetailsAttempt] = useState(0);
  const [menuJobId, setMenuJobId] = useState<string | null>(null);

  const [showAdd, setShowAdd] = useState(false);
  const [draft, setDraft] = useState<AddDraft>(EMPTY_DRAFT);
  const [incomingPairUri, setIncomingPairUri] = useState("");

  const notify = useCallback((text: string, tone: Tone = "info", action?: SnackbarMessage["action"], durationMs?: number) => {
    setSnackbar({ id: ++snackbarId.current, text, tone, action, durationMs });
  }, []);
  const dismissSnackbar = useCallback((id: number) => {
    setSnackbar((current) => (current?.id === id ? null : current));
  }, []);

  useEffect(() => {
    loadSession().then((saved) => {
      setSession(saved);
      setBooting(false);
    });
    AsyncStorage.getItem(SORT_KEY)
      .then((raw) => {
        if (!raw) return;
        const parsed = JSON.parse(raw) as SortState;
        if (SORT_OPTIONS.some((o) => o.key === parsed.key) && (parsed.dir === "asc" || parsed.dir === "desc")) setSort(parsed);
      })
      .catch(() => {});
  }, []);

  const changeSort = useCallback((next: SortState) => {
    animateNextLayout(reduceMotion);
    setSort(next);
    AsyncStorage.setItem(SORT_KEY, JSON.stringify(next)).catch(() => {});
  }, [reduceMotion]);

  // Incoming magnet:/http(s) links and enxame://pair deep links (Android & iOS).
  useEffect(() => {
    function handleUrl(raw: string | null) {
      if (!raw) return;
      const lower = raw.toLowerCase();
      if (lower.startsWith("enxame://pair")) {
        setIncomingPairUri(raw);
      } else if (lower.startsWith("magnet:") || lower.startsWith("http://") || lower.startsWith("https://")) {
        setDraft((current) => ({ ...current, text: appendLinks(current.text, [raw]) }));
        setShowAdd(true);
      }
    }
    Linking.getInitialURL().then(handleUrl).catch(() => {});
    const sub = Linking.addEventListener("url", (ev) => handleUrl(ev.url));
    return () => sub.remove();
  }, []);

  const refreshAll = useCallback(async (manual = false) => {
    if (!api) return;
    const request = ++refreshRequest.current;
    if (manual) setRefreshing(true);
    const [jobResult, nodeResult, ruleResult, claimResult, deviceResult] = await Promise.allSettled([
      api.listJobs(),
      api.listNodes(),
      api.listRules(),
      api.listPendingClaims(),
      api.listDevices(),
    ]);
    if (request < appliedRefresh.current) return;
    appliedRefresh.current = request;
    if (jobResult.status === "fulfilled") {
      setJobs(jobResult.value.jobs || []);
      setLoaded(true);
      setSyncError("");
      setLastSync(new Date());
    } else {
      const reason = jobResult.reason;
      setSyncError(reason instanceof Error ? reason.message : "Fila indisponível.");
    }
    if (nodeResult.status === "fulfilled") {
      setNodes(nodeResult.value.nodes || []);
      setNodesLoaded(true);
    }
    if (ruleResult.status === "fulfilled") setRules(ruleResult.value.rules || []);
    if (claimResult.status === "fulfilled") setPendingClaims(claimResult.value.pending || []);
    if (deviceResult.status === "fulfilled") setDevices(deviceResult.value.devices || []);
    setRefreshing(false);
  }, [api]);

  // ---- Deferred removal with undo -------------------------------------------------------
  const commitRemoval = useCallback(async (batch: RemovalBatch) => {
    if (removalBatch.current === batch) removalBatch.current = null;
    clearTimeout(batch.timer);
    if (!api) return;
    const results = await Promise.allSettled(
      batch.jobs.map(async (job) => {
        if (!isTerminal(job) && !isFanoutAggregate(job)) {
          await api.cancelJob(job.id).catch(() => {});
        }
        await api.deleteJob(job.id);
      }),
    );
    const failed = batch.jobs.filter((_, i) => results[i].status === "rejected");
    await refreshAll();
    setPendingRemoval((current) => {
      const next = new Set(current);
      for (const job of batch.jobs) next.delete(job.id);
      return next;
    });
    if (failed.length) {
      const reason = results.find((r) => r.status === "rejected") as PromiseRejectedResult | undefined;
      notify(
        `${pluralize(failed.length, "download não foi removido", "downloads não foram removidos")}: ${
          reason?.reason instanceof Error ? reason.reason.message : "erro desconhecido"
        }`,
        "error",
      );
    }
  }, [api, notify, refreshAll]);

  const flushRemoval = useCallback(() => {
    const batch = removalBatch.current;
    if (batch) void commitRemoval(batch);
  }, [commitRemoval]);

  const undoRemoval = useCallback((batch: RemovalBatch) => {
    if (removalBatch.current !== batch) return;
    clearTimeout(batch.timer);
    removalBatch.current = null;
    animateNextLayout(reduceMotion);
    setPendingRemoval((current) => {
      const next = new Set(current);
      for (const job of batch.jobs) next.delete(job.id);
      return next;
    });
    notify("Remoção desfeita.", "success");
  }, [notify, reduceMotion]);

  const scheduleRemoval = useCallback((list: JobRecord[]) => {
    flushRemoval();
    animateNextLayout(reduceMotion);
    const ids = new Set(list.map((job) => job.id));
    setPendingRemoval((current) => new Set([...current, ...ids]));
    setSelectedIds(new Set());
    setSelectedJobId((current) => (current && ids.has(current) ? null : current));
    const batch: RemovalBatch = { jobs: list, timer: setTimeout(() => void commitRemoval(batch), UNDO_MS) };
    removalBatch.current = batch;
    notify(
      list.length === 1 ? "Download removido da fila." : `${list.length} downloads removidos da fila.`,
      "info",
      { label: "Desfazer", onPress: () => undoRemoval(batch) },
      UNDO_MS,
    );
  }, [commitRemoval, flushRemoval, notify, reduceMotion, undoRemoval]);

  useEffect(() => {
    if (!api) return;
    void refreshAll();
    const timer = setInterval(() => {
      if (AppState.currentState === "active") void refreshAll();
    }, 5000);
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") void refreshAll();
      else flushRemoval();
    });
    return () => {
      appliedRefresh.current = ++refreshRequest.current;
      clearInterval(timer);
      subscription.remove();
    };
  }, [api, refreshAll, flushRemoval]);

  // ---- Derived queue state ----------------------------------------------------------------
  const liveJobs = useMemo(() => jobs.filter((job) => !pendingRemoval.has(job.id)), [jobs, pendingRemoval]);
  const nodesById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const queuedIdentities = useMemo(() => new Set(liveJobs.map((job) => sourceIdentity(job.sourceUri))), [liveJobs]);
  const supportsPriority = liveJobs.length === 0 || liveJobs.some((job) => job.priority !== undefined);

  const counts = useMemo(() => {
    const result: Record<QueueFilter, number> = { all: liveJobs.length, active: 0, queued: 0, paused: 0, completed: 0, problem: 0 };
    for (const job of liveJobs) result[queueGroup(job.state)]++;
    return result;
  }, [liveJobs]);

  const visibleJobs = useMemo(() => {
    const query = search.trim().toLocaleLowerCase("pt-BR");
    const filtered = liveJobs.filter((job) => {
      if (filter !== "all" && queueGroup(job.state) !== filter) return false;
      if (!query) return true;
      let host = "";
      try {
        host = new URL(job.sourceUri).hostname;
      } catch {
        host = "";
      }
      return [job.name, job.category, nodesById.get(job.assignedNodeId ?? "")?.name, host].some((value) =>
        value?.toLocaleLowerCase("pt-BR").includes(query),
      );
    });
    return sortJobs(filtered, sort);
  }, [filter, liveJobs, nodesById, search, sort]);

  const problems = useMemo(() => {
    const map = new Map<string, string>();
    for (const job of liveJobs) {
      if (!job.errorMsg && job.state !== "failed" && !job.assignedNodeId) continue;
      const diagnosis = diagnose(job, job.assignedNodeId ? nodesById.get(job.assignedNodeId) : undefined);
      if (diagnosis) map.set(job.id, diagnosis.title);
    }
    return map;
  }, [liveJobs, nodesById]);

  const selectedJobs = useMemo(() => liveJobs.filter((job) => selectedIds.has(job.id)), [liveJobs, selectedIds]);
  const effectiveSelection = useMemo(() => new Set(selectedJobs.map((job) => job.id)), [selectedJobs]);
  const selecting = tab === "queue" && selectedJobs.length > 0;
  const bulkCounts = useMemo(() => {
    const result: Record<JobAction, number> = { pause: 0, resume: 0, retry: 0, cancel: 0, remove: 0 };
    for (const job of selectedJobs) {
      for (const action of Object.keys(result) as JobAction[]) if (canApply(job, action)) result[action]++;
    }
    return result;
  }, [selectedJobs]);

  const clearSelection = useCallback(() => {
    animateNextLayout(reduceMotion);
    setSelectedIds(new Set());
  }, [reduceMotion]);

  useEffect(() => {
    if (!selecting) return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      clearSelection();
      return true;
    });
    return () => sub.remove();
  }, [selecting, clearSelection]);

  // ---- Job details --------------------------------------------------------------------------
  const detailJob = selectedJobId
    ? liveJobs.find((job) => job.id === selectedJobId) ?? (jobDetails?.job.id === selectedJobId ? jobDetails.job : null)
    : null;
  const detailState = detailJob?.state;

  useEffect(() => {
    setJobDetails(null);
    setDetailsError("");
  }, [selectedJobId]);

  useEffect(() => {
    if (!api || !selectedJobId) return;
    let active = true;
    void api.getJob(selectedJobId).then(
      (details) => {
        if (!active) return;
        setJobDetails(details);
        setDetailsError("");
      },
      (error) => {
        if (active) setDetailsError(error instanceof Error ? error.message : String(error));
      },
    );
    return () => {
      active = false;
    };
  }, [api, selectedJobId, detailsAttempt, detailState]);

  // ---- Actions ------------------------------------------------------------------------------
  const execute = useCallback(async (list: JobRecord[], action: Exclude<JobAction, "remove">, fromSelection: boolean) => {
    if (!api || !list.length) return;
    const commands: Record<Exclude<JobAction, "remove">, (id: string) => Promise<unknown>> = {
      pause: (id) => api.pauseJob(id),
      resume: (id) => api.resumeJob(id),
      retry: (id) => api.resumeJob(id),
      cancel: (id) => api.cancelJob(id),
    };
    setBusy((current) => {
      const next = { ...current };
      for (const job of list) next[job.id] = action;
      return next;
    });
    const results = await Promise.allSettled(list.map((job) => commands[action](job.id)));
    setBusy((current) => {
      const next = { ...current };
      for (const job of list) delete next[job.id];
      return next;
    });
    if (fromSelection) setSelectedIds(new Set());
    await refreshAll();
    const failed = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    const ok = results.length - failed.length;
    if (failed.length) {
      const reason = failed[0].reason instanceof Error ? failed[0].reason.message : String(failed[0].reason);
      notify(ok ? `${ok} de ${results.length} ok. Falha: ${reason}` : reason, "error");
    } else if (list.length > 1 || fromSelection) {
      const [one, many] = ACTION_DONE[action];
      notify(`${list.length} ${list.length === 1 ? one : many}.`, "success");
    }
  }, [api, notify, refreshAll]);

  const runAction = useCallback((targets: JobRecord[], action: JobAction, fromSelection = false) => {
    const list = targets.filter((job) => canApply(job, action) && !busyRef.current[job.id]);
    if (!list.length) return;
    const single = list.length === 1;
    if (action === "remove") {
      Alert.alert(
        single ? "Remover da fila?" : `Remover ${list.length} downloads?`,
        `${single ? `“${list[0].name}”\n\n` : ""}Arquivos já entregues continuam no destino. Downloads em andamento são cancelados e os temporários descartados.`,
        [
          { text: "Voltar", style: "cancel" },
          { text: "Remover", style: "destructive", onPress: () => scheduleRemoval(list) },
        ],
      );
      return;
    }
    if (action === "cancel") {
      Alert.alert(
        single ? "Cancelar download?" : `Cancelar ${list.length} downloads?`,
        `${single ? `“${list[0].name}”\n\n` : ""}O nó descarta o arquivo parcial. Você pode tentar de novo depois, recomeçando do início.`,
        [
          { text: "Voltar", style: "cancel" },
          { text: "Cancelar download", style: "destructive", onPress: () => void execute(list, "cancel", fromSelection) },
        ],
      );
      return;
    }
    void execute(list, action, fromSelection);
  }, [execute, scheduleRemoval]);

  const runActionRef = useRef(runAction);
  runActionRef.current = runAction;

  const saveJob = useCallback(async (job: JobRecord, patch: JobPatch) => {
    if (!api) throw new Error("Sem conexão.");
    const updated = await api.patchJob(job.id, patch);
    const merged = { ...job, ...updated, id: job.id };
    setJobs((current) => current.map((j) => (j.id === job.id ? { ...j, ...merged } : j)));
    void refreshAll();
    return merged;
  }, [api, refreshAll]);

  const setPriority = useCallback(async (job: JobRecord, priority: number) => {
    try {
      await saveJob(job, { priority });
      notify(`Prioridade ${PRIORITIES.find((p) => p.value === priority)?.label.toLowerCase()} para “${job.name}”.`, "success");
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), "error");
    }
  }, [notify, saveJob]);

  const openAddWith = useCallback((job: JobRecord) => {
    setSelectedJobId(null);
    setTimeout(() => {
      setDraft((current) => ({
        ...current,
        text: appendLinks(current.text, [job.sourceUri]),
        category: job.category ?? current.category,
      }));
      setShowAdd(true);
    }, MODAL_HANDOFF_MS);
  }, []);

  const recover = useCallback(async (job: JobRecord, kind: RecoveryKind) => {
    switch (kind) {
      case "retry":
        await execute([job], "retry", false);
        notify("Tentando de novo.", "success");
        break;
      case "cleanup-retry":
        if (!api) return;
        try {
          const result = await api.triggerCleanup();
          notify(`Limpeza enviada para ${pluralize(result.nodesNotified, "nó", "nós")}. Tentando de novo…`);
        } catch (error) {
          notify(error instanceof Error ? error.message : String(error), "error");
          return;
        }
        await execute([job], "retry", false);
        break;
      case "nodes":
      case "rules":
        setSelectedJobId(null);
        setTab(kind);
        break;
      case "readd":
        openAddWith(job);
        break;
      case "remove":
        runAction([job], "remove");
        break;
    }
  }, [api, execute, notify, openAddWith, runAction]);

  // Stable row callbacks (dispatcher pattern) so memoized rows only re-render on data changes.
  const onOpen = useCallback((job: JobRecord) => setSelectedJobId(job.id), []);
  const onToggleSelect = useCallback((id: string) => {
    animateNextLayout(reduceMotion);
    setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, [reduceMotion]);
  const onQuickAction = useCallback((job: JobRecord, action: JobAction) => runActionRef.current([job], action), []);
  const onMenu = useCallback((job: JobRecord) => setMenuJobId(job.id), []);

  const changeFilter = useCallback((next: QueueFilter) => {
    animateNextLayout(reduceMotion);
    setFilter(next);
  }, [reduceMotion]);

  const disconnect = useCallback(async () => {
    flushRemoval();
    await saveSession(null);
    setSession(null);
    setJobs([]);
    setNodes([]);
    setRules([]);
    setPendingClaims([]);
    setDevices([]);
    setLoaded(false);
    setNodesLoaded(false);
    setSyncError("");
    setLastSync(null);
    setSelectedIds(new Set());
    setSelectedJobId(null);
    setTab("queue");
  }, [flushRemoval]);

  if (booting) {
    return (
      <View style={s.center}>
        <StatusBar style={dark ? "light" : "dark"} translucent />
        <ActivityIndicator accessibilityLabel="Abrindo o Enxame" color={c.accent} />
      </View>
    );
  }

  if (!session || !api) {
    return (
      <PairingFlow
        initialUri={incomingPairUri}
        onConnected={async (next) => {
          await saveSession(next);
          setSession(next);
        }}
      />
    );
  }

  const onlineCount = nodes.filter((n) => n.status === "online").length;
  const totalDownBps = liveJobs.reduce((acc, job) => acc + (isFanoutAggregate(job) ? 0 : job.downloadBps || 0), 0);
  const meshStatus = syncError ? "offline" : !loaded ? "connecting" : onlineCount > 0 ? "mesh" : "no-nodes";
  const dockBottom = Math.max(insets.bottom, 10);
  const listBottomPadding = dockBottom + 96;
  const snackbarBottom = dockBottom + 84;

  const dockItems: DockItem[] = [
    { key: "queue", label: "Fila", icon: "cloud-download-outline", activeIcon: "cloud-download", badge: liveJobs.filter(isActive).length },
    { key: "nodes", label: "Nós", icon: "server-outline", activeIcon: "server", badge: onlineCount, badgeTone: "success" },
    { key: "rules", label: "Regras", icon: "git-branch-outline", activeIcon: "git-branch", badge: rules.length },
    { key: "settings", label: "Ajustes", icon: "settings-outline", activeIcon: "settings", badge: pendingClaims.length },
  ];

  const menuJob = menuJobId ? liveJobs.find((job) => job.id === menuJobId) ?? null : null;
  const menuSections: MenuSection[] = [];
  if (menuJob) {
    const quick = (["pause", "resume", "retry"] as JobAction[]).filter((a) => canApply(menuJob, a));
    menuSections.push({
      items: [
        ...quick.map((action) => ({
          key: action,
          label: ACTION_LABELS[action],
          icon: ACTION_ICONS[action],
          onPress: () => runAction([menuJob], action),
        })),
        { key: "details", label: "Ver detalhes e diagnóstico", icon: "information-circle-outline" as const, onPress: () => setSelectedJobId(menuJob.id) },
        { key: "select", label: "Selecionar vários", icon: "checkmark-circle-outline" as const, onPress: () => onToggleSelect(menuJob.id) },
        {
          key: "copy",
          label: "Copiar link de origem",
          icon: "link-outline" as const,
          onPress: () => {
            void Clipboard.setStringAsync(menuJob.sourceUri).then(() => notify("Link copiado.", "success"));
          },
        },
      ],
    });
    if (menuJob.priority !== undefined && !isFanoutAggregate(menuJob)) {
      menuSections.push({
        title: "Prioridade",
        items: PRIORITIES.map((p) => ({
          key: `priority-${p.value}`,
          label: p.label,
          icon: p.icon,
          checked: priorityOf(menuJob) === p.value,
          onPress: () => {
            if (priorityOf(menuJob) !== p.value) void setPriority(menuJob, p.value);
          },
        })),
      });
    }
    const destructive = (["cancel", "remove"] as JobAction[]).filter((a) => canApply(menuJob, a));
    if (destructive.length) {
      menuSections.push({
        items: destructive.map((action) => ({
          key: action,
          label: action === "remove" ? "Remover da fila" : "Cancelar download",
          icon: ACTION_ICONS[action],
          destructive: true,
          onPress: () => runAction([menuJob], action),
        })),
      });
    }
  }

  const snackbarNode = <Snackbar message={snackbar} bottom={snackbarBottom} onDismiss={dismissSnackbar} />;
  const sheetSnackbar = <Snackbar message={snackbar} bottom={Math.max(insets.bottom, 12) + 84} onDismiss={dismissSnackbar} />;
  const modalOpen = Boolean(detailJob) || showAdd;

  return (
    <View style={s.screen}>
      <StatusBar style={dark ? "light" : "dark"} translucent />
      {selecting ? (
        <SelectionHeader
          topInset={Math.max(insets.top, 14)}
          count={selectedJobs.length}
          allSelected={visibleJobs.length > 0 && visibleJobs.every((job) => effectiveSelection.has(job.id))}
          onSelectAll={() => {
            animateNextLayout(reduceMotion);
            setSelectedIds(new Set(visibleJobs.map((job) => job.id)));
          }}
          onClear={clearSelection}
        />
      ) : (
        <AppHeader topInset={Math.max(insets.top, 14)} onlineCount={onlineCount} totalDownBps={totalDownBps} status={meshStatus} />
      )}

      {tab === "queue" ? (
        <QueueList
          jobs={visibleJobs}
          totalJobs={liveJobs.length}
          counts={counts}
          nodesById={nodesById}
          problems={problems}
          loaded={loaded}
          syncError={syncError}
          lastSync={lastSync}
          refreshing={refreshing}
          onRefresh={() => void refreshAll(true)}
          filter={filter}
          onFilter={changeFilter}
          search={search}
          onSearch={setSearch}
          sort={sort}
          onOpenSort={() => setShowSort(true)}
          selectedIds={effectiveSelection}
          busyIds={busy}
          onOpen={onOpen}
          onToggleSelect={onToggleSelect}
          onQuickAction={onQuickAction}
          onMenu={onMenu}
          onAdd={() => setShowAdd(true)}
          bottomPadding={listBottomPadding}
        />
      ) : (
        <ScrollView
          style={{ flex: 1 }}
          contentContainerStyle={{ padding: 16, gap: 12, paddingBottom: listBottomPadding }}
          keyboardShouldPersistTaps="handled"
          refreshControl={
            <RefreshControl
              refreshing={refreshing}
              onRefresh={() => void refreshAll(true)}
              tintColor={c.accent}
              colors={[c.accent]}
              progressBackgroundColor={c.elevated}
            />
          }
        >
          {tab === "nodes" ? (
            <NodesTab api={api} nodes={nodes} loaded={nodesLoaded} onRefresh={() => refreshAll()} onNotify={notify} />
          ) : null}
          {tab === "rules" ? <RulesTab api={api} rules={rules} onRefresh={() => refreshAll()} onNotify={notify} /> : null}
          {tab === "settings" ? (
            <SettingsTab
              api={api}
              session={session}
              pendingClaims={pendingClaims}
              devices={devices}
              onRefresh={() => refreshAll()}
              onNotify={notify}
              onDisconnect={() => void disconnect()}
            />
          ) : null}
        </ScrollView>
      )}

      {selecting ? (
        <SelectionBar counts={bulkCounts} bottomInset={dockBottom} onAction={(action) => runAction(selectedJobs, action, true)} />
      ) : (
        <Dock
          items={dockItems}
          active={tab}
          bottomInset={dockBottom}
          onSelect={(next) => {
            if (next !== tab) setSelectedIds(new Set());
            setTab(next);
          }}
          onAdd={() => setShowAdd(true)}
        />
      )}

      {!modalOpen ? snackbarNode : null}

      <JobDetailSheet
        job={detailJob}
        details={jobDetails}
        detailsError={detailsError}
        nodesById={nodesById}
        busyAction={detailJob ? busy[detailJob.id] : undefined}
        overlay={detailJob && !showAdd ? sheetSnackbar : null}
        onReload={() => setDetailsAttempt((n) => n + 1)}
        onAction={(job, action) => runAction([job], action)}
        onRecovery={(job, kind) => void recover(job, kind)}
        onSave={saveJob}
        onClose={() => setSelectedJobId(null)}
      />

      <AddSheet
        visible={showAdd}
        api={api}
        draft={draft}
        setDraft={setDraft}
        queuedIdentities={queuedIdentities}
        showPriority={supportsPriority}
        overlay={showAdd ? sheetSnackbar : null}
        onClose={() => setShowAdd(false)}
        onSubmitted={(added, finished) => {
          if (!added) return;
          if (finished) {
            setShowAdd(false);
            setTab("queue");
            setFilter("all");
            setSearch("");
          }
          notify(added === 1 ? "Download adicionado." : `${added} downloads adicionados.`, "success");
          void refreshAll();
        }}
      />

      <ActionMenu
        visible={Boolean(menuJob)}
        title={menuJob?.name ?? ""}
        subtitle={menuJob ? QUEUE_FILTERS.find((f) => f.id === queueGroup(menuJob.state))?.label : undefined}
        sections={menuSections}
        onClose={() => setMenuJobId(null)}
      />

      <SortSheet visible={showSort} sort={sort} onChange={changeSort} onClose={() => setShowSort(false)} />
    </View>
  );
}
