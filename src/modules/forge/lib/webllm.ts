import type { ChatMsg, ModelSpec, ModelState, PrecacheStatus } from "./types";
import { getBundledModels } from "@/shared/bundled";
import { buildAppConfigWithPacks, isPackInstalled, ensureModelPack } from "@/shared/backgroundAssets";
import { IOS_SAFE_MODEL_MB, IOS_TRIAL_MODEL_IDS, isIOSPlatform } from "@/shared/modelConfig";
import {
  getSharedEngine,
  getSharedEngineModels,
  ensureSharedModels,
  releaseSharedEngine,
  restoreResidentModel,
  beginSharedRequest,
  endSharedRequest,
  sweepRetiredResidentModels,
} from "@/shared/webllmEngine";

/* ─────────────────────────────────────────────────────────────
   WebLLM Precache Helper — on-device AI Assist models.
   On startup the app prefetches / precaches / preloads the
   Gemma family in the BACKGROUND (low priority, after first
   paint) so the AI helper is instant + offline.
   Weights land in the browser Cache API / IndexedDB on first
   download; later launches load from cache in ~seconds.
   The engine library itself ships in the app bundle (npm
   @mlc-ai/web-llm) — no CDN dependency at runtime.
   ───────────────────────────────────────────────────────────── */

function modelErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (/dynamically imported module|failed to fetch/i.test(message)) {
    return "The on-device AI library could not load. Reload the page and try again — OpenRouter still works.";
  }
  if (/cache|quota|storage|internal error/i.test(message)) {
    return "WebLLM could not save model files in browser storage. Free device storage or try again in Settings. Live-source quiz questions still work without the model.";
  }
  return message || "WebLLM could not load this model.";
}

/* ── Safari / iOS detection ──
   Safari 26+ (macOS 26 / iOS 26) ships WebGPU, so the same WebLLM engine
   runs there — no separate build needed. Two caveats drive the gating:
   · `navigator.gpu` can exist even when WebGPU is unusable (older OS,
     GPU process disabled), so support is confirmed with a real adapter probe.
   · iOS/iPadOS WKWebView enforces a hard per-process memory ceiling and
     silently kills the WebContent/GPU process that exceeds it — only small
     models (≤ IOS_SAFE_MODEL_MB) are safe there. Crucially, the Capacitor
     WKWebView user agent has NO "Safari" token, so gating on `isSafari`
     leaves every model unrestricted inside the TestFlight app. Gate on
     `isIOS` instead. */

function detectSafari(): { safari: boolean; ios: boolean } {
  if (typeof navigator === "undefined") return { safari: false, ios: false };
  const ua = navigator.userAgent;
  const ios =
    /iPad|iPhone|iPod/.test(ua) ||
    (/Macintosh/.test(ua) && typeof navigator.maxTouchPoints === "number" && navigator.maxTouchPoints > 1);
  const safari = /Safari/.test(ua) && !/Chrome|CriOS|FxiOS|Edg|OPiOS|Silk/i.test(ua);
  return { safari, ios };
}

export const MODELS: ModelSpec[] = [
  {
    id: "Llama-3.2-3B-Instruct-q4f16_1-MLC",
    label: "Llama 3.2 · 3B",
    family: "Llama 3.2",
    sizeMB: 2263,
    tier: "primary",
    blurb: "Default on-device model. Downloads on demand.",
  },
  {
    id: "gemma3-1b-it-q4f16_1-MLC",
    label: "Gemma 3 · 1B Turbo",
    family: "Gemma 3",
    sizeMB: 711,
    tier: "primary",
    blurb: "Ultra-lightweight — loads instantly, safe on any iPhone.",
  },
  {
    id: "gemma-2-2b-it-q4f16_1-MLC",
    label: "Gemma 2 · 2B",
    family: "Gemma 2",
    sizeMB: 1400,
    tier: "primary",
    blurb: "Fast helper with solid reasoning. Downloads on demand.",
  },
  {
    id: "gemma-2-9b-it-q4f16_1-MLC",
    label: "Gemma 2 · 9B Strong",
    family: "Gemma 2",
    sizeMB: 6300,
    tier: "strong",
    blurb: "Desktop-grade quality. Auto-precaches on powerful devices.",
  },
];

export const PRIMARY_IDS = MODELS.filter((m) => m.tier === "primary").map((m) => m.id);

