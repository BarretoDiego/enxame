import "react-native-url-polyfill/auto";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  AppState,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { StatusBar } from "expo-status-bar";
import { SafeAreaProvider, useSafeAreaInsets } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import { CameraView, useCameraPermissions } from "expo-camera";
import * as Clipboard from "expo-clipboard";
import * as Linking from "expo-linking";
import {
  EnxameApi,
  formatBytes,
  loadSession,
  saveSession,
  suiteAppLabel,
  type JobDetails,
  type JobInspection,
  type JobRecord,
  type NodeRecord,
  type PairedDevice,
  type PendingClaim,
  type RuleRecord,
  type SessionConfig,
} from "./src/api";
import {
  computeVerificationCode,
  formatCode,
  generateNonceHex,
  parsePairingURI,
} from "./src/pairing";

type Tab = "queue" | "nodes" | "rules" | "settings";
type QueueFilter = "all" | "active" | "completed" | "attention";
type JobAction = "pause" | "resume" | "cancel" | "remove";

const QUEUE_FILTERS: { id: QueueFilter; label: string }[] = [
  { id: "all", label: "Todos" },
  { id: "active", label: "Em andamento" },
  { id: "completed", label: "Concluídos" },
  { id: "attention", label: "Atenção" },
];

const STATE_LABELS: Record<string, string> = {
  queued: "Na fila",
  dispatching: "Encaminhando",
  downloading: "Baixando",
  seeding: "Semeando",
  transferring: "Entregando",
  verifying: "Verificando",
  completed: "Concluído",
  paused: "Pausado",
  failed: "Falhou",
  cancelled: "Cancelado",
};

const SOURCE_LABELS = { http: "HTTP", magnet: "Magnet", torrent: "Torrent", ytdlp: "Vídeo" };

const DESTINATION_LABELS: Record<string, string> = {
  local: "Pasta local",
  node: "Outro nó",
  mount: "Pasta de rede",
  rclone: "Rclone",
};

function queueGroup(state: string): Exclude<QueueFilter, "all"> {
  if (state === "completed") return "completed";
  if (["failed", "paused", "cancelled"].includes(state)) return "attention";
  return "active";
}

function sourceList(value: string) {
  return [...new Set(value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean))];
}

function validSource(source: string) {
  try {
    const url = new URL(source);
    return url.protocol === "magnet:" ? Boolean(url.searchParams.get("xt")) :
      ["http:", "https:"].includes(url.protocol) && Boolean(url.hostname);
  } catch {
    return false;
  }
}

function destinationLabel(type: string, app?: string) {
  return type === "suite_inbox" ? suiteAppLabel(app) || "Inbox da Suite" : DESTINATION_LABELS[type] ?? type;
}

const CATEGORY_CHIPS = [
  { id: "", label: "Auto" },
  { id: "filmes", label: "Filmes" },
  { id: "series", label: "Séries" },
  { id: "musica", label: "Música" },
  { id: "livros", label: "Livros" },
  { id: "arquivos", label: "Arquivos" },
];

const RULE_PRESETS = [
  { label: "Filmes → Matinê", matchCategory: "filmes", suiteApp: "matine", priority: 30 },
  { label: "Séries → Matinê", matchCategory: "series", suiteApp: "matine", priority: 31 },
  { label: "Música → Vitrola", matchCategory: "musica", suiteApp: "vitrola", priority: 10 },
  { label: "Livros → Lume Books", matchCategory: "livros", suiteApp: "lume-books", priority: 40 },
  { label: "Arquivos → Baú Drive", matchCategory: "arquivos", suiteApp: "bau-drive", priority: 50 },
];

export default function App() {
  return (
    <SafeAreaProvider>
      <EnxameApp />
    </SafeAreaProvider>
  );
}

