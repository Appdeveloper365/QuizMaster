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
/// Files are served to the WebView through a custom `ba-models://` URL scheme:
///   ba-models://localhost/models/<modelId>/<relative file path>
/// The handler resolves the path inside the locally-installed pack and
/// streams it in 1 MB chunks (model shards are multi-GB — never load whole).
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

    /// Keep in sync with scripts/package-model-assets.sh (IOS_SAFE_IDS) and
    /// src/shared/backgroundAssets.ts.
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

        // Serve ba-models:// URLs from installed asset packs.
        if let webView = bridge?.webView {
            webView.configuration.setURLSchemeHandler(BAModelSchemeHandler(), forURLScheme: "ba-models")
        }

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
                call.resolve(["url": "ba-models://localhost/models/\(modelId)/"])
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

/// Streams files out of locally-installed Background Assets packs to the
/// WebView via `ba-models://localhost/<path>` URLs.
@available(iOS 26.0, *)
final class BAModelSchemeHandler: NSObject, WKURLSchemeHandler {
    private static let chunkSize = 1 << 20 // 1 MB

    func webView(_ webView: WKWebView, start urlSchemeTask: WKURLSchemeTask) {
        guard let url = urlSchemeTask.request.url else {
            urlSchemeTask.didFailWithError(Self.error("bad-request"))
            return
        }
        // ba-models://localhost/models/<id>/<file>  ->  "models/<id>/<file>"
        let relativePath = url.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard !relativePath.isEmpty else {
            urlSchemeTask.didFailWithError(Self.error("bad-path"))
            return
        }

        DispatchQueue.global(qos: .userInitiated).async {
            do {
                let fileURL = try AssetPackManager.shared.url(for: FilePath(relativePath))
                let attributes = try FileManager.default.attributesOfItem(atPath: fileURL.path)
                let length = (attributes[.size] as? Int) ?? 0
                guard let handle = try? FileHandle(forReadingFrom: fileURL) else {
                    throw Self.error("open-failed")
                }

                let response = HTTPURLResponse(
                    url: url,
                    statusCode: 200,
                    httpVersion: "HTTP/1.1",
                    headerFields: [
                        "Content-Type": Self.mimeType(for: fileURL.pathExtension),
                        "Content-Length": "\(length)",
                        "Access-Control-Allow-Origin": "*",
                        "Cache-Control": "public, max-age=31536000, immutable",
                    ]
                )!
                DispatchQueue.main.async { urlSchemeTask.didReceive(response) }

                while !Task.isCancelled {
                    let chunk = handle.readData(ofLength: Self.chunkSize)
                    if chunk.isEmpty { break }
                    DispatchQueue.main.async { urlSchemeTask.didReceive(chunk) }
                }
                try? handle.close()
                DispatchQueue.main.async { urlSchemeTask.didFinish() }
            } catch {
                DispatchQueue.main.async { urlSchemeTask.didFailWithError(error as? Error ?? Self.error("resolve-failed")) }
            }
        }
    }

    func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {
        // The read loop notices Task cancellation on its next chunk.
    }

    private static func error(_ reason: String) -> Error {
        NSError(domain: "BAModelScheme", code: -1, userInfo: [NSLocalizedDescriptionKey: reason])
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