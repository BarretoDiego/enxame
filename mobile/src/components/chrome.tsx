import React from "react";
import { Pressable, Text, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { formatSpeed } from "../format";
import { ACTION_ICONS, ACTION_LABELS, type JobAction } from "../jobs";
import { useTheme } from "../theme";

export type Tab = "queue" | "nodes" | "rules" | "settings";

type IconName = keyof typeof Ionicons.glyphMap;

export interface DockItem {
  key: Tab;
  label: string;
  icon: IconName;
  activeIcon: IconName;
  badge?: number;
  badgeTone?: "accent" | "success";
}

const dockShell = (c: ReturnType<typeof useTheme>["c"]) => ({
  flexDirection: "row" as const,
  alignItems: "center" as const,
  justifyContent: "space-between" as const,
  backgroundColor: c.elevated,
  borderColor: c.border,
  borderWidth: 1,
  borderRadius: 26,
  borderCurve: "continuous" as const,
  paddingHorizontal: 8,
  paddingVertical: 6,
  gap: 4,
  boxShadow: `0 10px 28px ${c.shadow}`,
});

export function AppHeader({
  topInset,
  onlineCount,
  totalDownBps,
  status,
}: {
  topInset: number;
  onlineCount: number;
  totalDownBps: number;
  status: "connecting" | "offline" | "mesh" | "no-nodes";
}) {
  const { c, s } = useTheme();
  const statusInfo = {
    connecting: { label: "Conectando", color: c.subtle },
    offline: { label: "Sem conexão", color: c.danger },
    mesh: { label: "Malha ativa", color: c.success },
    "no-nodes": { label: "Sem nós online", color: c.warning },
  }[status];
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 12,
        paddingHorizontal: 16,
        paddingTop: topInset + 8,
        paddingBottom: 12,
        backgroundColor: c.elevated,
        borderBottomColor: c.border,
        borderBottomWidth: 1,
      }}
    >
      <View style={{ flex: 1 }}>
        <Text style={s.brand} accessibilityRole="header">Enxame</Text>
        <Text style={[s.subBrand, s.num]}>
          {onlineCount} {onlineCount === 1 ? "nó online" : "nós online"}
          {totalDownBps > 0 ? ` · ↓ ${formatSpeed(totalDownBps)}` : ""}
        </Text>
      </View>
      <View
        accessible
        accessibilityLabel={`Estado da malha: ${statusInfo.label}`}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          backgroundColor: c.surface,
          borderColor: c.border,
          borderWidth: 1,
          paddingHorizontal: 11,
          paddingVertical: 6,
          borderRadius: 999,
        }}
      >
        <View style={{ width: 8, height: 8, borderRadius: 999, backgroundColor: statusInfo.color }} />
        <Text style={{ color: c.text, fontSize: 12, fontWeight: "600" }}>{statusInfo.label}</Text>
      </View>
    </View>
  );
}

export function SelectionHeader({
  topInset,
  count,
  allSelected,
  onSelectAll,
  onClear,
}: {
  topInset: number;
  count: number;
  allSelected: boolean;
  onSelectAll: () => void;
  onClear: () => void;
}) {
  const { c, s } = useTheme();
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingHorizontal: 8,
        paddingTop: topInset + 6,
        paddingBottom: 8,
        backgroundColor: c.accentSoft,
        borderBottomColor: c.accent,
        borderBottomWidth: 1,
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Sair da seleção"
        onPress={onClear}
        style={({ pressed }) => [s.iconBtn, pressed && { backgroundColor: c.surface }]}
      >
        <Ionicons name="close" size={24} color={c.text} />
      </Pressable>
      <Text accessibilityLiveRegion="polite" style={[s.sectionTitle, { flex: 1, fontSize: 17 }]}>
        {count} {count === 1 ? "selecionado" : "selecionados"}
      </Text>
      <Pressable
        accessibilityRole="button"
        onPress={allSelected ? onClear : onSelectAll}
        style={({ pressed }) => [
          { minHeight: 48, paddingHorizontal: 12, borderRadius: 12, justifyContent: "center", flexDirection: "row", alignItems: "center", gap: 6 },
          pressed && { backgroundColor: c.surface },
        ]}
      >
        <Ionicons name={allSelected ? "remove-circle-outline" : "checkmark-done"} size={20} color={c.accentText} />
        <Text style={{ color: c.accentText, fontWeight: "700", fontSize: 14 }}>
          {allSelected ? "Limpar" : "Selecionar tudo"}
        </Text>
      </Pressable>
    </View>
  );
}

