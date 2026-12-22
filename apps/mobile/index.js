// Entry point: install the crash reporter before any app code loads, then start Expo Router.
import './src/crash';
// Defines the background location task at startup: the phone can start FUO in the background with no screen open.
import './src/bglocation';
import 'expo-router/entry';