/**
 * Retired on-device models. The Gemma 4 E2B Background Assets pack may still
 * be installed on devices from earlier builds: without a sweep its persisted
 * resident target would restore it after a reload, and bf_precache_v1 would
 * queue its pack for a background download next to the current default.
 */
const RETIRED_MODEL_IDS = [
  "gemma-4-E2B-it-q4f16_1-MLC",
  "Qwen3.5-2B-q4f16_1-MLC",
  // The heavier q4f32 build of the current model (~2.95 GB runtime VRAM):
  // it got the WKWebView process killed on 6 GB iPhones, so the app moved to
  // the q4f16 build of the same weights (~2.26 GB). Sweep its cache/pack.
  "Llama-3.2-3B-Instruct-q4f32_1-MLC",
];

type Listener = () => void;

/**
 * Cap the KV cache WebLLM allocates at engine load. By default WebLLM sizes
 * the paged KV cache to the model's FULL context window (Qwen3-1.7B's config
 * asks for 40K tokens ≈ 4.6 GB of GPU memory), which makes WebKit's GPU
 * process die mid-load on iOS — the app then drops back to the home screen
 * right after the model finishes downloading. 4K tokens keeps the cache at
 * ~460 MB, which fits the iPhone's WebKit memory ceiling on top of the
 * ~1.8 GB of model weights; an over-long prompt throws a catchable error
 * instead of crashing the GPU.
 */
const MOBILE_CHAT_OPTS = { context_window_size: 4096, sliding_window_size: -1 } as const;

class WebLLMManager {
  states = new Map<string, ModelState>();
  private listeners = new Set<Listener>();
  private lib: any | null = null;
  // The engine itself lives in the shared broker (@/shared/webllmEngine) so
  // SageStrike and BrainForge never hold two engines at once.
  private activeId: string | null = null;
  private queue: string[] = [];
  private running = false;
  private cancelled = false;
  private inflight = new Map<string, Promise<void>>();
  private progressTarget: string | null = null;
  webgpu = false;
  isSafari = false;
  isIOS = false;
  webgpuProbed = false;
  private probe: Promise<void> | null = null;
  saveData = false;
  slowNetwork = false;
  deviceMemoryGB: number | null = null;
  private booted = false;

  constructor() {
    for (const spec of MODELS) {
      this.states.set(spec.id, {
        spec,
        status: "idle",
        progress: 0,
        detail: "Not downloaded yet",
        cached: false,
        downloadedMB: 0,
      });
    }
    try {
      this.webgpu = typeof navigator !== "undefined" && !!(navigator as any).gpu;
      const det = detectSafari();
      this.isSafari = det.safari;
      this.isIOS = det.ios;
      const conn: any = (navigator as any).connection ?? {};
      this.saveData = !!conn.saveData;
      this.slowNetwork = conn.effectiveType === "2g" || conn.effectiveType === "3g";
      this.deviceMemoryGB = typeof (navigator as any).deviceMemory === "number" ? (navigator as any).deviceMemory : null;
    } catch {
      /* noop */
    }
    // `navigator.gpu` alone is not proof WebGPU works (Safari exposes the API
    // even when WebGPU is unavailable/disabled) — confirm with a real adapter.
    this.probe = this.probeWebGPU();
    this.restore();
  }

  /** Confirm WebGPU with a real adapter request before any model work. */
  private async probeWebGPU(): Promise<void> {
    try {
      const gpu = (navigator as any).gpu;
      if (!gpu || typeof gpu.requestAdapter !== "function") {
        this.webgpu = false;
      } else {
        this.webgpu = !!(await gpu.requestAdapter());
      }
    } catch {
      this.webgpu = false;
    }
    this.webgpuProbed = true;
    this.emit();
  }

  /** True when the current device/browser cannot safely load this model. */
  private isUnsafeOnDevice(spec: ModelSpec): boolean {
    // iOS/iPadOS (both Safari and the TestFlight WKWebView) kills the
    // WebContent/GPU process when WebLLM exceeds its memory ceiling — only
    // the ≤1 GB builds are safe, except the explicit iOS trial models
    // (IOS_TRIAL_MODEL_IDS) being validated on TestFlight hardware. Do NOT
    // require `isSafari`: WKWebView's UA omits the "Safari" token, which
    // disabled this guard in the native app.
    if (IOS_TRIAL_MODEL_IDS.has(spec.id)) return false;
    return this.isIOS && spec.sizeMB > IOS_SAFE_MODEL_MB;
  }

