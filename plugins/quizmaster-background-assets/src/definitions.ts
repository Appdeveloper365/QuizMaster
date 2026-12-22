export interface PackStatus {
  modelId: string;
  packId: string;
  installed: boolean;
  downloading: boolean;
  progress: number;
  error?: string;
}

export interface DownloadOptions {
  modelId: string;
}

export interface LocalBaseURLOptions {
  modelId: string;
}

export interface BackgroundAssetsPlugin {
  /** Check if Background Assets is available (iOS 26+; AssetPackManager runtime API). */
  isAvailable(): Promise<{ available: boolean; reason?: string }>;

  /** Get status of all model packs. */
  packStatus(): Promise<{ packs: PackStatus[] }>;

  /** Download a model pack. Returns immediately; progress via events. */
  downloadPack(options: DownloadOptions): Promise<void>;

  /** Get the local URL base for a downloaded pack's files. */
  localBaseURL(options: LocalBaseURLOptions): Promise<{ url: string }>;

  /** Listen for download progress events. */
  addListener(
    eventName: 'downloadProgress',
    listenerFunc: (data: { modelId: string; progress: number; error?: string }) => void
  ): Promise<{ remove: () => Promise<void> }>;
}

declare const plugin: BackgroundAssetsPlugin;
export default plugin;