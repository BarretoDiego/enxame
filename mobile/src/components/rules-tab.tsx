import React, { useState } from "react";
import { Alert, Pressable, Text, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { suiteAppLabel, type EnxameApi, type RuleRecord } from "../api";
import { useTheme } from "../theme";

const RULE_PRESETS = [
  { label: "Filmes → Matinê", matchCategory: "filmes", suiteApp: "matine", priority: 30 },
  { label: "Séries → Matinê", matchCategory: "series", suiteApp: "matine", priority: 31 },
  { label: "Música → Vitrola", matchCategory: "musica", suiteApp: "vitrola", priority: 10 },
  { label: "Livros → Lume Books", matchCategory: "livros", suiteApp: "lume-books", priority: 40 },
  { label: "Arquivos → Baú Drive", matchCategory: "arquivos", suiteApp: "bau-drive", priority: 50 },
];

interface Props {
  api: EnxameApi;
  rules: RuleRecord[];
  onRefresh: () => Promise<void>;
  onNotify: (text: string, tone?: "info" | "error" | "success") => void;
}

export function RulesTab({ api, rules, onRefresh, onNotify }: Props) {
  const { c, s } = useTheme();
  const [busy, setBusy] = useState<string | null>(null);
  const existing = new Set(rules.map((r) => r.name));

  async function run(key: string, task: () => Promise<unknown>, success: string) {
    setBusy(key);
    try {
      await task();
      await onRefresh();
      onNotify(success, "success");
    } catch (error) {
      onNotify(error instanceof Error ? error.message : String(error), "error");
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <Text accessibilityRole="header" style={s.title}>Regras de destino</Text>
      <View style={s.card}>
        <Text style={s.sectionTitle}>Atalhos de um toque</Text>
        <Text style={s.meta}>Envie cada categoria direto para a inbox do app da Suite.</Text>
        <View style={s.chipWrap}>
          {RULE_PRESETS.map((preset) => {
            const added = existing.has(preset.label);
            return (
              <Pressable
                key={preset.label}
                accessibilityRole="button"
                accessibilityLabel={added ? `${preset.label}, já criada` : `Criar regra ${preset.label}`}
                accessibilityState={{ disabled: added || busy !== null }}
                disabled={added || busy !== null}
                style={[s.chip, added && { opacity: 0.55 }]}
                onPress={() =>
                  void run(
                    preset.label,
                    () =>
                      api.createRule({
                        name: preset.label,
                        priority: preset.priority,
                        enabled: true,
                        matchCategory: preset.matchCategory,
                        destType: "suite_inbox",
                        suiteApp: preset.suiteApp,
                      }),
                    `Regra criada: ${preset.label}`,
                  )
                }
              >
                <Ionicons name={added ? "checkmark" : "add"} size={16} color={added ? c.success : c.muted} />
                <Text style={s.chipText}>{preset.label}</Text>
              </Pressable>
            );
          })}
        </View>
      </View>
      {rules.length === 0 ? (
        <Text style={[s.muted, { textAlign: "center", paddingVertical: 8 }]}>
          Nenhuma regra ainda. Sem regras, os downloads ficam na pasta local do nó.
        </Text>
      ) : null}
      {rules.map((rule) => (
        <View key={rule.id} style={[s.card, { paddingRight: 6 }]}>
          <View style={s.rowBetween}>
            <View style={{ flex: 1, gap: 4 }}>
              <Text style={s.cardTitle}>{rule.name}</Text>
              <Text style={s.meta}>
                Prioridade {rule.priority} · {rule.destType === "suite_inbox" ? `Inbox ${suiteAppLabel(rule.suiteApp)}` : rule.destType}
                {rule.matchCategory ? ` · categoria ${rule.matchCategory}` : ""}
                {rule.matchExt ? ` · extensão ${rule.matchExt}` : ""}
                {rule.enabled ? "" : " · desativada"}
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Excluir regra ${rule.name}`}
              disabled={busy !== null}
              style={({ pressed }) => [s.iconBtn, pressed && { backgroundColor: c.dangerSoft }]}
              onPress={() =>
                Alert.alert("Excluir regra", rule.name, [
                  { text: "Voltar", style: "cancel" },
                  {
                    text: "Excluir",
                    style: "destructive",
                    onPress: () => void run(rule.id, () => api.deleteRule(rule.id), "Regra excluída."),
                  },
                ])
              }
            >
              <Ionicons name="trash-outline" size={20} color={c.danger} />
            </Pressable>
          </View>
        </View>
      ))}
    </>
  );
}