  /** Public wrapper for UI hints — true when this model is unsafe here. */
  isUnsafe(spec: ModelSpec): boolean {
    return this.isUnsafeOnDevice(spec);
  }

  /** User-facing reason WebGPU models are unavailable on this browser. */
  private unsupportedDetail(): string {
    if (this.isIOS) {
      return "WebGPU not available — cloud AI will be used on this iPhone/iPad.";
    }
    return this.isSafari
      ? "WebGPU not available — Safari 26+ on Apple Silicon is required. Cloud AI will be used."
      : "WebGPU not available — cloud AI will be used";
  }

  /* ── persistence (status only — weights live in WebLLM cache) ── */
  private restore() {
    try {
      const raw = localStorage.getItem("bf_precache_v1");
      if (!raw) return;
      const saved = JSON.parse(raw) as Record<string, { cached: boolean; at: number }>;
      for (const [id, s] of Object.entries(saved)) {
        const st = this.states.get(id);
        if (st && s.cached) {
          st.cached = true;
          st.status = "queued";
          st.detail = "Downloaded — will load from cache";
          st.progress = 1;
          st.downloadedMB = st.spec.sizeMB;
        }
      }
    } catch {
      /* noop */
    }
  }

  private persist(id: string) {
    try {
      const raw = localStorage.getItem("bf_precache_v1");
      const obj = raw ? JSON.parse(raw) : {};
      obj[id] = { cached: true, at: Date.now() };
      localStorage.setItem("bf_precache_v1", JSON.stringify(obj));
    } catch {
      /* noop */
    }
  }

