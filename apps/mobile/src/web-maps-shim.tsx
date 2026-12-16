/**
 * Web preview only: react-native-maps has no web version, so the browser preview shows a plain map placeholder.
 * It supports the same calls the screens make (fit, move, "what is under this point") so the screens still work;
 * on Android and iOS the real map is used.
 */
import React, { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import { View, Text } from 'react-native';
import { font } from './theme';

export const Marker = (_: any) => null;
export const Polyline = (_: any) => null;

const MapView = forwardRef(function MapView({ style, initialRegion, onRegionChangeComplete }: any, ref) {
  const region = useRef(initialRegion ?? { latitude: -26.1076, longitude: 28.0567, latitudeDelta: 0.05, longitudeDelta: 0.05 });
  useImperativeHandle(ref, () => ({
    animateToRegion: (r: any) => { region.current = r; onRegionChangeComplete?.(r, {}); },
    fitToCoordinates: () => {},
    animateCamera: () => {},
    coordinateForPoint: async () => ({ latitude: region.current.latitude, longitude: region.current.longitude }),
  }));
  useEffect(() => { onRegionChangeComplete?.(region.current, {}); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <View style={[{ backgroundColor: '#E4E1D9', alignItems: 'center', justifyContent: 'center' }, style]}>
      <Text style={{ color: '#6A6555', fontSize: 13, fontFamily: font.regular }}>Map (shown on Android and iOS)</Text>
    </View>
  );
});
export default MapView;
