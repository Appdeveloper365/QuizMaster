// flatten-icon.swift — render-safe iOS app icon post-processor.
// Usage: swift flatten-icon.swift <input.png> <output.png>
// Draws the input centered on an opaque #191d18 background at 1024x1024 and
// writes a PNG with NO alpha channel (required by App Store Connect).
import CoreGraphics
import Foundation
import ImageIO

guard CommandLine.arguments.count == 3 else {
    FileHandle.standardError.write("usage: flatten-icon.swift <in.png> <out.png>\n".data(using: .utf8)!)
    exit(1)
}
let inURL = URL(fileURLWithPath: CommandLine.arguments[1])
let outURL = URL(fileURLWithPath: CommandLine.arguments[2])

guard let src = CGImageSourceCreateWithURL(inURL as CFURL, nil),
      let img = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
    FileHandle.standardError.write("cannot read input image\n".data(using: .utf8)!)
    exit(2)
}

let size = 1024
let cs = CGColorSpace(name: CGColorSpace.sRGB)!
guard let ctx = CGContext(data: nil, width: size, height: size, bitsPerComponent: 8,
                          bytesPerRow: 0, space: cs,
                          bitmapInfo: CGImageAlphaInfo.noneSkipFirst.rawValue) else {
    FileHandle.standardError.write("cannot create context\n".data(using: .utf8)!)
    exit(3)
}
// Opaque brand background (matches the icon's dark tile color).
ctx.setFillColor(CGColor(red: 0x19 / 255.0, green: 0x1d / 255.0, blue: 0x18 / 255.0, alpha: 1))
ctx.fill(CGRect(x: 0, y: 0, width: size, height: size))
ctx.interpolationQuality = .high
ctx.draw(img, in: CGRect(x: 0, y: 0, width: size, height: size))

guard let out = ctx.makeImage(),
      let dest = CGImageDestinationCreateWithURL(outURL as CFURL, "public.png" as CFString, 1, nil) else {
    FileHandle.standardError.write("cannot write output\n".data(using: .utf8)!)
    exit(4)
}
CGImageDestinationAddImage(dest, out, nil)
guard CGImageDestinationFinalize(dest) else {
    FileHandle.standardError.write("finalize failed\n".data(using: .utf8)!)
    exit(5)
}
print("wrote \(outURL.path) (1024x1024, no alpha)")