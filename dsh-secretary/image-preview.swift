// Compile with xcrun swiftc -O image-preview.swift -o image-preview
import Foundation
import CoreGraphics
import ImageIO

private let sourceLimit = 12 * 1024 * 1024
private let outputLimit = 4 * 1024 * 1024
private let pixelLimit = 48_000_000
private let maxFrames = 512
private let colorSpace = CGColorSpace(name: CGColorSpace.sRGB)!
private enum PreviewError: Error { case invalid, tooLarge }

private func dimensions(_ source: CGImageSource, at index: Int) throws -> (Int, Int) {
    guard let info = CGImageSourceCopyPropertiesAtIndex(source, index, nil) as? [String: Any],
          let w = info[kCGImagePropertyPixelWidth as String] as? Int,
          let h = info[kCGImagePropertyPixelHeight as String] as? Int,
          w > 0, h > 0, w <= pixelLimit / h else { throw PreviewError.tooLarge }
    return (w, h)
}

private func thumbnail(_ source: CGImageSource, at frame: Int, cap: Int) throws -> CGImage {
    _ = try dimensions(source, at: frame)
    let options: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true,
                                    kCGImageSourceCreateThumbnailWithTransform: true,
                                    kCGImageSourceShouldCacheImmediately: true,
                                    kCGImageSourceThumbnailMaxPixelSize: cap]
    guard let image = CGImageSourceCreateThumbnailAtIndex(source, frame, options as CFDictionary),
          CGImageSourceGetStatusAtIndex(source, frame) == .statusComplete else { throw PreviewError.invalid }
    return image
}

private func canvas(width: Int, height: Int) throws -> CGContext {
    guard let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8,
                                  bytesPerRow: 0, space: colorSpace,
                                  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
    else { throw PreviewError.invalid }
    context.interpolationQuality = .high
    return context
}

private func montage(_ source: CGImageSource, frames: [Int]) throws -> CGImage {
    let images = try frames.map { try thumbnail(source, at: $0, cap: 640) }
    let cellWidth = images.map(\.width).max()!
    let cellHeight = images.map(\.height).max()!
    let columns = 2, rows = (images.count + columns - 1) / columns, gap = 4
    let width = columns * cellWidth + gap, height = rows * cellHeight + (rows - 1) * gap
    let context = try canvas(width: width, height: height)
    context.setFillColor(red: 0.86, green: 0.86, blue: 0.86, alpha: 1)
    context.fill(CGRect(x: 0, y: 0, width: width, height: height))
    for (n, image) in images.enumerated() {
        let x = (n % columns) * (cellWidth + gap)
        let y = height - (n / columns + 1) * cellHeight - (n / columns) * gap
        context.setFillColor(red: 1, green: 1, blue: 1, alpha: 1)
        context.fill(CGRect(x: x, y: y, width: cellWidth, height: cellHeight))
        context.draw(image, in: CGRect(x: x + (cellWidth-image.width)/2, y: y + (cellHeight-image.height)/2,
                                       width: image.width, height: image.height))
    }
    guard let image = context.makeImage() else { throw PreviewError.invalid }
    return image
}

private func encode(_ image: CGImage, mime: String, quality: Double = 0.94) throws -> Data {
    let buffer = NSMutableData()
    let type = (mime == "image/png" ? "public.png" : "public.jpeg") as CFString
    guard let dest = CGImageDestinationCreateWithData(buffer as CFMutableData, type, 1, nil)
    else { throw PreviewError.invalid }
    // Encode decoded pixels. Do not copy source metadata (location, device, dates, comments).
    let settings: [CFString: Any] = [kCGImageDestinationLossyCompressionQuality: quality,
                                    kCGImageDestinationBackgroundColor: CGColor(gray: 1, alpha: 1)]
    CGImageDestinationAddImage(dest, image, settings as CFDictionary)
    guard CGImageDestinationFinalize(dest) else { throw PreviewError.invalid }
    return buffer as Data
}

private func boundedEncoding(_ image: CGImage, preferJPEG: Bool) throws -> (Data, String) {
    if !preferJPEG {
        let png = try encode(image, mime: "image/png")
        if png.count <= outputLimit { return (png, "image/png") }
    }
    for quality in [0.94, 0.82, 0.68] {
        let jpeg = try encode(image, mime: "image/jpeg", quality: quality)
        if jpeg.count <= outputLimit { return (jpeg, "image/jpeg") }
    }
    throw PreviewError.tooLarge
}

private func preview(_ input: Data) throws -> Data {
    guard input.count <= sourceLimit, !input.isEmpty,
          let source = CGImageSourceCreateWithData(input as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
          CGImageSourceGetStatus(source) == .statusComplete,
          let type = CGImageSourceGetType(source) as String?,
          ["public.jpeg", "public.png", "com.compuserve.gif", "org.webmproject.webp", "public.heic", "public.heif"].contains(type)
    else { throw PreviewError.invalid }
    let count = CGImageSourceGetCount(source)
    guard (1...maxFrames).contains(count) else { throw PreviewError.tooLarge }
    let image: CGImage, caption: String
    if count == 1 {
        image = try thumbnail(source, at: 0, cap: 3072)
        caption = "静态图片，预览尺寸 \(image.width)×\(image.height)。"
    } else {
        let length = min(count, 4)
        let frames = (0..<length).map { $0 * (count - 1) / (length - 1) }
        image = try montage(source, frames: frames)
        let selected = frames.map { String($0 + 1) }.joined(separator: "、")
        caption = "动图共 \(count) 帧；按从左到右、从上到下排列第 \(selected) 帧。"
    }
    let (pixels, mime) = try boundedEncoding(image, preferJPEG: count == 1 && type == "public.jpeg")
    return try JSONSerialization.data(withJSONObject: ["data": pixels.base64EncodedString(),
                                                       "mimeType": mime, "description": caption])
}

do {
    let input = FileHandle.standardInput.readData(ofLength: sourceLimit + 1)
    FileHandle.standardOutput.write(try preview(input))
} catch { exit(1) }
