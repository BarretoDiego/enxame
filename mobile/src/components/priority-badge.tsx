import React from "react";
import { Text, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { useTheme } from "../theme";

/** Shows nothing for normal priority so the row stays calm. */
export function PriorityBadge({ priority, showNormal }: { priority: number; showNormal?: boolean }) {
  const { c, s } = useTheme();
  if (priority === 0 && !showNormal) return null;
  const high = priority > 0;
  const low = priority < 0;
  const color = high ? c.dangerText : low ? c.muted : c.text;
  const bg = high ? c.dangerSoft : c.surface;
  return (
    <View
      accessible
      accessibilityLabel={`Prioridade ${high ? "alta" : low ? "baixa" : "normal"}`}
      style={[s.pill, { backgroundColor: bg }]}
    >
      <Ionicons name={high ? "arrow-up" : low ? "arrow-down" : "remove"} size={12} color={color} />
      <Text style={[s.pillText, { color }]} maxFontSizeMultiplier={1.4}>
        {high ? "Alta" : low ? "Baixa" : "Normal"}
      </Text>
    </View>
  );
}
