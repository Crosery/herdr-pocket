import ExpoModulesCore
import Foundation
import UIKit
import UniformTypeIdentifiers

/**
 * Native document/file picker, chunked reader, and direct HTTP file streamer for iOS.
 *
 * Uses `UIDocumentPickerViewController` with paired security-scoped URL access
 * (`startAccessingSecurityScopedResource` / `stopAccessingSecurityScopedResource`), streaming
 * each picked file into `<Caches>/picked-files/` in 64 KiB blocks so large files (up to 1 GiB)
 * never exhaust app or JS memory.
 */
final class FilePick: NSObject, UIDocumentPickerDelegate, UIAdaptivePresentationControllerDelegate {
  private static let maxPickCount = 20
  private static let maxFileBytes: Int64 = 1024 * 1024 * 1024
  private static let defaultMaxInlineBytes = 5 * 1024 * 1024
  private static let streamBufferBytes = 64 * 1024
  private static let maxReadChunkBytes = 8 * 1024 * 1024
  private static let stagingDirName = "picked-files"
  private static let maxStagingCacheBytes: Int64 = 1536 * 1024 * 1024
  private static let maxStagingAgeSec: TimeInterval = 24 * 60 * 60
  private static let sanitizedStemMaxChars = 48
  private static let sanitizedExtMaxChars = 12
  private static let directTimeoutSec: TimeInterval = 120
  private static let directResourceTimeoutSec: TimeInterval = 3600
  private static let maxCancelledUploadTombstones = 256
  private static let progressMinIntervalSec: TimeInterval = 0.08
  private static let progressMinBytes: Int64 = 64 * 1024
  private static let defaultMime = "application/octet-stream"
  private static let defaultFileName = "file"

  static let ioQueue = DispatchQueue(label: "dev.crosery.pocket.filePick", qos: .userInitiated, attributes: .concurrent)

  private static var pending: FilePick?
  private static let uploadsLock = NSLock()
  private static var activeUploads: [String: URLSessionUploadTask] = [:]
  private static var cancelledUploads: [String] = []

  private let promise: Promise
  private let maxCount: Int
  private let maxInlineBytes: Int
  private var answered = false
  private let answerLock = NSLock()

  private init(promise: Promise, max: Int, maxInlineBytes: Int) {
    self.promise = promise
    self.maxCount = Swift.min(Swift.max(max, 1), FilePick.maxPickCount)
    self.maxInlineBytes = Swift.min(Swift.max(maxInlineBytes, 0), FilePick.defaultMaxInlineBytes)
  }

