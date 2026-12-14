/** Shared building blocks in the FUO style (prototype: .btn.pri, .card, .ey, .alert). */
import React from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, TextInput, TextInputProps, View, ViewStyle } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { font, radius, space, useTheme } from './theme';

export function Screen({ children, scroll = true, pad = true }: { children: React.ReactNode; scroll?: boolean; pad?: boolean }) {
  const { c } = useTheme();
  const body = <View style={{ padding: pad ? space(5) : 0, gap: space(4) }}>{children}</View>;
  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: c.bg }} edges={['top', 'left', 'right']}>
      {scroll ? <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingBottom: space(10) }}>{body}</ScrollView> : <View style={{ flex: 1 }}>{children}</View>}
    </SafeAreaView>
  );
}

export function T({ children, v = 'body', style, color, numberOfLines }: { children: React.ReactNode; v?: 'h1' | 'h2' | 'h3' | 'body' | 'sm' | 'xs' | 'ey'; style?: any; color?: string; numberOfLines?: number }) {
  const { c } = useTheme();
  const s = {
    h1: { fontFamily: font.black, fontSize: 30, letterSpacing: -0.8, lineHeight: 34 },
    h2: { fontFamily: font.bold, fontSize: 22, letterSpacing: -0.4 },
    h3: { fontFamily: font.semibold, fontSize: 17 },
    body: { fontFamily: font.regular, fontSize: 16, lineHeight: 22 },
    sm: { fontFamily: font.regular, fontSize: 14, lineHeight: 19 },
    xs: { fontFamily: font.medium, fontSize: 12 },
    ey: { fontFamily: font.semibold, fontSize: 12, letterSpacing: 1.2, textTransform: 'uppercase' as const },
  }[v];
  return <Text numberOfLines={numberOfLines} style={[s, { color: color ?? (v === 'sm' || v === 'xs' || v === 'ey' ? c.mut : c.ink) }, style]}>{children}</Text>;
}

export function Button({ title, onPress, kind = 'pri', busy, disabled, right, style }: { title: string; onPress: () => void; kind?: 'pri' | 'ghost' | 'sos' | 'acc'; busy?: boolean; disabled?: boolean; right?: string; style?: ViewStyle }) {
  const { c } = useTheme();
  const bg = { pri: c.pri, ghost: 'transparent', sos: c.sos, acc: c.acc }[kind];
  const fg = { pri: c.onPri, ghost: c.ink, sos: '#fff', acc: c.onAcc }[kind];
  return (
    <Pressable accessibilityRole="button" onPress={onPress} disabled={disabled || busy}
      style={({ pressed }) => [{ backgroundColor: bg, borderRadius: radius.pill, paddingVertical: 16, paddingHorizontal: 22, flexDirection: 'row', alignItems: 'center',
        justifyContent: right ? 'space-between' : 'center', opacity: disabled ? 0.45 : pressed ? 0.85 : 1, borderWidth: kind === 'ghost' ? 1 : 0, borderColor: c.line }, style]}>
      {busy ? <ActivityIndicator color={fg} /> : <Text style={{ color: fg, fontFamily: font.semibold, fontSize: 16 }}>{title}</Text>}
      {right && !busy ? <Text style={{ color: fg, fontFamily: font.bold, fontSize: 16 }}>{right}</Text> : null}
    </Pressable>
  );
}

export function Card({ children, style, onPress, selected }: { children: React.ReactNode; style?: ViewStyle; onPress?: () => void; selected?: boolean }) {
  const { c } = useTheme();
  const st = [{ backgroundColor: c.pan, borderRadius: radius.xl, padding: space(4), borderWidth: selected ? 2 : StyleSheet.hairlineWidth, borderColor: selected ? c.ink : c.line, gap: space(2) }, style];
  return onPress ? <Pressable onPress={onPress} style={({ pressed }) => [st, { opacity: pressed ? 0.9 : 1 }]}>{children}</Pressable> : <View style={st}>{children}</View>;
}

export function Input(p: TextInputProps & { label?: string }) {
  const { c } = useTheme();
  return (
    <View style={{ gap: 6 }}>
      {p.label ? <T v="ey">{p.label}</T> : null}
      <TextInput placeholderTextColor={c.mut} {...p}
        style={[{ backgroundColor: c.pan, borderRadius: radius.md, borderWidth: 1, borderColor: c.line, paddingHorizontal: 16, paddingVertical: 14, fontSize: 17, color: c.ink, fontFamily: font.medium }, p.style]} />
    </View>
  );
}

export function Alert({ tone = 'info', title, children }: { tone?: 'info' | 'warn' | 'ok' | 'sos'; title: string; children?: React.ReactNode }) {
  const { c } = useTheme();
  const col = { info: c.acc, warn: c.warn, ok: c.ok, sos: c.sos }[tone];
  return (
    <View style={{ borderLeftWidth: 4, borderLeftColor: col, backgroundColor: c.pan2, borderRadius: radius.md, padding: space(3), gap: 2 }}>
      <T v="h3" style={{ fontSize: 15 }}>{title}</T>
      {children ? <T v="sm">{children}</T> : null}
    </View>
  );
}

export function Row({ children, style }: { children: React.ReactNode; style?: ViewStyle }) {
  return <View style={[{ flexDirection: 'row', alignItems: 'center', gap: space(3) }, style]}>{children}</View>;
}

export function Chip({ label, on, onPress }: { label: string; on?: boolean; onPress: () => void }) {
  const { c } = useTheme();
  return (
    <Pressable onPress={onPress} style={{ paddingVertical: 8, paddingHorizontal: 14, borderRadius: radius.pill, borderWidth: 1, borderColor: on ? c.ink : c.line, backgroundColor: on ? c.ink : c.pan }}>
      <Text style={{ color: on ? c.bg : c.ink, fontFamily: font.medium, fontSize: 14 }}>{label}</Text>
    </Pressable>
  );
}

export const errMsg = (e: unknown) => (e as any)?.message ?? 'Something went wrong';