export function Dock({
  items,
  active,
  bottomInset,
  onSelect,
  onAdd,
}: {
  items: DockItem[];
  active: Tab;
  bottomInset: number;
  onSelect: (tab: Tab) => void;
  onAdd: () => void;
}) {
  const { c, s } = useTheme();
  const renderItem = (item: DockItem) => {
    const selected = active === item.key;
    const badgeBg = item.badgeTone === "success" ? c.success : selected ? c.accent : c.surfaceStrong;
    const badgeFg = item.badgeTone === "success" || selected ? c.onAccent : c.text;
    return (
      <Pressable
        key={item.key}
        accessibilityRole="tab"
        accessibilityLabel={item.badge ? `${item.label}, ${item.badge}` : item.label}
        accessibilityState={{ selected }}
        onPress={() => onSelect(item.key)}
        style={{
          flex: 1,
          minHeight: 52,
          alignItems: "center",
          justifyContent: "center",
          borderRadius: 18,
          gap: 3,
          backgroundColor: selected ? c.accentSoft : "transparent",
        }}
      >
        <View style={{ width: 30, height: 24, alignItems: "center", justifyContent: "center" }}>
          <Ionicons name={selected ? item.activeIcon : item.icon} size={21} color={selected ? c.accent : c.muted} />
          {item.badge ? (
            <View
              style={{
                position: "absolute",
                top: -4,
                right: -8,
                minWidth: 17,
                height: 17,
                paddingHorizontal: 4,
                borderRadius: 999,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: badgeBg,
                borderColor: c.elevated,
                borderWidth: 1.5,
              }}
            >
              <Text maxFontSizeMultiplier={1.2} style={[s.num, { fontSize: 9.5, fontWeight: "800", color: badgeFg }]}>
                {item.badge > 99 ? "99+" : item.badge}
              </Text>
            </View>
          ) : null}
        </View>
        <Text
          maxFontSizeMultiplier={1.3}
          numberOfLines={1}
          style={{ fontSize: 10.5, fontWeight: selected ? "700" : "600", color: selected ? c.accent : c.muted }}
        >
          {item.label}
        </Text>
      </Pressable>
    );
  };

  return (
    <View
      pointerEvents="box-none"
      style={{ position: "absolute", left: 0, right: 0, bottom: 0, paddingHorizontal: 14, paddingBottom: bottomInset + 6 }}
    >
      <View accessibilityRole="tablist" style={dockShell(c)}>
        {items.slice(0, 2).map(renderItem)}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Novo download"
          onPress={onAdd}
          style={({ pressed }) => ({
            width: 54,
            height: 54,
            borderRadius: 20,
            borderCurve: "continuous",
            backgroundColor: c.accent,
            alignItems: "center",
            justifyContent: "center",
            marginHorizontal: 4,
            boxShadow: `0 6px 16px ${c.accentSoft}`,
            transform: [{ scale: pressed ? 0.94 : 1 }],
          })}
        >
          <Ionicons name="add" size={28} color={c.onAccent} />
        </Pressable>
        {items.slice(2).map(renderItem)}
      </View>
    </View>
  );
}

export function SelectionBar({
  counts,
  bottomInset,
  onAction,
}: {
  counts: Record<JobAction, number>;
  bottomInset: number;
  onAction: (action: JobAction) => void;
}) {
  const { c } = useTheme();
  const actions: JobAction[] = ["pause", "resume", "retry", "cancel", "remove"];
  return (
    <View
      pointerEvents="box-none"
      style={{ position: "absolute", left: 0, right: 0, bottom: 0, paddingHorizontal: 10, paddingBottom: bottomInset + 6 }}
    >
      <View accessibilityRole="toolbar" style={[dockShell(c), { paddingHorizontal: 4, gap: 2 }]}>
        {actions.map((action) => {
          const count = counts[action];
          const disabled = count === 0;
          const destructive = action === "cancel" || action === "remove";
          const color = disabled ? c.subtle : destructive ? c.danger : c.text;
          return (
            <Pressable
              key={action}
              accessibilityRole="button"
              accessibilityLabel={disabled ? `${ACTION_LABELS[action]}, indisponível para a seleção` : `${ACTION_LABELS[action]} ${count}`}
              accessibilityState={{ disabled }}
              disabled={disabled}
              onPress={() => onAction(action)}
              style={({ pressed }) => ({
                flex: 1,
                minHeight: 56,
                alignItems: "center",
                justifyContent: "center",
                borderRadius: 16,
                gap: 3,
                opacity: disabled ? 0.45 : 1,
                backgroundColor: pressed ? c.surface : "transparent",
              })}
            >
              <Ionicons name={ACTION_ICONS[action]} size={21} color={color} />
              <Text
                maxFontSizeMultiplier={1.25}
                numberOfLines={1}
                adjustsFontSizeToFit
                style={{ fontSize: 10.5, fontWeight: "700", color }}
              >
                {ACTION_LABELS[action]}{count && !disabled ? ` (${count})` : ""}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}
