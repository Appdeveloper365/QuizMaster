# QuizMaster Android APK

The app includes a matched Capacitor 7 toolchain and an Android configuration (`appId: com.quizmaster`, `appName: QuizMaster` — see `capacitor.config.ts` and `android/app/build.gradle`). The web UI is fully responsive and uses Android safe-area insets.

## Two separate builds

The web app and the APK are built independently, into independent folders — building one never touches the other:

| Target | Command | Output |
| --- | --- | --- |
| PWA / web deploy | `npm run build:pwa` (alias: `npm run build`) | `dist/` → GitHub Pages |
| APK (Android app) | `npm run build:apk` | `dist-app/` → Capacitor → `android/app/build/outputs/apk/debug/app-debug.apk` |

`capacitor.config.ts` points `webDir` at `dist-app`, so the PWA folder (`dist`) can never leak into the APK and vice versa. Each target has its own discard switch: `npm run clean:pwa`, `npm run clean:app` (also `apk:clean`), or `npm run clean` for both. Everything `clean:app` removes is generated output — `build:apk` regenerates it.

## Build the debug APK

Prerequisites: a current JDK and Android SDK, with `ANDROID_HOME` configured.

The Capacitor `android/` native project is checked in, but the copied web assets (`android/app/src/main/assets/public`) are gitignored — they are produced by `cap sync`, so run it after a fresh clone or any web edit:

```bash
npm run build:apk            # = build:app + cap sync android + gradlew assembleDebug
# or step by step:
npm run build:app
cap sync android
cd android
./gradlew assembleDebug      # Windows: gradlew.bat assembleDebug
```

Output: `android/app/build/outputs/apk/debug/app-debug.apk`.

For a release APK, create a signing keystore, configure signing in `android/app/build.gradle`, and run `./gradlew assembleRelease`.

## Optional: ship an on-device model inside the APK

The on-device model (`Qwen3.5-4B-q4f16_1-MLC`, the single model SageStrike generates with) can go into the APK so the app works on-device with **no first-run download**. `scripts/fetch-model.mjs` bundles that model by default; pass other WebLLM `model_id`s as arguments to bundle those instead:

```bash
npm run fetch:model        # downloads the model into public/models/ (resumes if interrupted)
npm run build:app          # copies it into dist-app/, then into the APK's web assets
cap sync android           # → rebuild gradlew as above
```

The weights are copied into `dist-app` only by `build:app`. The PWA build (`build:pwa`) copies them too, so run `node scripts/clean-build.mjs dist/models` before deploying to GitHub Pages if you fetched a model for the APK and do not want gigabytes in the web deploy.

This grows the APK by the model's size (the exact figure is printed by the script). Models are dist assets and need no asset-pack plumbing — direct APK distribution has no size cap. Models *not* fetched simply keep the existing download-on-first-use behavior, so this step is optional per model. Re-run `fetch:model` after upgrading `@mlc-ai/web-llm` so weights match the bundled engine.

## Device notes

- The quiz, progression, and offline hints work without WebGPU.
- WebLLM requires a WebGPU-capable Android System WebView and enough free GPU memory/storage for the model you select.
- The first WebLLM load downloads real model artifacts over the network — unless that model was bundled into the APK (see above), in which case it loads locally with no download. Later loads reuse WebLLM's persistent Cache API storage. Data Saver disables automatic startup downloads.
- SageStrike generates with one resident model (`Qwen3.5-4B-q4f16_1-MLC`, ~2.5 GB GPU memory). BrainForge's helper list spans smaller to larger builds — Qwen3.5 0.8B, Qwen3 1.7B, Qwen2.5 1.5B/3B/7B, Qwen3.5 4B/9B — so low-memory devices can pick a smaller helper in Settings.
- On-device model weights are session-scoped: they are downloaded on first use and deleted from the browser/WebView cache when the app is closed, so stale weights never pile up. Each fresh start re-downloads (or loads instantly from the APK bundle, if the model was fetched at build time).
- Puter sign-in and OpenRouter require network access. OpenRouter keys remain on the device and are sent only to OpenRouter.
