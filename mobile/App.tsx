import "react-native-url-polyfill/auto";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  Modal,
  Platform,
  Pressable,
  RefreshControl,
  SafeAreaView,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { StatusBar } from "expo-status-bar";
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
    const text = (await Clipboard.getStringAsync()).trim();
    if (text) setSourceUri(text);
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
      <SafeAreaView style={styles.center}>
        <StatusBar style="light" />
        <ActivityIndicator color="#f59e0b" />
      </SafeAreaView>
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

  return (
    <SafeAreaView style={styles.container}>
      <StatusBar style="light" />
      <View style={styles.header}>
        <View>
          <Text style={styles.brand}>Enxame</Text>
          <Text style={styles.subBrand}>{nodes.filter((n) => n.status === "online").length} nó(s) online</Text>
        </View>
        <Pressable
          style={styles.primaryBtn}
          onPress={() => {
            setShowAdd(true);
            void pasteClipboard();
          }}
        >
          <Text style={styles.primaryBtnText}>+ Baixar</Text>
        </Pressable>
      </View>

      {toast ? (
        <Pressable style={styles.toast} onPress={() => setToast("")}>
          <Text style={styles.toastText}>{toast}</Text>
        </Pressable>
      ) : null}

      <ScrollView
        style={styles.body}
        contentContainerStyle={{ padding: 14, gap: 10, paddingBottom: 32 }}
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
              return (
                <View key={job.id} style={styles.card}>
                  <View style={styles.rowBetween}>
                    <Text style={styles.cardTitle} numberOfLines={2}>{job.name}</Text>
                    <Text style={styles.pill}>{job.state}</Text>
                  </View>
                  <View style={styles.progressTrack}>
                    <View
                      style={[
                        styles.progressFill,
                        {
                          width: `${pct}%`,
                          backgroundColor:
                            job.state === "completed" ? "#10b981" : job.state === "failed" ? "#ef4444" : "#f59e0b",
                        },
                      ]}
                    />
                  </View>
                  <Text style={styles.meta}>
                    {pct}% · {formatBytes(job.downloadedBytes)} / {formatBytes(job.totalBytes)}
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
              <View style={styles.rowBetween}>
                <Text style={styles.cardTitle}>{n.name}</Text>
                <Text style={[styles.pill, { color: n.status === "online" ? "#10b981" : "#ef4444" }]}>{n.status}</Text>
              </View>
              <Text style={styles.meta}>
                motor: {n.engine} · livre: {formatBytes(n.freeBytes)} / {formatBytes(n.totalBytes)}
              </Text>
              <Text style={styles.meta}>jobs: {n.activeJobs}/{n.maxConcurrent}</Text>
              <Pressable style={styles.smallBtn} onPress={() => api.refreshNode(n.id).then(refreshAll)}>
                <Text style={styles.smallBtnText}>Sondar agora</Text>
              </Pressable>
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
                <View style={styles.rowBetween}>
                  <Text style={styles.cardTitle}>{r.name}</Text>
                  <Pressable onPress={() => api.deleteRule(r.id).then(refreshAll)}>
                    <Text style={{ color: "#ef4444", fontSize: 12 }}>Excluir</Text>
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

      <View style={styles.tabBar}>
        {(
          [
            ["queue", `Fila (${jobs.length})`],
            ["nodes", `Nós (${nodes.length})`],
            ["rules", `Regras (${rules.length})`],
            ["settings", "Ajustes"],
          ] as Array<[Tab, string]>
        ).map(([k, label]) => (
          <Pressable key={k} style={styles.tabItem} onPress={() => setTab(k)}>
            <Text style={[styles.tabLabel, tab === k && styles.tabLabelActive]}>{label}</Text>
          </Pressable>
        ))}
      </View>

      <Modal visible={showAdd} animationType="slide" transparent onRequestClose={() => setShowAdd(false)}>
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <View style={styles.rowBetween}>
              <Text style={styles.cardTitle}>Novo Download</Text>
              <Pressable onPress={() => setShowAdd(false)}>
                <Text style={styles.muted}>Fechar</Text>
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
                <Text style={styles.cardTitle} numberOfLines={2}>{preview.name}</Text>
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
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
}

function PairingFlow({
  initialUri,
  onConnected,
}: {
  initialUri: string;
  onConnected: (s: SessionConfig) => Promise<void>;
}) {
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
    <SafeAreaView style={styles.container}>
      <StatusBar style="light" />
      <ScrollView contentContainerStyle={{ padding: 22, gap: 14 }}>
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
            <Pressable style={styles.smallBtn} onPress={() => setScanning(false)}>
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
    </SafeAreaView>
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
    paddingVertical: 12,
    backgroundColor: "#161b23",
    borderBottomWidth: 1,
    borderBottomColor: "#2a3342",
  },
  brand: { color: "#eef2f6", fontSize: 20, fontWeight: "700" },
  subBrand: { color: "#94a3b8", fontSize: 12 },
  body: { flex: 1 },
  card: {
    backgroundColor: "#161b23",
    borderColor: "#2a3342",
    borderWidth: 1,
    borderRadius: 12,
    padding: 14,
    gap: 8,
  },
  cardTitle: { color: "#eef2f6", fontSize: 15, fontWeight: "600", flexShrink: 1 },
  text: { color: "#eef2f6", fontSize: 13.5 },
  muted: { color: "#94a3b8", fontSize: 13 },
  meta: { color: "#94a3b8", fontSize: 12 },
  monoSmall: { color: "#f59e0b", fontSize: 11 },
  label: { color: "#94a3b8", fontSize: 12, fontWeight: "600" },
  pill: {
    color: "#f59e0b",
    backgroundColor: "rgba(245, 158, 11, 0.14)",
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
    fontSize: 11,
    overflow: "hidden",
  },
  row: { flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" },
  rowBetween: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  progressTrack: { height: 7, backgroundColor: "#1d232e", borderRadius: 999, overflow: "hidden" },
  progressFill: { height: "100%", borderRadius: 999 },
  primaryBtn: { backgroundColor: "#f59e0b", paddingHorizontal: 14, paddingVertical: 10, borderRadius: 10 },
  primaryBtnSm: { backgroundColor: "#f59e0b", paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8 },
  primaryBtnText: { color: "#111419", fontWeight: "700", fontSize: 13.5 },
  smallBtn: {
    backgroundColor: "#1d232e",
    borderColor: "#2a3342",
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
  },
  smallBtnText: { color: "#eef2f6", fontSize: 12.5, fontWeight: "500" },
  input: {
    backgroundColor: "#1d232e",
    borderColor: "#2a3342",
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    color: "#eef2f6",
    fontSize: 13.5,
  },
  chipWrap: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  chip: {
    backgroundColor: "#1d232e",
    borderColor: "#2a3342",
    borderWidth: 1,
    paddingHorizontal: 11,
    paddingVertical: 6,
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
    gap: 4,
  },
  previewHeader: { color: "#f59e0b", fontSize: 11.5, fontWeight: "700" },
  codeDigits: { color: "#f59e0b", fontSize: 28, fontWeight: "800", letterSpacing: 4, textAlign: "center" },
  advancedToggle: { color: "#94a3b8", fontSize: 13, fontWeight: "600", paddingVertical: 4 },
  toast: { backgroundColor: "rgba(245, 158, 11, 0.16)", paddingHorizontal: 14, paddingVertical: 8 },
  toastText: { color: "#f59e0b", fontSize: 12.5, fontWeight: "600" },
  tabBar: {
    flexDirection: "row",
    backgroundColor: "#161b23",
    borderTopWidth: 1,
    borderTopColor: "#2a3342",
    paddingVertical: 10,
  },
  tabItem: { flex: 1, alignItems: "center" },
  tabLabel: { color: "#94a3b8", fontSize: 12.5, fontWeight: "600" },
  tabLabelActive: { color: "#f59e0b" },
  modalBackdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.7)",
    justifyContent: "flex-end",
  },
  modalCard: {
    backgroundColor: "#161b23",
    borderTopLeftRadius: 18,
    borderTopRightRadius: 18,
    borderColor: "#2a3342",
    borderWidth: 1,
    padding: 18,
    gap: 12,
  },
  cameraBox: { height: 280, borderRadius: 12, overflow: "hidden", gap: 8 },
});
