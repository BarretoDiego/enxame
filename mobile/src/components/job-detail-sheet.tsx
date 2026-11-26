import React, { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Pressable, Text, TextInput, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import * as Clipboard from "expo-clipboard";
import { ApiError, suiteAppLabel, type JobDetails, type JobPatch, type JobRecord, type NodeRecord } from "../api";
import { diagnose, type Diagnosis, type RecoveryKind } from "../diagnostics";
import {
  bpsToKbpsInput,
  formatBytes,
  formatDateTime,
  formatEta,
  formatRelative,
  formatSpeed,
  parseKbps,
} from "../format";
import {
  ACTION_ICONS,
  ACTION_LABELS,
  CATEGORY_CHIPS,
  PRIORITIES,
  SOURCE_LABELS,
  STATE_LABELS,
  canApply,
  destinationLabel,
  etaSeconds,
  isFanoutAggregate,
  isTorrent,
  priorityOf,
  progressPct,
  stateColor,
  type JobAction,
} from "../jobs";
import { useTheme } from "../theme";
import { PriorityBadge } from "./priority-badge";
import { ProgressBar } from "./progress-bar";
import { Segmented } from "./segmented";
import { Sheet } from "./sheet";

interface Props {
  job: JobRecord | null;
  details: JobDetails | null;
  detailsError: string;
  nodesById: Map<string, NodeRecord>;
  busyAction?: JobAction;
  overlay?: React.ReactNode;
  onReload: () => void;
  onAction: (job: JobRecord, action: JobAction) => void;
  onRecovery: (job: JobRecord, kind: RecoveryKind) => void;
  onSave: (job: JobRecord, patch: JobPatch) => Promise<JobRecord>;
  onClose: () => void;
}

const SUITE_DESTINATION_HINTS: Record<string, string> = {
  matine: "Entregue na inbox do Matinê, que importa filmes e séries para a sala de projeção.",
  vitrola: "Entregue na inbox do Vitrola, que adiciona as faixas à biblioteca de música.",
  "lume-books": "Entregue na inbox do Lume Books, que cataloga livros e audiobooks.",
  "bau-drive": "Entregue na inbox do Baú Drive, com deduplicação e OCR.",
};

const DESTINATION_HINTS: Record<string, string> = {
  local: "Salvo na pasta de downloads do nó que baixou.",
  node: "Copiado para outro nó da malha quando terminar.",
  mount: "Gravado em uma pasta de rede montada no nó.",
  rclone: "Enviado pelo rclone para o remoto configurado.",
};

export function JobDetailSheet({
  job,
  details,
  detailsError,
  nodesById,
  busyAction,
  overlay,
  onReload,
  onAction,
  onRecovery,
  onSave,
  onClose,
}: Props) {
  const { c, s } = useTheme();
  if (!job) return <Sheet visible={false} title="" onClose={onClose}>{null}</Sheet>;
  const node = job.assignedNodeId ? nodesById.get(job.assignedNodeId) : undefined;
  const diagnosis = diagnose(job, node);
  const actions = (["pause", "resume", "retry", "cancel", "remove"] as JobAction[]).filter((a) => canApply(job, a));

  return (
    <Sheet
      visible
      tall
      title="Detalhes"
      subtitle={`${STATE_LABELS[job.state] ?? job.state} · ${SOURCE_LABELS[job.sourceType] ?? job.sourceType}`}
      onClose={onClose}
      maxHeight={0.95}
      overlay={overlay}
      footer={
        actions.length ? (
          <View style={[s.rowNoWrap, { gap: 8 }]}>
            {actions.map((action) => {
              const destructive = action === "cancel" || action === "remove";
              return (
                <Pressable
                  key={action}
                  accessibilityRole="button"
                  accessibilityLabel={ACTION_LABELS[action]}
                  accessibilityState={{ busy: busyAction === action, disabled: Boolean(busyAction) }}
                  disabled={Boolean(busyAction)}
                  onPress={() => onAction(job, action)}
                  style={[
                    action === actions[0] && !destructive ? s.primaryBtn : s.secondaryBtn,
                    { flex: 1, paddingHorizontal: 6, opacity: busyAction && busyAction !== action ? 0.5 : 1 },
                  ]}
                >
                  {busyAction === action ? (
                    <ActivityIndicator color={action === actions[0] && !destructive ? c.onAccent : c.accent} />
                  ) : (
                    <Ionicons
                      name={ACTION_ICONS[action]}
                      size={18}
                      color={action === actions[0] && !destructive ? c.onAccent : destructive ? c.danger : c.text}
                    />
                  )}
                  <Text
                    numberOfLines={1}
                    adjustsFontSizeToFit
                    style={
                      action === actions[0] && !destructive ? s.primaryBtnText : destructive ? s.dangerBtnText : s.secondaryBtnText
                    }
                  >
                    {ACTION_LABELS[action]}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : null
      }
    >
      <View style={{ gap: 8 }}>
        <Text selectable style={[s.text, { fontSize: 17, fontWeight: "700", lineHeight: 23 }]}>{job.name}</Text>
        <View style={s.row}>
          <View style={[s.pill, { backgroundColor: c.surface }]}>
            <View style={{ width: 7, height: 7, borderRadius: 999, backgroundColor: stateColor(job, c) }} />
            <Text style={[s.pillText, { color: c.text }]}>{STATE_LABELS[job.state] ?? job.state}</Text>
          </View>
          <PriorityBadge priority={priorityOf(job)} showNormal={job.priority !== undefined} />
          {job.category ? (
            <View style={[s.pill, { backgroundColor: c.surface }]}>
              <Text style={[s.pillText, { color: c.muted }]}>{job.category}</Text>
            </View>
          ) : null}
        </View>
      </View>

      {diagnosis ? <DiagnosisCard diagnosis={diagnosis} job={job} onRecovery={onRecovery} /> : null}

      <TransferCard job={job} />

      <NodeCard job={job} node={node} details={details} nodesById={nodesById} />

      <DestinationCard job={job} />

      <EditCard job={job} onSave={onSave} />

      <Timeline details={details} error={detailsError} onReload={onReload} />
    </Sheet>
  );
}

function Section({ title, icon, children, right }: { title: string; icon: React.ComponentProps<typeof Ionicons>["name"]; children: React.ReactNode; right?: React.ReactNode }) {
  const { c, s } = useTheme();
  return (
    <View style={s.card}>
      <View style={s.rowBetween}>
        <View style={[s.rowNoWrap, { flex: 1 }]}>
          <Ionicons name={icon} size={18} color={c.accentText} />
          <Text accessibilityRole="header" style={s.sectionTitle}>{title}</Text>
        </View>
        {right}
      </View>
      {children}
    </View>
  );
}

function Stat({ label, value, wide }: { label: string; value: string; wide?: boolean }) {
  const { s } = useTheme();
  return (
    <View accessible accessibilityLabel={`${label}: ${value}`} style={{ flexBasis: wide ? "100%" : "46%", flexGrow: 1, gap: 2 }}>
      <Text style={s.meta}>{label}</Text>
      <Text style={[s.text, s.num, { fontWeight: "700" }]}>{value}</Text>
    </View>
  );
}

function DiagnosisCard({ diagnosis, job, onRecovery }: { diagnosis: Diagnosis; job: JobRecord; onRecovery: (job: JobRecord, kind: RecoveryKind) => void }) {
  const { c, s } = useTheme();
  const [showRaw, setShowRaw] = useState(false);
  const danger = diagnosis.tone === "danger";
  const tint = danger ? c.danger : c.warning;
  return (
    <View
      accessibilityRole="alert"
      style={[s.card, { borderColor: tint, backgroundColor: danger ? c.dangerSoft : c.warningSoft }]}
    >
      <View style={[s.rowNoWrap, { alignItems: "flex-start" }]}>
        <Ionicons name={diagnosis.icon} size={22} color={tint} />
        <View style={{ flex: 1, gap: 4 }}>
          <Text style={[s.sectionTitle, { color: danger ? c.dangerText : c.text }]}>{diagnosis.title}</Text>
          <Text style={s.text}>{diagnosis.detail}</Text>
        </View>
      </View>
      {job.errorMsg ? (
        <>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: showRaw }}
            onPress={() => setShowRaw((v) => !v)}
            style={{ minHeight: 40, justifyContent: "center" }}
          >
            <Text style={[s.label, { color: c.muted }]}>{showRaw ? "Ocultar mensagem técnica" : "Ver mensagem técnica"}</Text>
          </Pressable>
          {showRaw ? <Text selectable style={s.mono}>{job.errorMsg}</Text> : null}
        </>
      ) : null}
      <View style={[s.rowNoWrap, { gap: 8 }]}>
        <Pressable
          accessibilityRole="button"
          style={[s.primaryBtn, { flex: 1 }]}
          onPress={() => onRecovery(job, diagnosis.primary.kind)}
        >
          <Text style={s.primaryBtnText} numberOfLines={2}>{diagnosis.primary.label}</Text>
        </Pressable>
        {diagnosis.secondary ? (
          <Pressable
            accessibilityRole="button"
            style={[s.secondaryBtn, { flex: 1 }]}
            onPress={() => onRecovery(job, diagnosis.secondary!.kind)}
          >
            <Text style={s.secondaryBtnText} numberOfLines={2}>{diagnosis.secondary.label}</Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

function TransferCard({ job }: { job: JobRecord }) {
  const { c, s } = useTheme();
  const pct = progressPct(job);
  const torrent = isTorrent(job);
  const eta = formatEta(etaSeconds(job));
  const maxRatio = job.maxSeedRatio ?? 0;
  const ratioPct = maxRatio > 0 ? Math.min(100, (job.seedRatio / maxRatio) * 100) : 0;
  return (
    <Section title="Transferência" icon="swap-vertical-outline">
      <View style={s.rowBetween}>
        <Text style={[s.num, { color: c.text, fontSize: 30, fontWeight: "800" }]}>{pct}%</Text>
        <Text style={[s.meta, s.num, { textAlign: "right", flexShrink: 1 }]}>
          {formatBytes(job.downloadedBytes)}
          {job.totalBytes > 0 ? ` de ${formatBytes(job.totalBytes)}` : " baixados"}
        </Text>
      </View>
      <ProgressBar value={pct} color={stateColor(job, c)} height={10} label="Progresso do download" />
      <View style={{ flexDirection: "row", flexWrap: "wrap", rowGap: 12, columnGap: 12, paddingTop: 4 }}>
        <Stat label="Download" value={job.downloadBps > 0 ? formatSpeed(job.downloadBps) : "—"} />
        <Stat label="Upload" value={job.uploadBps > 0 ? formatSpeed(job.uploadBps) : "—"} />
        <Stat label="Tempo restante" value={eta || (job.state === "completed" ? "Concluído" : "—")} />
        {torrent ? <Stat label="Pares conectados" value={String(job.peers || 0)} /> : null}
        {torrent && job.uploadedBytes !== undefined ? <Stat label="Enviado" value={formatBytes(job.uploadedBytes)} /> : null}
        {job.maxDownBps ? <Stat label="Limite de download" value={formatSpeed(job.maxDownBps)} /> : null}
        {job.maxUpBps ? <Stat label="Limite de upload" value={formatSpeed(job.maxUpBps)} /> : null}
        {job.createdAt ? <Stat label="Adicionado" value={formatDateTime(job.createdAt)} /> : null}
        {job.completedAt ? <Stat label="Concluído" value={formatDateTime(job.completedAt)} /> : null}
      </View>
      {torrent ? (
        <View style={{ gap: 6, paddingTop: 4 }}>
          <View style={s.rowBetween}>
            <Text style={s.meta}>Proporção de semeadura</Text>
            <Text style={[s.text, s.num, { fontWeight: "700" }]}>
              {job.seedRatio.toFixed(2)}
              {maxRatio > 0 ? ` de ${maxRatio.toFixed(2)}` : ""}
            </Text>
          </View>
          {maxRatio > 0 ? (
            <ProgressBar value={ratioPct} color={c.success} label="Proporção de semeadura em relação à meta" />
          ) : (
            <Text style={s.meta}>Sem meta: a semeadura para assim que o download termina.</Text>
          )}
        </View>
      ) : null}
    </Section>
  );
}

function NodeCard({ job, node, details, nodesById }: { job: JobRecord; node?: NodeRecord; details: JobDetails | null; nodesById: Map<string, NodeRecord> }) {
  const { c, s } = useTheme();
  const children = details?.children ?? [];
  const statusLabel = (n: NodeRecord) => (n.status === "online" ? "Online" : n.status === "drained" ? "Drenado" : "Offline");
  return (
    <Section title="Nó da malha" icon="server-outline">
      {node ? (
        <View style={{ gap: 6 }}>
          <View style={s.rowBetween}>
            <Text style={[s.text, { fontWeight: "700", flex: 1 }]}>{node.name}</Text>
            <View style={[s.pill, { backgroundColor: node.status === "online" ? c.successSoft : c.dangerSoft }]}>
              <View style={{ width: 7, height: 7, borderRadius: 999, backgroundColor: node.status === "online" ? c.success : c.danger }} />
              <Text style={[s.pillText, { color: node.status === "online" ? c.success : c.dangerText }]}>{statusLabel(node)}</Text>
            </View>
          </View>
          <Text style={[s.meta, s.num]}>
            {formatBytes(node.freeBytes)} livres de {formatBytes(node.totalBytes)} · motor {node.engine} · {node.activeJobs}/{node.maxConcurrent} downloads
          </Text>
        </View>
      ) : isFanoutAggregate(job) ? (
        <Text style={s.muted}>Distribuído para vários nós. Cada cópia aparece abaixo.</Text>
      ) : (
        <Text style={s.muted}>
          {job.state === "queued"
            ? "Aguardando vaga: o Enxame escolhe um nó assim que o limite de downloads simultâneos permitir."
            : "Ainda sem nó atribuído."}
        </Text>
      )}
      {children.length ? (
        <View style={{ gap: 8, paddingTop: 2 }}>
          {children.map((child) => {
            const childNode = child.assignedNodeId ? nodesById.get(child.assignedNodeId) : undefined;
            return (
              <View key={child.id} style={{ gap: 4 }}>
                <View style={s.rowBetween}>
                  <Text style={[s.text, { flex: 1 }]}>{childNode?.name ?? child.name}</Text>
                  <Text style={[s.meta, { color: stateColor(child, c) }]}>{STATE_LABELS[child.state] ?? child.state} · {progressPct(child)}%</Text>
                </View>
                <ProgressBar value={progressPct(child)} color={stateColor(child, c)} height={4} label={`Progresso em ${childNode?.name ?? child.name}`} />
              </View>
            );
          })}
        </View>
      ) : null}
    </Section>
  );
}

function CopyButton({ value, label }: { value: string; label: string }) {
  const { c, s } = useTheme();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={copied ? `${label} copiado` : `Copiar ${label}`}
      onPress={async () => {
        await Clipboard.setStringAsync(value);
        setCopied(true);
      }}
      style={({ pressed }) => [s.secondaryBtn, { minHeight: 44, paddingHorizontal: 12, backgroundColor: pressed ? c.surfaceStrong : c.surface }]}
    >
      <Ionicons name={copied ? "checkmark" : "copy-outline"} size={16} color={copied ? c.success : c.text} />
      <Text style={[s.secondaryBtnText, copied && { color: c.success }]}>{copied ? "Copiado" : "Copiar"}</Text>
    </Pressable>
  );
}

function CopyField({ label, value }: { label: string; value: string }) {
  const { s } = useTheme();
  return (
    <View style={{ gap: 6 }}>
      <View style={s.rowBetween}>
        <Text style={s.label}>{label}</Text>
        <CopyButton value={value} label={label.toLowerCase()} />
      </View>
      <Text selectable numberOfLines={4} style={s.mono}>{value}</Text>
    </View>
  );
}

function DestinationCard({ job }: { job: JobRecord }) {
  const { s } = useTheme();
  const suite = job.destType === "suite_inbox";
  return (
    <Section title="Destino e origem" icon="folder-outline">
      <View style={{ gap: 4 }}>
        <Text style={[s.text, { fontWeight: "700" }]}>
          {suite ? suiteAppLabel(job.suiteApp) || "Inbox da Suite" : destinationLabel(job.destType)}
        </Text>
        <Text style={s.meta}>
          {suite
            ? SUITE_DESTINATION_HINTS[job.suiteApp ?? ""] ?? "Entregue na inbox do app da Suite escolhido pelas regras."
            : DESTINATION_HINTS[job.destType] ?? "Destino definido pelas regras do controlador."}
          {job.destSubpath ? ` Subpasta: ${job.destSubpath}.` : ""}
        </Text>
      </View>
      {job.finalPath ? <CopyField label="Arquivo final" value={job.finalPath} /> : null}
      <CopyField label="Link de origem" value={job.sourceUri} />
      {job.sha256 ? <CopyField label="SHA-256" value={job.sha256} /> : null}
    </Section>
  );
}

function EditCard({ job, onSave }: { job: JobRecord; onSave: (job: JobRecord, patch: JobPatch) => Promise<JobRecord> }) {
  const { c, s } = useTheme();
  const editable = job.priority !== undefined;
  const torrent = isTorrent(job);
  const initial = () => ({
    priority: priorityOf(job),
    name: job.name,
    category: job.category ?? "",
    down: bpsToKbpsInput(job.maxDownBps),
    up: bpsToKbpsInput(job.maxUpBps),
    ratio: job.maxSeedRatio ? String(job.maxSeedRatio) : "",
  });
  const [form, setForm] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const loadedFor = useRef(job.id);

  useEffect(() => {
    if (loadedFor.current === job.id) return;
    loadedFor.current = job.id;
    setForm(initial());
    setMessage(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [job.id]);

  if (!editable) {
    return (
      <Section title="Ajustes deste download" icon="options-outline">
        <Text style={s.muted}>
          Prioridade, nome, categoria e limites por download exigem um controlador Enxame atualizado. Atualize o servidor para editar daqui.
        </Text>
      </Section>
    );
  }

  const down = parseKbps(form.down);
  const up = parseKbps(form.up);
  const ratioText = form.ratio.trim().replace(",", ".");
  const ratio = ratioText ? Number(ratioText) : 0;
  const ratioValid = Number.isFinite(ratio) && ratio >= 0 && ratio <= 100;
  const nameValid = form.name.trim().length > 0;

  const patch: JobPatch = {};
  if (form.priority !== priorityOf(job)) patch.priority = form.priority;
  if (form.name.trim() !== job.name) patch.name = form.name.trim();
  if (form.category !== (job.category ?? "")) patch.category = form.category;
  if (down !== null && down !== (job.maxDownBps ?? 0)) patch.maxDownBps = down;
  if (up !== null && up !== (job.maxUpBps ?? 0)) patch.maxUpBps = up;
  if (torrent && ratioValid && ratio !== (job.maxSeedRatio ?? 0)) patch.maxSeedRatio = ratio;
  const dirty = Object.keys(patch).length > 0;
  const valid = nameValid && down !== null && up !== null && (!torrent || ratioValid);

  async function save() {
    if (!dirty || !valid || saving) return;
    setSaving(true);
    setMessage(null);
    try {
      const updated = await onSave(job, patch);
      setForm({
        priority: priorityOf(updated),
        name: updated.name,
        category: updated.category ?? "",
        down: bpsToKbpsInput(updated.maxDownBps),
        up: bpsToKbpsInput(updated.maxUpBps),
        ratio: updated.maxSeedRatio ? String(updated.maxSeedRatio) : "",
      });
      setMessage({ text: "Alterações salvas.", error: false });
    } catch (error) {
      const status = error instanceof ApiError ? error.status : 0;
      setMessage({
        text:
          status === 404 || status === 405
            ? "Este controlador ainda não aceita edição de downloads. Atualize o Enxame no servidor."
            : `Não foi possível salvar: ${error instanceof Error ? error.message : String(error)}`,
        error: true,
      });
    } finally {
      setSaving(false);
    }
  }

  return (
    <Section title="Ajustes deste download" icon="options-outline">
      <Text style={s.label}>Prioridade</Text>
      <Segmented
        label="Prioridade"
        value={form.priority}
        disabled={saving}
        onChange={(priority) => setForm((f) => ({ ...f, priority }))}
        options={PRIORITIES.map((p) => ({ value: p.value, label: p.label, icon: p.icon }))}
      />
      <Text style={s.meta}>Downloads de prioridade alta saem da fila primeiro quando há limite de simultâneos.</Text>

      <Text style={s.label}>Nome</Text>
      <TextInput
        accessibilityLabel="Nome do download"
        style={[s.input, !nameValid && { borderColor: c.danger }]}
        editable={!saving}
        value={form.name}
        onChangeText={(name) => setForm((f) => ({ ...f, name }))}
      />

      <Text style={s.label}>Categoria</Text>
      <View style={s.chipWrap}>
        {CATEGORY_CHIPS.map((chip) => {
          const active = form.category === chip.id;
          return (
            <Pressable
              key={chip.id || "none"}
              accessibilityRole="radio"
              accessibilityState={{ checked: active }}
              disabled={saving}
              style={[s.chip, active && s.chipActive]}
              onPress={() => setForm((f) => ({ ...f, category: chip.id }))}
            >
              <Text style={[s.chipText, active && s.chipTextActive]}>{chip.id ? chip.label : "Sem categoria"}</Text>
            </Pressable>
          );
        })}
      </View>

      <View style={[s.rowNoWrap, { alignItems: "flex-start" }]}>
        <View style={{ flex: 1, gap: 6 }}>
          <Text style={s.label}>Download máx. (KB/s)</Text>
          <TextInput
            accessibilityLabel="Limite de download em kilobytes por segundo. Vazio para sem limite"
            style={[s.input, down === null && { borderColor: c.danger }]}
            editable={!saving}
            keyboardType="number-pad"
            placeholder="Sem limite"
            placeholderTextColor={c.subtle}
            value={form.down}
            onChangeText={(value) => setForm((f) => ({ ...f, down: value }))}
          />
        </View>
        <View style={{ flex: 1, gap: 6 }}>
          <Text style={s.label}>Upload máx. (KB/s)</Text>
          <TextInput
            accessibilityLabel="Limite de upload em kilobytes por segundo. Vazio para sem limite"
            style={[s.input, up === null && { borderColor: c.danger }]}
            editable={!saving}
            keyboardType="number-pad"
            placeholder="Sem limite"
            placeholderTextColor={c.subtle}
            value={form.up}
            onChangeText={(value) => setForm((f) => ({ ...f, up: value }))}
          />
        </View>
      </View>

      {torrent ? (
        <View style={{ gap: 6 }}>
          <Text style={s.label}>Meta de proporção de semeadura</Text>
          <TextInput
            accessibilityLabel="Meta de proporção de semeadura. Vazio ou zero para não semear"
            style={[s.input, !ratioValid && { borderColor: c.danger }]}
            editable={!saving}
            keyboardType="decimal-pad"
            placeholder="Ex.: 1,5 (vazio = não semear)"
            placeholderTextColor={c.subtle}
            value={form.ratio}
            onChangeText={(value) => setForm((f) => ({ ...f, ratio: value }))}
          />
          {!ratioValid ? <Text style={s.errorText}>Use um número entre 0 e 100.</Text> : null}
        </View>
      ) : null}

      {message ? (
        <Text accessibilityLiveRegion="polite" selectable style={message.error ? s.errorText : [s.meta, { color: c.success }]}>
          {message.text}
        </Text>
      ) : null}

      <View style={[s.rowNoWrap, { gap: 8 }]}>
        {dirty ? (
          <Pressable
            accessibilityRole="button"
            disabled={saving}
            style={[s.secondaryBtn, { flex: 1 }]}
            onPress={() => {
              setForm(initial());
              setMessage(null);
            }}
          >
            <Text style={s.secondaryBtnText}>Descartar</Text>
          </Pressable>
        ) : null}
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ disabled: !dirty || !valid || saving, busy: saving }}
          disabled={!dirty || !valid || saving}
          style={[s.primaryBtn, { flex: 1, opacity: !dirty || !valid || saving ? 0.5 : 1 }]}
          onPress={() => void save()}
        >
          {saving ? <ActivityIndicator color={c.onAccent} /> : null}
          <Text style={s.primaryBtnText}>{saving ? "Salvando…" : dirty ? "Salvar alterações" : "Sem alterações"}</Text>
        </Pressable>
      </View>
    </Section>
  );
}

function Timeline({ details, error, onReload }: { details: JobDetails | null; error: string; onReload: () => void }) {
  const { c, s } = useTheme();
  const events = [...(details?.events ?? [])].sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
  );
  return (
    <Section
      title="Histórico"
      icon="list-outline"
      right={
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Atualizar histórico"
          onPress={onReload}
          style={({ pressed }) => [s.iconBtn, { width: 44, height: 44, backgroundColor: pressed ? c.surfaceStrong : c.surface }]}
        >
          <Ionicons name="refresh" size={18} color={c.text} />
        </Pressable>
      }
    >
      {error ? (
        <Pressable accessibilityRole="button" onPress={onReload} style={{ minHeight: 44, justifyContent: "center" }}>
          <Text selectable style={s.errorText}>{error} Toque para tentar de novo.</Text>
        </Pressable>
      ) : !details ? (
        <ActivityIndicator accessibilityLabel="Carregando histórico" color={c.accent} />
      ) : events.length ? (
        <View>
          {events.map((event, index) => {
            const last = index === events.length - 1;
            const failed = event.state === "failed";
            return (
              <View key={event.id} style={{ flexDirection: "row", gap: 12 }}>
                <View style={{ alignItems: "center", width: 14 }}>
                  <View
                    style={{
                      width: 12,
                      height: 12,
                      borderRadius: 999,
                      marginTop: 4,
                      backgroundColor: index === 0 ? (failed ? c.danger : c.accent) : c.surfaceStrong,
                      borderColor: failed ? c.danger : c.border,
                      borderWidth: 2,
                    }}
                  />
                  {!last ? <View style={{ flex: 1, width: 2, backgroundColor: c.border, marginVertical: 2 }} /> : null}
                </View>
                <View style={{ flex: 1, gap: 2, paddingBottom: last ? 0 : 14 }} accessible>
                  <Text style={[s.text, { fontWeight: "600" }, failed && { color: c.dangerText }]}>
                    {STATE_LABELS[event.state] ?? event.state}
                  </Text>
                  {event.message ? <Text selectable style={s.meta}>{event.message}</Text> : null}
                  <Text style={[s.meta, { color: c.subtle }]}>
                    {formatRelative(event.createdAt)} · {formatDateTime(event.createdAt)}
                  </Text>
                </View>
              </View>
            );
          })}
        </View>
      ) : (
        <Text style={s.meta}>Nenhum evento registrado ainda.</Text>
      )}
    </Section>
  );
}