  subscribe(fn: Listener) {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  private emit() {
    this.listeners.forEach((f) => f());
  }

  private set(id: string, patch: Partial<ModelState>) {
    const st = this.states.get(id);
    if (!st) return;
    Object.assign(st, patch);
    this.emit();
  }

  snapshot(): ModelState[] {
    return MODELS.map((m) => this.states.get(m.id)!);
  }

  get activeModelId() {
    return this.activeId;
  }

  get readyModelId(): string | null {
    for (const m of MODELS) {
      if (this.states.get(m.id)?.status === "ready") return m.id;
    }
    return null;
  }

  overallProgress(): number {
    const prim = PRIMARY_IDS.map((id) => this.states.get(id)!);
    const sum = prim.reduce((a, s) => a + s.progress, 0);
    return prim.length ? sum / prim.length : 0;
  }

  /** Strong (7B) models only auto-precache on powerful devices. */
  isCapableDevice(): boolean {
    const mem = this.deviceMemoryGB;
    if (mem === null) return true; // desktop browsers often don't report it
    return mem >= 8;
  }

  /* ── library ── */
  private async loadLib(): Promise<any> {
    if (this.lib) return this.lib;
    // Ships in the app bundle (same @mlc-ai/web-llm package SageStrike
    // uses). Vite splits it into a lazy chunk; no CDN needed.
    this.lib = await import("@mlc-ai/web-llm");
    return this.lib;
  }

  /**
   * iOS model-preparation stage for the shared broker: install the wanted
   * model's Background Assets pack BEFORE the engine loads. Runs inside
   * ensureSharedModels' in-flight promise, so a concurrent loader (SageStrike's
   * restore/preload) sees the broker as busy and waits instead of starting a
   * second pack download + CreateMLCEngine next to this one — two concurrent
   * ~1 GB loads through WKWebView's memory ceiling is the blackout/restart
   * seen DURING the model download. Downloads are deduped app-wide by
   * ensureModelPack(), so a pack in flight elsewhere is simply awaited.
   */
  private async prepareModelPacks(ids: string[]): Promise<void> {
    if (!this.isIOS) return;
    for (const id of ids) {
      if (await isPackInstalled(id).catch(() => false)) continue;
      await ensureModelPack(id);
    }
  }

  /** Create-callback for the shared engine broker: one engine, packs-aware
   *  appConfig, iOS forced to IndexedDB (Cache API rejects capacitor://). */
  private sharedCreate(progressId: string) {
    return async (ids: string[]) => {
      const lib = await this.loadLib();
      const CreateMLCEngine = lib.CreateMLCEngine ?? lib.default?.CreateMLCEngine;
      if (!CreateMLCEngine) throw new Error("WebLLM engine failed to load.");
      const appConfig = {
        ...(await buildAppConfigWithPacks(lib.prebuiltAppConfig)),
        ...(isIOSPlatform() ? { cacheBackend: "indexeddb" as const } : {}),
      };
      const engine = await CreateMLCEngine(
        ids,
        { appConfig, initProgressCallback: (report: any) => this.reportProgress(report, progressId) },
        ids.map(() => MOBILE_CHAT_OPTS),
      );
      // iOS: drop WebLLM's duplicate cache copy for models served from an
      // installed Background Assets pack — the pack is already on disk and
      // reloads locally in seconds, so the IndexedDB copy (gigabytes of
      // "Documents & Data") buys nothing. See strike/lib/ai.ts for details.
      if (isIOSPlatform()) {
        const deleteModelAllInfoInCache = lib.deleteModelAllInfoInCache ?? lib.default?.deleteModelAllInfoInCache;
        if (typeof deleteModelAllInfoInCache === "function") {
          for (const id of ids) {
            if (await isPackInstalled(id).catch(() => false)) {
              await deleteModelAllInfoInCache(id, appConfig).catch(() => undefined);
            }
          }
        }
      }
      return engine;
    };
  }

  /**
   * Retired-model sweep (once per launch, before any restore/precache):
   *  • drop a persisted resident target that offers ONLY retired models, so
   *    restoreResident()/restoreResidentWebLLM() cannot load Gemma 4 back;
   *  • delete the retired model's WebLLM cache copies (iOS) and its
   *    bf_precache_v1 record, so nothing queues its Background Assets pack.
   *  The pack itself is unattached in App Store Connect with the new build;
   *  iOS prunes it — no runtime path references it anymore.
   */
  private retiredSwept = false;
  async sweepRetiredModels(): Promise<void> {
    if (this.retiredSwept) return;
    this.retiredSwept = true;
    sweepRetiredResidentModels();
    if (!isIOSPlatform()) return;
    const lib = await this.loadLib().catch(() => null);
    if (!lib) return;
    const deleteModelAllInfoInCache = lib.deleteModelAllInfoInCache ?? lib.default?.deleteModelAllInfoInCache;
    for (const id of RETIRED_MODEL_IDS) {
      if (!(await isPackInstalled(id).catch(() => false))) continue;
      const appConfig = await buildAppConfigWithPacks(lib.prebuiltAppConfig).catch(() => lib.prebuiltAppConfig);
      if (typeof deleteModelAllInfoInCache === "function") {
        await deleteModelAllInfoInCache(id, appConfig).catch(() => undefined);
      }
      try {
        const raw = localStorage.getItem("bf_precache_v1");
        if (raw) {
          const obj = JSON.parse(raw);
          if (obj[id]) {
            delete obj[id];
            localStorage.setItem("bf_precache_v1", JSON.stringify(obj));
          }
        }
      } catch { /* noop */ }
    }
  }

  private reportProgress(p: any, fallbackId: string) {
    const tid = this.progressTarget ?? fallbackId;
    const tst = this.states.get(tid);
    if (!tst) return;
    const prog = typeof p?.progress === "number" ? Math.min(1, Math.max(0, p.progress)) : 0;
    const phase = prog < 0.92 ? "downloading" : "loading";
    this.set(tid, {
      status: phase as PrecacheStatus,
      progress: prog,
      downloadedMB: Math.round(prog * tst.spec.sizeMB),
      detail: p?.text ?? (phase === "downloading" ? "Downloading weights…" : "Compiling on GPU…"),
    });
  }

  /**
   * Reflect app-bundled models in the UI. Called once on app mount.
   * Bundled models are marked precached so the panel shows "Included in the
   * app" instead of suggesting a download; the manifest also refines sizeMB.
   */
  async initBundled(): Promise<void> {
    const bundled = await getBundledModels();
    for (const [id, info] of bundled) {
      const st = this.states.get(id);
      if (!st) continue;
      if (typeof info.sizeMB === "number" && info.sizeMB > 0) st.spec.sizeMB = info.sizeMB;
      if (st.status === "idle") {
        this.set(id, {
          cached: true,
          status: "queued",
          progress: 1,
          downloadedMB: st.spec.sizeMB,
          detail: "Included in the app — loads without a download",
        });
      }
    }
    if (bundled.size) this.emit();
  }

  async checkCache(id: string): Promise<boolean> {
    // Weights shipped in the APK — report as cached before probing engine storage.
    // iOS exception: the IPA strips the weights (they ship as Background Assets
    // packs), so "bundled" only counts when the pack is actually installed.
    if ((await getBundledModels()).has(id) && (!isIOSPlatform() || (await isPackInstalled(id)))) {
      const st = this.states.get(id);
      this.set(id, {
        cached: true,
        status: "queued",
        progress: 1,
        downloadedMB: st?.spec.sizeMB ?? 0,
        detail: "Included in the app — loads without a download",
      });
      return true;
    }
    // iOS: weights delivered as a Background Assets pack installed on device.
    if (await isPackInstalled(id)) {
      const st = this.states.get(id);
      this.set(id, {
        cached: true,
        status: "queued",
        progress: 1,
        downloadedMB: st?.spec.sizeMB ?? 0,
        detail: "Downloaded with the app — loads without a download",
      });
      return true;
    }
    try {
      const lib = await this.loadLib();
      if (typeof lib.hasModelInCache === "function") {
        const hit = await lib.hasModelInCache(id);
        if (hit) {
          this.set(id, { cached: true, status: "queued", progress: 1, downloadedMB: this.states.get(id)!.spec.sizeMB, detail: "In browser cache — loads instantly" });
          return true;
        }
      }
    } catch {
      /* fall through */
    }
    return false;
  }

  /* ── background precache queue (startup) ── */
  async startBackgroundPrecache(opts: { wifiOnly?: boolean; includeSecondary?: boolean } = {}) {
    if (this.booted) return;
    this.booted = true;
    await this.probe; // confirm real WebGPU support before deciding

    if (!this.webgpu) {
      for (const m of MODELS) {
        this.set(m.id, { status: "unsupported", detail: this.unsupportedDetail() });
      }
      return;
    }
    // iOS/iPadOS Safari: oversized models would risk a silent tab kill, so
    // they are marked unavailable instead of queued.
    for (const m of MODELS) {
      if (this.isUnsafeOnDevice(m) && this.states.get(m.id)?.status !== "ready") {
        this.set(m.id, {
          status: "unsupported",
          detail: "Too large for iPhone/iPad — iOS may close the app. Use a smaller model or cloud AI.",
        });
      }
    }
    if (this.saveData || this.slowNetwork) {
      for (const id of PRIMARY_IDS) {
        if (this.states.get(id)?.status === "unsupported") continue;
        this.set(id, { status: "paused", detail: this.saveData ? "Paused — Data Saver is on" : "Paused — slow connection" });
      }
      return;
    }
    const conn: any = (navigator as any).connection ?? {};
    if (opts.wifiOnly && conn.type && conn.type !== "wifi") {
      for (const id of PRIMARY_IDS) {
        if (this.states.get(id)?.status === "unsupported") continue;
        this.set(id, { status: "paused", detail: "Paused — Wi-Fi only mode" });
      }
      return;
    }

    // Check what's already cached first (instant on repeat visits).
    for (const id of PRIMARY_IDS) {
      if (this.states.get(id)?.status === "unsupported") continue;
      this.set(id, { status: "checking", detail: "Checking browser cache…" });
      await this.checkCache(id);
    }

    const toFetch = PRIMARY_IDS.filter((id) => {
      const s = this.states.get(id)?.status;
      return s !== "queued" && s !== "unsupported";
    });
    this.queue = [...toFetch];
    if (opts.includeSecondary) {
      this.queue.push(
        ...MODELS.filter((m) => m.tier === "secondary" && !this.isUnsafeOnDevice(m)).map((m) => m.id)
      );
    }
    // Strong 7B model: auto-precache on powerful devices, on-demand elsewhere.
    const strongIds = MODELS.filter((m) => m.tier === "strong").map((m) => m.id);
    if (this.isCapableDevice()) {
      for (const id of strongIds) {
        const spec = MODELS.find((m) => m.id === id)!;
        if (this.isUnsafeOnDevice(spec)) continue;
        if (this.states.get(id)?.status !== "queued" && this.states.get(id)?.status !== "unsupported" && !this.queue.includes(id)) this.queue.push(id);
      }
    } else {
      for (const id of strongIds) {
        const spec = MODELS.find((m) => m.id === id)!;
        if (this.isUnsafeOnDevice(spec)) continue;
        const st = this.states.get(id);
        if (st && st.status === "idle") {
          this.set(id, { status: "queued", detail: "Strong model — downloads on first use (low-memory device)" });
        }
      }
    }
    for (const id of this.queue) {
      if (this.states.get(id)?.status === "idle") this.set(id, { status: "queued", detail: "Queued for background download" });
    }
    void this.pump();
  }

  private async pump() {
    if (this.running) return;
    this.running = true;
    while (this.queue.length && !this.cancelled) {
      const id = this.queue.shift()!;
      try {
        await this.precacheModel(id, { keepResident: this.activeId === null || this.activeId === id });
      } catch (e: any) {
        this.set(id, { status: "error", detail: modelErrorMessage(e) });
      }
    }
    this.running = false;
  }

  /** Download + load a model. First model stays resident as the helper. */
  async precacheModel(id: string, _opts: { keepResident?: boolean } = {}): Promise<void> {
    const existing = this.inflight.get(id);
    if (existing) return existing;
    const task = this.doPrecache(id);
    this.inflight.set(id, task);
    try {
      await task;
    } finally {
      this.inflight.delete(id);
    }
  }

  private async doPrecache(id: string): Promise<void> {
    const st = this.states.get(id);
    if (!st) return;
    if (st.status === "ready") return;
    if (!this.webgpu) throw new Error(this.unsupportedDetail());
    if (this.isUnsafeOnDevice(st.spec)) {
      throw new Error("This model is too large for iPhone/iPad — iOS may close the app. Choose a smaller model or use cloud AI.");
    }

    this.progressTarget = id;
    this.set(id, { status: "downloading", progress: 0, detail: "Starting background download…" });
    const t0 = performance.now();

    // Never build a second engine next to the resident one, and never reload
    // it away from a model another module is using: in-place reloads churn
    // ~1 GB of weights through the GPU on every module switch, which is what
    // killed the WebGPU process on iOS (the model then "lingered" in the GPU
    // process while the app could no longer load it). Instead:
    //  • engine already serves a model this module offers -> adopt it (zero
    //    reloads when switching between SageStrike and BrainForge);
    //  • engine serves something else -> keep weights cached, load on demand.
    const residentModels = getSharedEngineModels();
    if (residentModels.length > 0) {
      const adoptable = residentModels.find((mid) => MODELS.some((m) => m.id === mid));
      if (adoptable && this.activeId !== adoptable) {
        this.activeId = adoptable;
        this.set(adoptable, {
          status: "ready",
          progress: 1,
          cached: true,
          detail: "Ready — shared with the other module",
        });
        this.persist(adoptable);
      }
      if (this.activeId === id) return; // this model is the active helper
      const cached = await this.checkCache(id).catch(() => false);
      this.set(id, {
        status: "queued",
        progress: 1,
        cached: true,
        downloadedMB: st.spec.sizeMB,
        detail: cached
          ? "Downloaded — loads instantly on demand"
          : "Waiting — the shared AI engine is busy with another model",
      });
      this.persist(id);
      return;
    }

    try {
      await ensureSharedModels([id], { create: this.sharedCreate(id), prepare: (ids) => this.prepareModelPacks(ids) });
    } catch (e) {
      const message = modelErrorMessage(e);
      this.set(id, { status: "error", progress: 0, detail: message });
      throw new Error(message);
    }
    this.activeId = id;
    this.set(id, { status: "ready", progress: 1, cached: true, downloadedMB: st.spec.sizeMB, detail: `Ready in ${((performance.now() - t0) / 1000).toFixed(1)}s — AI helper online` });
    this.persist(id);
  }

  /**
   * Load a model for chat (used when user picks it as helper).
   *
   * Mirrors doPrecache's adoption rule: when the shared engine already
   * serves a model BrainForge offers, ADOPT it instead of reloading away.
   * An in-place reload() churns ~1 GB of weights through the GPU on every
   * module switch — exactly the lag (and the iOS GPU-process kills) the
   * shared broker was built to avoid. A reload only happens when the
   * resident model is NOT one BrainForge can chat with, or when the user
   * explicitly picks a different model in Settings.
   */
  async ensureModel(id: string, opts: { explicit?: boolean } = {}): Promise<void> {
    if (this.activeId === id && getSharedEngine()) return;
    const st = this.states.get(id);
    if (st && this.isUnsafeOnDevice(st.spec)) {
      throw new Error("This model is too large for iPhone/iPad — iOS may close the app. Choose a smaller model or use cloud AI.");
    }

    // Adoption path: the shared engine serves a model this module offers.
    // Skipped for explicit picks — when the user chose a model in Settings,
    // that choice wins over whatever happens to be resident.
    const residentModels = opts.explicit ? [] : getSharedEngineModels();
    const adoptable = residentModels.find((mid) => MODELS.some((m) => m.id === mid));
    if (adoptable && adoptable !== id) {
      // Weights for the resident model may not be reachable from this module
      // (e.g. it shipped as a Background Assets pack on iOS). Only adopt it
      // when it is actually loadable here — otherwise fall through to the
      // normal load path, which delivers the wanted model first.
      let usable = true;
      if (isIOSPlatform()) {
        usable = (await isPackInstalled(adoptable).catch(() => false)) || (await getBundledModels()).has(adoptable);
      }
      if (usable) {
        const previousId = this.activeId;
        this.activeId = adoptable;
        // The wanted model stays marked as downloaded/queued (not "ready") —
        // it loads on demand if the user explicitly picks it in Settings.
        if (st && st.status !== "queued" && st.status !== "downloading" && st.status !== "loading") {
          this.set(id, {
            status: "idle",
            progress: 0,
            detail: st.cached ? "Downloaded — loads instantly on demand" : "GPU is serving the other module's model",
          });
        }
        if (previousId && previousId !== adoptable) {
          const prev = this.states.get(previousId);
          if (prev && prev.status === "ready") {
            this.set(previousId, {
              status: "idle",
              progress: 0,
              detail: prev.cached ? "Downloaded — loads instantly on demand" : "GPU is serving the other module's model",
            });
          }
        }
        this.set(adoptable, {
          status: "ready",
          progress: 1,
          cached: true,
          detail: "Ready — shared with the other module",
        });
        this.persist(adoptable);
        return;
      }
    }

    this.progressTarget = id;
    if (st) this.set(id, { status: "loading", detail: "Switching helper model…" });
    const t0 = performance.now();
    try {
      // The shared broker reload()s in place when another model is resident —
      // never a second engine next to it.
      await ensureSharedModels([id], { create: this.sharedCreate(id), prepare: (ids) => this.prepareModelPacks(ids) });
    } catch (e) {
      const message = modelErrorMessage(e);
      if (st) this.set(id, { status: "error", detail: message });
      throw new Error(message);
    }
    this.activeId = id;
    if (st) {
      this.set(id, { status: "ready", progress: 1, cached: true, downloadedMB: st.spec.sizeMB, detail: `Ready in ${((performance.now() - t0) / 1000).toFixed(1)}s — AI helper online` });
      this.persist(id);
    }
  }

  cancel() {
    this.cancelled = true;
    this.queue = [];
  }

  /**
   * Release the resident engine so another module (e.g. SageStrike) can
   * create its own WebGPU device. On iOS WKWebView a second
   * requestAdapter() can return null — "Unable to find a compatible GPU" —
   * while one engine still holds the device. The model weights stay cached,
   * so ensureModel()/precache reloads on demand afterwards.
   *
   * On iOS the release KEEPS THE ENGINE RESIDENT (parked): unload() + a
   * later CreateMLCEngine churns the full weight set through the GPU twice —
   * the cycle that exceeded WKWebView's memory ceiling and crashed the app.
   * The parked handle keeps its weights in GPU memory and the next load
   * re-adopts it. Weights stay cached either way.
   */
  async releaseGPU(): Promise<void> {
    const id = this.activeId;
    this.activeId = null;
    if (id) {
      this.set(id, {
        status: "idle",
        progress: 0,
        detail: "GPU handed to another module — reloads on demand",
      });
    }
    await releaseSharedEngine(
      undefined,
      undefined,
      { keepResident: this.isIOS },
    );
  }

  /**
   * Restore the model that was resident before a page reload / app restart
   * (the broker persists the resident model set). Called once on app mount:
   * when the shared engine is empty but a model was loaded last session, it
   * loads the SAME model back without any user interaction. Returns true
   * when a model came back resident.
   */
  async restoreResident(): Promise<boolean> {
    if (getSharedEngine() && getSharedEngineModels().length > 0) return true;
    const engine = await restoreResidentModel(
      async (ids) => this.sharedCreate(ids[0])(ids),
      (ids) => this.prepareModelPacks(ids),
    );
    if (!engine) return false;
    const models = getSharedEngineModels();
    const adoptable = models.find((mid) => MODELS.some((m) => m.id === mid)) ?? null;
    if (adoptable) {
      this.activeId = adoptable;
      this.set(adoptable, {
        status: "ready",
        progress: 1,
        cached: true,
        detail: "Ready — restored from last session",
      });
    }
    return true;
  }

  /**
   * True when a model is resident OR on its way in (loading / downloading /
   * checking). Every iOS load path checks this first so a second load can
   * never start next to the first one — two concurrent CreateMLCEngine calls
   * push TWO weight sets through the GPU process at once, which is what
   * exceeded WKWebView's memory ceiling and crashed the iPhone 14 Pro Max.
   */
  get isModelBusy(): boolean {
    if (this.activeId !== null && getSharedEngine()) return true;
    return MODELS.some((m) => {
      const s = this.states.get(m.id)?.status;
      return s === "loading" || s === "downloading" || s === "checking";
    });
  }

  resume(id?: string) {
    this.cancelled = false;
    const ids = id ? [id] : MODELS.map((m) => m.id);
    for (const mid of ids) {
      const st = this.states.get(mid);
      if (!st || this.isUnsafeOnDevice(st.spec)) continue;
      if (st && (st.status === "paused" || st.status === "error" || st.status === "idle" || (st.spec.tier === "strong" && st.status === "queued"))) {
        this.set(mid, { status: "queued", detail: "Queued for background download" });
        if (!this.queue.includes(mid)) this.queue.push(mid);
      }
    }
    void this.pump();
  }

  /** True while any helper model is checking / downloading / loading / queued for download. */
  get isPrecaching(): boolean {
    return MODELS.some((m) => {
      const s = this.states.get(m.id)?.status;
      return s === "checking" || s === "downloading" || s === "loading" || (s === "queued" && this.queue.includes(m.id));
    }) || this.running;
  }

  /** Resolve when a helper model is ready; reject only if nothing is coming or the caller cancels. No timeout. */
  whenReady(opts: { signal?: AbortSignal; onProgress?: (p: number, text: string) => void } = {}): Promise<string> {
    if (this.readyModelId) return Promise.resolve(this.readyModelId);
    return new Promise((resolve, reject) => {
      let done = false;
      const finish = (fn: () => void) => {
        if (done) return;
        done = true;
        unsub();
        opts.signal?.removeEventListener("abort", onAbort);
        fn();
      };
      const check = () => {
        const id = this.readyModelId;
        if (id) return finish(() => resolve(id));
        if (!this.isPrecaching && !this.inflight.size) {
          return finish(() => reject(new Error("On-device model isn't downloading. Resume it in the AI Helper panel.")));
        }
        const active = MODELS.map((m) => this.states.get(m.id)!).find((s) => s.status === "downloading" || s.status === "loading");
        if (active) opts.onProgress?.(active.progress, `${active.spec.label}: ${Math.round(active.progress * 100)}% — ${active.status === "loading" ? "loading on GPU" : "downloading"}`);
      };
      const unsub = this.subscribe(check);
      const onAbort = () => finish(() => reject(new Error("Cancelled.")));
      opts.signal?.addEventListener("abort", onAbort);
      if (!this.webgpu) return finish(() => reject(new Error(this.unsupportedDetail())));
      if (!this.isPrecaching && !this.inflight.size) this.resume();
      check();
    });
  }

  /* ── chat ── */
  async chat(messages: ChatMsg[], onToken?: (t: string) => void, maxTokens = 512, temperature = 0.7, stop?: string[]): Promise<string> {
    const engine = getSharedEngine() as any;
    if (!engine || !this.activeId) throw new Error("On-device model is still downloading. Use OpenRouter for now.");
    beginSharedRequest();
    try {
      const stream = await engine.chat.completions.create({
        messages,
        stream: true,
        temperature,
        max_tokens: maxTokens,
        ...(stop ? { stop } : {}),
      });
      let full = "";
      for await (const chunk of stream) {
        const delta = chunk?.choices?.[0]?.delta?.content ?? chunk?.choices?.[0]?.message?.content ?? "";
        if (delta) {
          full += delta;
          onToken?.(delta);
        }
      }
      if (!full) {
        // Non-stream fallback shape
        const res = await engine.chat.completions.create({ messages, temperature: 0.7, max_tokens: maxTokens, ...(stop ? { stop } : {}) });
        full = res?.choices?.[0]?.message?.content ?? "";
        if (full) onToken?.(full);
      }
      return full;
    } finally {
      endSharedRequest();
    }
  }

  async storageEstimate(): Promise<{ usageMB: number; quotaMB: number } | null> {
    try {
      const est = await (navigator as any).storage?.estimate?.();
      if (!est) return null;
      return {
        usageMB: Math.round((est.usage ?? 0) / 1048576),
        quotaMB: Math.round((est.quota ?? 0) / 1048576),
      };
    } catch {
      return null;
    }
  }
}

export const webllm = new WebLLMManager();
