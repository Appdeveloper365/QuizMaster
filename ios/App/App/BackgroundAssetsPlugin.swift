import Foundation
import System // FilePath
import WebKit
import Capacitor
import BackgroundAssets

/// Capacitor plugin bridging Apple's Background Assets framework so WebLLM
/// model packs can be delivered as App Store managed asset packs instead of
/// living in the app binary.
///
/// Runtime requirement: `AssetPackManager` is iOS 26+. On older systems every
/// method reports "unavailable" and the app falls back to the stock
/// HuggingFace download flow (see src/shared/backgroundAssets.ts).
///
/// Pack files are served to the WebView under the app's OWN origin:
///   capacitor://localhost/_ba-models/<modelId>/<relative file path>
/// A separate custom scheme (ba-models://) does NOT work — WebLLM's fetch
/// layer rejects non-http(s) URLs ("request URL is not http/https").
///
/// Wiring: scripts/patch-ba-plugin.rb points the Main storyboard at
/// QMBridgeViewController (a CAPBridgeViewController subclass in this file)
/// whose router() returns a router that resolves /_ba-models/ paths to the
/// real files inside installed asset packs. Capacitor's WebViewAssetHandler
/// then serves them like any other local file — no scheme handler is
/// replaced (WebKit forbids that: setURLSchemeHandler throws when a handler
/// is already registered for the scheme, which crashes the app at launch).
@objc(BackgroundAssetsPlugin)
public class BackgroundAssetsPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "BackgroundAssetsPlugin"
    public let jsName = "BackgroundAssets"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "isAvailable", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "packStatus", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "downloadPack", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "localBaseURL", returnType: CAPPluginReturnPromise),
    ]

    /// URL path prefix that routes into installed asset packs.
    static let pathPrefix = "/_ba-models/"

    /// Keep in sync with scripts/package-model-assets.sh (IOS_SAFE_IDS).
    static let modelIds = [
        "Qwen3.5-0.8B-q4f16_1-MLC",
        "Qwen3-1.7B-q4f16_1-MLC",
    ]

    /// Latest download fraction per pack id, fed by the statusUpdates stream.
    private var progressByPack: [String: Double] = [:]
    private let progressLock = NSLock()

    public override func load() {
        super.load()
        // No automatic statusUpdates subscription here: on systems where the
        // pack manifest does not list our packs (simulator, or a build whose
        // asset packs are not attached in App Store Connect), consuming
        // statusUpdates(forAssetPackWithID:) traps inside the framework
        // (EXC_BREAKPOINT — verified on the iOS 27 simulator) and would kill
        // the app at launch. The progress relay is started in downloadPack
        // only after assetPack(withID:) has resolved the pack successfully.
    }

    /// Relay download progress for one pack to JS until the stream ends or
    /// the returned Task is cancelled (downloadPack cancels it when done).
    private func startProgressRelay(packId: String, modelId: String) -> Task<Void, Never> {
        // Callers gate on iOS 26 (downloadPack), but the body still needs the
        // availability check because deployment target is iOS 15.
        guard #available(iOS 26.0, *) else { return Task {} }
        let relay = Task { [weak self] in
            for await update in AssetPackManager.shared.statusUpdates(forAssetPackWithID: packId) {
                switch update {
                case .downloading(_, let progress):
                    self?.recordProgress(packId: packId, fraction: progress.fractionCompleted)
                    self?.emit(modelId: modelId, progress: progress.fractionCompleted, error: nil)
                case .finished:
                    self?.recordProgress(packId: packId, fraction: 1)
                    self?.emit(modelId: modelId, progress: 1, error: nil)
                case .failed(_, let error):
                    self?.emit(modelId: modelId, progress: 0, error: error.localizedDescription)
                default:
                    break
                }
            }
        }
        return relay
    }

    @objc func isAvailable(_ call: CAPPluginCall) {
        if #available(iOS 26.0, *) {
            call.resolve(["available": true])
        } else {
            call.resolve(["available": false, "reason": "Background Assets requires iOS 26 or later"])
        }
    }

    @objc func packStatus(_ call: CAPPluginCall) {
        guard #available(iOS 26.0, *) else {
            call.resolve(["packs": []])
            return
        }
        let modelIds = call.getArray("modelIds", String.self) ?? Self.modelIds
        Task {
            var packs: [[String: Any]] = []
            for modelId in modelIds {
                let packId = Self.packId(for: modelId)
                var entry: [String: Any] = [
                    "modelId": modelId,
                    "packId": packId,
                    "installed": false,
                    "downloading": false,
                    "progress": 0.0,
                ]
                if let status = try? await AssetPackManager.shared.status(ofAssetPackWithID: packId) {
                    entry["installed"] = status.contains(.downloaded)
                    entry["downloading"] = status.contains(.downloading)
                    if status.contains(.downloading) {
                        progressLock.lock()
                        let fraction = progressByPack[packId] ?? 0
                        progressLock.unlock()
                        entry["progress"] = fraction
                    }
                }
                packs.append(entry)
            }
            call.resolve(["packs": packs])
        }
    }

    @objc func downloadPack(_ call: CAPPluginCall) {
        guard #available(iOS 26.0, *), let modelId = call.getString("modelId") else {
            call.reject("Background Assets requires iOS 26 or later")
            return
        }
        let packId = Self.packId(for: modelId)
        Task { [weak self] in
            do {
                let pack = try await AssetPackManager.shared.assetPack(withID: packId)
                // The pack resolved — safe to subscribe to its status stream
                // (subscribing for a pack the manifest does not list traps
                // inside the framework, so only do this once it exists).
                let relay = self?.startProgressRelay(packId: packId, modelId: modelId)
                if #available(iOS 26.4, *) {
                    try await AssetPackManager.shared.ensureLocalAvailability(of: pack, requireLatestVersion: false)
                } else {
                    try await AssetPackManager.shared.ensureLocalAvailability(of: pack)
                }
                relay?.cancel()
                call.resolve()
            } catch {
                self?.emit(modelId: modelId, progress: 0, error: error.localizedDescription)
                call.reject(error.localizedDescription)
            }
        }
    }

    @objc func localBaseURL(_ call: CAPPluginCall) {
        guard #available(iOS 26.0, *), let modelId = call.getString("modelId") else {
            call.reject("Background Assets requires iOS 26 or later")
            return
        }
        let packId = Self.packId(for: modelId)
        Task {
            do {
                let status = try await AssetPackManager.shared.status(ofAssetPackWithID: packId)
                guard status.contains(.downloaded) else {
                    call.reject("Pack not installed")
                    return
                }
                // Same-origin URL: WebLLM only fetches http(s)-style URLs and
                // the app origin satisfies that check (Capacitor serves the
                // whole app over capacitor://localhost).
                let origin = bridge?.config.localURL.absoluteString ?? "capacitor://localhost"
                call.resolve(["url": "\(origin)\(Self.pathPrefix)\(modelId)/"])
            } catch {
                call.reject("Pack not installed")
            }
        }
    }

    /// Asset pack id — must match scripts/package-model-assets.sh.
    /// App Store Connect allows only letters, digits and hyphens (no dots),
    /// so the reverse-DNS prefix is hyphen-joined.
    static func packId(for modelId: String) -> String {
        let sanitized = modelId.lowercased()
            .replacingOccurrences(of: "[^a-z0-9]", with: "-", options: .regularExpression)
            .replacingOccurrences(of: "--+", with: "-", options: .regularExpression)
            .trimmingCharacters(in: CharacterSet(charactersIn: "-"))
        return "com-appdeveloper365-quizmaster-models-\(sanitized)"
    }

    private func recordProgress(packId: String, fraction: Double) {
        progressLock.lock()
        progressByPack[packId] = fraction
        progressLock.unlock()
    }

    private func emit(modelId: String, progress: Double, error: String?) {
        var data: [String: Any] = ["modelId": modelId, "progress": progress]
        if let error { data["error"] = error }
        DispatchQueue.main.async { [weak self] in
            self?.notifyListeners("downloadProgress", data: data)
        }
    }
}

