import React, { useEffect, useRef } from "react";
import { AccessibilityInfo, Animated, Pressable, Text, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { useTheme } from "../theme";

export interface SnackbarMessage {
  id: number;
  text: string;
  tone?: "info" | "error" | "success";
  action?: { label: string; onPress: () => void };
  durationMs?: number;
}

interface Props {
  message: SnackbarMessage | null;
  bottom: number;
  onDismiss: (id: number) => void;
}

export function Snackbar({ message, bottom, onDismiss }: Props) {
  const { c, s, reduceMotion } = useTheme();
  const anim = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (!message) return;
    anim.setValue(reduceMotion ? 1 : 0);
    if (!reduceMotion) {
      Animated.timing(anim, { toValue: 1, duration: 180, useNativeDriver: true }).start();
    }
    AccessibilityInfo.announceForAccessibility(
      message.action ? `${message.text}. ${message.action.label} disponível.` : message.text,
    );
    const timer = setTimeout(() => onDismiss(message.id), message.durationMs ?? (message.action ? 6000 : 3500));
    return () => clearTimeout(timer);
  }, [anim, message, onDismiss, reduceMotion]);

  if (!message) return null;
  const icon = message.tone === "error" ? "alert-circle" : message.tone === "success" ? "checkmark-circle" : "information-circle";
  const iconColor = message.tone === "error" ? c.danger : message.tone === "success" ? c.success : c.accent;

  return (
    <View pointerEvents="box-none" style={{ position: "absolute", left: 14, right: 14, bottom }}>
      <Animated.View
        accessibilityLiveRegion="polite"
        style={{
          opacity: anim,
          transform: [{ translateY: anim.interpolate({ inputRange: [0, 1], outputRange: [16, 0] }) }],
          flexDirection: "row",
          alignItems: "center",
          gap: 10,
          paddingLeft: 14,
          paddingRight: message.action ? 4 : 14,
          minHeight: 52,
          borderRadius: 16,
          borderCurve: "continuous",
          backgroundColor: c.surfaceStrong,
          borderColor: c.border,
          borderWidth: 1,
          boxShadow: `0 8px 24px ${c.shadow}`,
        }}
      >
        <Ionicons name={icon} size={20} color={iconColor} />
        <Pressable
          style={{ flex: 1, paddingVertical: 12 }}
          accessibilityRole="button"
          accessibilityHint="Dispensa a mensagem"
          onPress={() => onDismiss(message.id)}
        >
          <Text style={[s.text, { fontSize: 13.5 }]}>{message.text}</Text>
        </Pressable>
        {message.action ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={message.action.label}
            onPress={() => {
              message.action?.onPress();
              onDismiss(message.id);
            }}
            style={({ pressed }) => ({
              minHeight: 48,
              paddingHorizontal: 14,
              borderRadius: 12,
              justifyContent: "center",
              backgroundColor: pressed ? c.accentSoft : "transparent",
            })}
          >
            <Text style={{ color: c.accentText, fontWeight: "800", fontSize: 14 }}>{message.action.label}</Text>
          </Pressable>
        ) : null}
      </Animated.View>
    </View>
  );
}
