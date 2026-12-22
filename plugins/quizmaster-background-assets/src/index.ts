import { registerPlugin } from '@capacitor/core';
import type { BackgroundAssetsPlugin } from './definitions';

const BackgroundAssets = registerPlugin<BackgroundAssetsPlugin>('BackgroundAssets', {
  web: () => import('./web').then(m => new m.BackgroundAssetsWeb()),
});

export * from './definitions';
export { BackgroundAssets };