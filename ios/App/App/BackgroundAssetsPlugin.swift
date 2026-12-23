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
/// whose router() returns a router that marks /_ba-models/ paths. Because
/// Capacitor's asset handler resolves router results to bundle files (which
/// pack paths are not), QMBridgeViewController additionally re-registers a
/// chaining scheme handler on the web view configuration once the bridge
/// exists: pack paths stream from the installed asset pack, everything else
/// is forwarded to Capacitor's stock handler untouched.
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
        guard #available(iOS 26.0, *) else { return }

        // Track download progress for every known pack and relay to JS.
        for modelId in Self.modelIds {
            let packId = Self.packId(for: modelId)
            Task { [weak self] in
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
        }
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
        Task {
            do {
                let pack = try await AssetPackManager.shared.assetPack(withID: packId)
                if #available(iOS 26.4, *) {
                    try await AssetPackManager.shared.ensureLocalAvailability(of: pack, requireLatestVersion: false)
                } else {
                    try await AssetPackManager.shared.ensureLocalAvailability(of: pack)
                }
                call.resolve()
            } catch {
                self.emit(modelId: modelId, progress: 0, error: error.localizedDescription)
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

/// Streams files out of locally-installed Background Assets packs for
/// `/_ba-models/<modelId>/<path>` requests at the app origin.
@available(iOS 26.0, *)
enum BAModelFileServer {
    private static let chunkSize = 1 << 20 // 1 MB

    /// True when this request path should be served from an asset pack.
    static func canHandle(_ path: String) -> Bool {
        path.hasPrefix(BackgroundAssetsPlugin.pathPrefix)
    }

    /// Write an HTTP response for the pack file at `path`
    /// (`/_ba-models/<modelId>/<relative file>`) into the scheme task.
    static func serve(_ url: URL, task: WKURLSchemeTask) {
        // /_ba-models/<id>/<file>  ->  "<id>/<file>"
        let relativePath = String(url.path.dropFirst(BackgroundAssetsPlugin.pathPrefix.count))
        guard !relativePath.isEmpty else {
            task.didFailWithError(error("bad-path"))
            return
        }

        DispatchQueue.global(qos: .userInitiated).async {
            do {
                let fileURL = try AssetPackManager.shared.url(for: FilePath(relativePath))
                let attributes = try FileManager.default.attributesOfItem(atPath: fileURL.path)
                let length = (attributes[.size] as? Int) ?? 0
                guard let handle = try? FileHandle(forReadingFrom: fileURL) else {
                    throw error("open-failed")
                }

                let response = HTTPURLResponse(
                    url: url,
                    statusCode: 200,
                    httpVersion: "HTTP/1.1",
                    headerFields: [
                        "Content-Type": mimeType(for: fileURL.pathExtension),
                        "Content-Length": "\(length)",
                        "Access-Control-Allow-Origin": "*",
                        "Cache-Control": "public, max-age=31536000, immutable",
                    ]
                )!
                DispatchQueue.main.async { task.didReceive(response) }

                while !Task.isCancelled {
                    let chunk = handle.readData(ofLength: chunkSize)
                    if chunk.isEmpty { break }
                    DispatchQueue.main.async { task.didReceive(chunk) }
                }
                try? handle.close()
                DispatchQueue.main.async { task.didFinish() }
            } catch {
                let failure = error
                DispatchQueue.main.async { task.didFailWithError(failure) }
            }
        }
    }

    private static func error(_ reason: String) -> Error {
        NSError(domain: "BAModelFileServer", code: -1, userInfo: [NSLocalizedDescriptionKey: reason])
    }

    private static func mimeType(for ext: String) -> String {
        switch ext.lowercased() {
        case "json": return "application/json"
        case "wasm": return "application/wasm"
        case "js", "mjs": return "application/javascript"
        default: return "application/octet-stream"
        }
    }
}

/// Bridge view controller that serves /_ba-models/ requests from installed
/// Background Assets packs at the app origin. The Main storyboard points at
/// this class instead of CAPBridgeViewController (scripts/patch-ba-plugin.rb).
///
/// Why here: WKWebView allows one URL scheme handler per scheme and
/// Capacitor owns the app scheme, so pack files cannot get their own scheme
/// (and WebLLM rejects non-http(s) URLs anyway). After super.viewDidLoad()
/// the bridge exists, so we can reach Capacitor's WebViewAssetHandler and
/// re-register a chaining handler in front of it: /_ba-models/ paths stream
/// from the asset pack, everything else is forwarded untouched.
@available(iOS 26.0, *)
class QMBridgeViewController: CAPBridgeViewController {
    private var chainingInstalled = false

    override func viewDidLoad() {
        super.viewDidLoad()
        installChainingHandler()
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        // The bridge is created in loadView(), but be defensive: if the first
        // attempt found no bridge yet, retry once the view is on screen.
        installChainingHandler()
    }

    private func installChainingHandler() {
        guard !chainingInstalled,
              #available(iOS 26.0, *),
              let webView,
              let scheme = bridge?.config.localURL.scheme,
              let bridgeObject = bridge as? CapacitorBridge else { return }
        let config = webView.configuration
        chainingInstalled = true
        config.setURLSchemeHandler(
            BAChainingSchemeHandler(fallback: bridgeObject.webViewAssetHandler),
            forURLScheme: scheme
        )
    }
}

/// Chains pack serving in front of Capacitor's asset handler: /_ba-models/
/// paths are streamed from Background Assets packs, everything else is
/// forwarded untouched.
@available(iOS 26.0, *)
final class BAChainingSchemeHandler: NSObject, WKURLSchemeHandler {
    private let fallback: WKURLSchemeHandler

    init(fallback: WKURLSchemeHandler) {
        self.fallback = fallback
        super.init()
    }

    func webView(_ webView: WKWebView, start urlSchemeTask: WKURLSchemeTask) {
        guard let url = urlSchemeTask.request.url,
              BAModelFileServer.canHandle(url.path) else {
            fallback.webView(webView, start: urlSchemeTask)
            return
        }
        BAModelFileServer.serve(url, task: urlSchemeTask)
    }

    func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {
        if urlSchemeTask.request.url?.path.hasPrefix(BackgroundAssetsPlugin.pathPrefix) != true {
            fallback.webView(webView, stop: urlSchemeTask)
        }
    }
}