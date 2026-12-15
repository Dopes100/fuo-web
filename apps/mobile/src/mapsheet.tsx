/**
 * Full-screen map with a bottom sheet on top (booking and live trip screens).
 * Drag the handle down to see the whole map (pinch to zoom, drag to move it), up to see everything.
 * Tapping the handle switches between "map" and "details". No extra libraries: built-in Animated + PanResponder.
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Animated, LayoutChangeEvent, PanResponder, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { font, radius, space, useTheme } from './theme';
import { T } from './ui';

export type Snap = 'peek' | 'half' | 'full';

export function MapSheet({ map, overlay, header, footer, children, snap, onSnap, peek = 168 }: {
  map: React.ReactNode;            // the MapView, drawn under everything
  overlay?: React.ReactNode;       // things floating on the map (centre pin, "my location" button)
  header?: React.ReactNode;        // always visible at the top of the sheet, also when it is lowered
  children?: React.ReactNode;      // the rest of the sheet (scrolls)
  footer?: React.ReactNode;        // pinned to the bottom of the raised sheet (the main action, e.g. "Choose Saver")
  snap: Snap;
  onSnap: (s: Snap) => void;
  peek?: number;                   // how much of the sheet shows when lowered
}) {
  const { c } = useTheme();
  const [h, setH] = useState(0);                          // height of the area (screen minus the tab bar)
  const sheetH = Math.max(h - 48, 0);                     // fully raised: leaves a strip of map at the top
  const shown = useMemo(() => ({ peek: Math.min(peek, sheetH), half: Math.round(h * 0.52), full: sheetH }), [h, sheetH, peek]);
  // The sheet's visible height is animated (not moved off-screen), so its scrolling area is always exactly what you see.
  const y = useRef(new Animated.Value(0)).current;        // how far the sheet is lowered from fully raised
  const at = useRef(0);
  const target = (s: Snap) => Math.max(sheetH - shown[s], 0);
  const height = Animated.subtract(sheetH, y);

  useEffect(() => {
    if (!h) return;
    at.current = target(snap);
    Animated.spring(y, { toValue: at.current, useNativeDriver: false, bounciness: 2, speed: 16 }).start();
  }, [snap, h]); // eslint-disable-line react-hooks/exhaustive-deps

  const pan = useMemo(() => PanResponder.create({
    // Capture: once the finger moves up or down, the drag wins over the handle's tap.
    onMoveShouldSetPanResponderCapture: (_, g) => Math.abs(g.dy) > 6 && Math.abs(g.dy) > Math.abs(g.dx),
    onMoveShouldSetPanResponder: (_, g) => Math.abs(g.dy) > 6 && Math.abs(g.dy) > Math.abs(g.dx),
    onPanResponderTerminationRequest: () => false,
    onPanResponderGrant: () => { y.stopAnimation((v) => { at.current = v; }); },
    onPanResponderMove: (_, g) => y.setValue(Math.min(Math.max(at.current + g.dy, 0), target('peek'))),
    onPanResponderRelease: (_, g) => {
      const now = Math.min(Math.max(at.current + g.dy, 0), target('peek'));
      // A flick picks the next position in its direction; a slow drag picks the nearest.
      const order: Snap[] = ['full', 'half', 'peek'];
      let pick: Snap = order.reduce((a, b) => (Math.abs(target(b) - now) < Math.abs(target(a) - now) ? b : a));
      if (g.vy > 0.8) pick = now > target('half') ? 'peek' : 'half';
      if (g.vy < -0.8) pick = now < target('half') ? 'full' : 'half';
      at.current = target(pick);
      Animated.spring(y, { toValue: at.current, useNativeDriver: false, bounciness: 2, speed: 16, velocity: g.vy }).start();
      onSnap(pick);
    },
  }), [sheetH, shown, onSnap]); // eslint-disable-line react-hooks/exhaustive-deps

  const lowered = snap === 'peek';
  return (
    <View style={{ flex: 1, backgroundColor: c.bg }} onLayout={(e: LayoutChangeEvent) => setH(e.nativeEvent.layout.height)}>
      <View style={StyleSheet.absoluteFill}>{map}</View>
      {overlay}
      {h ? (
        <Animated.View style={{ position: 'absolute', left: 0, right: 0, bottom: 0, height, overflow: 'hidden',
          backgroundColor: c.bg, borderTopLeftRadius: 26, borderTopRightRadius: 26,
          shadowColor: '#000', shadowOpacity: 0.18, shadowRadius: 18, shadowOffset: { width: 0, height: -4 }, elevation: 14 }}>
          <View {...pan.panHandlers}>
            <Pressable onPress={() => onSnap(lowered ? 'half' : 'peek')} accessibilityRole="button"
              accessibilityLabel={lowered ? 'Show details' : 'Lower to see the full map'} hitSlop={8}
              style={{ alignItems: 'center', paddingTop: 10, paddingBottom: 6 }}>
              <View style={{ width: 44, height: 5, borderRadius: 3, backgroundColor: c.line }} />
              {/* With a title bar the hint is left out when raised, so the fixed top bar stays thin. */}
              {lowered || !header ? <T v="xs" style={{ marginTop: 6, fontFamily: font.medium, userSelect: 'none' }}>{lowered ? 'Swipe up for details' : 'Swipe down to see the map'}</T> : null}
            </Pressable>
            {header ? <View style={{ paddingHorizontal: space(5), paddingBottom: space(2), gap: space(3), borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: c.line }}>{header}</View> : null}
          </View>
          <ScrollView style={{ flex: 1 }} keyboardShouldPersistTaps="handled" scrollEnabled={!lowered}
            contentContainerStyle={{ paddingHorizontal: space(5), paddingTop: space(1), gap: space(4), paddingBottom: space(6) }}>
            {children}
          </ScrollView>
          {/* The main action stays put at the bottom, also when the sheet is lowered to see the map. */}
          {footer ? (
            <View style={{ paddingHorizontal: space(5), paddingTop: space(2), paddingBottom: space(2), borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: c.line, backgroundColor: c.bg }}>{footer}</View>
          ) : null}
        </Animated.View>
      ) : null}
    </View>
  );
}

