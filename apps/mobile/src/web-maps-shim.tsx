/** Web preview only: react-native-maps has no web version, so the browser preview shows a plain map placeholder. */
import React from 'react';
import { View, Text } from 'react-native';
export const Marker = (_: any) => null;
export default function MapView({ style }: any) {
  return (
    <View style={[{ backgroundColor: '#E4E1D9', alignItems: 'center', justifyContent: 'center' }, style]}>
      <Text style={{ color: '#6A6555', fontSize: 13 }}>Map (shown on Android and iOS)</Text>
    </View>
  );
}
