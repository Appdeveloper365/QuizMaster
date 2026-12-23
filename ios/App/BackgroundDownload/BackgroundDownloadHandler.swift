//
//  BackgroundDownloadHandler.swift
//  Apple-Hosted, Managed Background Assets downloader extension.
//
//  Generated from Xcode's "Background Download Extension" template
//  (Apple-Hosted, Managed). The system uses this extension to schedule and
//  perform App Store managed asset-pack downloads (the WebLLM model packs).
//  Without this extension the app's BAHasManagedAssetPacks/BAUsesAppleHosting
//  configuration is incomplete and AssetPackManager traps at initialization.
//

import BackgroundAssets
import ExtensionFoundation
import StoreKit

@main
struct DownloaderExtension: StoreDownloaderExtension {
    func shouldDownload(_ assetPack: AssetPack) -> Bool {
        // Download every asset pack the manifest offers (both model packs are
        // on-demand; the app triggers them explicitly via ensureLocalAvailability).
        return true
    }
}