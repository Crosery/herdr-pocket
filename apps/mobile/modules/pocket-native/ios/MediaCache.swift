import CryptoKit
import ExpoModulesCore
import Foundation
import QuickLook
import UIKit

/**
 * Safe cache storage and QuickLook/Share-backed OS player launcher for relay-downloaded audio/video files
 * under `<Caches>/media-cache/`.
 */
final class MediaCache: NSObject {
  private static let maxCacheBytes: Int64 = 256 * 1024 * 1024
  private static let maxCacheAgeSec: TimeInterval = 24 * 60 * 60
  static let ioQueue = DispatchQueue(label: "dev.crosery.pocket.mediaCache", qos: .userInitiated)
  private static var activePresenter: PreviewCoordinator?

  private static func cacheDir() throws -> URL {
    guard let base = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first else {
      throw NSError(domain: "MediaCache", code: 1, userInfo: [NSLocalizedDescriptionKey: "missing caches directory"])
    }
    let dir = base.appendingPathComponent("media-cache", isDirectory: true)
    if !FileManager.default.fileExists(atPath: dir.path) {
      try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    }
    return dir
  }

  private static func sha256Prefix(_ input: String) -> String {
    let digest = SHA256.hash(data: Data(input.utf8))
    return digest.prefix(12).map { String(format: "%02x", $0) }.joined()
  }

  private static func sanitizeFileName(_ fileName: String) -> String {
    let rawBase = fileName.replacingOccurrences(of: "\\", with: "/").split(separator: "/").last.map(String.init) ?? fileName
    let url = URL(fileURLWithPath: rawBase)
    let rawExt = url.pathExtension
    let rawStem = rawExt.isEmpty ? rawBase : url.deletingPathExtension().lastPathComponent

    let cleanStemRaw = rawStem
      .replacingOccurrences(of: "[^A-Za-z0-9._-]", with: "_", options: .regularExpression)
      .trimmingCharacters(in: CharacterSet(charactersIn: "."))
    let cleanStem = String((cleanStemRaw.isEmpty ? "media" : cleanStemRaw).prefix(48))
    let cleanExt = String(
      rawExt
        .replacingOccurrences(of: "[^A-Za-z0-9]", with: "", options: .regularExpression)
        .lowercased()
        .prefix(12)
    )
    return cleanExt.isEmpty ? cleanStem : "\(cleanStem).\(cleanExt)"
  }

  private static func safeNameFor(cacheKey: String, fileName: String) -> String {
    "\(sha256Prefix(cacheKey))_\(sanitizeFileName(fileName))"
  }

  private static func resolveSafeURL(_ name: String) throws -> URL {
    let dir = try cacheDir().standardizedFileURL
    let target = dir.appendingPathComponent(name, isDirectory: false).standardizedFileURL
    guard target.deletingLastPathComponent().path == dir.path else {
      throw NSError(domain: "MediaCache", code: 2, userInfo: [NSLocalizedDescriptionKey: "unsafe media cache path"])
    }
    return target
  }

  static func hasCached(cacheKey: String, fileName: String, expectedSize: Int64) -> Bool {
    guard let target = try? resolveSafeURL(safeNameFor(cacheKey: cacheKey, fileName: fileName)) else {
      return false
    }
    var isDir: ObjCBool = false
    guard FileManager.default.fileExists(atPath: target.path, isDirectory: &isDir), !isDir.boolValue else {
      return false
    }
    if expectedSize < 0 { return true }
    let attrs = try? FileManager.default.attributesOfItem(atPath: target.path)
    let size = (attrs?[.size] as? NSNumber)?.int64Value ?? -1
    return size == expectedSize
  }

  static func writeChunk(cacheKey: String, fileName: String, offset: Int64, base64: String, truncate: Bool) throws {
    let part = try resolveSafeURL("\(safeNameFor(cacheKey: cacheKey, fileName: fileName)).part")
    let data: Data
    if base64.isEmpty {
      data = Data()
    } else if let decoded = Data(base64Encoded: base64, options: .ignoreUnknownCharacters) {
      data = decoded
    } else {
      throw NSError(domain: "MediaCache", code: 3, userInfo: [NSLocalizedDescriptionKey: "invalid base64 chunk"])
    }

    if truncate || !FileManager.default.fileExists(atPath: part.path) {
      try Data().write(to: part, options: .atomic)
    }
    let handle = try FileHandle(forUpdating: part)
    defer { try? handle.close() }
    try handle.seek(toOffset: UInt64(max(0, offset)))
    if !data.isEmpty {
      try handle.write(contentsOf: data)
    }
  }