  /// Must be called on the main thread.
  static func start(from presenter: UIViewController, promise: Promise, max: Int, maxInlineBytes: Int) {
    pending?.finish([])
    let pick = FilePick(promise: promise, max: max, maxInlineBytes: maxInlineBytes)
    pending = pick
    let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.item])
    picker.allowsMultipleSelection = pick.maxCount > 1
    picker.delegate = pick
    picker.presentationController?.delegate = pick
    presenter.present(picker, animated: true)
  }

  private func answer() -> Bool {
    answerLock.lock()
    defer { answerLock.unlock() }
    if answered { return false }
    answered = true
    return true
  }

  private func finish(_ list: [[String: Any]]) {
    guard answer() else { return }
    promise.resolve(list)
    releaseSelf()
  }

  private func fail(_ message: String) {
    guard answer() else { return }
    promise.reject("E_FILE_READ", message)
    releaseSelf()
  }

  private func releaseSelf() {
    DispatchQueue.main.async {
      if FilePick.pending === self { FilePick.pending = nil }
    }
  }

  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
    finish([])
  }

  func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
    finish([])
  }

  func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
    let selected = Array(urls.prefix(maxCount))
    if selected.isEmpty {
      finish([])
      return
    }
    FilePick.ioQueue.async {
      do {
        let dir = try FilePick.stagingDir()
        var out: [[String: Any]] = []
        var keepPaths = Set<String>()
        for url in selected {
          let item = try FilePick.stageDocument(url: url, stagingDir: dir, maxInlineBytes: self.maxInlineBytes)
          if let uri = item["uri"] as? String {
            keepPaths.insert(uri)
          }
          out.append(item)
        }
        FilePick.pruneStagingDir(dir, keeping: keepPaths)
        self.finish(out)
      } catch {
        self.fail(error.localizedDescription)
      }
    }
  }

  private static func stagingDir() throws -> URL {
    guard let base = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first else {
      throw NSError(domain: "FilePick", code: 1, userInfo: [NSLocalizedDescriptionKey: "missing caches directory"])
    }
    let dir = base.appendingPathComponent(stagingDirName, isDirectory: true)
    if !FileManager.default.fileExists(atPath: dir.path) {
      try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    }
    return dir
  }

  private static func sanitizeDisplayName(_ raw: String) -> String {
    let base = raw.replacingOccurrences(of: "\\", with: "/").split(separator: "/").last.map(String.init) ?? raw
    let filteredScalars = base.unicodeScalars.filter { $0.value >= 0x20 && $0.value != 0x7f }
    let cleaned = String(String.UnicodeScalarView(filteredScalars))
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .drop(while: { $0 == "." })
    let result = String(cleaned)
    return result.isEmpty ? defaultFileName : result
  }

  private static func sanitizeStagedFileName(_ raw: String) -> String {
    let base = sanitizeDisplayName(raw)
    let url = URL(fileURLWithPath: base)
    let rawExt = url.pathExtension
    let rawStem = rawExt.isEmpty ? base : url.deletingPathExtension().lastPathComponent
    let cleanStemRaw = rawStem
      .replacingOccurrences(of: "[^A-Za-z0-9._-]", with: "_", options: .regularExpression)
      .trimmingCharacters(in: CharacterSet(charactersIn: "."))
    let cleanStem = String((cleanStemRaw.isEmpty ? defaultFileName : cleanStemRaw).prefix(sanitizedStemMaxChars))
    let cleanExt = String(
      rawExt
        .replacingOccurrences(of: "[^A-Za-z0-9]", with: "", options: .regularExpression)
        .lowercased()
        .prefix(sanitizedExtMaxChars)
    )
    return cleanExt.isEmpty ? cleanStem : "\(cleanStem).\(cleanExt)"
  }

  private static func detectMime(url: URL, displayName: String) -> String {
    if let vals = try? url.resourceValues(forKeys: [.contentTypeKey]),
       let mime = vals.contentType?.preferredMIMEType,
       !mime.isEmpty {
      return mime.lowercased()
    }
    let ext = URL(fileURLWithPath: displayName).pathExtension.lowercased()
    if !ext.isEmpty, let ut = UTType(filenameExtension: ext), let mime = ut.preferredMIMEType, !mime.isEmpty {
      return mime.lowercased()
    }
    return defaultMime
  }

  private static func resolveContainedURL(_ uriOrPath: String) throws -> URL {
    let trimmed = uriOrPath.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else {
      throw NSError(domain: "FilePick", code: 2, userInfo: [NSLocalizedDescriptionKey: "empty staged file uri"])
    }
    let candidate: URL
    if trimmed.lowercased().hasPrefix("file:"), let parsed = URL(string: trimmed), parsed.isFileURL {
      candidate = parsed.standardizedFileURL.resolvingSymlinksInPath()
    } else {
      candidate = URL(fileURLWithPath: trimmed).standardizedFileURL.resolvingSymlinksInPath()
    }
    let root = try stagingDir().standardizedFileURL.resolvingSymlinksInPath()
    guard candidate.deletingLastPathComponent().path == root.path else {
      throw NSError(domain: "FilePick", code: 3, userInfo: [NSLocalizedDescriptionKey: "staged file path escapes staging directory"])
    }
    return candidate
  }

  private static func stageDocument(url: URL, stagingDir: URL, maxInlineBytes: Int) throws -> [String: Any] {
    let accessed = url.startAccessingSecurityScopedResource()
    defer {
      if accessed { url.stopAccessingSecurityScopedResource() }
    }

    let displayName = sanitizeDisplayName(url.lastPathComponent)
    let mime = detectMime(url: url, displayName: displayName)
    let prefix = UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(16)
    let target = stagingDir.appendingPathComponent("\(prefix)_\(sanitizeStagedFileName(displayName))", isDirectory: false)
    guard target.deletingLastPathComponent().standardizedFileURL.path == stagingDir.standardizedFileURL.path else {
      throw NSError(domain: "FilePick", code: 3, userInfo: [NSLocalizedDescriptionKey: "unsafe staged file path"])
    }

    FileManager.default.createFile(atPath: target.path, contents: nil)
    var totalBytes: Int64 = 0
    do {
      let reader = try FileHandle(forReadingFrom: url)
      defer { try? reader.close() }
      let writer = try FileHandle(forWritingTo: target)
      defer { try? writer.close() }
      while true {
        let chunk = try autoreleasepool { try reader.read(upToCount: streamBufferBytes) }
        guard let chunk, !chunk.isEmpty else { break }
        totalBytes += Int64(chunk.count)
        if totalBytes > maxFileBytes {
          throw NSError(domain: "FilePick", code: 4, userInfo: [NSLocalizedDescriptionKey: "selected file exceeds 1 GiB limit"])
        }
        try writer.write(contentsOf: chunk)
      }
    } catch {
      try? FileManager.default.removeItem(at: target)
      throw error
    }

    let inlineData: String
    if totalBytes > 0 && totalBytes <= Int64(maxInlineBytes) {
      let data = try Data(contentsOf: target)
      inlineData = data.base64EncodedString()
    } else {
      inlineData = ""
    }

    return [
      "name": displayName,
      "mime": mime,
      "uri": target.absoluteString,
      "bytes": Double(totalBytes),
      "data": inlineData,
    ]
  }

  static func readChunk(uriOrPath: String, offset: Int64, length: Int) throws -> String {
    guard offset >= 0 else {
      throw NSError(domain: "FilePick", code: 5, userInfo: [NSLocalizedDescriptionKey: "offset must be >= 0"])
    }
    guard length > 0 && length <= maxReadChunkBytes else {
      throw NSError(domain: "FilePick", code: 6, userInfo: [NSLocalizedDescriptionKey: "invalid chunk length"])
    }
    let fileURL = try resolveContainedURL(uriOrPath)
    let attrs = try FileManager.default.attributesOfItem(atPath: fileURL.path)
    let fileLen = (attrs[.size] as? NSNumber)?.int64Value ?? 0
    if offset >= fileLen { return "" }
    let toRead = Int(Swift.min(Int64(length), fileLen - offset))
    let handle = try FileHandle(forReadingFrom: fileURL)
    defer { try? handle.close() }
    try handle.seek(toOffset: UInt64(offset))
    guard let data = try handle.read(upToCount: toRead), !data.isEmpty else { return "" }
    return data.base64EncodedString()
  }

  static func releaseFile(uriOrPath: String) {
    guard let fileURL = try? resolveContainedURL(uriOrPath) else { return }
    try? FileManager.default.removeItem(at: fileURL)
  }

  static func uploadDirect(
    urlString: String,
    uriOrPath: String,
    uploadId: String,
    completion: @escaping ([String: Any]) -> Void
  ) {
    guard let url = URL(string: urlString),
          let scheme = url.scheme?.lowercased(),
          scheme == "http" || scheme == "https" else {
      completion(["ok": false, "status": 0, "receivedBytes": 0.0, "error": "invalid upload url"])
      return
    }
    let fileURL: URL
    do {
      fileURL = try resolveContainedURL(uriOrPath)
    } catch {
      completion(["ok": false, "status": 0, "receivedBytes": 0.0, "error": error.localizedDescription])
      return
    }
    guard FileManager.default.fileExists(atPath: fileURL.path) else {
      completion(["ok": false, "status": 0, "receivedBytes": 0.0, "error": "staged file missing"])
      return
    }
    let attrs = try? FileManager.default.attributesOfItem(atPath: fileURL.path)
    let totalBytes = (attrs?[.size] as? NSNumber)?.int64Value ?? 0

    var req = URLRequest(url: url)
    req.httpMethod = "POST"
    req.setValue(defaultMime, forHTTPHeaderField: "Content-Type")
    req.timeoutInterval = directTimeoutSec

    let delegate = DirectUploadDelegate(
      uploadId: uploadId,
      totalBytes: totalBytes,
      minIntervalSec: progressMinIntervalSec,
      minBytes: progressMinBytes
    )
    let sessionConfig = URLSessionConfiguration.ephemeral
    sessionConfig.timeoutIntervalForRequest = directTimeoutSec
    sessionConfig.timeoutIntervalForResource = directResourceTimeoutSec
    let session = URLSession(configuration: sessionConfig, delegate: delegate, delegateQueue: nil)

    let task = session.uploadTask(with: req, fromFile: fileURL) { data, response, error in
      uploadsLock.lock()
      activeUploads.removeValue(forKey: uploadId)
      uploadsLock.unlock()
      session.finishTasksAndInvalidate()

      if let error {
        completion([
          "ok": false,
          "status": 0,
          "receivedBytes": 0.0,
          "error": error.localizedDescription,
        ])
        return
      }
      let status = (response as? HTTPURLResponse)?.statusCode ?? 0
      let ok = (200..<300).contains(status)
      var receivedBytes: Int64 = ok ? totalBytes : 0
      if let data,
         let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
         let got = obj["receivedBytes"] as? NSNumber {
        receivedBytes = got.int64Value
      }
      var res: [String: Any] = [
        "ok": ok,
        "status": status,
        "receivedBytes": Double(receivedBytes),
      ]
      if !ok { res["error"] = "HTTP \(status)" }
      completion(res)
    }

    uploadsLock.lock()
    if let idx = cancelledUploads.firstIndex(of: uploadId) {
      cancelledUploads.remove(at: idx)
      uploadsLock.unlock()
      session.invalidateAndCancel()
      completion([
        "ok": false,
        "status": 0,
        "receivedBytes": 0.0,
        "error": "upload cancelled",
      ])
      return
    }
    activeUploads[uploadId] = task
    uploadsLock.unlock()
    task.resume()
  }

  static func cancelUpload(uploadId: String) {
    uploadsLock.lock()
    let task = activeUploads.removeValue(forKey: uploadId)
    if task == nil {
      if let existing = cancelledUploads.firstIndex(of: uploadId) {
        cancelledUploads.remove(at: existing)
      }
      cancelledUploads.append(uploadId)
      while cancelledUploads.count > maxCancelledUploadTombstones {
        cancelledUploads.removeFirst()
      }
    }
    uploadsLock.unlock()
    task?.cancel()
  }

  private static func pruneStagingDir(_ dir: URL, keeping keepUris: Set<String>) {
    guard let items = try? FileManager.default.contentsOfDirectory(
      at: dir,
      includingPropertiesForKeys: [.fileSizeKey, .contentModificationDateKey, .isRegularFileKey],
      options: [.skipsHiddenFiles]
    ) else { return }

    let keepPaths = Set(keepUris.compactMap { try? resolveContainedURL($0).path })
    let now = Date()
    var remaining: [(url: URL, size: Int64, mtime: Date)] = []

    for item in items {
      let vals = try? item.resourceValues(forKeys: [.fileSizeKey, .contentModificationDateKey, .isRegularFileKey])
      guard vals?.isRegularFile == true else { continue }
      let sz = Int64(vals?.fileSize ?? 0)
      let mtime = vals?.contentModificationDate ?? now
      let stdPath = item.standardizedFileURL.resolvingSymlinksInPath().path
      if keepPaths.contains(stdPath) {
        remaining.append((item, sz, mtime))
      } else if now.timeIntervalSince(mtime) > maxStagingAgeSec {
        try? FileManager.default.removeItem(at: item)
      } else {
        remaining.append((item, sz, mtime))
      }
    }

    var total = remaining.reduce(0) { $0 + $1.size }
    guard total > maxStagingCacheBytes else { return }
    for entry in remaining.sorted(by: { $0.mtime < $1.mtime }) {
      if total <= maxStagingCacheBytes { break }
      let stdPath = entry.url.standardizedFileURL.resolvingSymlinksInPath().path
      if keepPaths.contains(stdPath) { continue }
      if (try? FileManager.default.removeItem(at: entry.url)) != nil {
        total -= entry.size
      }
    }
  }
}

