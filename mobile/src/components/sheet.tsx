import React from "react";
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  Text,
  View,
  useWindowDimensions,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import { useTheme } from "../theme";

interface Props {
  visible: boolean;
  title: string;
  subtitle?: string;
  onClose: () => void;
  /** Blocks dismissal (backdrop, back button, close) while a save is in flight. */
  locked?: boolean;
  /** Fraction of the window height the sheet may use. */
  maxHeight?: number;
  /** Fill maxHeight even with short content (detail screens). */
  tall?: boolean;
  scroll?: boolean;
  footer?: React.ReactNode;
  headerRight?: React.ReactNode;
  /** Rendered above the sheet inside the modal (e.g. a snackbar), since modals cover the app root. */
  overlay?: React.ReactNode;
  children: React.ReactNode;
}

export function Sheet({
  visible,
  title,
  subtitle,
  onClose,
  locked,
  maxHeight = 0.9,
  tall,
  scroll = true,
  footer,
  headerRight,
  overlay,
  children,
}: Props) {
  const { c, s, reduceMotion } = useTheme();
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const limit = Math.round((height - insets.top) * maxHeight);
  const close = () => {
    if (!locked) onClose();
  };

  return (
    <Modal
      visible={visible}
      transparent
      statusBarTranslucent
      navigationBarTranslucent
      animationType={reduceMotion ? "fade" : "slide"}
      onRequestClose={close}
    >
      <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === "ios" ? "padding" : undefined}>
        <View style={s.sheetBackdrop}>
          <Pressable
            style={{ flex: 1 }}
            accessibilityRole="button"
            accessibilityLabel="Fechar painel"
            onPress={close}
          />
          <View
            accessibilityViewIsModal
            style={[
              s.sheetCard,
              { maxHeight: limit, paddingBottom: Math.max(insets.bottom, 12) + 8 },
              tall && { height: limit },
            ]}
          >
            <View style={s.sheetGrabber} />
            <View style={[s.rowBetween, { paddingBottom: 10, alignItems: "flex-start" }]}>
              <View style={{ flex: 1, gap: 2, paddingTop: 4 }}>
                <Text accessibilityRole="header" style={s.title}>{title}</Text>
                {subtitle ? <Text style={s.meta}>{subtitle}</Text> : null}
              </View>
              {headerRight}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Fechar"
                disabled={locked}
                hitSlop={4}
                onPress={close}
                style={({ pressed }) => [s.iconBtn, { backgroundColor: pressed ? c.surfaceStrong : c.surface, opacity: locked ? 0.4 : 1 }]}
              >
                <Ionicons name="close" size={22} color={c.text} />
              </Pressable>
            </View>
            {scroll ? (
              <ScrollView
                style={tall ? { flex: 1 } : { flexShrink: 1 }}
                keyboardShouldPersistTaps="handled"
                contentContainerStyle={{ gap: 12, paddingBottom: 12 }}
              >
                {children}
              </ScrollView>
            ) : (
              <View style={[{ gap: 12 }, tall && { flex: 1 }]}>{children}</View>
            )}
            {footer ? <View style={{ paddingTop: 10, gap: 8 }}>{footer}</View> : null}
          </View>
        </View>
        {overlay}
      </KeyboardAvoidingView>
    </Modal>
  );
}
