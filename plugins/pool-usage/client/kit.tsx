import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { ReactNode } from "react";
import { Pressable, Text, View, type StyleProp, type ViewStyle } from "react-native";
import type { PoolTone } from "../shared/contracts";

export type Colors = PluginHostProps["theme"]["colors"];

export function tint(color: string, alpha: number): string {
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color.trim())?.[1];
  if (!hex) return color;
  const full = hex.length === 3 ? hex.replace(/./g, (c) => c + c) : hex;
  const value = Math.round(Math.min(1, Math.max(0, alpha)) * 255)
    .toString(16)
    .padStart(2, "0");
  return `#${full}${value}`;
}

export function toneColor(colors: Colors, tone: PoolTone | "accent"): string {
  if (tone === "danger") return colors.statusDanger;
  if (tone === "warning") return colors.statusWarning;
  if (tone === "ok") return colors.statusSuccess;
  if (tone === "accent") return colors.accent;
  return colors.foregroundMuted;
}

export function Chip({
  colors,
  label,
  tone = "default",
}: {
  colors: Colors;
  label: string;
  tone?: PoolTone | "accent";
}) {
  const color = toneColor(colors, tone);
  return (
    <View
      style={{
        paddingHorizontal: 8,
        paddingVertical: 2,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: tone === "default" ? colors.border : tint(color, 0.45),
        backgroundColor: tone === "default" ? colors.surface2 : tint(color, 0.11),
      }}
    >
      <Text style={{ color, fontSize: 11.5, fontWeight: "500" }}>{label}</Text>
    </View>
  );
}

export function ActionButton({
  colors,
  label,
  onPress,
  variant = "default",
  disabled,
  icon,
  small,
}: {
  colors: Colors;
  label: string;
  onPress: () => void;
  variant?: "default" | "primary" | "danger" | "ghost";
  disabled?: boolean;
  icon?: string;
  small?: boolean;
}) {
  const isPrimary = variant === "primary";
  const isDanger = variant === "danger";
  const isGhost = variant === "ghost";
  const fg = isPrimary
    ? colors.accentForeground
    : isDanger
      ? colors.statusDanger
      : isGhost
        ? colors.foregroundMuted
        : colors.foreground;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: !!disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        height: small ? 28 : 34,
        paddingHorizontal: small ? 10 : 12,
        borderRadius: 8,
        borderWidth: isGhost ? 0 : 1,
        borderColor: isPrimary
          ? colors.accent
          : isDanger
            ? tint(colors.statusDanger, 0.45)
            : colors.border,
        backgroundColor: isPrimary
          ? colors.accent
          : isDanger
            ? tint(colors.statusDanger, 0.1)
            : isGhost
              ? "transparent"
              : colors.surface2,
        opacity: disabled ? 0.45 : pressed ? 0.8 : 1,
      })}
    >
      {icon ? <Icon name={icon} size={small ? 13 : 15} color={fg} /> : null}
      <Text style={{ color: fg, fontSize: small ? 12 : 13, fontWeight: "500" }}>{label}</Text>
    </Pressable>
  );
}

export function CardBox({
  colors,
  children,
  style,
}: {
  colors: Colors;
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
}) {
  return (
    <View
      style={[
        {
          borderWidth: 1,
          borderColor: colors.border,
          borderRadius: 12,
          backgroundColor: colors.surface1,
          overflow: "hidden",
        },
        style,
      ]}
    >
      {children}
    </View>
  );
}
