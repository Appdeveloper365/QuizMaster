// render-icon.swift — rasterize an SVG to a PNG using WebKit (the same
// rendering engine the app uses), so the icon artwork is never offset or
// cropped the way QuickLook's renderer can get it.
//
// Usage: swift render-icon.swift <input.svg> <output.png> [size]
//
// The SVG is loaded into a WKWebView sized exactly to the output, snapshotted
// onto an opaque #191d18 background, and written as a PNG with NO alpha
// channel (App Store requirement).
import AppKit
import WebKit
import CoreGraphics
import Foundation

guard CommandLine.arguments.count >= 3 else {
    FileHandle.standardError.write("usage: render-icon.swift <in.svg> <out.png> [size]\n".data(using: .utf8)!)
    exit(1)
}
let inURL = URL(fileURLWithPath: CommandLine.arguments[1])
let outURL = URL(fileURLWithPath: CommandLine.arguments[2])
let size = CommandLine.arguments.count > 3 ? Int(CommandLine.arguments[3]) ?? 1024 : 1024

guard FileManager.default.fileExists(atPath: inURL.path) else {
    FileHandle.standardError.write("cannot find input \(inURL.path)\n".data(using: .utf8)!)
    exit(2)
}

final class Renderer: NSObject, WKNavigationDelegate {
    let webView: WKWebView
    let outURL: URL
    let size: Int

    init(outURL: URL, size: Int) {
        let config = WKWebViewConfiguration()
        config.defaultWebpagePreferences.allowsContentJavaScript = false
        webView = WKWebView(frame: CGRect(x: 0, y: 0, width: size, height: size), configuration: config)
        self.outURL = outURL
        self.size = size
        super.init()
        webView.navigationDelegate = self
        webView.setValue(false, forKey: "drawsBackground")
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
            let config = WKSnapshotConfiguration()
            config.rect = CGRect(x: 0, y: 0, width: self.size, height: self.size)
            webView.takeSnapshot(with: config) { image, error in
                guard let image,
                      let tiff = image.tiffRepresentation,
                      let rep = NSBitmapImageRep(data: tiff),
                      let cg = rep.cgImage else {
                    FileHandle.standardError.write("snapshot failed: \(error?.localizedDescription ?? "no image")\n".data(using: .utf8)!)
                    exit(3)
                }
                self.writePNG(cg)
                NSApp.terminate(nil)
            }
        }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        FileHandle.standardError.write("navigation failed: \(error.localizedDescription)\n".data(using: .utf8)!)
        exit(4)
    }

    private func writePNG(_ image: CGImage) {
        let cs = CGColorSpace(name: CGColorSpace.sRGB)!
        guard let ctx = CGContext(data: nil, width: size, height: size, bitsPerComponent: 8,
                                  bytesPerRow: 0, space: cs,
                                  bitmapInfo: CGImageAlphaInfo.noneSkipFirst.rawValue) else {
            FileHandle.standardError.write("cannot create context\n".data(using: .utf8)!)
            exit(5)
        }
        // Opaque brand background (matches the icon's dark tile color).
        ctx.setFillColor(CGColor(red: 0x19 / 255.0, green: 0x1d / 255.0, blue: 0x18 / 255.0, alpha: 1))
        ctx.fill(CGRect(x: 0, y: 0, width: size, height: size))
        ctx.interpolationQuality = .high
        ctx.draw(image, in: CGRect(x: 0, y: 0, width: size, height: size))
        guard let out = ctx.makeImage(),
              let dest = CGImageDestinationCreateWithURL(outURL as CFURL, "public.png" as CFString, 1, nil) else {
            FileHandle.standardError.write("cannot write output\n".data(using: .utf8)!)
            exit(6)
        }
        CGImageDestinationAddImage(dest, out, nil)
        guard CGImageDestinationFinalize(dest) else {
            FileHandle.standardError.write("finalize failed\n".data(using: .utf8)!)
            exit(7)
        }
        print("wrote \(outURL.path) (\(size)x\(size), WebKit render)")
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)

let svgData = (try? Data(contentsOf: inURL)) ?? Data()
let renderer = Renderer(outURL: outURL, size: size)
let html = """
<!DOCTYPE html>
<html><head><meta charset="utf-8">
<style>
  html, body { margin: 0; padding: 0; background: transparent; overflow: hidden; }
  svg, img { display: block; width: \(size)px; height: \(size)px; }
</style></head>
<body>\(String(decoding: svgData, as: UTF8.self))</body></html>
"""
renderer.webView.loadHTMLString(html, baseURL: nil)
app.run()