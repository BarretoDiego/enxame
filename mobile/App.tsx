import "react-native-url-polyfill/auto";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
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

  // Add download modal state
  const [showAdd, setShowAdd] = useState(false);
  const [sourceUri, setSourceUri] = useState("");
  const [category, setCategory] = useState("");
  const [showAddAdvanced, setShowAddAdvanced] = useState(false);
  const [nameOverride, setNameOverride] = useState("");
  const [destSubpath, setDestSubpath] = useState("");
  const [preview, setPreview] = useState<JobInspection | null>(null);
  const [submitting, setSubmitting] = useState(false);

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
        setSourceUri(raw);
        setShowAdd(true);
      }
    }
    Linking.getInitialURL().then(handleUrl).catch(() => {});
    const sub = Linking.addEventListener("url", (ev) => handleUrl(ev.url));
    return () => sub.remove();
  }, []);

  const refreshAll = useCallback(async () => {
    if (!api) return;
    setRefreshing(true);
    try {
      const [j, n, r] = await Promise.all([api.listJobs(), api.listNodes(), api.listRules()]);
      setJobs(j.jobs || []);
      setNodes(n.nodes || []);
      setRules(r.rules || []);
      try {
        const [p, d] = await Promise.all([api.listPendingClaims(), api.listDevices()]);
        setPendingClaims(p.pending || []);
        setDevices(d.devices || []);
      } catch {
        // non-owner
      }
    } catch (e) {
      setToast(e instanceof Error ? e.message : String(e));
    } finally {
      setRefreshing(false);
    }
  }, [api]);

  useEffect(() => {
    if (!api) return;
    void refreshAll();
    const timer = setInterval(() => void refreshAll(), 5000);
    return () => clearInterval(timer);
  }, [api, refreshAll]);

  // Live auto-fill preview via /v1/jobs/inspect
  useEffect(() => {
    if (!api || !showAdd) return;
    const trimmed = sourceUri.trim();
    if (!trimmed) {
      setPreview(null);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const payload: Record<string, unknown> = { sourceUri: trimmed };
        if (category) payload.category = category;
        if (nameOverride.trim()) payload.name = nameOverride.trim();
        if (destSubpath.trim()) payload.destSubpath = destSubpath.trim();
        const ins = await api.inspectJob(payload);
        if (!cancelled) setPreview(ins);
      } catch {
        if (!cancelled) setPreview(null);
      }
    }, 220);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [api, showAdd, sourceUri, category, nameOverride, destSubpath]);

  async function pasteClipboard() {
    try {
      const text = (await Clipboard.getStringAsync()).trim();
      if (text) setSourceUri(text);
    } catch {
      // ignore clipboard restrictions
    }
  }

  async function submitDownload() {
    if (!api || !sourceUri.trim()) return;
    setSubmitting(true);
    try {
      const payload: Record<string, unknown> = { sourceUri: sourceUri.trim() };
      if (category) payload.category = category;
      if (nameOverride.trim()) payload.name = nameOverride.trim();
      if (destSubpath.trim()) payload.destSubpath = destSubpath.trim();
      const res = await api.createJob(payload);
      setSourceUri("");
      setCategory("");
      setNameOverride("");
      setDestSubpath("");
      setPreview(null);
      setShowAdd(false);
      setToast(`Adicionado: ${res.job.name}`);
      await refreshAll();
    } catch (e) {
      setToast(e instanceof Error ? e.message : String(e));
    } finally {
      setSubmitting(false);
    }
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

  const nodeNames = new Map(nodes.map((n) => [n.id, n.name]));
  const onlineCount = nodes.filter((n) => n.status === "online").length;
  const totalDownBps = jobs.reduce((acc, j) => acc + (j.downloadBps || 0), 0);
  const activeJobsCount = jobs.filter((j) => !["completed", "failed", "cancelled"].includes(j.state)).length;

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
      badge: activeJobsCount > 0 ? activeJobsCount : jobs.length,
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
            {onlineCount} nó(s) online
            {totalDownBps > 0 ? ` · ↓ ${formatBytes(totalDownBps)}/s` : ""}
          </Text>
        </View>
        <View style={styles.headerStatusPill}>
          <View style={[styles.statusDot, { backgroundColor: onlineCount > 0 ? "#10b981" : "#ef4444" }]} />
          <Text style={styles.headerStatusText}>{onlineCount > 0 ? "Malha ativa" : "Offline"}</Text>
        </View>
      </View>

      {toast ? (
        <Pressable style={styles.toast} onPress={() => setToast("")}>
          <Text style={styles.toastText}>{toast}</Text>
        </Pressable>
      ) : null}

      <ScrollView
        style={styles.body}
        contentContainerStyle={[styles.scrollContent, { paddingBottom: Math.max(insets.bottom, 12) + 104 }]}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refreshAll} tintColor="#f59e0b" />}
      >
        {tab === "queue" && (
          <>
            {jobs.length === 0 && (
              <View style={styles.card}>
                <Text style={styles.muted}>
                  Nenhum download na fila. Toque em "+ Baixar" ou abra qualquer link magnet: no Android — tipo, nome,
                  categoria e destino são preenchidos automaticamente.
                </Text>
              </View>
            )}
            {jobs.map((job) => {
              const pct = Math.round((job.progress || 0) * 100);
              const badgeColor =
                job.state === "completed" ? "#10b981" : job.state === "failed" ? "#ef4444" : "#f59e0b";
              const badgeBg =
                job.state === "completed"
                  ? "rgba(16, 185, 129, 0.14)"
                  : job.state === "failed"
                    ? "rgba(239, 68, 68, 0.14)"
                    : "rgba(245, 158, 11, 0.14)";
              return (
                <View key={job.id} style={styles.card}>
                  <View style={styles.cardHeader}>
                    <Text style={styles.cardTitle}>{job.name}</Text>
                    <View style={[styles.pillWrap, { backgroundColor: badgeBg }]}>
                      <Text style={[styles.pillText, { color: badgeColor }]}>{job.state}</Text>
                    </View>
                  </View>
                  <View style={styles.progressTrack}>
                    <View
                      style={[
                        styles.progressFill,
                        { width: `${Math.min(100, Math.max(0, pct))}%`, backgroundColor: badgeColor },
                      ]}
                    />
                  </View>
                  <Text style={styles.meta}>
                    {pct}% · {formatBytes(job.downloadedBytes)} / {formatBytes(job.totalBytes)}
                    {job.downloadBps > 0 ? ` · ↓ ${formatBytes(job.downloadBps)}/s` : ""}
                    {job.assignedNodeId ? ` · nó ${nodeNames.get(job.assignedNodeId) || job.assignedNodeId}` : ""}
                    {job.destType === "suite_inbox" ? ` · ${suiteAppLabel(job.suiteApp)}` : ` · ${job.destType}`}
                  </Text>
                  <View style={styles.row}>
                    {job.state === "downloading" && (
                      <Pressable style={styles.smallBtn} onPress={() => api.pauseJob(job.id).then(refreshAll)}>
                        <Text style={styles.smallBtnText}>Pausar</Text>
                      </Pressable>
                    )}
                    {(job.state === "paused" || job.state === "failed") && (
                      <Pressable style={styles.smallBtn} onPress={() => api.resumeJob(job.id).then(refreshAll)}>
                        <Text style={styles.smallBtnText}>Retomar</Text>
                      </Pressable>
                    )}
                    {!["completed", "cancelled", "failed"].includes(job.state) && (
                      <Pressable style={styles.smallBtn} onPress={() => api.cancelJob(job.id).then(refreshAll)}>
                        <Text style={[styles.smallBtnText, { color: "#ef4444" }]}>Cancelar</Text>
                      </Pressable>
                    )}
                    <Pressable style={styles.smallBtn} onPress={() => api.deleteJob(job.id).then(refreshAll)}>
                      <Text style={styles.smallBtnText}>Remover</Text>
                    </Pressable>
                  </View>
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
                <Pressable style={styles.smallBtn} onPress={() => api.refreshNode(n.id).then(refreshAll)}>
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
                  <Pressable style={styles.smallBtn} onPress={() => api.deleteRule(r.id).then(refreshAll)}>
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
                    <Pressable style={styles.smallBtn} onPress={() => api.denyClaim(p.requestId).then(refreshAll)}>
                      <Text style={{ color: "#ef4444", fontSize: 12 }}>Recusar</Text>
                    </Pressable>
                    <Pressable style={styles.primaryBtnSm} onPress={() => api.approveClaim(p.requestId).then(refreshAll)}>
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
            onPress={() => {
              setShowAdd(true);
              void pasteClipboard();
            }}
          >
            <Ionicons name="add" size={26} color="#111419" />
          </Pressable>

          {navItems.slice(2).map((item) => {
            const active = tab === item.key;
            return (
              <Pressable
                key={item.key}
                style={[styles.dockItem, active && styles.dockItemActive]}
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

      <Modal visible={showAdd} animationType="slide" transparent onRequestClose={() => setShowAdd(false)}>
        <KeyboardAvoidingView
          style={styles.modalBackdrop}
          behavior={Platform.OS === "ios" ? "padding" : "height"}
        >
          <View style={[styles.modalCard, { paddingBottom: Math.max(insets.bottom, 16) + 12 }]}>
            <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: 12 }}>
              <View style={styles.rowBetween}>
                <Text style={styles.cardTitle}>Novo Download</Text>
                <Pressable style={styles.smallBtn} onPress={() => setShowAdd(false)}>
                  <Text style={styles.smallBtnText}>Fechar</Text>
                </Pressable>
              </View>

              <View style={styles.rowBetween}>
                <Text style={styles.label}>Magnet, URL HTTP ou vídeo</Text>
                <Pressable style={styles.smallBtn} onPress={pasteClipboard}>
                  <Text style={styles.smallBtnText}>Colar</Text>
                </Pressable>
              </View>
              <TextInput
                style={styles.input}
                placeholder="magnet:?xt=urn:btih:... ou https://..."
                placeholderTextColor="#64748b"
                value={sourceUri}
                onChangeText={setSourceUri}
                autoCapitalize="none"
                autoCorrect={false}
              />

              <Text style={styles.label}>Categoria (auto por padrão)</Text>
              <View style={styles.chipWrap}>
                {CATEGORY_CHIPS.map((c) => (
                  <Pressable
                    key={c.id || "auto"}
                    style={[styles.chip, category === c.id && styles.chipActive]}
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
                  {showAddAdvanced ? "▾ Ocultar Avançado" : "▸ Avançado (nome, subpasta)"}
                </Text>
              </Pressable>

              {showAddAdvanced && (
                <View style={{ gap: 8 }}>
                  <TextInput
                    style={styles.input}
                    placeholder="Nome personalizado (opcional)"
                    placeholderTextColor="#64748b"
                    value={nameOverride}
                    onChangeText={setNameOverride}
                  />
                  <TextInput
                    style={styles.input}
                    placeholder="Subpasta de destino (opcional)"
                    placeholderTextColor="#64748b"
                    value={destSubpath}
                    onChangeText={setDestSubpath}
                    autoCapitalize="none"
                  />
                </View>
              )}

              <Pressable
                style={[styles.primaryBtn, { alignItems: "center", opacity: submitting || !sourceUri.trim() ? 0.5 : 1 }]}
                disabled={submitting || !sourceUri.trim()}
                onPress={submitDownload}
              >
                <Text style={styles.primaryBtnText}>{submitting ? "Enviando..." : "Baixar Agora"}</Text>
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
  scrollContent: { padding: 14, gap: 12, paddingBottom: 24 },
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