function EnxameApp() {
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
  const [pairUri, setPairUri] = useState<string>("");
  const [refreshing, setRefreshing] = useState(false);
  const [toast, setToast] = useState("");
  const [syncError, setSyncError] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [queueFilter, setQueueFilter] = useState<QueueFilter>("all");
  const [search, setSearch] = useState("");
  const [jobActions, setJobActions] = useState<Record<string, JobAction>>({});
  const actionIds = useRef(new Set<string>());
  const refreshRequest = useRef(0);
  const appliedRefresh = useRef(0);
  const [selectedJob, setSelectedJob] = useState<JobRecord | null>(null);
  const [jobDetails, setJobDetails] = useState<JobDetails | null>(null);
  const [detailsError, setDetailsError] = useState("");
  const [detailsAttempt, setDetailsAttempt] = useState(0);

  // Add download modal state
  const [showAdd, setShowAdd] = useState(false);
  const [sourceUri, setSourceUri] = useState("");
  const [category, setCategory] = useState("");
  const [showAddAdvanced, setShowAddAdvanced] = useState(false);
  const [nameOverride, setNameOverride] = useState("");
  const [destSubpath, setDestSubpath] = useState("");
  const [preview, setPreview] = useState<JobInspection | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const submissionInProgress = useRef(false);
  const incomingDuringSubmission = useRef(new Set<string>());
  const sources = useMemo(() => sourceList(sourceUri), [sourceUri]);
  const singleSource = sources.length === 1;
  const invalidSource = sources.some((source) => !validSource(source));

  // Pairing screen state
  const [incomingPairUri, setIncomingPairUri] = useState("");

  useEffect(() => {
    loadSession().then((saved) => {
      setSession(saved);
      setBooting(false);
    });
  }, []);

  // Handle incoming magnet: and enxame://pair deep links (Android & iOS)
  useEffect(() => {
    function handleUrl(raw: string | null) {
      if (!raw) return;
      const lower = raw.toLowerCase();
      if (lower.startsWith("enxame://pair")) {
        setIncomingPairUri(raw);
      } else if (lower.startsWith("magnet:") || lower.startsWith("http://") || lower.startsWith("https://")) {
        if (submissionInProgress.current) incomingDuringSubmission.current.add(raw);
        setSourceUri((draft) => sourceList(draft).includes(raw) ? draft : draft ? `${draft}\n${raw}` : raw);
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
      api.listJobs(), api.listNodes(), api.listRules(), api.listPendingClaims(), api.listDevices(),
    ]);
    if (request < appliedRefresh.current) return;
    appliedRefresh.current = request;

    if (jobResult.status === "fulfilled") {
      setJobs(jobResult.value.jobs || []);
      setLoaded(true);
      setSyncError("");
    } else {
      setSyncError("Fila indisponível. Puxe para tentar novamente.");
    }
    if (nodeResult.status === "fulfilled") setNodes(nodeResult.value.nodes || []);
    if (ruleResult.status === "fulfilled") setRules(ruleResult.value.rules || []);
    if (claimResult.status === "fulfilled") setPendingClaims(claimResult.value.pending || []);
    if (deviceResult.status === "fulfilled") setDevices(deviceResult.value.devices || []);
    setRefreshing(false);
  }, [api]);

  useEffect(() => {
    if (!api) return;
    void refreshAll();
    const timer = setInterval(() => {
      if (AppState.currentState === "active") void refreshAll();
    }, 5000);
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") void refreshAll();
    });
    return () => {
      appliedRefresh.current = ++refreshRequest.current;
      clearInterval(timer);
      subscription.remove();
    };
  }, [api, refreshAll]);

  const selectedJobId = selectedJob?.id;
  useEffect(() => {
    if (!api || !selectedJobId) return;
    let active = true;
    setJobDetails(null);
    setDetailsError("");
    void api.getJob(selectedJobId).then(
      (details) => { if (active) setJobDetails(details); },
      (error) => { if (active) setDetailsError(error instanceof Error ? error.message : String(error)); },
    );
    return () => { active = false; };
  }, [api, selectedJobId, detailsAttempt]);

  const inspectionSource = singleSource ? sources[0] : "";
  useEffect(() => {
    setPreview(null);
    if (!api || !showAdd || !inspectionSource || invalidSource) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const payload: Record<string, unknown> = { sourceUri: inspectionSource };
        if (category) payload.category = category;
        if (nameOverride.trim()) payload.name = nameOverride.trim();
        if (destSubpath.trim()) payload.destSubpath = destSubpath.trim();
        const ins = await api.inspectJob(payload);
        if (!cancelled) setPreview(ins);
      } catch {
        if (!cancelled) setPreview(null);
      }
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [api, showAdd, inspectionSource, invalidSource, category, nameOverride, destSubpath]);

  async function pasteClipboard() {
    try {
      const pasted = sourceList(await Clipboard.getStringAsync());
      if (!pasted.length || pasted.some((source) => !validSource(source))) {
        setSubmitError("Copie links magnet ou HTTP(S), um por linha.");
        return;
      }
      setSourceUri((draft) => [...new Set([...sourceList(draft), ...pasted])].join("\n"));
      setSubmitError("");
    } catch {
      setSubmitError("Não foi possível ler a área de transferência.");
    }
  }

  async function submitDownload() {
    if (!api || !sources.length || invalidSource || submissionInProgress.current) return;
    submissionInProgress.current = true;
    setSubmitting(true);
    setSubmitError("");
    const accepted = new Set<string>();
    const failures: string[] = [];
    try {
      for (const source of sources) {
        const payload: Record<string, unknown> = { sourceUri: source };
        if (category) payload.category = category;
        if (singleSource && nameOverride.trim()) payload.name = nameOverride.trim();
        if (destSubpath.trim()) payload.destSubpath = destSubpath.trim();
        try {
          await api.createJob(payload);
          accepted.add(source);
        } catch (error) {
          failures.push(error instanceof Error ? error.message : String(error));
        }
      }
      const remaining = sources.filter((source) => !accepted.has(source));
      setSourceUri((draft) => sourceList(draft).filter((source) => !accepted.has(source)).join("\n"));
      const hasNewLinks = [...incomingDuringSubmission.current].some((source) => !sources.includes(source));
      if (remaining.length) {
        setSubmitError(accepted.size
          ? `${accepted.size} adicionado(s). ${remaining.length} link(s) ficaram no campo. ${failures[0]}`
          : failures[0]);
      } else if (!hasNewLinks) {
        setCategory("");
        setNameOverride("");
        setDestSubpath("");
        setPreview(null);
        setShowAddAdvanced(false);
        setShowAdd(false);
        setQueueFilter("all");
        setSearch("");
        setTab("queue");
      }
      if (accepted.size) {
        setToast(accepted.size === 1 ? "Download adicionado" : `${accepted.size} downloads adicionados`);
        await refreshAll();
      }
    } finally {
      submissionInProgress.current = false;
      incomingDuringSubmission.current.clear();
      setSubmitting(false);
    }
  }

  async function runJobAction(job: JobRecord, action: JobAction) {
    if (!api || actionIds.current.has(job.id)) return;
    actionIds.current.add(job.id);
    setJobActions((current) => ({ ...current, [job.id]: action }));
    try {
      const commands = {
        pause: () => api.pauseJob(job.id),
        resume: () => api.resumeJob(job.id),
        cancel: () => api.cancelJob(job.id),
        remove: () => api.deleteJob(job.id),
      };
      await commands[action]();
      await refreshAll();
    } catch (error) {
      setToast(error instanceof Error ? error.message : String(error));
    } finally {
      actionIds.current.delete(job.id);
      setJobActions((current) => {
        const next = { ...current };
        delete next[job.id];
        return next;
      });
    }
  }

  function confirmJobAction(job: JobRecord, action: "cancel" | "remove") {
    const label = action === "cancel" ? "Cancelar download" : "Remover da fila";
    Alert.alert(label, job.name, [
      { text: "Voltar", style: "cancel" },
      { text: label, style: "destructive", onPress: () => void runJobAction(job, action) },
    ]);
  }

  if (booting) {
    return (
      <View style={styles.center}>
        <StatusBar style="light" translucent />
        <ActivityIndicator color="#f59e0b" />
      </View>
    );
  }

  if (!session || !api) {
    return (
      <PairingFlow
        initialUri={incomingPairUri}
        onConnected={async (s) => {
          await saveSession(s);
          setSession(s);
        }}
      />
    );
  }

  const detailedJob = selectedJob && (jobs.find((job) => job.id === selectedJob.id) ?? jobDetails?.job ?? selectedJob);
  const nodeNames = new Map(nodes.map((n) => [n.id, n.name]));
  const onlineCount = nodes.filter((n) => n.status === "online").length;
  const isFanoutAggregate = (job: JobRecord) =>
    job.placementMode === "fanout" && !job.parentJobId && !job.assignedNodeId;
  const totalDownBps = jobs.reduce((acc, job) => acc + (isFanoutAggregate(job) ? 0 : job.downloadBps || 0), 0);
  const queueCounts = { all: jobs.length, active: 0, completed: 0, attention: 0 };
  for (const job of jobs) queueCounts[queueGroup(job.state)]++;
  const query = search.trim().toLocaleLowerCase("pt-BR");
  const visibleJobs = jobs.filter((job) =>
    (queueFilter === "all" || queueFilter === queueGroup(job.state)) &&
    (!query || [job.name, job.category, nodeNames.get(job.assignedNodeId ?? "")].some(
      (value) => value?.toLocaleLowerCase("pt-BR").includes(query),
    )),
  );

  const navItems: Array<{
    key: Tab;
    label: string;
    icon: keyof typeof Ionicons.glyphMap;
    activeIcon: keyof typeof Ionicons.glyphMap;
    badge?: number;
    badgeColor?: string;
  }> = [
    {
      key: "queue",
      label: "Fila",
      icon: "cloud-download-outline",
      activeIcon: "cloud-download",
      badge: queueCounts.active,
    },
    {
      key: "nodes",
      label: "Nós",
      icon: "server-outline",
      activeIcon: "server",
      badge: onlineCount,
      badgeColor: onlineCount > 0 ? "#10b981" : "#64748b",
    },
    {
      key: "rules",
      label: "Regras",
      icon: "git-branch-outline",
      activeIcon: "git-branch",
      badge: rules.length,
    },
    {
      key: "settings",
      label: "Ajustes",
      icon: "settings-outline",
      activeIcon: "settings",
    },
  ];

  return (
    <View style={styles.container}>
      <StatusBar style="light" translucent />
      <View style={[styles.header, { paddingTop: Math.max(insets.top, 14) + 8 }]}>
        <View style={{ flex: 1 }}>
          <Text style={styles.brand}>Enxame</Text>
          <Text style={styles.subBrand}>
            {onlineCount} {onlineCount === 1 ? "nó online" : "nós online"}
            {totalDownBps > 0 ? ` · ↓ ${formatBytes(totalDownBps)}/s` : ""}
          </Text>
        </View>
        <View style={styles.headerStatusPill}>
          <View style={[styles.statusDot, { backgroundColor: syncError ? "#ef4444" : onlineCount > 0 ? "#10b981" : "#94a3b8" }]} />
          <Text style={styles.headerStatusText}>{syncError ? "Sem conexão" : !loaded ? "Conectando" : onlineCount > 0 ? "Malha ativa" : "Sem nós online"}</Text>
        </View>
      </View>

      {toast ? (
        <Pressable style={styles.toast} accessibilityRole="button" accessibilityHint="Dispensa a mensagem" onPress={() => setToast("")}>
          <Text accessibilityLiveRegion="polite" style={styles.toastText}>{toast}</Text>
        </Pressable>
      ) : null}

      <ScrollView
        style={styles.body}
        contentContainerStyle={[styles.scrollContent, { paddingBottom: Math.max(insets.bottom, 12) + 104 }]}
        keyboardShouldPersistTaps="handled"
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void refreshAll(true)} tintColor="#f59e0b" />}
      >
        {tab === "queue" && (
          <>
            <View style={styles.queueHeader}>
              <Text accessibilityRole="header" style={styles.queueTitle}>Downloads</Text>
              <Text style={styles.meta}>{queueCounts.active} em andamento · {queueCounts.completed} concluídos</Text>
            </View>
            {syncError ? (
              <Pressable accessibilityRole="button" onPress={() => void refreshAll(true)} style={styles.toast}>
                <Text accessibilityLiveRegion="polite" style={styles.toastText}>{syncError} Toque para reconectar.</Text>
              </Pressable>
            ) : null}
            {!loaded && !syncError ? <ActivityIndicator accessibilityLabel="Carregando downloads" color="#f59e0b" /> : null}
            {loaded && jobs.length === 0 && !syncError ? (
              <View style={styles.emptyQueue}>
                <Ionicons name="cloud-download-outline" color="#f59e0b" size={30} />
                <Text accessibilityRole="header" style={styles.text}>Sua fila está vazia</Text>
                <Text style={styles.muted}>Adicione links magnet, arquivos por URL ou vídeos.</Text>
                <Pressable accessibilityRole="button" style={styles.primaryBtn} onPress={() => setShowAdd(true)}>
                  <Text style={styles.primaryBtnText}>Adicionar downloads</Text>
                </Pressable>
              </View>
            ) : null}
            {jobs.length > 0 ? (
              <>
                <View style={styles.searchField}>
                  <Ionicons name="search" color="#94a3b8" size={19} />
                  <TextInput
                    accessibilityLabel="Buscar downloads"
                    style={styles.searchInput}
                    placeholder="Buscar por nome, categoria ou nó"
                    placeholderTextColor="#94a3b8"
                    value={search}
                    onChangeText={setSearch}
                    autoCorrect={false}
                  />
                  {search ? (
                    <Pressable accessibilityRole="button" accessibilityLabel="Limpar busca" hitSlop={12} onPress={() => setSearch("")}>
                      <Ionicons name="close-circle" color="#94a3b8" size={21} />
                    </Pressable>
                  ) : null}
                </View>
                <View style={styles.chipWrap}>
                  {QUEUE_FILTERS.map((filter) => (
                    <Pressable
                      key={filter.id}
                      accessibilityRole="button"
                      accessibilityState={{ selected: queueFilter === filter.id }}
                      style={[styles.chip, queueFilter === filter.id && styles.chipActive]}
                      onPress={() => setQueueFilter(filter.id)}
                    >
                      <Text style={[styles.chipText, queueFilter === filter.id && styles.chipTextActive]}>
                        {filter.label} {queueCounts[filter.id]}
                      </Text>
                    </Pressable>
                  ))}
                </View>
                {visibleJobs.length === 0 ? (
                  <View style={styles.card}><Text style={styles.muted}>Nenhum download corresponde à busca e ao filtro.</Text></View>
                ) : null}
              </>
            ) : null}
            {visibleJobs.map((job) => {
              const pct = Math.min(100, Math.max(0, Math.round((job.progress || 0) * 100)));
              const busy = Boolean(jobActions[job.id]);
              const terminal = ["completed", "failed", "cancelled"].includes(job.state);
              const aggregate = isFanoutAggregate(job);
              const badgeColor = job.state === "completed" ? "#6ee7b7" :
                job.state === "failed" ? "#fca5a5" : job.state === "cancelled" ? "#cbd5e1" : "#fbbf24";
              const torrent = job.sourceType === "magnet" || job.sourceType === "torrent";
              const node = job.assignedNodeId && nodeNames.get(job.assignedNodeId);
              const remaining = job.totalBytes - job.downloadedBytes;
              const etaMinutes = job.state === "downloading" && job.downloadBps > 0 && remaining > 0
                ? Math.ceil(remaining / job.downloadBps / 60) : 0;
              return (
                <View key={job.id} style={styles.card}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Detalhes de ${job.name}`}
                    style={styles.cardHeader}
                    onPress={() => {
                      setJobDetails(null);
                      setDetailsError("");
                      setSelectedJob(job);
                    }}
                  >
                    <View style={styles.sourceIcon}>
                      <Ionicons name={torrent ? "magnet-outline" : job.sourceType === "ytdlp" ? "videocam-outline" : "document-outline"} size={19} color="#fbbf24" />
                    </View>
                    <View style={{ flex: 1, gap: 3 }}>
                      <Text style={styles.cardTitle}>{job.name}</Text>
                      <Text style={styles.meta}>{SOURCE_LABELS[job.sourceType]}{job.category ? ` · ${job.category}` : ""}</Text>
                    </View>
                    <Ionicons name="chevron-forward" size={18} color="#94a3b8" style={styles.detailChevron} />
                  </Pressable>
                  <View style={styles.rowBetween}>
                    <Text style={[styles.pillText, { color: badgeColor }]}>{STATE_LABELS[job.state] ?? job.state}</Text>
                    <Text style={styles.downloadPercent}>{pct}%</Text>
                  </View>
                  <View accessibilityRole="progressbar" accessibilityValue={{ min: 0, max: 100, now: pct }} style={styles.progressTrack}>
                    <View style={[styles.progressFill, { width: `${pct}%`, backgroundColor: badgeColor }]} />
                  </View>
                  <View style={styles.row}>
                    <Text style={styles.meta}>
                      {formatBytes(job.downloadedBytes)}{job.totalBytes > 0 ? ` / ${formatBytes(job.totalBytes)}` : ""}
                    </Text>
                    {job.downloadBps > 0 ? <Text style={styles.meta}>↓ {formatBytes(job.downloadBps)}/s</Text> : null}
                    {job.uploadBps > 0 ? <Text style={styles.meta}>↑ {formatBytes(job.uploadBps)}/s</Text> : null}
                    {etaMinutes > 0 ? <Text style={styles.meta}>~{etaMinutes} min</Text> : null}
                    {torrent && job.peers > 0 ? <Text style={styles.meta}>{job.peers} pares</Text> : null}
                  </View>
                  <Text style={styles.meta}>{destinationLabel(job.destType, job.suiteApp)}{node ? ` · ${node}` : ""}</Text>
                  {job.errorMsg ? <Text selectable style={styles.errorText}>{job.errorMsg}</Text> : null}
                  {aggregate ? (
                    <Text style={styles.meta}>Controle cada download na fila do nó correspondente.</Text>
                  ) : <View style={styles.row}>
                    {["downloading", "seeding"].includes(job.state) && (
                      <Pressable accessibilityRole="button" disabled={busy} style={styles.smallBtn} onPress={() => void runJobAction(job, "pause")}>
                        <Text style={styles.smallBtnText}>Pausar</Text>
                      </Pressable>
                    )}
                    {["paused", "failed"].includes(job.state) && (
                      <Pressable accessibilityRole="button" disabled={busy} style={styles.smallBtn} onPress={() => void runJobAction(job, "resume")}>
                        <Text style={styles.smallBtnText}>{job.state === "failed" ? "Tentar novamente" : "Retomar"}</Text>
                      </Pressable>
                    )}
                    {terminal ? (
                      <Pressable accessibilityRole="button" disabled={busy} style={styles.smallBtn} onPress={() => confirmJobAction(job, "remove")}>
                        <Text style={styles.smallBtnText}>Remover</Text>
                      </Pressable>
                    ) : (
                      <Pressable accessibilityRole="button" disabled={busy} style={styles.smallBtn} onPress={() => confirmJobAction(job, "cancel")}>
                        <Text style={[styles.smallBtnText, styles.errorText]}>Cancelar</Text>
                      </Pressable>
                    )}
                    {busy ? <ActivityIndicator accessibilityLabel="Atualizando download" color="#f59e0b" /> : null}
                  </View>}
                </View>
              );
            })}
          </>
        )}

        {tab === "nodes" &&
          nodes.map((n) => (
            <View key={n.id} style={styles.card}>
              <View style={styles.cardHeader}>
                <Text style={styles.cardTitle}>{n.name}</Text>
                <View
                  style={[
                    styles.pillWrap,
                    { backgroundColor: n.status === "online" ? "rgba(16, 185, 129, 0.14)" : "rgba(239, 68, 68, 0.14)" },
                  ]}
                >
                  <Text style={[styles.pillText, { color: n.status === "online" ? "#10b981" : "#ef4444" }]}>
                    {n.status}
                  </Text>
                </View>
              </View>
              <Text style={styles.meta}>
                motor: {n.engine} · livre: {formatBytes(n.freeBytes)} / {formatBytes(n.totalBytes)}
              </Text>
              <Text style={styles.meta}>jobs: {n.activeJobs}/{n.maxConcurrent}</Text>
              <View style={styles.row}>
                <Pressable style={styles.smallBtn} onPress={() => api.refreshNode(n.id).then(() => refreshAll())}>
                  <Text style={styles.smallBtnText}>Sondar agora</Text>
                </Pressable>
              </View>
            </View>
          ))}

        {tab === "rules" && (
          <>
            <View style={styles.card}>
              <Text style={styles.cardTitle}>Atalhos rápidos (1 toque)</Text>
              <View style={styles.chipWrap}>
                {RULE_PRESETS.map((p) => (
                  <Pressable
                    key={p.label}
                    style={styles.chip}
                    onPress={async () => {
                      await api.createRule({
                        name: p.label,
                        priority: p.priority,
                        enabled: true,
                        matchCategory: p.matchCategory,
                        destType: "suite_inbox",
                        suiteApp: p.suiteApp,
                      });
                      setToast(`Regra criada: ${p.label}`);
                      await refreshAll();
                    }}
                  >
                    <Text style={styles.chipText}>+ {p.label}</Text>
                  </Pressable>
                ))}
              </View>
            </View>
            {rules.map((r) => (
              <View key={r.id} style={styles.card}>
                <View style={styles.cardHeader}>
                  <Text style={styles.cardTitle}>{r.name}</Text>
                  <Pressable style={styles.smallBtn} onPress={() => api.deleteRule(r.id).then(() => refreshAll())}>
                    <Text style={{ color: "#ef4444", fontSize: 12, fontWeight: "600" }}>Excluir</Text>
                  </Pressable>
                </View>
                <Text style={styles.meta}>
                  prio {r.priority} · {r.destType === "suite_inbox" ? `Inbox ${suiteAppLabel(r.suiteApp)}` : r.destType}
                  {r.matchCategory ? ` · cat=${r.matchCategory}` : ""}
                  {r.matchExt ? ` · ext=${r.matchExt}` : ""}
                </Text>
              </View>
            ))}
          </>
        )}

        {tab === "settings" && (
          <>
            <View style={styles.card}>
              <Text style={styles.cardTitle}>Conexão</Text>
              <Text style={styles.meta}>{session.baseUrl}</Text>
              <View style={styles.row}>
                <Pressable
                  style={styles.smallBtn}
                  onPress={() =>
                    api.triggerCleanup().then((r) => setToast(`Limpeza enviada para ${r.nodesNotified} nó(s).`))
                  }
                >
                  <Text style={styles.smallBtnText}>Limpar temporários</Text>
                </Pressable>
                <Pressable
                  style={styles.smallBtn}
                  onPress={async () => {
                    await saveSession(null);
                    setSession(null);
                    setJobs([]);
                    setNodes([]);
                    setRules([]);
                    setPendingClaims([]);
                    setDevices([]);
                    setPairUri("");
                    setToast("");
                    setLoaded(false);
                    setSyncError("");
                  }}
                >
                  <Text style={[styles.smallBtnText, { color: "#ef4444" }]}>Desconectar</Text>
                </Pressable>
              </View>
            </View>

            <View style={styles.card}>
              <View style={styles.rowBetween}>
                <Text style={styles.cardTitle}>Pareamento v2</Text>
                <Pressable
                  style={styles.smallBtn}
                  onPress={async () => {
                    const res = await api.createPairSecret();
                    setPairUri(res.uri || res.secret);
                  }}
                >
                  <Text style={styles.smallBtnText}>Gerar convite</Text>
                </Pressable>
              </View>
              {pairUri ? <Text style={styles.monoSmall} selectable>{pairUri}</Text> : null}
              {pendingClaims.map((p) => (
                <View key={p.requestId} style={styles.rowBetween}>
                  <Text style={styles.text}>{p.device} · {formatCode(p.code)}</Text>
                  <View style={styles.row}>
                    <Pressable style={styles.smallBtn} onPress={() => api.denyClaim(p.requestId).then(() => refreshAll())}>
                      <Text style={{ color: "#ef4444", fontSize: 12 }}>Recusar</Text>
                    </Pressable>
                    <Pressable style={styles.primaryBtnSm} onPress={() => api.approveClaim(p.requestId).then(() => refreshAll())}>
                      <Text style={styles.primaryBtnText}>Aprovar</Text>
                    </Pressable>
                  </View>
                </View>
              ))}
              {devices.map((d) => (
                <Text key={d.id} style={styles.meta}>• {d.name} ({d.role})</Text>
              ))}
            </View>
          </>
        )}
      </ScrollView>

      <View pointerEvents="box-none" style={[styles.dockWrap, { paddingBottom: Math.max(insets.bottom, 10) + 6 }]}>
        <View style={styles.dockBar}>
          {navItems.slice(0, 2).map((item) => {
            const active = tab === item.key;
            return (
              <Pressable
                key={item.key}
                style={[styles.dockItem, active && styles.dockItemActive]}
                accessibilityRole="tab"
                accessibilityState={{ selected: active }}
                onPress={() => setTab(item.key)}
              >
                <View style={styles.iconBox}>
                  <Ionicons
                    name={active ? item.activeIcon : item.icon}
                    size={21}
                    color={active ? "#f59e0b" : "#8b9ab0"}
                  />
                  {item.badge !== undefined && item.badge > 0 && (
                    <View
                      style={[
                        styles.badge,
                        { backgroundColor: item.badgeColor || (active ? "#f59e0b" : "#334155") },
                      ]}
                    >
                      <Text
                        style={[
                          styles.badgeText,
                          { color: item.badgeColor || active ? "#0f1217" : "#e2e8f0" },
                        ]}
                      >
                        {item.badge > 99 ? "99" : item.badge}
                      </Text>
                    </View>
                  )}
                </View>
                <Text style={[styles.dockLabel, active && styles.dockLabelActive]} numberOfLines={1}>
                  {item.label}
                </Text>
              </Pressable>
            );
          })}

          <Pressable
            accessibilityLabel="Novo download"
            style={({ pressed }) => [styles.dockFab, pressed && { transform: [{ scale: 0.94 }] }]}
            accessibilityRole="button"
            onPress={() => setShowAdd(true)}
          >
            <Ionicons name="add" size={26} color="#111419" />
          </Pressable>

          {navItems.slice(2).map((item) => {
            const active = tab === item.key;
            return (
              <Pressable
                key={item.key}
                style={[styles.dockItem, active && styles.dockItemActive]}
                accessibilityRole="tab"
                accessibilityState={{ selected: active }}
                onPress={() => setTab(item.key)}
              >
                <View style={styles.iconBox}>
                  <Ionicons
                    name={active ? item.activeIcon : item.icon}
                    size={21}
                    color={active ? "#f59e0b" : "#8b9ab0"}
                  />
                  {item.badge !== undefined && item.badge > 0 && (
                    <View
                      style={[
                        styles.badge,
                        { backgroundColor: active ? "#f59e0b" : "#334155" },
                      ]}
                    >
                      <Text
                        style={[
                          styles.badgeText,
                          { color: active ? "#0f1217" : "#e2e8f0" },
                        ]}
                      >
                        {item.badge > 99 ? "99" : item.badge}
                      </Text>
                    </View>
                  )}
                </View>
                <Text style={[styles.dockLabel, active && styles.dockLabelActive]} numberOfLines={1}>
                  {item.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      <Modal
        visible={Boolean(detailedJob) && !showAdd}
        animationType="slide"
        transparent
        onRequestClose={() => setSelectedJob(null)}
      >
        <View style={styles.modalBackdrop}>
          {detailedJob ? (
            <View style={[styles.modalCard, { paddingBottom: Math.max(insets.bottom, 16) + 12 }]}>
              <ScrollView contentContainerStyle={{ gap: 12 }}>
                <View style={styles.rowBetween}>
                  <Text accessibilityRole="header" style={styles.queueTitle}>Detalhes</Text>
                  <Pressable accessibilityRole="button" style={styles.smallBtn} onPress={() => setSelectedJob(null)}>
                    <Text style={styles.smallBtnText}>Fechar</Text>
                  </Pressable>
                </View>
                <Text selectable style={styles.text}>{detailedJob.name}</Text>
                <View style={styles.card}>
                  <Text style={styles.meta}>{STATE_LABELS[detailedJob.state] ?? detailedJob.state} · {destinationLabel(detailedJob.destType, detailedJob.suiteApp)}</Text>
                  {detailedJob.destSubpath ? <Text selectable style={styles.meta}>Subpasta · {detailedJob.destSubpath}</Text> : null}
                  {detailedJob.finalPath ? <Text selectable style={styles.meta}>Arquivo · {detailedJob.finalPath}</Text> : null}
                  {detailedJob.sha256 ? <Text selectable style={styles.meta}>SHA-256 · {detailedJob.sha256}</Text> : null}
                  {detailedJob.seedRatio > 0 ? <Text style={styles.meta}>Proporção de envio · {detailedJob.seedRatio.toFixed(2)}</Text> : null}
                </View>
                {detailsError ? (
                  <Pressable accessibilityRole="button" style={styles.smallBtn} onPress={() => setDetailsAttempt((attempt) => attempt + 1)}>
                    <Text style={styles.errorText}>{detailsError} Toque para tentar novamente.</Text>
                  </Pressable>
                ) : null}
                {!jobDetails && !detailsError ? <ActivityIndicator accessibilityLabel="Carregando histórico" color="#f59e0b" /> : null}
                {jobDetails?.children?.length ? (
                  <View style={styles.card}>
                    <Text accessibilityRole="header" style={styles.text}>Downloads por nó</Text>
                    {jobDetails.children.map((child) => (
                      <Text key={child.id} style={styles.meta}>
                        {nodeNames.get(child.assignedNodeId ?? "") ?? child.name} · {STATE_LABELS[child.state] ?? child.state}
                      </Text>
                    ))}
                  </View>
                ) : null}
                {jobDetails ? (
                  <View style={styles.card}>
                    <View style={styles.rowBetween}>
                      <Text accessibilityRole="header" style={styles.text}>Histórico</Text>
                      <Pressable accessibilityRole="button" style={styles.smallBtn} onPress={() => setDetailsAttempt((attempt) => attempt + 1)}>
                        <Text style={styles.smallBtnText}>Atualizar</Text>
                      </Pressable>
                    </View>
                    {jobDetails.events?.length ? jobDetails.events.map((event) => (
                      <View key={event.id} style={styles.eventRow}>
                        <Text style={styles.text}>{event.message || STATE_LABELS[event.state] || event.state}</Text>
                        <Text style={styles.meta}>{new Date(event.createdAt).toLocaleString("pt-BR")}</Text>
                      </View>
                    )) : <Text style={styles.meta}>Nenhum evento registrado.</Text>}
                  </View>
                ) : null}
              </ScrollView>
            </View>
          ) : null}
        </View>
      </Modal>

      <Modal visible={showAdd} animationType="slide" transparent onRequestClose={() => { if (!submitting) setShowAdd(false); }}>
        <KeyboardAvoidingView
          style={styles.modalBackdrop}
          behavior={Platform.OS === "ios" ? "padding" : "height"}
        >
          <View style={[styles.modalCard, { paddingBottom: Math.max(insets.bottom, 16) + 12 }]}>
            <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: 12 }}>
              <View style={styles.rowBetween}>
                <Text accessibilityRole="header" style={styles.queueTitle}>Novo download</Text>
                <Pressable accessibilityRole="button" disabled={submitting} style={styles.smallBtn} onPress={() => setShowAdd(false)}>
                  <Text style={styles.smallBtnText}>Fechar</Text>
                </Pressable>
              </View>

              <View style={styles.rowBetween}>
                <Text style={styles.label}>Magnet, URL HTTP ou vídeo</Text>
                <Pressable accessibilityRole="button" disabled={submitting} style={styles.smallBtn} onPress={pasteClipboard}>
                  <Text style={styles.smallBtnText}>Colar</Text>
                </Pressable>
              </View>
              <TextInput
                accessibilityLabel="Links para baixar, um por linha"
                style={[styles.input, styles.sourceInput]}
                multiline
                editable={!submitting}
                placeholder="Cole um link por linha"
                placeholderTextColor="#64748b"
                value={sourceUri}
                onChangeText={(value) => {
                  setSourceUri(value);
                  setSubmitError("");
                }}
                autoCapitalize="none"
                autoCorrect={false}
              />

              {invalidSource || submitError ? (
                <Text accessibilityLiveRegion="polite" style={styles.errorText}>
                  {invalidSource ? "Use links magnet ou HTTP(S) válidos, um por linha." : submitError}
                </Text>
              ) : null}
              <Text style={styles.label}>Categoria (auto por padrão)</Text>
              <View style={styles.chipWrap}>
                {CATEGORY_CHIPS.map((c) => (
                  <Pressable
                    key={c.id || "auto"}
                    style={[styles.chip, category === c.id && styles.chipActive]}
                    accessibilityRole="button"
                    accessibilityState={{ selected: category === c.id }}
                    disabled={submitting}
                    onPress={() => setCategory(c.id)}
                  >
                    <Text style={[styles.chipText, category === c.id && styles.chipTextActive]}>{c.label}</Text>
                  </Pressable>
                ))}
              </View>

              {preview && (
                <View style={styles.previewBox}>
                  <Text style={styles.previewHeader}>
                    Preenchido automaticamente · {preview.sourceType.toUpperCase()}
                    {preview.category ? ` · ${preview.category}` : ""}
                  </Text>
                  <Text style={styles.cardTitle}>{preview.name}</Text>
                  <Text style={styles.meta}>
                    destino: {preview.destType === "suite_inbox" ? `Inbox ${suiteAppLabel(preview.suiteApp)}` : preview.destType}
                    {preview.assignedNodeName ? ` · nó ${preview.assignedNodeName}` : ""}
                  </Text>
                </View>
              )}

              <Pressable onPress={() => setShowAddAdvanced((v) => !v)}>
                <Text style={styles.advancedToggle}>
                  {showAddAdvanced ? "▾ Ocultar opções avançadas" : "▸ Opções avançadas"}
                </Text>
              </Pressable>

              {showAddAdvanced && (
                <View style={{ gap: 8 }}>
                  {singleSource ? (
                    <TextInput
                      accessibilityLabel="Nome personalizado"
                      editable={!submitting}
                      style={styles.input}
                      placeholder="Nome personalizado (opcional)"
                      placeholderTextColor="#94a3b8"
                      value={nameOverride}
                      onChangeText={setNameOverride}
                    />
                  ) : null}
                  <TextInput
                    style={styles.input}
                    accessibilityLabel="Subpasta de destino"
                    editable={!submitting}
                    placeholder="Subpasta de destino (opcional)"
                    placeholderTextColor="#64748b"
                    value={destSubpath}
                    onChangeText={setDestSubpath}
                    autoCapitalize="none"
                  />
                </View>
              )}

              <Pressable
                accessibilityRole="button"
                style={[styles.primaryBtn, { alignItems: "center", opacity: submitting || !sources.length || invalidSource ? 0.5 : 1 }]}
                disabled={submitting || !sources.length || invalidSource}
                onPress={submitDownload}
              >
                <Text style={styles.primaryBtnText}>{submitting ? "Adicionando…" : sources.length > 1 ? `Adicionar ${sources.length} downloads` : "Adicionar download"}</Text>
              </Pressable>
            </ScrollView>
          </View>
        </KeyboardAvoidingView>
      </Modal>
    </View>
  );
}

function PairingFlow({
  initialUri,
  onConnected,
}: {
  initialUri: string;
  onConnected: (s: SessionConfig) => Promise<void>;
}) {
  const insets = useSafeAreaInsets();
  const [uri, setUri] = useState(initialUri);
  const [deviceName, setDeviceName] = useState(Platform.OS === "android" ? "Android (Enxame)" : "iOS (Enxame)");
  const [scanning, setScanning] = useState(false);
  const [permission, requestPermission] = useCameraPermissions();
  const [code, setCode] = useState("");
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  // Avançado (collapsed by default per SelfStream UX rules)
  const [showAdv, setShowAdv] = useState(false);
  const [manualUrl, setManualUrl] = useState("");
  const [manualToken, setManualToken] = useState("");

  useEffect(() => {
    if (initialUri) setUri(initialUri);
  }, [initialUri]);

  async function startPairing(targetUri: string) {
    setError("");
    setBusy(true);
    setCode("");
    try {
      const parsed = parsePairingURI(targetUri);
      const baseUrl = parsed.urls[0];
      const nonce = generateNonceHex();
      const expectedCode = computeVerificationCode(parsed.pair, nonce);

      const claimRes = await fetch(`${baseUrl}/v1/pair/claim`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          secret: parsed.pair,
          device: deviceName.trim() || "Enxame Mobile",
          platform: Platform.OS,
          nonce,
        }),
      });
      const claim = await claimRes.json();
      if (!claimRes.ok) throw new Error(claim.message || claim.error || `HTTP ${claimRes.status}`);
      if (claim.code !== expectedCode) {
        throw new Error("Código HMAC-SHA256 divergente! Conexão abortada.");
      }
      setCode(claim.code);
      setStatus(`Aguardando aprovação em "${parsed.name}"…`);

      for (let i = 0; i < 80; i++) {
        await new Promise((r) => setTimeout(r, 1500));
        const pollRes = await fetch(`${baseUrl}/v1/pair/claim/${claim.requestId}`, {
          headers: { "X-Pair-Secret": parsed.pair },
        });
        const poll = await pollRes.json();
        if (poll.status === "approved" && poll.token) {
          await fetch(`${baseUrl}/v1/pair/claim/${claim.requestId}/ack`, {
            method: "POST",
            headers: { "X-Pair-Secret": parsed.pair },
          });
          await onConnected({ baseUrl, token: poll.token, mode: "paired" });
          return;
        }
        if (poll.status === "denied" || poll.status === "expired") {
          throw new Error(`Pareamento ${poll.status === "denied" ? "recusado" : "expirado"}.`);
        }
      }
      throw new Error("Tempo esgotado aguardando aprovação.");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <View style={styles.container}>
      <StatusBar style="light" translucent />
      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{
          paddingHorizontal: 20,
          paddingTop: Math.max(insets.top, 20) + 16,
          paddingBottom: Math.max(insets.bottom, 20) + 24,
          gap: 14,
        }}
      >
        <Text style={styles.brand}>Enxame</Text>
        <Text style={styles.muted}>
          Gerenciador de downloads e torrents distribuído na malha Tailscale/Headscale.
        </Text>

        {scanning ? (
          <View style={styles.cameraBox}>
            <CameraView
              style={{ flex: 1 }}
              barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
              onBarcodeScanned={({ data }) => {
                setScanning(false);
                setUri(data);
                void startPairing(data);
              }}
            />
            <Pressable style={[styles.smallBtn, { alignItems: "center" }]} onPress={() => setScanning(false)}>
              <Text style={styles.smallBtnText}>Cancelar câmera</Text>
            </Pressable>
          </View>
        ) : (
          <Pressable
            style={[styles.primaryBtn, { alignItems: "center" }]}
            onPress={async () => {
              if (!permission?.granted) {
                const res = await requestPermission();
                if (!res.granted) {
                  setError("Permissão de câmera necessária para ler o QR Code.");
                  return;
                }
              }
              setScanning(true);
            }}
          >
            <Text style={styles.primaryBtnText}>Parear com QR Code</Text>
          </Pressable>
        )}

        <Text style={styles.label}>Ou cole o link enxame://pair?v=2…</Text>
        <TextInput
          style={styles.input}
          placeholder="enxame://pair?v=2&name=HomeLab&pair=..."
          placeholderTextColor="#64748b"
          value={uri}
          onChangeText={setUri}
          autoCapitalize="none"
          autoCorrect={false}
        />
        <TextInput
          style={styles.input}
          placeholder="Nome deste aparelho"
          placeholderTextColor="#64748b"
          value={deviceName}
          onChangeText={setDeviceName}
        />
        <Pressable
          style={[styles.smallBtn, { alignItems: "center", paddingVertical: 11 }]}
          disabled={busy || !uri.trim()}
          onPress={() => void startPairing(uri)}
        >
          <Text style={styles.smallBtnText}>{busy ? "Pareando..." : "Iniciar Pareamento v2"}</Text>
        </Pressable>

        {code ? (
          <View style={styles.previewBox}>
            <Text style={styles.muted}>Confirme este código no servidor:</Text>
            <Text style={styles.codeDigits}>{formatCode(code)}</Text>
            <Text style={styles.muted}>{status}</Text>
          </View>
        ) : null}

        {error ? <Text style={{ color: "#ef4444", fontSize: 13 }}>{error}</Text> : null}

        <Pressable onPress={() => setShowAdv((v) => !v)}>
          <Text style={styles.advancedToggle}>
            {showAdv ? "▾ Ocultar Avançado" : "▸ Avançado (URL manual / Token)"}
          </Text>
        </Pressable>

        {showAdv && (
          <View style={{ gap: 8 }}>
            <TextInput
              style={styles.input}
              placeholder="https://servidor.exemplo:8640"
              placeholderTextColor="#64748b"
              value={manualUrl}
              onChangeText={setManualUrl}
              autoCapitalize="none"
            />
            <TextInput
              style={styles.input}
              placeholder="Bearer Token do aparelho"
              placeholderTextColor="#64748b"
              secureTextEntry
              value={manualToken}
              onChangeText={setManualToken}
              autoCapitalize="none"
            />
            <Pressable
              style={[styles.smallBtn, { alignItems: "center", paddingVertical: 10 }]}
              onPress={() => {
                if (!manualUrl.trim()) return;
                void onConnected({
                  baseUrl: manualUrl.trim().replace(/\/$/, ""),
                  token: manualToken.trim(),
                  mode: manualToken.trim() ? "paired" : "loopback",
                });
              }}
            >
              <Text style={styles.smallBtnText}>Conectar Manualmente</Text>
            </Pressable>
          </View>
        )}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: "#0f1217" },
  center: { flex: 1, backgroundColor: "#0f1217", alignItems: "center", justifyContent: "center" },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 16,
    paddingBottom: 14,
    backgroundColor: "#161b23",
    borderBottomWidth: 1,
    borderBottomColor: "#2a3342",
    gap: 12,
  },
  brand: { color: "#eef2f6", fontSize: 21, fontWeight: "700" },
  subBrand: { color: "#94a3b8", fontSize: 12.5, marginTop: 2 },
  body: { flex: 1 },
  scrollContent: { padding: 16, gap: 12, paddingBottom: 24 },
  queueHeader: { gap: 4, marginVertical: 4 },
  queueTitle: { color: "#f8fafc", fontSize: 23, fontWeight: "700", flexShrink: 1 },
  emptyQueue: {
    alignItems: "center", gap: 12, backgroundColor: "#161b23", padding: 24,
    borderRadius: 18, borderColor: "#2a3342", borderWidth: 1,
  },
  searchField: {
    flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12,
    backgroundColor: "#161b23", borderColor: "#2a3342", borderWidth: 1, borderRadius: 12,
  },
  searchInput: { flex: 1, color: "#eef2f6", fontSize: 14, minHeight: 46 },
  sourceIcon: {
    width: 42, height: 42, alignItems: "center", justifyContent: "center",
    backgroundColor: "rgba(245, 158, 11, 0.12)", borderRadius: 12,
  },
  detailChevron: { alignSelf: "center" },
  eventRow: { gap: 3, paddingTop: 10, borderTopWidth: 1, borderTopColor: "#2a3342" },
  sourceInput: { minHeight: 84, textAlignVertical: "top" },
  downloadPercent: { color: "#eef2f6", fontSize: 14, fontWeight: "700", fontVariant: ["tabular-nums"] },
  errorText: { color: "#fca5a5", fontSize: 13, lineHeight: 19 },
  card: {
    backgroundColor: "#161b23",
    borderColor: "#2a3342",
    borderWidth: 1,
    borderRadius: 14,
    padding: 14,
    gap: 10,
  },
  cardHeader: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: 10,
  },
  cardTitle: { color: "#eef2f6", fontSize: 15, fontWeight: "600", flex: 1, lineHeight: 20 },
  text: { color: "#eef2f6", fontSize: 13.5 },
  muted: { color: "#94a3b8", fontSize: 13, lineHeight: 19 },
  meta: { color: "#94a3b8", fontSize: 12.5, lineHeight: 17 },
  monoSmall: { color: "#f59e0b", fontSize: 11.5 },
  label: { color: "#94a3b8", fontSize: 12.5, fontWeight: "600" },
  pillWrap: {
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 8,
    alignSelf: "flex-start",
  },
  pillText: {
    fontSize: 11.5,
    fontWeight: "600",
  },
  row: { flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" },
  rowBetween: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  progressTrack: { height: 7, backgroundColor: "#1d232e", borderRadius: 999, overflow: "hidden" },
  progressFill: { height: "100%", borderRadius: 999 },
  primaryBtn: { backgroundColor: "#f59e0b", paddingHorizontal: 15, paddingVertical: 10, borderRadius: 10 },
  primaryBtnSm: { backgroundColor: "#f59e0b", paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8 },
  primaryBtnText: { color: "#111419", fontWeight: "700", fontSize: 13.5 },
  smallBtn: {
    backgroundColor: "#1d232e",
    borderColor: "#2a3342",
    borderWidth: 1,
    paddingHorizontal: 11,
    minHeight: 44,
    justifyContent: "center",
    paddingVertical: 7,
    borderRadius: 9,
  },
  smallBtnText: { color: "#eef2f6", fontSize: 12.5, fontWeight: "500" },
  input: {
    backgroundColor: "#1d232e",
    borderColor: "#2a3342",
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 11,
    color: "#eef2f6",
    fontSize: 14,
  },
  chipWrap: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  chip: {
    backgroundColor: "#1d232e",
    borderColor: "#2a3342",
    borderWidth: 1,
    paddingHorizontal: 12,
    minHeight: 44,
    justifyContent: "center",
    paddingVertical: 7,
    borderRadius: 999,
  },
  chipActive: { backgroundColor: "rgba(245, 158, 11, 0.16)", borderColor: "#f59e0b" },
  chipText: { color: "#94a3b8", fontSize: 12.5 },
  chipTextActive: { color: "#f59e0b", fontWeight: "700" },
  previewBox: {
    backgroundColor: "#1d232e",
    borderColor: "#f59e0b",
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
    gap: 6,
  },
  previewHeader: { color: "#f59e0b", fontSize: 11.5, fontWeight: "700" },
  codeDigits: { color: "#f59e0b", fontSize: 28, fontWeight: "800", letterSpacing: 4, textAlign: "center" },
  advancedToggle: { color: "#94a3b8", fontSize: 13, fontWeight: "600", paddingVertical: 4 },
  toast: { backgroundColor: "rgba(245, 158, 11, 0.16)", paddingHorizontal: 16, paddingVertical: 9 },
  toastText: { color: "#f59e0b", fontSize: 12.5, fontWeight: "600" },
  headerStatusPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    backgroundColor: "#1d232e",
    borderColor: "#2a3342",
    borderWidth: 1,
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 999,
  },
  statusDot: { width: 8, height: 8, borderRadius: 999 },
  headerStatusText: { color: "#cbd5e1", fontSize: 12, fontWeight: "600" },
  dockWrap: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    paddingHorizontal: 14,
  },
  dockBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    backgroundColor: "#171d27",
    borderColor: "#2d3748",
    borderWidth: 1,
    borderRadius: 24,
    paddingHorizontal: 8,
    paddingVertical: 7,
    shadowColor: "#000000",
    shadowOpacity: 0.45,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 8 },
    elevation: 14,
    gap: 4,
  },
  dockItem: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: 6,
    borderRadius: 16,
    gap: 3,
  },
  dockItemActive: {
    backgroundColor: "rgba(245, 158, 11, 0.14)",
  },
  iconBox: {
    position: "relative",
    width: 28,
    height: 24,
    alignItems: "center",
    justifyContent: "center",
  },
  badge: {
    position: "absolute",
    top: -4,
    right: -8,
    minWidth: 16,
    height: 16,
    paddingHorizontal: 4,
    borderRadius: 999,
    alignItems: "center",
    justifyContent: "center",
  },
  badgeText: {
    fontSize: 9.5,
    fontWeight: "800",
  },
  dockLabel: {
    color: "#8b9ab0",
    fontSize: 10.5,
    fontWeight: "600",
  },
  dockLabelActive: {
    color: "#f59e0b",
    fontWeight: "700",
  },
  dockFab: {
    width: 48,
    height: 48,
    borderRadius: 18,
    backgroundColor: "#f59e0b",
    alignItems: "center",
    justifyContent: "center",
    marginHorizontal: 4,
    shadowColor: "#f59e0b",
    shadowOpacity: 0.35,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 4 },
    elevation: 8,
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.72)",
    justifyContent: "flex-end",
  },
  modalCard: {
    backgroundColor: "#161b23",
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    borderColor: "#2a3342",
    borderWidth: 1,
    paddingHorizontal: 18,
    paddingTop: 18,
    maxHeight: "88%",
  },
  cameraBox: { height: 280, borderRadius: 12, overflow: "hidden", gap: 8 },
});
