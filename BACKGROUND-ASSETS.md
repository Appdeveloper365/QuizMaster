# Background Assets for On-Device Models — Feasibility & Design

> [!IMPORTANT] Status: implemented
> The native plugin (`plugins/quizmaster-background-assets/`), Xcode wiring
> (`scripts/patch-ba-plugin.rb`, applied by `scripts/ios-sync.sh`) and web
> layer (`src/shared/backgroundAssets.ts`) are in place and compile. What
> remains is **real-device validation** (custom-scheme fetch inside WKWebView +
> WebLLM shard loading) and uploading the `.aar` packs to App Store Connect.

Assessment of Apple's **Background Assets** framework for delivering WebLLM
model weights outside the app binary, based on the actual codebase
(`src/modules/forge/lib/webllm.ts`, `src/shared/bundled.ts`) and tooling
verified on this machine (Xcode 27.3 ships `xcrun ba-package` ✓).

## Verdict

**Yes — it's a strong fit, and the codebase already contains the exact hook
needed.** `src/shared/bundled.ts` already rewrites WebLLM's `model_list` URLs
to local paths for models bundled in the app package (`buildAppConfig`).
Background Assets extends that same pattern: instead of weights living in the
binary, they live in an OS-managed asset pack, and the app points WebLLM at
the locally-served copy. WebLLM cannot tell the difference.

## What Background Assets actually solves here

| Problem today | With Background Assets |
|---|---|
| Weights downloaded via WebLLM land in the WKWebView Cache API — subject to WebKit storage quota/eviction and app-data wipes | OS-managed storage outside the WebView; survives app updates; system-level resumability |
| No model until the user triggers a multi-hundred-MB download inside the app | `prefetch` policy can deliver models silently after install → AI helper ready almost immediately |
| Model updates require a new binary (if bundled) | Asset packs update **independently of the app binary** — push a new quantization without App Review |
| Binary-size pressure if weights are bundled | Initial install stays ~20 MB; packs download separately (200 GB/app hosting headroom) |

> [!IMPORTANT] Scope honestly: the iOS memory gate already caps usable models
> The app's own logic (`IOS_SAFE_MODEL_MB = 1000` in `webllm.ts`) marks every
> model over 1 GB as **unsupported on iOS** — so the "bundle the 2.5 GB model"
> question was never really on the table for iOS. The realistic BA packs are
> **Qwen 3.5 0.8B (433 MB)** and **Qwen 3 1.7B (900 MB)** — ~1.3 GB total,
> compressed well under that. BA's win on iOS is therefore *robustness and UX*
> (persistent, resumable, prefetchable, eviction-proof delivery), not "making
> a huge model possible". Bigger models (3B–9B) stay on the current
> download-on-first-use flow for macOS Safari 26+, where they're allowed.

> [!NOTE] Android is unaffected
> Background Assets is Apple-only. Android keeps the current flow (or Play
> Asset Delivery if APK size ever becomes a problem — separate framework).

## Architecture (implemented)

```mermaid
flowchart LR
  subgraph AppStoreConnect["App Store Connect"]
    AAR["quizmaster-model-*.aar<br/>(asset packs, Apple-hosted)"]
  end
  subgraph Device["iOS device"]
    BA["Background Assets<br/>(OS-managed download)"]
    PLUGIN["Native Capacitor plugin<br/>download · status · serve"]
    subgraph WKWebView["WKWebView (app)"]
      JS["bundled.ts extension<br/>URL rewrite → local"]
      WEBLLM["WebLLM engine<br/>fetches from local URL"]
    end
  end
  AAR -->|install / prefetch / onDemand| BA
  BA -->|files on disk| PLUGIN
  PLUGIN -->|"scheme handler serves bytes"| JS
  JS --> WEBLLM
```

### 1. Asset packs (one per model)

Packaged with the included script — `onDemand` policy (app requests
explicitly; no install-time size declarations needed):

```bash
./scripts/package-model-assets.sh --ios-safe   # 0.8B + 1.7B packs
```

