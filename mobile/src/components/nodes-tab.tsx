import React, { useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { formatBytes, type EnxameApi, type NodeRecord } from "../api";
import { useTheme } from "../theme";
import { ProgressBar } from "./progress-bar";

interface Props {
  api: EnxameApi;
  nodes: NodeRecord[];
  loaded: boolean;
  onRefresh: () => Promise<void>;
  onNotify: (text: string, tone?: "info" | "error" | "success") => void;
}

export function NodesTab({ api, nodes, loaded, onRefresh, onNotify }: Props) {
  const { c, s } = useTheme();
  const [probing, setProbing] = useState<string | null>(null);

  if (!loaded) return <ActivityIndicator accessibilityLabel="Carregando nós" color={c.accent} />;
  if (!nodes.length) {
    return (
      <View style={[s.card, { alignItems: "center", padding: 24, gap: 10 }]}>
        <Ionicons name="server-outline" size={30} color={c.accent} />
        <Text accessibilityRole="header" style={s.sectionTitle}>Nenhum nó na malha</Text>
        <Text style={[s.muted, { textAlign: "center" }]}>
          Instale o agente enxame-node em um computador da malha Tailscale/Headscale e registre-o no controlador.
        </Text>
      </View>
    );
  }

  return (
    <>
      <Text accessibilityRole="header" style={s.title}>Nós da malha</Text>
      {nodes.map((node) => {
        const online = node.status === "online";
        const used = node.totalBytes > 0 ? 100 - (node.freeBytes / node.totalBytes) * 100 : 0;
        const label = online ? "Online" : node.status === "drained" ? "Drenado" : "Offline";
        return (
          <View key={node.id} style={s.card}>
            <View style={s.rowBetween}>
              <Text style={[s.cardTitle, { flex: 1 }]}>{node.name}</Text>
              <View style={[s.pill, { backgroundColor: online ? c.successSoft : c.dangerSoft }]}>
                <View style={{ width: 7, height: 7, borderRadius: 999, backgroundColor: online ? c.success : c.danger }} />
                <Text style={[s.pillText, { color: online ? c.success : c.dangerText }]}>{label}</Text>
              </View>
            </View>
            <View style={{ gap: 6 }}>
              <View style={s.rowBetween}>
                <Text style={s.meta}>Disco</Text>
                <Text style={[s.meta, s.num]}>{formatBytes(node.freeBytes)} livres de {formatBytes(node.totalBytes)}</Text>
              </View>
              <ProgressBar value={used} color={used > 90 ? c.danger : c.info} height={5} label={`Uso de disco de ${node.name}`} />
            </View>
            <Text style={[s.meta, s.num]}>
              Motor {node.engine} · {node.activeJobs} de {node.maxConcurrent} downloads ativos
              {node.tags?.length ? ` · ${node.tags.join(", ")}` : ""}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Sondar ${node.name} agora`}
              disabled={probing === node.id}
              style={[s.secondaryBtn, { alignSelf: "flex-start" }]}
              onPress={async () => {
                setProbing(node.id);
                try {
                  await api.refreshNode(node.id);
                  await onRefresh();
                  onNotify(`${node.name} sondado.`, "success");
                } catch (error) {
                  onNotify(error instanceof Error ? error.message : String(error), "error");
                } finally {
                  setProbing(null);
                }
              }}
            >
              {probing === node.id ? <ActivityIndicator color={c.accent} /> : <Ionicons name="pulse-outline" size={18} color={c.text} />}
              <Text style={s.secondaryBtnText}>Sondar agora</Text>
            </Pressable>
          </View>
        );
      })}
    </>
  );
}