private final class DirectUploadDelegate: NSObject, URLSessionTaskDelegate {
  private let uploadId: String
  private let totalBytes: Int64
  private let minIntervalSec: TimeInterval
  private let minBytes: Int64
  private var lastEmitTime: TimeInterval = 0
  private var lastEmitBytes: Int64 = 0

  init(uploadId: String, totalBytes: Int64, minIntervalSec: TimeInterval, minBytes: Int64) {
    self.uploadId = uploadId
    self.totalBytes = totalBytes
    self.minIntervalSec = minIntervalSec
    self.minBytes = minBytes
  }

  func urlSession(
    _ session: URLSession,
    task: URLSessionTask,
    didSendBodyData bytesSent: Int64,
    totalBytesSent: Int64,
    totalBytesExpectedToSend: Int64
  ) {
    let expected = totalBytesExpectedToSend > 0 ? totalBytesExpectedToSend : totalBytes
    let now = ProcessInfo.processInfo.systemUptime
    if totalBytesSent >= expected ||
       (now - lastEmitTime >= minIntervalSec && totalBytesSent - lastEmitBytes >= minBytes) {
      lastEmitTime = now
      lastEmitBytes = totalBytesSent
      PocketBus.emit("onUploadProgress", [
        "uploadId": uploadId,
        "sent": Double(totalBytesSent),
        "total": Double(expected),
      ])
    }
  }
}
