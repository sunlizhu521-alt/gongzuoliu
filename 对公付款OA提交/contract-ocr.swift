import CoreGraphics
import CoreImage
import Foundation
import ImageIO
import Vision

// Normalized cell centers, origin at top-left, shared by PDF text and Vision.
struct Box: Encodable {
    let text: String
    let x: Double
    let y: Double
    let h: Double
    let confidence: Float
    let alternatives: [String]?
    var w: Double? = nil
}

enum ScanError: Error { case unreadable }

func observations(_ image: CGImage, languages: [String]) throws -> [VNRecognizedTextObservation] {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.recognitionLanguages = languages
    request.usesLanguageCorrection = false
    try VNImageRequestHandler(cgImage: image).perform([request])
    return request.results ?? []
}

func readLabel(_ image: CGImage, _ rect: CGRect) -> [String] {
    let width = CGFloat(image.width), height = CGFloat(image.height)
    let area = CGRect(x: max(0, (rect.minX - 0.02) * width), y: (1 - rect.maxY - 0.008) * height,
                      width: (1.0 - rect.minX) * width, height: (rect.height + 0.016) * height)
    guard let cropped = image.cropping(to: area) else { return [] }
    return [["en-US"], ["zh-Hans", "en-US"]].flatMap { languages in
        ((try? observations(cropped, languages: languages)) ?? []).compactMap { $0.topCandidates(1).first?.string }
    }
}

// Red ink often covers the printed date. Only use the red channel of the
// signature area for a second pass, keeping the original black glyphs.
func signature(_ image: CGImage) -> [Box] {
    let input = CIImage(cgImage: image)
    let red = CIVector(x: 1, y: 0, z: 0, w: 0)
    let gray = input.applyingFilter("CIColorMatrix", parameters: [
        "inputRVector": red, "inputGVector": red, "inputBVector": red
    ])
    let region = CGRect(x: 0, y: 0, width: input.extent.width / 2, height: input.extent.height * 0.4)
    guard let crop = CIContext().createCGImage(gray, from: region),
          let lines = try? observations(crop, languages: ["zh-Hans", "en-US"]) else { return [] }
    return lines.compactMap { item in
        guard let candidate = item.topCandidates(1).first else { return nil }
        let rect = item.boundingBox
        return Box(text: candidate.string, x: 0.5 * rect.midX, y: 1 - 0.4 * rect.midY,
                   h: 0.4 * rect.height, confidence: candidate.confidence, alternatives: nil)
    }
}

func recognize(_ image: CGImage) throws -> [Box] {
    var boxes: [Box] = try observations(image, languages: ["zh-Hans", "en-US"]).compactMap { observation in
        guard let candidate = observation.topCandidates(1).first else { return nil }
        let rect = observation.boundingBox
        let recheck = rect.midY > 0.6 && candidate.string.range(of: "合同编|ZJ", options: .regularExpression) != nil
        return Box(text: candidate.string, x: rect.midX, y: 1 - rect.midY,
                   h: rect.height, confidence: candidate.confidence,
                   alternatives: recheck ? readLabel(image, rect) : nil, w: rect.width)
    }
    if boxes.contains(where: { $0.y > 0.6 && ($0.text.contains("盖章") || $0.text.contains("日期")) }) {
        let lines = signature(image)
        if let date = lines.first(where: { $0.text.contains("日期") }) {
            let row = lines.filter { abs($0.y - date.y) < date.h * 0.75 }.sorted { $0.x < $1.x }
            boxes.append(Box(text: row.map(\.text).joined(), x: date.x, y: date.y, h: date.h,
                             confidence: date.confidence, alternatives: nil))
        }
    }
    // Small single-character units are sometimes skipped on a full-page scan.
    // Read a tighter crop and only add units that occupy an otherwise empty cell.
    guard let unit = boxes.first(where: { $0.text == "单位" }),
          let count = boxes.first(where: { $0.text == "数量" || $0.text == "數量" }),
          count.x > unit.x else { return boxes }
    let end = boxes.filter { $0.y > unit.y && $0.text.contains("合计") }.map(\.y).min() ?? 1
    let width = CGFloat(image.width), height = CGFloat(image.height)
    let span = count.x - unit.x
    let area = CGRect(x: (unit.x - span) * width, y: (unit.y - unit.h) * height,
                      width: span * 5 * width, height: (end - unit.y + unit.h) * height)
        .intersection(CGRect(x: 0, y: 0, width: width, height: height))
    guard let crop = image.cropping(to: area) else { return boxes }
    for item in (try? observations(crop, languages: ["zh-Hans", "en-US"])) ?? [] {
        guard let candidate = item.topCandidates(1).first else { continue }
        let rect = item.boundingBox
        let x = (area.minX + rect.midX * area.width) / width
        let y = (area.minY + (1 - rect.midY) * area.height) / height
        if abs(x - unit.x) < span * 0.4 && y > unit.y + unit.h &&
            !boxes.contains(where: { abs($0.x - x) < span * 0.4 && abs($0.y - y) < unit.h }) {
            boxes.append(Box(text: candidate.string, x: x, y: y, h: rect.height * area.height / height,
                             confidence: candidate.confidence, alternatives: nil))
        }
    }
    return boxes
}

func render(_ page: CGPDFPage) throws -> CGImage {
    let rect = page.getBoxRect(.cropBox)
    let longest = max(rect.width, rect.height)
    guard longest > 0 else { throw ScanError.unreadable }
    let scale = 2800 / longest
    let rotated = page.rotationAngle % 180 != 0
    let width = Int((rotated ? rect.height : rect.width) * scale)
    let height = Int((rotated ? rect.width : rect.height) * scale)
    guard let ctx = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8,
        bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { throw ScanError.unreadable }
    let bounds = CGRect(x: 0, y: 0, width: width, height: height)
    ctx.setFillColor(gray: 1, alpha: 1)
    ctx.fill(bounds)
    ctx.scaleBy(x: scale, y: scale)
    let paper = CGRect(x: 0, y: 0, width: CGFloat(width) / scale, height: CGFloat(height) / scale)
    ctx.concatenate(page.getDrawingTransform(.cropBox, rect: paper, rotate: 0, preserveAspectRatio: true))
    ctx.drawPDFPage(page)
    guard let image = ctx.makeImage() else { throw ScanError.unreadable }
    return image
}

func scan(_ data: Data) throws -> [[Box]] {
    if data.starts(with: "%PDF-".utf8) {
        guard let provider = CGDataProvider(data: data as CFData),
              let pdf = CGPDFDocument(provider), pdf.numberOfPages > 0 else { throw ScanError.unreadable }
        return try (1...pdf.numberOfPages).map { index in
            try autoreleasepool {
                guard let page = pdf.page(at: index) else { throw ScanError.unreadable }
                return try recognize(render(page))
            }
        }
    }
    let options: [CFString: Any] = [
        kCGImageSourceCreateThumbnailFromImageAlways: true,
        kCGImageSourceCreateThumbnailWithTransform: true,
        kCGImageSourceThumbnailMaxPixelSize: 2800,
    ]
    guard let source = CGImageSourceCreateWithData(data as CFData, nil),
          let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else {
        throw ScanError.unreadable
    }
    return [try recognize(image)]
}

do {
    let pages = try scan(FileHandle.standardInput.readDataToEndOfFile())
    FileHandle.standardOutput.write(try JSONEncoder().encode(pages))
} catch {
    FileHandle.standardError.write(Data("本机识别失败：\(error.localizedDescription)\n".utf8))
    exit(1)
}
