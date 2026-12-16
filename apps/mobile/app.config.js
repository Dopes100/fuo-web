// Build-time settings layered on app.json. Values come from environment
// variables (EAS environment variables or your shell), never from this file.
//
//   EXPO_PUBLIC_API_URL            API address the app talks to, e.g. https://api.example.com
//   GOOGLE_MAPS_ANDROID_API_KEY    Google Maps SDK for Android key (required on Android:
//                                  without it the app closes when a map opens)
//   FUO_ALLOW_HTTP=1               test builds only: allow a plain http:// API address
//                                  (Android blocks http in release builds by default)
//   FUO_DISABLE_MINIFY=1           test builds only: skip R8 code shrinking (set in eas.json
//                                  for the preview APK)

// R8 keep rules. react-native-maps runs map tiles through a WorkManager Worker
// (com.rnmaps.maps.MapTileWorker). WorkManager creates workers by reflection with the
// (Context, WorkerParameters) constructor, so R8 must not remove or rename it.
const PROGUARD_RULES = `
-keep class * extends androidx.work.ListenableWorker { public <init>(android.content.Context, androidx.work.WorkerParameters); }
-keep class * extends androidx.work.InputMerger { public <init>(); }
-keep class androidx.work.impl.WorkDatabase_Impl { *; }
-keep class * extends androidx.room.RoomDatabase { <init>(); }
-keep class com.rnmaps.maps.** { *; }
-keep class com.google.android.gms.maps.** { *; }
-keep interface com.google.android.gms.maps.** { *; }
-dontwarn com.google.android.gms.**
`;
module.exports = ({ config }) => {
  const apiUrl = process.env.EXPO_PUBLIC_API_URL || config.extra?.apiUrl;
  const mapsKey = process.env.GOOGLE_MAPS_ANDROID_API_KEY;
  const allowHttp = process.env.FUO_ALLOW_HTTP === '1';
  const minify = process.env.FUO_DISABLE_MINIFY !== '1';

  if ((process.env.EAS_BUILD_PLATFORM === 'android' || process.env.FUO_CHECK_BUILD === '1') && !globalThis.__fuoWarned) {
    globalThis.__fuoWarned = true;
    if (!mapsKey) console.warn('[fuo] GOOGLE_MAPS_ANDROID_API_KEY is not set: maps will not work on Android.');
    if (!apiUrl || /localhost|127\.0\.0\.1/.test(apiUrl))
      console.warn('[fuo] EXPO_PUBLIC_API_URL is not set or points to localhost: a phone cannot reach it.');
    if (apiUrl?.startsWith('http://') && !allowHttp)
      console.warn('[fuo] API address uses http://. Use https://, or set FUO_ALLOW_HTTP=1 for a test build.');
  }

  return {
    ...config,
    android: {
      ...config.android,
      ...(mapsKey ? { config: { ...(config.android?.config || {}), googleMaps: { apiKey: mapsKey } } } : {}),
    },
    plugins: [
      ...(config.plugins || []),
      ['expo-build-properties', {
        android: {
          usesCleartextTraffic: allowHttp,
          enableMinifyInReleaseBuilds: minify,
          extraProguardRules: PROGUARD_RULES,
        },
      }],
    ],
    extra: { ...config.extra, apiUrl },
  };
};