Generates `ba-packs/<pack-id>.aar` (manifest: `assetPackID`
`com.appdeveloper365.quizmaster.models.<model>`, `downloadPolicy.onDemand`,
directory selector `models/<model-id>/`, platform iOS). Upload to App Store
Connect; packs are associated with the app and processed separately from the
binary. Switching a pack to `prefetch` later only requires a manifest change +
`BAMaxInstallSize` in Info.plist.

### 2. Native plugin — `plugins/quizmaster-background-assets/`

Capacitor plugin (`BackgroundAssetsPlugin.swift`, compiled directly into the
App target by `scripts/patch-ba-plugin.rb` — no CocoaPods pod needed) exposing:

- `isAvailable()` → false below iOS 26 (the `AssetPackManager` runtime API is
  `@available(iOS 26, *)` per the SDK swiftinterface — verified, not iOS 18)
- `packStatus({modelIds?})` → per-pack `installed` / `downloading` / `progress`
  via `AssetPackManager.status(ofAssetPackWithID:)`
- `downloadPack({modelId})` → `assetPack(withID:)` +
  `ensureLocalAvailability(of:)`; progress relayed from
  `statusUpdates(forAssetPackWithID:)` as `downloadProgress` events
- `localBaseURL({modelId})` → `ba-models://localhost/models/<modelId>/`

**Serving mechanism: `WKURLSchemeHandler`** — the `ba-models://` handler maps
the URL path onto the pack via `AssetPackManager.shared.url(for:)` and streams
the file in 1 MB chunks (model shards are multi-GB — never load whole), with
`Access-Control-Allow-Origin: *` so the `capacitor://localhost` page can
`fetch()` them. Pack ids are derived from model ids with the same
lowercase/dash sanitization as `scripts/package-model-assets.sh`.

### 3. Web layer — `src/shared/backgroundAssets.ts`

Registers the plugin (no-op web fallback for browser/Android), tracks which
packs are installed, and `buildAppConfigWithPacks()` rewrites `model` /
`model_lib` URLs to `ba-models://` for installed packs — on top of
`buildAppConfig` (bundled models). `webllm.ts` uses it in `doPrecache`, and
`checkCache()` reports installed packs as cached ("Downloaded with the app").
The runtime wasm file name comes from `public/models/bundled-manifest.json`
(same `fetch:model` prerequisite as packaging the `.aar`); without it the
stock HuggingFace flow is kept.

### 4. Info.plist additions

Set automatically by `scripts/patch-ba-plugin.rb`:

```
BAHasManagedAssetPacks = YES
BAUsesAppleHosting     = YES
BAMaxInstallSize       = <bytes>   (only if/when using prefetch)
```

### 5. Availability & fallback

The `AssetPackManager` runtime API requires **iOS 26+** (verified against the
Xcode 27.3 SDK swiftinterface: `@available(iOS 26, ...)`; a few helpers need
26.4 and are gated separately). Deployment target stays 15.0: the plugin
checks `#available(iOS 26, *)` and reports "unavailable" otherwise — the app
simply keeps today's HuggingFace download-on-first-use flow. Zero regression
on older devices, PWA, and Android.

## Effort & risks

| Piece | Status | Risk |
|---|---|---|
| Packaging script + manifests | ✅ done (`scripts/package-model-assets.sh`) | none |
| Native plugin (download + scheme handler) | ✅ done (compiles; iOS-26 gated) | low-medium — scheme-handler + fetch() interaction needs a real-device check |
| Web layer wiring | ✅ done (`src/shared/backgroundAssets.ts`) | low — mirrors existing bundled path |
| ASC upload + pack processing | pending (needs weights fetched + app record) | none |

Main unknowns to validate on a **real device** (simulators can't exercise
WebGPU meaningfully): custom-scheme `fetch()` inside WKWebView, and whether
WebLLM's shard fetching is happy with the scheme's response headers. Both are
standard hybrid-app territory, but they deserve a smoke test before committing.

## Recommended sequencing

1. **Ship the current release first** (no model bundled — already release-ready). BA is an enhancement, not a blocker.
2. Implement the plugin behind the iOS-18 availability check; default packs = 0.8B + 1.7B, `onDemand`.
3. After a release or two, consider `prefetch` for the 0.8B model so the AI helper is instant on install.