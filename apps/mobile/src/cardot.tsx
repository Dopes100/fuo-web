/**
 * The car on the flat maps: a small round badge with a pointer that turns with the car's heading
 * (the marker is flat on the map and rotated by the caller), like the car in the prototype.
 */
import { View } from 'react-native';
import { useTheme } from './theme';

export function CarDot() {
  const { c } = useTheme();
  return (
    <View style={{ width: 34, height: 34, alignItems: 'center', justifyContent: 'center' }}>
      <View style={{ position: 'absolute', top: 0, width: 0, height: 0, borderLeftWidth: 6, borderRightWidth: 6, borderBottomWidth: 8,
        borderLeftColor: 'transparent', borderRightColor: 'transparent', borderBottomColor: c.ink }} />
      <View style={{ width: 24, height: 24, borderRadius: 12, backgroundColor: c.ink, borderWidth: 3, borderColor: '#fff',
        shadowColor: '#000', shadowOpacity: 0.25, shadowRadius: 4, shadowOffset: { width: 0, height: 2 }, elevation: 4 }} />
    </View>
  );
}
