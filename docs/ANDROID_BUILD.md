# Building the Android app (APK)

The app is an Expo (SDK 58) project in `apps/mobile`. There is no `android/` folder in the
repository: it is generated at build time. Do not commit it.

The browser version can also be installed as a web app on HTTPS: Android offers the browser
install prompt (with menu instructions as a fallback), and iOS Safari shows Share → Add to
Home Screen. This does not create or publish an APK or an App Store release; native download
links are configured separately in `apps/mobile/src/downloads.ts`.

## Before the first build you need

| What | Why | Where it goes |
|---|---|---|
| **API address over HTTPS** (e.g. `https://api.yourdomain.com`) | A phone cannot reach `localhost`. Android also blocks plain `http://` in release builds. For testing, `deploy/test-server/README.md` sets up a server with HTTPS in one command | `EXPO_PUBLIC_API_URL` |
| **Google Maps SDK for Android key** | `react-native-maps` uses Google Maps on Android. Without a key the app closes when a map opens | `GOOGLE_MAPS_ANDROID_API_KEY` |
| An Expo account (for EAS cloud builds) | EAS builds the APK on Expo's servers, no Android Studio needed | `npx eas-cli login` |

Create the Maps key in Google Cloud: enable "Maps SDK for Android", then restrict the key to
the package `africa.intellik.fuo` and your signing certificate's SHA-1. Never commit keys.

For a quick test against a server on your own network without HTTPS, also set
`FUO_ALLOW_HTTP=1`. Never use that for a store build.

## Option A: EAS cloud build (recommended)

```bash
cd apps/mobile
npm install
npx eas-cli login
npx eas-cli init                      # links the project to your Expo account (first time only)
npx eas-cli env:create --environment preview --name EXPO_PUBLIC_API_URL --value https://api.yourdomain.com --visibility plaintext
npx eas-cli env:create --environment preview --name GOOGLE_MAPS_ANDROID_API_KEY --value YOUR_KEY --visibility sensitive
npx eas-cli build -p android --profile preview      # gives a download link to an .apk
```

`--profile production` builds an `.aab` for the Play Store instead (set the same variables
in the `production` environment).

## Option B: local build

Needs JDK 17 and the Android SDK (Android Studio installs both; set `ANDROID_HOME`).

```bash
cd apps/mobile
npm install
export EXPO_PUBLIC_API_URL=https://api.yourdomain.com
export GOOGLE_MAPS_ANDROID_API_KEY=YOUR_KEY
export FUO_DISABLE_MINIFY=1            # test APK: skip R8; leave unset for store builds
npx expo prebuild -p android --clean   # --clean matters: an old android/ folder keeps old settings
cd android && ./gradlew assembleRelease
# APK: android/app/build/outputs/apk/release/app-release.apk
```

The generated project signs release builds with a debug key: fine for testing, not for the
Play Store. Use EAS (it manages the upload key) or add your own keystore for store builds.

## Common errors

| Error | Cause and fix |
|---|---|
| `eas build` asks for a build profile or makes an `.aab` | Use `--profile preview` (APK). `eas.json` is in `apps/mobile` |
| `SDK location not found` | Android SDK not installed or `ANDROID_HOME` not set (local builds only) |
| `Unsupported class file major version` / Gradle Java errors | Use JDK 17 |
| Build runs from the repository root and fails to find Expo | Run commands inside `apps/mobile`. It is not an npm workspace and has its own `node_modules` |
| R8 error, or crash mentioning `MapTileWorker`, `WorkerParameters`, `<init>` or "Could not instantiate" | R8 (release code shrinking) removed the constructor of a WorkManager worker used by `react-native-maps`. Fixed: keep rules are in `app.config.js`, and the `preview` APK profile turns R8 off. Run `npx expo prebuild -p android --clean` after pulling so the rules reach `android/app/proguard-rules.pro` |
| `Missing classes detected while running R8` | Copy the lines from `android/app/build/outputs/mapping/release/missing_rules.txt` into `PROGUARD_RULES` in `app.config.js`, or build with `FUO_DISABLE_MINIFY=1` for testing |
| App installs but closes when the map opens | `GOOGLE_MAPS_ANDROID_API_KEY` missing or the key is restricted to the wrong SHA-1 |
| App opens but sign-in times out / "Network request failed" | `EXPO_PUBLIC_API_URL` is `localhost` or `http://`. Use the server's HTTPS address |

The build prints `[fuo] ...` warnings when the key or API address is missing.

## If the installed app closes straight away ("FUO keeps stopping")

1. Make sure the APK was built from the latest `main` with `--clean` (or a fresh EAS build).
   Older builds had R8 strip WorkManager's constructors, which crashes the app at launch,
   before any FUO screen appears.
2. JavaScript errors now show on screen ("FUO hit an error" / "Something went wrong")
   instead of closing the app. Screenshot it and send it.
3. If the app still just closes, it is a native crash. Connect the phone with USB
   debugging on and run:

   ```bash
   adb logcat -c
   # open the app on the phone, wait for it to close, then:
   adb logcat -d -b crash > fuo-crash.txt
   adb logcat -d | grep -E "AndroidRuntime|ReactNativeJS|FATAL" >> fuo-crash.txt
   ```

   Send `fuo-crash.txt`. The first lines after `FATAL EXCEPTION` name the cause.
