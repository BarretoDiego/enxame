import React from "react";
import { Pressable, Text, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { SORT_OPTIONS, type SortKey, type SortState } from "../jobs";
import { useTheme } from "../theme";
import { Segmented } from "./segmented";
import { Sheet } from "./sheet";

interface Props {
  visible: boolean;
  sort: SortState;
  onChange: (sort: SortState) => void;
  onClose: () => void;
}

const DIRECTION_HINTS: Record<SortKey, [string, string]> = {
  added: ["Mais antigos primeiro", "Mais recentes primeiro"],
  name: ["A → Z", "Z → A"],
  progress: ["Menos avançados primeiro", "Mais avançados primeiro"],
  speed: ["Mais lentos primeiro", "Mais rápidos primeiro"],
  size: ["Menores primeiro", "Maiores primeiro"],
  priority: ["Baixa primeiro", "Alta primeiro"],
};

export function SortSheet({ visible, sort, onChange, onClose }: Props) {
  const { c, s } = useTheme();
  const hints = DIRECTION_HINTS[sort.key];
  return (
    <Sheet visible={visible} title="Ordenar fila" onClose={onClose} maxHeight={0.85}>
      <View accessibilityRole="radiogroup" style={{ borderRadius: 16, borderCurve: "continuous", overflow: "hidden", backgroundColor: c.surface }}>
        {SORT_OPTIONS.map((option, index) => {
          const active = option.key === sort.key;
          return (
            <Pressable
              key={option.key}
              accessibilityRole="radio"
              accessibilityState={{ checked: active }}
              accessibilityLabel={`Ordenar por ${option.label}`}
              onPress={() => onChange({ key: option.key, dir: active ? sort.dir : option.defaultDir })}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 14,
                minHeight: 52,
                paddingHorizontal: 14,
                backgroundColor: pressed ? c.surfaceStrong : "transparent",
                borderTopWidth: index ? 1 : 0,
                borderTopColor: c.border,
              })}
            >
              <Ionicons name={option.icon} size={20} color={active ? c.accent : c.muted} />
              <Text style={[s.text, { flex: 1, fontWeight: active ? "700" : "500" }]}>{option.label}</Text>
              {active ? <Ionicons name="checkmark" size={20} color={c.accent} /> : null}
            </Pressable>
          );
        })}
      </View>
      <Text style={s.label}>Direção</Text>
      <Segmented
        label="Direção da ordenação"
        value={sort.dir}
        onChange={(dir) => onChange({ ...sort, dir })}
        options={[
          { value: "desc", label: hints[1], icon: "arrow-down" },
          { value: "asc", label: hints[0], icon: "arrow-up" },
        ]}
      />
      <Pressable accessibilityRole="button" style={s.primaryBtn} onPress={onClose}>
        <Text style={s.primaryBtnText}>Pronto</Text>
      </Pressable>
    </Sheet>
  );
}