  static func commit(cacheKey: String, fileName: String, expectedSize: Int64) throws -> String {
    let safeName = safeNameFor(cacheKey: cacheKey, fileName: fileName)
    let part = try resolveSafeURL("\(safeName).part")
    let target = try resolveSafeURL(safeName)
    guard FileManager.default.fileExists(atPath: part.path) else {
      throw NSError(domain: "MediaCache", code: 4, userInfo: [NSLocalizedDescriptionKey: "missing media cache part file"])
    }
    let attrs = try FileManager.default.attributesOfItem(atPath: part.path)
    let size = (attrs[.size] as? NSNumber)?.int64Value ?? -1
    if expectedSize >= 0 && size != expectedSize {
      try? FileManager.default.removeItem(at: part)
      throw NSError(domain: "MediaCache", code: 5, userInfo: [NSLocalizedDescriptionKey: "cached media size mismatch"])
    }
    if FileManager.default.fileExists(atPath: target.path) {
      try? FileManager.default.removeItem(at: target)
    }
    try FileManager.default.moveItem(at: part, to: target)
    try? FileManager.default.setAttributes([.modificationDate: Date()], ofItemAtPath: target.path)
    pruneCache(keeping: target)
    return target.lastPathComponent
  }

  static func openCached(from presenter: UIViewController, cacheKey: String, fileName: String) -> Bool {
    guard let target = try? resolveSafeURL(safeNameFor(cacheKey: cacheKey, fileName: fileName)),
          FileManager.default.fileExists(atPath: target.path) else {
      return false
    }

    let coordinator = PreviewCoordinator(fileURL: target, presenter: presenter) {
      if activePresenter?.fileURL == target {
        activePresenter = nil
      }
    }
    activePresenter = coordinator
    return coordinator.present()
  }

  private static func pruneCache(keeping keep: URL) {
    guard let dir = try? cacheDir(),
          let items = try? FileManager.default.contentsOfDirectory(
            at: dir,
            includingPropertiesForKeys: [.fileSizeKey, .contentModificationDateKey, .isRegularFileKey],
            options: [.skipsHiddenFiles]
          ) else { return }

    let now = Date()
    var remaining: [(url: URL, size: Int64, mtime: Date)] = []
    var keepSize: Int64 = 0

    for item in items {
      if item.lastPathComponent.hasSuffix(".part") { continue }
      let vals = try? item.resourceValues(forKeys: [.fileSizeKey, .contentModificationDateKey, .isRegularFileKey])
      guard vals?.isRegularFile == true else { continue }
      let sz = Int64(vals?.fileSize ?? 0)
      let mtime = vals?.contentModificationDate ?? now
      if item.path == keep.path {
        keepSize = sz
        continue
      }
      if now.timeIntervalSince(mtime) > maxCacheAgeSec {
        try? FileManager.default.removeItem(at: item)
      } else {
        remaining.append((item, sz, mtime))
      }
    }

    var total = keepSize + remaining.reduce(0) { $0 + $1.size }
    guard total > maxCacheBytes else { return }
    for entry in remaining.sorted(by: { $0.mtime < $1.mtime }) {
      if total <= maxCacheBytes { break }
      if (try? FileManager.default.removeItem(at: entry.url)) != nil {
        total -= entry.size
      }
    }
  }
}

private final class PreviewCoordinator: NSObject, QLPreviewControllerDataSource, QLPreviewControllerDelegate, UIDocumentInteractionControllerDelegate {
  let fileURL: URL
  weak var presenter: UIViewController?
  let onDone: () -> Void
  private var docController: UIDocumentInteractionController?

  init(fileURL: URL, presenter: UIViewController, onDone: @escaping () -> Void) {
    self.fileURL = fileURL
    self.presenter = presenter
    self.onDone = onDone
  }

  func present() -> Bool {
    guard let presenter else { return false }
    if QLPreviewController.canPreview(fileURL as NSURL) {
      let ql = QLPreviewController()
      ql.dataSource = self
      ql.delegate = self
      presenter.present(ql, animated: true)
      return true
    }

    let dic = UIDocumentInteractionController(url: fileURL)
    dic.delegate = self
    self.docController = dic
    if dic.presentPreview(animated: true) {
      return true
    }
    if dic.presentOpenInMenu(from: presenter.view.bounds, in: presenter.view, animated: true) {
      return true
    }
    let activity = UIActivityViewController(activityItems: [fileURL], applicationActivities: nil)
    if let popover = activity.popoverPresentationController {
      popover.sourceView = presenter.view
      popover.sourceRect = CGRect(x: presenter.view.bounds.midX, y: presenter.view.bounds.midY, width: 1, height: 1)
    }
    presenter.present(activity, animated: true)
    return true
  }

  func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }
  func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem {
    fileURL as NSURL
  }
  func previewControllerDidDismiss(_ controller: QLPreviewController) { onDone() }
  func documentInteractionControllerViewControllerForPreview(_ controller: UIDocumentInteractionController) -> UIViewController {
    presenter ?? UIViewController()
  }
  func documentInteractionControllerDidEndPreview(_ controller: UIDocumentInteractionController) { onDone() }
  func documentInteractionControllerDidDismissOpenInMenu(_ controller: UIDocumentInteractionController) { onDone() }
}