/** Round floating button on the map (e.g. "my location"). */
export function MapButton({ label, onPress, style, children }: { label: string; onPress: () => void; style?: any; children: React.ReactNode }) {
  const { c } = useTheme();
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress}
      style={({ pressed }) => [{ width: 46, height: 46, borderRadius: radius.pill, backgroundColor: c.pan, alignItems: 'center', justifyContent: 'center',
        borderWidth: StyleSheet.hairlineWidth, borderColor: c.line, opacity: pressed ? 0.85 : 1,
        shadowColor: '#000', shadowOpacity: 0.15, shadowRadius: 8, shadowOffset: { width: 0, height: 2 }, elevation: 6 }, style]}>
      {children}
    </Pressable>
  );
}

/** The pin in the middle of the map while choosing a place by moving the map. */
export function CentrePin({ color, bottomInset }: { color: string; bottomInset: number }) {
  // The visible map is the area above the lowered sheet, so the pin sits in the middle of that area.
  return (
    <View pointerEvents="none" style={{ position: 'absolute', left: 0, right: 0, top: 0, bottom: bottomInset, alignItems: 'center', justifyContent: 'center' }}>
      <View style={{ alignItems: 'center', marginBottom: 42 }}>
        <View style={{ width: 30, height: 30, borderRadius: 15, backgroundColor: color, borderWidth: 4, borderColor: '#fff',
          shadowColor: '#000', shadowOpacity: 0.3, shadowRadius: 6, shadowOffset: { width: 0, height: 3 }, elevation: 8 }} />
        <View style={{ width: 3, height: 16, backgroundColor: color }} />
        <View style={{ width: 10, height: 4, borderRadius: 5, backgroundColor: 'rgba(0,0,0,0.25)' }} />
      </View>
    </View>
  );
}
