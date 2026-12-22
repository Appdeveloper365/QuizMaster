import type { BackgroundAssetsPlugin, PackStatus, DownloadOptions, LocalBaseURLOptions } from './definitions';

export class BackgroundAssetsWeb implements BackgroundAssetsPlugin {
  async isAvailable(): Promise<{ available: boolean; reason?: string }> {
    return { available: false, reason: 'Background Assets is iOS-only' };
  }

  async packStatus(): Promise<{ packs: PackStatus[] }> {
    return { packs: [] };
  }

  async downloadPack(_options: DownloadOptions): Promise<void> {
    throw new Error('Background Assets is iOS-only');
  }

  async localBaseURL(_options: LocalBaseURLOptions): Promise<{ url: string }> {
    throw new Error('Background Assets is iOS-only');
  }

  async addListener(
    _eventName: 'downloadProgress',
    _listenerFunc: (data: { modelId: string; progress: number; error?: string }) => void
  ): Promise<{ remove: () => Promise<void> }> {
    return { remove: async () => {} };
  }
}