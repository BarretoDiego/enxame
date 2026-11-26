import React, { memo } from "react";
import { ActivityIndicator, Pressable, Text, View, type AccessibilityActionEvent } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import type { JobRecord } from "../api";
import { formatBytes, formatEta, formatSpeed } from "../format";
import {
  ACTION_ICONS,
  ACTION_LABELS,
  SOURCE_ICONS,
  SOURCE_LABELS,
  STATE_LABELS,
  destinationLabel,
  etaSeconds,
  isFanoutAggregate,
  isTorrent,
  primaryAction,
  priorityOf,
  progressPct,
  stateColor,
  type JobAction,
} from "../jobs";
import { useTheme } from "../theme";
import { ProgressBar } from "./progress-bar";
import { PriorityBadge } from "./priority-badge";

export interface JobRowProps {
  job: JobRecord;
  nodeName?: string;
  nodeOffline: boolean;
  problem?: string;
  selected: boolean;
  selecting: boolean;
  busy: boolean;
  onOpen: (job: JobRecord) => void;
  onToggleSelect: (id: string) => void;
  onQuickAction: (job: JobRecord, action: JobAction) => void;
  onMenu: (job: JobRecord) => void;
}

function JobRowBase({
  job,
  nodeName,
  nodeOffline,
  problem,
  selected,
  selecting,
  busy,
  onOpen,
  onToggleSelect,
  onQuickAction,
  onMenu,
}: JobRowProps) {
  const { c, s } = useTheme();
  const pct = progressPct(job);
  const color = stateColor(job, c);
  const stateLabel = STATE_LABELS[job.state] ?? job.state;
  const eta = formatEta(etaSeconds(job));
  const quick = selecting ? null : primaryAction(job);
  const priority = priorityOf(job);
  const aggregate = isFanoutAggregate(job);

  const summary = [
    job.name,
    stateLabel,
    `${pct}%`,
    priority === 1 ? "prioridade alta" : priority === -1 ? "prioridade baixa" : "",
    job.downloadBps > 0 ? `baixando a ${formatSpeed(job.downloadBps)}` : "",
    eta ? `faltam ${eta}` : "",
    problem ?? "",
  ].filter(Boolean).join(", ");

  const onAction = (event: AccessibilityActionEvent) => {
    switch (event.nativeEvent.actionName) {
      case "activate":
        if (selecting) onToggleSelect(job.id);
        else onOpen(job);
        break;
      case "longpress":
      case "select":
        onToggleSelect(job.id);
        break;
      case "menu":
        onMenu(job);
        break;
      case "quick":
        if (quick) onQuickAction(job, quick);
        break;
    }
  };

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={summary}
      accessibilityHint={selecting ? "Toque para marcar ou desmarcar" : "Toque para ver detalhes. Toque longo para selecionar vários."}
      accessibilityState={{ selected, busy }}
      accessibilityActions={[
        { name: "activate" },
        { name: "longpress", label: selected ? "Desmarcar" : "Selecionar" },
        { name: "menu", label: "Mais ações" },
        ...(quick ? [{ name: "quick", label: ACTION_LABELS[quick] }] : []),
      ]}
      onAccessibilityAction={onAction}
      delayLongPress={320}
      onLongPress={() => onToggleSelect(job.id)}
      onPress={() => (selecting ? onToggleSelect(job.id) : onOpen(job))}
      style={({ pressed }) => [
        s.card,
        { gap: 9, paddingRight: 6 },
        selected && { borderColor: c.accent, backgroundColor: c.accentSoft },
        pressed && !selected && { backgroundColor: c.surface },
      ]}
    >
      <View style={[s.rowNoWrap, { alignItems: "flex-start" }]}>
        {selecting ? (
          <View
            style={{
              width: 42,
              height: 42,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Ionicons
              name={selected ? "checkmark-circle" : "ellipse-outline"}
              size={28}
              color={selected ? c.accent : c.subtle}
            />
          </View>
        ) : (
          <View
            style={{
              width: 42,
              height: 42,
              borderRadius: 12,
              borderCurve: "continuous",
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: c.accentSoft,
            }}
          >
            <Ionicons name={SOURCE_ICONS[job.sourceType] ?? "document-outline"} size={19} color={c.accentText} />
          </View>
        )}
        <View style={{ flex: 1, gap: 4, paddingTop: 1 }}>
          <Text style={s.cardTitle}>{job.name}</Text>
          <View style={s.row}>
            <PriorityBadge priority={priority} />
            <Text style={s.meta}>
              {SOURCE_LABELS[job.sourceType] ?? job.sourceType}
              {job.category ? ` · ${job.category}` : ""}
            </Text>
          </View>
        </View>
        {busy ? (
          <View style={s.iconBtn}>
            <ActivityIndicator accessibilityLabel="Atualizando download" color={c.accent} />
          </View>
        ) : quick ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${ACTION_LABELS[quick]} ${job.name}`}
            onPress={() => onQuickAction(job, quick)}
            style={({ pressed }) => [s.iconBtn, { backgroundColor: pressed ? c.surfaceStrong : c.surface }]}
          >
            <Ionicons name={ACTION_ICONS[quick]} size={20} color={c.text} />
          </Pressable>
        ) : null}
        {!selecting ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Mais ações para ${job.name}`}
            onPress={() => onMenu(job)}
            style={({ pressed }) => [s.iconBtn, { width: 40, backgroundColor: pressed ? c.surfaceStrong : "transparent" }]}
          >
            <Ionicons name="ellipsis-vertical" size={19} color={c.muted} />
          </Pressable>
        ) : null}
      </View>

      <View style={[s.rowBetween, { paddingRight: 8 }]}>
        <Text style={[s.pillText, { color }]}>{stateLabel}</Text>
        <Text style={[s.text, s.num, { fontWeight: "700", fontSize: 13.5 }]}>{pct}%</Text>
      </View>
      <View style={{ paddingRight: 8 }}>
        <ProgressBar value={pct} color={color} />
      </View>
      <View style={[s.row, { columnGap: 12, rowGap: 2, paddingRight: 8 }]}>
        <Text style={[s.meta, s.num]}>
          {formatBytes(job.downloadedBytes)}
          {job.totalBytes > 0 ? ` de ${formatBytes(job.totalBytes)}` : ""}
        </Text>
        {job.downloadBps > 0 ? <Text style={[s.meta, s.num]}>↓ {formatSpeed(job.downloadBps)}</Text> : null}
        {job.uploadBps > 0 ? <Text style={[s.meta, s.num]}>↑ {formatSpeed(job.uploadBps)}</Text> : null}
        {eta ? <Text style={[s.meta, s.num]}>{eta}</Text> : null}
        {isTorrent(job) && job.peers > 0 ? <Text style={[s.meta, s.num]}>{job.peers} pares</Text> : null}
      </View>
      <View style={[s.row, { paddingRight: 8 }]}>
        <Text style={s.meta}>{destinationLabel(job.destType, job.suiteApp)}</Text>
        {nodeName ? (
          <View style={s.rowNoWrap}>
            <View style={{ width: 7, height: 7, borderRadius: 999, backgroundColor: nodeOffline ? c.danger : c.success }} />
            <Text style={[s.meta, nodeOffline && { color: c.dangerText }]}>
              {nodeName}{nodeOffline ? " (offline)" : ""}
            </Text>
          </View>
        ) : null}
      </View>
      {aggregate ? <Text style={s.meta}>Distribuído entre nós. Controle cada cópia nos detalhes.</Text> : null}
      {problem ? (
        <View style={[s.rowNoWrap, { paddingRight: 8 }]}>
          <Ionicons name="alert-circle" size={16} color={c.danger} />
          <Text style={[s.errorText, { flex: 1 }]}>{problem}</Text>
        </View>
      ) : null}
    </Pressable>
  );
}

function same(a: JobRowProps, b: JobRowProps) {
  const x = a.job;
  const y = b.job;
  return (
    x.id === y.id &&
    x.state === y.state &&
    x.progress === y.progress &&
    x.downloadedBytes === y.downloadedBytes &&
    x.totalBytes === y.totalBytes &&
    x.downloadBps === y.downloadBps &&
    x.uploadBps === y.uploadBps &&
    x.peers === y.peers &&
    x.name === y.name &&
    x.category === y.category &&
    x.priority === y.priority &&
    x.destType === y.destType &&
    x.suiteApp === y.suiteApp &&
    a.nodeName === b.nodeName &&
    a.nodeOffline === b.nodeOffline &&
    a.problem === b.problem &&
    a.selected === b.selected &&
    a.selecting === b.selecting &&
    a.busy === b.busy &&
    a.onOpen === b.onOpen &&
    a.onToggleSelect === b.onToggleSelect &&
    a.onQuickAction === b.onQuickAction &&
    a.onMenu === b.onMenu
  );
}

export const JobRow = memo(JobRowBase, same);
