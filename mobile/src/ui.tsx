import Feather from "@expo/vector-icons/Feather";
import { useEffect, useState, type ComponentProps } from "react";
import { ActivityIndicator, Image, Pressable, StyleSheet, Text, View } from "react-native";

export const ink = "#241f37";
export const violet = "#6142b6";
export type IconName = ComponentProps<typeof Feather>["name"];
export function Icon({ name, size = 20, color = ink }: { name: IconName; size?: number; color?: string }) {
  return <Feather accessible={false} importantForAccessibility="no" name={name} size={size} color={color} />;
}

export function Wordmark() {
  return (
    <View style={s.inline}>
      <Image
        accessible={false}
        source={require("../assets/amana-mark.png")}
        style={{ width: 30, height: 30 }}
      />
      <Text style={s.brand}>amana</Text>
    </View>
  );
}

export function IconButton({ icon, label, onPress }: { icon: IconName; label: string; onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={({ pressed }) => [s.iconButton, pressed && s.pressed]}
    >
      <Icon name={icon} />
    </Pressable>
  );
}

const avatarColors = [
  ["#eee8ff", "#5a389e"],
  ["#e0efe9", "#27654e"],
  ["#ffe7dc", "#91492a"],
  ["#e2edf9", "#386089"],
  ["#f6e2eb", "#883c60"],
];

export function Avatar({ name, address }: { name?: string | null; address?: string }) {
  const title = name?.trim() || address?.split("@")[0] || "?";
  const words = title.split(/[\s._-]+/).filter(Boolean);
  const initials = (
    (words[0]?.[0] ?? "?") + (words.length > 1 ? words[words.length - 1][0] : "")
  ).toUpperCase();
  const hash = Array.from(address || title).reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 0);
  const [backgroundColor, color] = avatarColors[hash % avatarColors.length];
  return (
    <View
      accessible={false}
      importantForAccessibility="no-hide-descendants"
      aria-hidden
      style={[s.avatar, { backgroundColor }]}
    >
      <Text style={{ color, fontSize: 15, fontWeight: "700" }}>{initials}</Text>
    </View>
  );
}

export function errorText(error: unknown) {
  return error instanceof Error ? error.message : "Une erreur est survenue.";
}

type Load<T> = { value?: T; error?: string };
export function useLoad<T>(load: () => Promise<T>) {
  const [state, setState] = useState<Load<T>>({});
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setState({});
    load()
      .then((value) => {
        if (active) setState({ value });
      })
      .catch((error) => {
        if (active) setState({ error: errorText(error) });
      });
    return () => {
      active = false;
    };
  }, [load, attempt]);
  return { ...state, retry: () => setAttempt((n) => n + 1) };
}

export function Action({
  label,
  onPress,
  primary,
  disabled,
  icon,
}: {
  label: string;
  onPress: () => void;
  primary?: boolean;
  disabled?: boolean;
  icon?: IconName;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [s.action, primary && s.primary, (pressed || disabled) && s.dim]}
    >
      {icon && <Icon name={icon} size={17} color={primary ? "#fff" : violet} />}
      <Text style={[s.actionText, primary && s.white]}>{label}</Text>
    </Pressable>
  );
}

export function Loading({ error, retry }: { error?: string; retry: () => void }) {
  if (error)
    return (
      <View style={s.content}>
        <Text accessibilityRole="alert" style={s.error}>
          {error}
        </Text>
        <Action label="Réessayer" icon="refresh-cw" onPress={retry} />
      </View>
    );
  return (
    <View style={[s.content, s.inline]}>
      <ActivityIndicator color={violet} />
      <Text style={s.muted}>Chargement…</Text>
    </View>
  );
}

