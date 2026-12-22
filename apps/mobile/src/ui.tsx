/** Shared building blocks in the FUO style (prototype: .btn.pri, .card, .ey, .alert). */
import React from 'react';
import { ActivityIndicator, Image, ImageStyle, Pressable, ScrollView, StyleProp, StyleSheet, Text, TextInput, TextInputProps, View, ViewStyle } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { font, radius, space, useTheme } from './theme';

const LOGO = require('../assets/brand/fuo-logo.png');
const LOGO_HOME = require('../assets/brand/fuo-logo-home.png');
/** Width ÷ height of the FUO logo (the client's own artwork). */
export const LOGO_RATIO = 1320 / 366;

/**
 * The FUO logo: the client's own artwork, as an image (never typed text). The images are already coloured, so nothing
 * is tinted in code. Olive (#78725A, the client's colour) on light and dark screens. `onPhoto`: the same olive slightly
 * brighter (#8C8569), only over the photo on the passenger home screen, where plain olive looks faded (the client's
 * choice, 18 Dec 2026). Never white.
 */
export function Logo({ height = 20, onPhoto = false, style }: { height?: number; onPhoto?: boolean; style?: StyleProp<ImageStyle> }) {
  return <Image source={onPhoto ? LOGO_HOME : LOGO} resizeMode="contain" accessible accessibilityRole="image" accessibilityLabel="FUO"
    style={[{ height, width: height * LOGO_RATIO }, style]} />;
}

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
    h1: { fontFamily: font.black, fontSize: 27, letterSpacing: -0.5, lineHeight: 32 },
    h2: { fontFamily: font.bold, fontSize: 20, letterSpacing: -0.2 },
    h3: { fontFamily: font.semibold, fontSize: 15 },
    body: { fontFamily: font.regular, fontSize: 14.5, lineHeight: 21 },
    sm: { fontFamily: font.regular, fontSize: 13, lineHeight: 18 },
    xs: { fontFamily: font.regular, fontSize: 11.5 },
    ey: { fontFamily: font.medium, fontSize: 11, letterSpacing: 1.1, textTransform: 'uppercase' as const },
  }[v];
  return <Text numberOfLines={numberOfLines} style={[s, { color: color ?? (v === 'sm' || v === 'xs' || v === 'ey' ? c.mut : c.ink) }, style]}>{children}</Text>;
}

export function Button({ title, onPress, kind = 'pri', busy, disabled, right, style }: { title: string; onPress: () => void; kind?: 'pri' | 'ghost' | 'sos' | 'acc' | 'soft' | 'softSos'; busy?: boolean; disabled?: boolean; right?: string; style?: ViewStyle }) {
  const { c } = useTheme();
  const bg = { pri: c.pri, ghost: 'transparent', sos: c.sos, acc: c.acc, soft: c.pan2, softSos: c.pan2 }[kind];
  const fg = { pri: c.onPri, ghost: c.ink, sos: '#fff', acc: c.onAcc, soft: c.ink, softSos: c.sos }[kind];
  return (
    <Pressable accessibilityRole="button" onPress={onPress} disabled={disabled || busy}
      style={({ pressed }) => [{ backgroundColor: bg, borderRadius: radius.pill, paddingVertical: 16, paddingHorizontal: 22, flexDirection: 'row', alignItems: 'center',
        justifyContent: right ? 'space-between' : 'center', opacity: disabled ? 0.45 : pressed ? 0.85 : 1, borderWidth: kind === 'ghost' ? 1 : 0, borderColor: c.line }, style]}>
      {busy ? <ActivityIndicator color={fg} /> : <Text style={{ color: fg, fontFamily: font.semibold, fontSize: 15 }}>{title}</Text>}
      {right && !busy ? <Text style={{ color: fg, fontFamily: font.bold, fontSize: 15 }}>{right}</Text> : null}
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
      {/* The label is read out by screen readers too (p.accessibilityLabel, when given, wins). */}
      <TextInput placeholderTextColor={c.ph} accessibilityLabel={p.label} {...p}
        style={[{ backgroundColor: c.pan, borderRadius: radius.md, borderWidth: 1, borderColor: c.line, paddingHorizontal: 16, paddingVertical: 13, fontSize: 15.5, color: c.ink, fontFamily: font.regular }, p.style]} />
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
      <Text style={{ color: on ? c.bg : c.ink, fontFamily: font.regular, fontSize: 13 }}>{label}</Text>
    </Pressable>
  );
}

/** A checkbox with its label (terms, confirmations). */
export function Check({ on, onPress, children }: { on: boolean; onPress: () => void; children: React.ReactNode }) {
  const { c } = useTheme();
  return (
    <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: on }} onPress={onPress} style={{ flexDirection: 'row', gap: 12, alignItems: 'flex-start' }}>
      <View style={{ width: 22, height: 22, borderRadius: 6, borderWidth: 1.5, borderColor: on ? c.ink : c.line, backgroundColor: on ? c.ink : c.pan, alignItems: 'center', justifyContent: 'center' }}>
        {on ? <Text style={{ color: c.pan, fontSize: 13, fontFamily: font.bold }}>✓</Text> : null}
      </View>
      <Text style={{ flex: 1, fontFamily: font.regular, fontSize: 13.5, lineHeight: 19, color: c.mut }}>{children}</Text>
    </Pressable>
  );
}

export const errMsg = (e: unknown) => (e as any)?.message ?? 'Something went wrong';
