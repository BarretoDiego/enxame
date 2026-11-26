import React, { useEffect, useRef } from "react";
import { Animated, Easing, View, type ViewStyle } from "react-native";
import { useTheme } from "../theme";

interface Props {
  /** 0–100 */
  value: number;
  color: string;
  height?: number;
  label?: string;
  style?: ViewStyle;
}

export function ProgressBar({ value, color, height = 6, label, style }: Props) {
  const { s, reduceMotion } = useTheme();
  const clamped = Math.min(100, Math.max(0, value));
  const anim = useRef(new Animated.Value(clamped)).current;

  useEffect(() => {
    if (reduceMotion) {
      anim.setValue(clamped);
      return;
    }
    const animation = Animated.timing(anim, {
      toValue: clamped,
      duration: 450,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: false,
    });
    animation.start();
    return () => animation.stop();
  }, [anim, clamped, reduceMotion]);

  const width = anim.interpolate({ inputRange: [0, 100], outputRange: ["0%", "100%"], extrapolate: "clamp" });

  return (
    <View
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={label}
      accessibilityValue={{ min: 0, max: 100, now: Math.round(clamped) }}
      style={[s.progressTrack, { height }, style]}
    >
      <Animated.View style={{ width, height: "100%", borderRadius: 999, backgroundColor: color }} />
    </View>
  );
}
