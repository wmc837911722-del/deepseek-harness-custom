// xcrun swiftc -O -parse-as-library video-preview.swift -o video-preview
import AVFoundation
import Darwin
import CoreGraphics
import Foundation
import ImageIO

private enum PreviewError: Error { case invalid }
private let posix = Locale(identifier: "en_US_POSIX")
private func seconds(_ time: Double) -> String { String(format: "%.3f", locale: posix, time) }

private func contactSheet(_ images: [CGImage]) throws -> CGImage {
    if images.count == 1 { return images[0] }
    guard let width = images.map(\.width).max(), let height = images.map(\.height).max() else {
        throw PreviewError.invalid
    }
    let rows = (images.count + 1) / 2, gap = 4
    let sheetWidth = 2 * width + gap, sheetHeight = rows * height + (rows - 1) * gap
    guard let canvas = CGContext(data: nil, width: sheetWidth, height: sheetHeight,
                                 bitsPerComponent: 8, bytesPerRow: 0,
                                 space: CGColorSpace(name: CGColorSpace.sRGB)!,
                                 bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { throw PreviewError.invalid }
    canvas.setFillColor(CGColor(gray: 0.12, alpha: 1))
    canvas.fill(CGRect(x: 0, y: 0, width: sheetWidth, height: sheetHeight))
    for (index, image) in images.enumerated() {
        let x = (index % 2) * (width + gap) + (width - image.width) / 2
        let y = (rows - 1 - index / 2) * (height + gap) + (height - image.height) / 2
        canvas.draw(image, in: CGRect(x: x, y: y, width: image.width, height: image.height))
    }
    guard let result = canvas.makeImage() else { throw PreviewError.invalid }
    return result
}

// Resolve only the one in-memory movie. The decoder never receives a source file or a remote URL.
private final class MovieBytes: NSObject, AVAssetResourceLoaderDelegate {
    let bytes: Data
    let type: AVFileType
    let url: URL

    init(_ bytes: Data) {
        self.bytes = bytes
        let mp4 = bytes.count >= 12 && bytes[4..<8].elementsEqual("ftyp".utf8)
            && !bytes[8..<12].elementsEqual("qt  ".utf8)
        self.type = mp4 ? .mp4 : .mov
        self.url = URL(string: mp4 ? "dsh-preview://local/input.mp4" : "dsh-preview://local/input.mov")!
    }

    func resourceLoader(_ resourceLoader: AVAssetResourceLoader,
                        shouldWaitForLoadingOfRequestedResource request: AVAssetResourceLoadingRequest) -> Bool {
        guard request.request.url == url else {
            request.finishLoading(with: PreviewError.invalid)
            return true
        }
        let length = Int64(bytes.count)
        if let info = request.contentInformationRequest {
            info.contentType = type.rawValue
            info.contentLength = length
            info.isByteRangeAccessSupported = true
        }
        if let range = request.dataRequest {
            let offset = range.requestedOffset, begin = max(offset, range.currentOffset)
            guard offset >= 0, begin <= length, range.requestedLength >= 0 else {
                request.finishLoading(with: PreviewError.invalid)
                return true
            }
            let end = range.requestsAllDataToEndOfResource ? length
                : offset + min(length - offset, Int64(range.requestedLength))
            guard begin <= end else {
                request.finishLoading(with: PreviewError.invalid)
                return true
            }
            range.respond(with: bytes.subdata(in: Int(begin)..<Int(end)))
        }
        request.finishLoading()
        return true
    }
}

private func makePreview() async throws -> Data {
    let limit = 64 * 1024 * 1024
    let input = FileHandle.standardInput.readData(ofLength: limit + 1)
    guard !input.isEmpty, input.count <= limit else { throw PreviewError.invalid }
    let media = MovieBytes(input)
    defer { withExtendedLifetime(media) {} }
    let asset = AVURLAsset(url: media.url, options: [
        AVURLAssetReferenceRestrictionsKey: AVAssetReferenceRestrictions.forbidAll.rawValue,
        AVURLAssetPreferPreciseDurationAndTimingKey: true
    ])
    asset.resourceLoader.setDelegate(media, queue: DispatchQueue(label: "video-preview.bytes"))
    let duration = try await asset.load(.duration).seconds
    guard duration.isFinite, duration > 0, duration <= 24 * 3600,
          let track = try await asset.loadTracks(withMediaType: .video).first else { throw PreviewError.invalid }
    let size = try await track.load(.naturalSize)
    guard size.width.isFinite, size.height.isFinite, size.width >= 1, size.height >= 1,
          size.width <= 16384, size.height <= 16384, size.width * size.height <= 48_000_000 else {
        throw PreviewError.invalid
    }
    let range = try await track.load(.timeRange)
    let start = max(0, range.start.seconds), end = min(duration, range.end.seconds)
    guard start.isFinite, end.isFinite, end > start else { throw PreviewError.invalid }
    let fps = Double(try await track.load(.nominalFrameRate))
    let span = end - start
    let expected = fps.isFinite && fps > 0 ? span * fps : 4
    let count = Int(max(1, min(4, expected.rounded())))
    let generator = AVAssetImageGenerator(asset: asset)
    generator.appliesPreferredTrackTransform = true
    generator.maximumSize = CGSize(width: 896, height: 896)
    generator.requestedTimeToleranceBefore = .zero
    generator.requestedTimeToleranceAfter = .zero
    var images: [CGImage] = [], times: [Double] = []
    for index in 0..<count {
        // Bin midpoints stay strictly inside the video track, including very short/one-frame clips.
        let target = start + span * (Double(index) + 0.5) / Double(count)
        guard let frame = try? await generator.image(at: CMTime(seconds: target, preferredTimescale: 1_000_000)) else { continue }
        let actual = frame.actualTime.seconds
        guard actual.isFinite, actual >= 0, actual < end, times.last.map({ actual > $0 }) ?? true else { continue }
        images.append(frame.image)
        times.append(actual)
    }
    guard !images.isEmpty else { throw PreviewError.invalid }
    let sheet = try contactSheet(images)
    let bytes = NSMutableData()
    guard let dst = CGImageDestinationCreateWithData(bytes, "public.jpeg" as CFString, 1, nil) else { throw PreviewError.invalid }
    CGImageDestinationAddImage(dst, sheet, [kCGImageDestinationLossyCompressionQuality: 0.85] as CFDictionary)
    guard CGImageDestinationFinalize(dst), bytes.length <= 3 * 1024 * 1024 else { throw PreviewError.invalid }
    let hasAudio = try await !asset.loadTracks(withMediaType: .audio).isEmpty
    let audio = hasAudio ? "有音轨，未转写声音。" : "无音轨。"
    let stamps = times.map(seconds).joined(separator: "、")
    let caption = "视频时长 \(seconds(duration)) 秒。实际抽取 \(times.count) 帧，按从左到右、从上到下排列，时间为 \(stamps) 秒。\(audio)"
    return try JSONSerialization.data(withJSONObject: ["data": (bytes as Data).base64EncodedString(), "description": caption])
}

@main
private struct VideoPreview {
    static func main() async {
        _ = alarm(15) // Also bound the decoder if its parent is terminated mid-request.
        do { FileHandle.standardOutput.write(try await makePreview()) } catch { exit(1) }
    }
}
