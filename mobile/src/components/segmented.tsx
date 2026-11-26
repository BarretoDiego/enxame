import React from "react";
import { Pressable, Text, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { useTheme } from "../theme";

interface Option<T> {
  value: T;
  label: string;
  icon?: keyof typeof Ionicons.glyphMap;
}

interface Props<T> {
  label: string;
  options: Option<T>[];
  value: T;
  onChange: (value: T) => void;
  disabled?: boolean;
}

export function Segmented<T extends string | number>({ label, options, value, onChange, disabled }: Props<T>) {
  const { c, s } = useTheme();
  return (
    <View
      accessibilityRole="radiogroup"
      accessibilityLabel={label}
      style={{
        flexDirection: "row",
        backgroundColor: c.surface,
        borderColor: c.border,
        borderWidth: 1,
        borderRadius: 14,
        borderCurve: "continuous",
        padding: 3,
        gap: 3,
        opacity: disabled ? 0.5 : 1,
      }}
    >
      {options.map((option) => {
        const active = option.value === value;
        return (
          <Pressable
            key={String(option.value)}
            accessibilityRole="radio"
            accessibilityLabel={option.label}
            accessibilityState={{ checked: active, disabled }}
            disabled={disabled}
            onPress={() => onChange(option.value)}
            style={{
              flex: 1,
              minHeight: 44,
              borderRadius: 11,
              borderCurve: "continuous",
              alignItems: "center",
              justifyContent: "center",
              flexDirection: "row",
              gap: 5,
              backgroundColor: active ? c.elevated : "transparent",
              borderColor: active ? c.accent : "transparent",
              borderWidth: 1,
            }}
          >
            {option.icon ? <Ionicons name={option.icon} size={15} color={active ? c.accentText : c.muted} /> : null}
            <Text style={[s.chipText, active && s.chipTextActive]}>{option.label}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}
