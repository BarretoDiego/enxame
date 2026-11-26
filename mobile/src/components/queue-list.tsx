import React, { useCallback } from "react";
import { FlatList, Pressable, RefreshControl, ScrollView, Text, TextInput, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import type { JobRecord, NodeRecord } from "../api";
import { formatClock } from "../format";
import { QUEUE_FILTERS, SORT_OPTIONS, type JobAction, type QueueFilter, type SortState } from "../jobs";
import { useTheme } from "../theme";
import { JobRow } from "./job-row";

interface Props {
  jobs: JobRecord[];
  totalJobs: number;
  counts: Record<QueueFilter, number>;
  nodesById: Map<string, NodeRecord>;
  problems: Map<string, string>;
  loaded: boolean;
  syncError: string;
  lastSync: Date | null;
  refreshing: boolean;
  onRefresh: () => void;
  filter: QueueFilter;
  onFilter: (filter: QueueFilter) => void;
  search: string;
  onSearch: (value: string) => void;
  sort: SortState;
  onOpenSort: () => void;
  selectedIds: ReadonlySet<string>;
  busyIds: Readonly<Record<string, JobAction>>;
  onOpen: (job: JobRecord) => void;
  onToggleSelect: (id: string) => void;
  onQuickAction: (job: JobRecord, action: JobAction) => void;
  onMenu: (job: JobRecord) => void;
  onAdd: () => void;
  bottomPadding: number;
}

export function QueueList(props: Props) {
  const { c, s } = useTheme();
  const {
    jobs,
    totalJobs,
    counts,
    nodesById,
    problems,
    loaded,
    syncError,
    lastSync,
    refreshing,
    onRefresh,
    filter,
    onFilter,
    search,
    onSearch,
    sort,
    onOpenSort,
    selectedIds,
    busyIds,
    onOpen,
    onToggleSelect,
    onQuickAction,
    onMenu,
    onAdd,
    bottomPadding,
  } = props;
  const selecting = selectedIds.size > 0;
  const sortLabel = SORT_OPTIONS.find((o) => o.key === sort.key)?.label ?? "";

  const renderItem = useCallback(
    ({ item }: { item: JobRecord }) => {
      const node = item.assignedNodeId ? nodesById.get(item.assignedNodeId) : undefined;
      return (
        <JobRow
          job={item}
          nodeName={node?.name}
          nodeOffline={Boolean(node && node.status !== "online")}
          problem={problems.get(item.id)}
          selected={selectedIds.has(item.id)}
          selecting={selecting}
          busy={Boolean(busyIds[item.id])}
          onOpen={onOpen}
          onToggleSelect={onToggleSelect}
          onQuickAction={onQuickAction}
          onMenu={onMenu}
        />
      );
    },
    [busyIds, nodesById, onMenu, onOpen, onQuickAction, onToggleSelect, problems, selectedIds, selecting],
  );

  const header = (
    <View style={{ gap: 12, paddingBottom: 12 }}>
      <View style={{ gap: 2 }}>
        <Text accessibilityRole="header" style={s.title}>Downloads</Text>
        <Text style={s.meta}>
          {counts.active} em andamento · {counts.queued} na fila · {counts.completed} concluídos
        </Text>
      </View>

      {syncError && loaded ? (
        <Pressable
          accessibilityRole="button"
          accessibilityHint="Tenta reconectar ao controlador"
          onPress={onRefresh}
          style={[s.banner, { backgroundColor: c.dangerSoft }]}
        >
          <Ionicons name="cloud-offline-outline" size={20} color={c.danger} />
          <Text accessibilityLiveRegion="polite" style={[s.errorText, { flex: 1 }]}>
            Sem conexão com o controlador.{lastSync ? ` Dados de ${formatClock(lastSync)}.` : ""} Toque para tentar.
          </Text>
        </Pressable>
      ) : null}

      {totalJobs > 0 ? (
        <>
          <View style={[s.rowNoWrap, { gap: 8 }]}>
            <View
              style={[
                s.input,
                { flex: 1, flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 0 },
              ]}
            >
              <Ionicons name="search" color={c.muted} size={19} />
              <TextInput
                accessibilityLabel="Buscar downloads"
                style={{ flex: 1, color: c.text, fontSize: 14.5, minHeight: 46 }}
                placeholder="Buscar nome, categoria, nó ou site"
                placeholderTextColor={c.subtle}
                value={search}
                onChangeText={onSearch}
                autoCorrect={false}
                autoCapitalize="none"
                returnKeyType="search"
              />
              {search ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Limpar busca"
                  hitSlop={12}
                  onPress={() => onSearch("")}
                >
                  <Ionicons name="close-circle" color={c.muted} size={21} />
                </Pressable>
              ) : null}
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Ordenar. Atual: ${sortLabel}, ${sort.dir === "asc" ? "crescente" : "decrescente"}`}
              onPress={onOpenSort}
              style={({ pressed }) => [
                s.iconBtn,
                { backgroundColor: pressed ? c.surfaceStrong : c.surface, borderColor: c.border, borderWidth: 1 },
              ]}
            >
              <Ionicons name="swap-vertical" size={21} color={c.text} />
            </Pressable>
          </View>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={{ gap: 8, paddingHorizontal: 16 }}
            style={{ marginHorizontal: -16 }}
          >
            {QUEUE_FILTERS.map((option) => {
              const active = filter === option.id;
              const count = counts[option.id];
              if (option.id !== "all" && count === 0 && !active) return null;
              return (
                <Pressable
                  key={option.id}
                  accessibilityRole="tab"
                  accessibilityLabel={`${option.label}, ${count}`}
                  accessibilityState={{ selected: active }}
                  style={[s.chip, active && s.chipActive]}
                  onPress={() => onFilter(option.id)}
                >
                  <Text style={[s.chipText, active && s.chipTextActive]}>{option.label}</Text>
                  <View
                    style={{
                      minWidth: 22,
                      paddingHorizontal: 6,
                      height: 20,
                      borderRadius: 999,
                      alignItems: "center",
                      justifyContent: "center",
                      backgroundColor: active ? c.accent : c.surfaceStrong,
                    }}
                  >
                    <Text
                      maxFontSizeMultiplier={1.3}
                      style={[s.num, { fontSize: 11.5, fontWeight: "800", color: active ? c.onAccent : c.muted }]}
                    >
                      {count}
                    </Text>
                  </View>
                </Pressable>
              );
            })}
          </ScrollView>
          <Text style={s.meta}>
            {sortLabel} · {sort.dir === "asc" ? "crescente" : "decrescente"}
            {!selecting ? " · toque longo para selecionar" : ""}
          </Text>
        </>
      ) : null}
    </View>
  );

  let empty: React.ReactElement | null = null;
  if (!loaded && !syncError) {
    empty = (
      <View accessible accessibilityLabel="Carregando downloads" style={{ gap: 12 }}>
        {[0, 1, 2].map((key) => (
          <View key={key} style={[s.card, { gap: 12 }]}>
            <View style={s.rowNoWrap}>
              <View style={{ width: 42, height: 42, borderRadius: 12, backgroundColor: c.surface }} />
              <View style={{ flex: 1, gap: 8 }}>
                <View style={{ height: 14, borderRadius: 6, width: "80%", backgroundColor: c.surface }} />
                <View style={{ height: 11, borderRadius: 6, width: "40%", backgroundColor: c.surface }} />
              </View>
            </View>
            <View style={s.progressTrack} />
          </View>
        ))}
      </View>
    );
  } else if (!loaded && syncError) {
    empty = (
      <View style={[s.card, { alignItems: "center", padding: 24, gap: 12 }]}>
        <Ionicons name="cloud-offline-outline" size={32} color={c.danger} />
        <Text accessibilityRole="header" style={s.sectionTitle}>Não foi possível carregar a fila</Text>
        <Text selectable style={[s.muted, { textAlign: "center" }]}>{syncError}</Text>
        <Pressable accessibilityRole="button" style={s.primaryBtn} onPress={onRefresh}>
          <Ionicons name="refresh" size={18} color={c.onAccent} />
          <Text style={s.primaryBtnText}>Tentar de novo</Text>
        </Pressable>
      </View>
    );
  } else if (totalJobs === 0) {
    empty = (
      <View style={[s.card, { alignItems: "center", padding: 24, gap: 12 }]}>
        <View style={{ width: 64, height: 64, borderRadius: 20, alignItems: "center", justifyContent: "center", backgroundColor: c.accentSoft }}>
          <Ionicons name="cloud-download-outline" color={c.accent} size={32} />
        </View>
        <Text accessibilityRole="header" style={s.sectionTitle}>Sua fila está vazia</Text>
        <Text style={[s.muted, { textAlign: "center" }]}>
          Cole vários links magnet, URLs de arquivos ou vídeos de uma vez. O Enxame escolhe o nó e o destino.
        </Text>
        <Pressable accessibilityRole="button" style={s.primaryBtn} onPress={onAdd}>
          <Ionicons name="add" size={20} color={c.onAccent} />
          <Text style={s.primaryBtnText}>Adicionar downloads</Text>
        </Pressable>
      </View>
    );
  } else {
    empty = (
      <View style={[s.card, { alignItems: "center", padding: 22, gap: 10 }]}>
        <Ionicons name="search-outline" size={28} color={c.muted} />
        <Text style={s.sectionTitle}>Nenhum download encontrado</Text>
        <Text style={[s.muted, { textAlign: "center" }]}>Nada corresponde à busca e ao filtro atuais.</Text>
        <Pressable
          accessibilityRole="button"
          style={s.secondaryBtn}
          onPress={() => {
            onSearch("");
            onFilter("all");
          }}
        >
          <Text style={s.secondaryBtnText}>Limpar busca e filtro</Text>
        </Pressable>
      </View>
    );
  }

  return (
    <FlatList
      data={jobs}
      keyExtractor={(job) => job.id}
      renderItem={renderItem}
      extraData={selectedIds}
      ListHeaderComponent={header}
      ListEmptyComponent={empty}
      ItemSeparatorComponent={Separator}
      contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 14, paddingBottom: bottomPadding }}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
      initialNumToRender={8}
      windowSize={9}
      removeClippedSubviews
      refreshControl={
        <RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={c.accent} colors={[c.accent]} progressBackgroundColor={c.elevated} />
      }
    />
  );
}

function Separator() {
  return <View style={{ height: 10 }} />;
}
