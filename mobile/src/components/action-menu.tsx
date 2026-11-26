import React from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { useTheme } from "../theme";
import { Sheet } from "./sheet";

export interface MenuItem {
  key: string;
  label: string;
  icon: keyof typeof Ionicons.glyphMap;
  onPress: () => void;
  destructive?: boolean;
  checked?: boolean;
  hint?: string;
}

export interface MenuSection {
  title?: string;
  items: MenuItem[];
}

interface Props {
  visible: boolean;
  title: string;
  subtitle?: string;
  sections: MenuSection[];
  onClose: () => void;
}

export function ActionMenu({ visible, title, subtitle, sections, onClose }: Props) {
  const { c, s } = useTheme();
  return (
    <Sheet visible={visible} title={title} subtitle={subtitle} onClose={onClose} maxHeight={0.8}>
      {sections.map((section, index) => (
        <View key={section.title ?? index} style={{ gap: 2 }}>
          {section.title ? <Text style={[s.label, { paddingBottom: 4 }]}>{section.title}</Text> : null}
          <View style={{ borderRadius: 16, borderCurve: "continuous", overflow: "hidden", backgroundColor: c.surface }}>
            {section.items.map((item, itemIndex) => {
              const color = item.destructive ? c.dangerText : c.text;
              return (
                <Pressable
                  key={item.key}
                  accessibilityRole={item.checked === undefined ? "button" : "radio"}
                  accessibilityState={item.checked === undefined ? undefined : { checked: item.checked }}
                  accessibilityLabel={item.label}
                  accessibilityHint={item.hint}
                  onPress={() => {
                    onClose();
                    // Let this sheet finish dismissing before opening another modal or an Alert (required on iOS).
                    setTimeout(item.onPress, Platform.OS === "ios" ? 380 : 40);
                  }}
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 14,
                    minHeight: 52,
                    paddingHorizontal: 14,
                    backgroundColor: pressed ? c.surfaceStrong : "transparent",
                    borderTopWidth: itemIndex ? 1 : 0,
                    borderTopColor: c.border,
                  })}
                >
                  <Ionicons name={item.icon} size={20} color={item.destructive ? c.danger : c.muted} />
                  <View style={{ flex: 1, paddingVertical: 10 }}>
                    <Text style={[s.text, { color, fontWeight: "600" }]}>{item.label}</Text>
                    {item.hint ? <Text style={s.meta}>{item.hint}</Text> : null}
                  </View>
                  {item.checked ? <Ionicons name="checkmark" size={20} color={c.accent} /> : null}
                </Pressable>
              );
            })}
          </View>
        </View>
      ))}
    </Sheet>
  );
}