export const s = StyleSheet.create({
  screen: { flex: 1, backgroundColor: "#f0edf8" },
  page: { width: "100%", maxWidth: 760, alignSelf: "center", flex: 1, backgroundColor: "#fff" },
  bar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 19,
    paddingVertical: 6,
    backgroundColor: "#f2eefb",
  },
  brand: { fontWeight: "700", fontSize: 23, letterSpacing: -1.2, color: ink },
  inline: { flexDirection: "row", alignItems: "center", gap: 9 },
  content: { padding: 22, gap: 14 },
  title: { fontSize: 32, lineHeight: 39, letterSpacing: -1.15, fontWeight: "700", color: ink },
  text: { fontSize: 16, lineHeight: 25, color: "#332e41" },
  muted: { fontSize: 14, lineHeight: 20, color: "#686376" },
  error: { fontSize: 15, color: "#a32d43" },
  bold: { color: ink, fontWeight: "600", fontSize: 17 },
  action: {
    gap: 9,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    alignSelf: "flex-start",
    minHeight: 44,
    paddingHorizontal: 16,
    borderRadius: 12,
    backgroundColor: "#f2eefb",
  },
  primary: { backgroundColor: violet },
  dim: { opacity: 0.55 },
  actionText: { color: violet, fontSize: 15, fontWeight: "600" },
  white: { color: "#fff" },
  pressed: { opacity: 0.65 },
  iconButton: { width: 44, height: 44, alignItems: "center", justifyContent: "center", borderRadius: 22 },
  avatar: { width: 41, height: 41, borderRadius: 14, alignItems: "center", justifyContent: "center" },
  masthead: { backgroundColor: "#f2eefb", paddingHorizontal: 22, paddingTop: 16, paddingBottom: 22, gap: 10 },
  between: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10 },
  chip: {
    alignSelf: "flex-start",
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    maxWidth: "100%",
    minHeight: 44,
    paddingHorizontal: 13,
    borderRadius: 22,
    backgroundColor: "#fff",
    borderWidth: 1,
    borderColor: "#dfd8ec",
  },
  chipText: { color: "#4b405e", fontSize: 14, fontWeight: "600", flexShrink: 1 },
  section: {
    paddingHorizontal: 22,
    paddingTop: 21,
    paddingBottom: 5,
    fontSize: 13,
    fontWeight: "600",
    color: "#736b84",
  },
  entry: { flexDirection: "row", alignItems: "flex-start", gap: 12, paddingHorizontal: 20, paddingTop: 14 },
  entryBody: { flex: 1, gap: 3, paddingBottom: 14, borderBottomWidth: 1, borderColor: "#eeebf1" },
  sender: { flex: 1, color: ink, fontSize: 14, lineHeight: 20 },
  subject: { fontSize: 16, lineHeight: 21, color: ink },
  snippet: { color: "#696576", fontSize: 14, lineHeight: 20 },
  time: { color: "#716a80", fontSize: 12, fontVariant: ["tabular-nums"] },
  dot: { width: 7, height: 7, borderRadius: 4, backgroundColor: violet },
  card: {
    borderWidth: 1,
    borderColor: "#e6e1ed",
    borderRadius: 18,
    overflow: "hidden",
    backgroundColor: "#fff",
  },
  reply: {
    backgroundColor: "#f6f3fb",
    borderColor: "#e5dff0",
    borderWidth: 1,
    padding: 18,
    gap: 10,
    borderRadius: 18,
    marginTop: 10,
  },
  input: {
    backgroundColor: "#fff",
    borderColor: "#d8d1e4",
    borderWidth: 1,
    borderRadius: 12,
    minHeight: 106,
    textAlignVertical: "top",
    padding: 14,
    fontSize: 16,
    color: ink,
  },
  code: {
    color: "#493584",
    backgroundColor: "#ede7fb",
    borderRadius: 10,
    overflow: "hidden",
    padding: 12,
    textAlign: "center",
    fontWeight: "700",
    fontSize: 26,
    letterSpacing: 3,
    fontVariant: ["tabular-nums"],
  },
});