// MARK: - Same-origin pack file serving

/// Resolves `/_ba-models/<modelId>/<path>` requests to the real files inside
/// locally-installed Background Assets packs, so Capacitor's stock
/// WebViewAssetHandler serves them at the app origin
/// (capacitor://localhost/_ba-models/...).
///
/// Why a Router and not a WKURLSchemeHandler: WKWebView allows only one URL
/// scheme handler per scheme, and Capacitor registers its own for the app
/// scheme during loadView(). Calling setURLSchemeHandler a second time raises
/// NSInvalidArgumentException ("URL scheme 'capacitor' already has a registered
/// URL scheme handler") and crashes the app at launch. CAPBridgeViewController
/// .router() is the sanctioned extension point instead: the asset handler asks
/// the router for a local file path per request, and AssetPackManager.url(for:)
/// is nonisolated (synchronous), so it can be called straight from route(for:).
final class BAModelRouter: Router {
    // CapacitorRouter is a value type, so keep it in a `var` to forward the
    // basePath setter (Capacitor assigns the app's asset path at load).
    private var fallback = CapacitorRouter()

    var basePath: String {
        get { fallback.basePath }
        set { fallback.basePath = newValue }
    }

    func route(for path: String) -> String {
        if #available(iOS 26.0, *), path.hasPrefix(BackgroundAssetsPlugin.pathPrefix) {
            // Request: /_ba-models/<modelId>/<file>
            // The pack stores files under models/<modelId>/<file> (the
            // manifest's fileSelectors directory, relative to sourceRoot —
            // verified with `ba-package evaluate`). The bare path is kept as a
            // fallback in case a future pack is laid out differently.
            let relativePath = String(path.dropFirst(BackgroundAssetsPlugin.pathPrefix.count))
            if !relativePath.isEmpty {
                for candidate in ["models/\(relativePath)", relativePath] {
                    if let url = try? AssetPackManager.shared.url(for: FilePath(candidate)),
                       FileManager.default.fileExists(atPath: url.path) {
                        return url.path
                    }
                }
            }
        }
        return fallback.route(for: path)
    }
}

/// Bridge view controller that serves /_ba-models/ requests from installed
/// Background Assets packs at the app origin. The Main storyboard points at
/// this class instead of CAPBridgeViewController (scripts/patch-ba-plugin.rb).
///
/// It only overrides the open router() hook (see BAModelRouter); it must not
/// touch the web view's URL scheme handlers, which Capacitor owns. It is NOT
/// marked @available(iOS 26): the storyboard references it unconditionally and
/// the deployment target is iOS 15, so the class must exist on every OS — the
/// iOS 26 gate lives inside BAModelRouter.route(for:).
class QMBridgeViewController: CAPBridgeViewController {
    override func router() -> Router {
        return BAModelRouter()
    }
}