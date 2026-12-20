import ExpoModulesCore
import ImageIO
import QuartzCore
import UIKit

/// Decoded animated WebP/GIF/APNG frames cached in a bounded byte-capped NSCache.
private final class DecodedAnimatedImage {
  let frames: [CGImage]
  let delays: [TimeInterval]
  let totalDuration: TimeInterval
  let costBytes: Int

  init(frames: [CGImage], delays: [TimeInterval], totalDuration: TimeInterval, costBytes: Int) {
    self.frames = frames
    self.delays = delays
    self.totalDuration = totalDuration
    self.costBytes = costBytes
  }
}

/// Native iOS animated WebP / GIF / APNG view powered solely by Apple ImageIO + CoreAnimation.
///
/// - Zero third-party CocoaPods (uses built-in iOS 14+ ImageIO WebP decoder + CAKeyframeAnimation).
/// - Decodes on a serial background queue with a bounded 48 MiB NSCache and monotonic load fencing.
/// - Retains the last displayed frame across URI swaps for zero white/empty flash.
/// - Auto-pauses cleanly on `paused = true`, window detach, and app backgrounding.
final class PocketAnimatedImageView: ExpoView {
  private static let animationKey = "PocketAnimatedImageFrames"
  private static let maxDecodedPixelDimension: Int = 512
  private static let maxFrameCount: Int = 240
  private static let minFrameDelaySeconds: TimeInterval = 0.02
  private static let fallbackFrameDelaySeconds: TimeInterval = 0.1
  private static let cacheByteLimit: Int = 48 * 1024 * 1024
  private static let cacheEntryLimit: Int = 16

  private static let decodeQueue = DispatchQueue(
    label: "dev.crosery.pocket.animated-image.decode",
    qos: .userInitiated
  )

  private static let cache: NSCache<NSString, DecodedAnimatedImage> = {
    let c = NSCache<NSString, DecodedAnimatedImage>()
    c.totalCostLimit = cacheByteLimit
    c.countLimit = cacheEntryLimit
    return c
  }()

  private let imageLayer = CALayer()
  private var currentUri: String?
  private var isPausedProp: Bool = false
  private var isAppActive: Bool = UIApplication.shared.applicationState != .background
  private var decoded: DecodedAnimatedImage?
  private var lastDisplayedFrame: CGImage?
  private var loadGeneration: UInt64 = 0
  private var activeTask: URLSessionDataTask?

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    backgroundColor = .clear
    clipsToBounds = true
    isUserInteractionEnabled = false

    imageLayer.contentsGravity = .resizeAspectFill
    imageLayer.masksToBounds = true
    layer.addSublayer(imageLayer)

    let nc = NotificationCenter.default
    nc.addObserver(
      self,
      selector: #selector(handleDidEnterBackground),
      name: UIApplication.didEnterBackgroundNotification,
      object: nil
    )
    nc.addObserver(
      self,
      selector: #selector(handleWillEnterForeground),
      name: UIApplication.willEnterForegroundNotification,
      object: nil
    )
    nc.addObserver(
      self,
      selector: #selector(handleDidBecomeActive),
      name: UIApplication.didBecomeActiveNotification,
      object: nil
    )
  }

  deinit {
    NotificationCenter.default.removeObserver(self)
    activeTask?.cancel()
    activeTask = nil
    imageLayer.removeAllAnimations()
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    imageLayer.frame = bounds
    CATransaction.commit()
    // Fabric may mount views with zero bounds initially before Yoga commits the final size;
    // re-evaluate playback once valid bounds arrive so CoreAnimation never strands at frame 0.
    if bounds.width > 0 && bounds.height > 0 {
      updatePlayback()
    }
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    updatePlayback()
  }

  override func prepareForRecycle() {
    super.prepareForRecycle()
    dispose()
    currentUri = nil
    lastDisplayedFrame = nil
    isPausedProp = false
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    imageLayer.contents = nil
    CATransaction.commit()
  }

  func dispose() {
    loadGeneration &+= 1
    activeTask?.cancel()
    activeTask = nil
    imageLayer.removeAnimation(forKey: Self.animationKey)
    decoded = nil
  }

  func setUri(_ rawUri: String?) {
    let trimmed = rawUri?.trimmingCharacters(in: .whitespacesAndNewlines)
    let normalized = (trimmed?.isEmpty == false) ? trimmed : nil
    if normalized == currentUri {
      return
    }
    currentUri = normalized
    activeTask?.cancel()
    activeTask = nil
    loadGeneration &+= 1
    let generation = loadGeneration

    guard let uri = normalized else {
      decoded = nil
      imageLayer.removeAnimation(forKey: Self.animationKey)
      return
    }

    let cacheKey = uri as NSString
    if let cached = Self.cache.object(forKey: cacheKey) {
      applyDecoded(cached, generation: generation)
      return
    }

    // Keep `lastDisplayedFrame` visible on `imageLayer.contents` while the next URI decodes
    // asynchronously so rapid mood/avatar transitions never flash white or empty.
    if let httpUrl = Self.resolveRemoteURL(uri) {
      var req = URLRequest(url: httpUrl, cachePolicy: .returnCacheDataElseLoad, timeoutInterval: 10)
      req.httpShouldUsePipelining = true
      let task = URLSession.shared.dataTask(with: req) { [weak self] data, _, _ in
        guard let data, !data.isEmpty else { return }
        Self.decodeQueue.async {
          guard let image = Self.decodeImage(fromData: data) else { return }
          Self.cache.setObject(image, forKey: cacheKey, cost: image.costBytes)
          DispatchQueue.main.async { [weak self] in
            self?.applyDecoded(image, generation: generation)
          }
        }
      }
      activeTask = task
      task.resume()
      return
    }

    Self.decodeQueue.async { [weak self] in
      guard let fileUrl = Self.resolveLocalFileURL(uri),
            let image = Self.decodeImage(fromFileURL: fileUrl) else {
        return
      }
      Self.cache.setObject(image, forKey: cacheKey, cost: image.costBytes)
      DispatchQueue.main.async { [weak self] in
        self?.applyDecoded(image, generation: generation)
      }
    }
  }

  func setPaused(_ paused: Bool) {
    if isPausedProp == paused { return }
    isPausedProp = paused
    updatePlayback()
  }

  func setContentModeProp(_ mode: String) {
    let gravity: CALayerContentsGravity
    switch mode {
    case "contain":
      gravity = .resizeAspect
    case "stretch":
      gravity = .resize
    default:
      gravity = .resizeAspectFill
    }
    if imageLayer.contentsGravity == gravity { return }
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    imageLayer.contentsGravity = gravity
    CATransaction.commit()
  }

  @objc private func handleDidEnterBackground() {
    isAppActive = false
    updatePlayback()
  }

  @objc private func handleWillEnterForeground() {
    isAppActive = true
    updatePlayback()
  }

  @objc private func handleDidBecomeActive() {
    isAppActive = true
    updatePlayback()
  }

  private func applyDecoded(_ image: DecodedAnimatedImage, generation: UInt64) {
    guard generation == loadGeneration else { return }
    decoded = image
    imageLayer.removeAnimation(forKey: Self.animationKey)
    if let first = image.frames.first {
      lastDisplayedFrame = first
      CATransaction.begin()
      CATransaction.setDisableActions(true)
      imageLayer.contents = first
      CATransaction.commit()
    }
    updatePlayback()
  }

  private func updatePlayback() {
    let shouldPlay = !isPausedProp && isAppActive && window != nil
    guard shouldPlay, let image = decoded else {
      imageLayer.removeAnimation(forKey: Self.animationKey)
      if let resting = decoded?.frames.first ?? lastDisplayedFrame {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        imageLayer.contents = resting
        CATransaction.commit()
      }
      return
    }

    guard image.frames.count > 1, image.totalDuration > 0 else {
      imageLayer.removeAnimation(forKey: Self.animationKey)
      if let first = image.frames.first {
        lastDisplayedFrame = first
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        imageLayer.contents = first
        CATransaction.commit()
      }
      return
    }

    if imageLayer.animation(forKey: Self.animationKey) != nil {
      return
    }

    if let first = image.frames.first {
      lastDisplayedFrame = first
      CATransaction.begin()
      CATransaction.setDisableActions(true)
      imageLayer.contents = first
      CATransaction.commit()
    }

    // Core Animation `.discrete` keyframe timing expects `frames.count + 1` keyTimes
    // starting at 0.0 and ending at 1.0.
    var keyTimes: [NSNumber] = []
    keyTimes.reserveCapacity(image.frames.count + 1)
    var elapsed: TimeInterval = 0
    for delay in image.delays {
      keyTimes.append(NSNumber(value: elapsed / image.totalDuration))
      elapsed += delay
    }
    keyTimes.append(NSNumber(value: 1.0))

    let animation = CAKeyframeAnimation(keyPath: "contents")
    animation.values = image.frames
    animation.keyTimes = keyTimes
    animation.duration = image.totalDuration
    animation.calculationMode = .discrete
    animation.repeatCount = .infinity
    animation.isRemovedOnCompletion = false
    imageLayer.add(animation, forKey: Self.animationKey)
  }

  // MARK: - URI Resolution & ImageIO Decoding

  private static func resolveRemoteURL(_ uri: String) -> URL? {
    let lower = uri.lowercased()
    guard lower.hasPrefix("http://") || lower.hasPrefix("https://") else { return nil }
    return URL(string: uri)
  }

  private static func resolveLocalFileURL(_ uri: String) -> URL? {
    if uri.lowercased().hasPrefix("file://") {
      if let url = URL(string: uri), FileManager.default.fileExists(atPath: url.path) {
        return url
      }
      let stripped = String(uri.dropFirst("file://".count))
      let decodedPath = stripped.removingPercentEncoding ?? stripped
      if FileManager.default.fileExists(atPath: decodedPath) {
        return URL(fileURLWithPath: decodedPath)
      }
    }

    if uri.hasPrefix("/"), FileManager.default.fileExists(atPath: uri) {
      return URL(fileURLWithPath: uri)
    }

    if let resourceRoot = Bundle.main.resourceURL {
      let cleanRelative = uri.hasPrefix("/") ? String(uri.dropFirst()) : uri
      let direct = resourceRoot.appendingPathComponent(cleanRelative)
      if FileManager.default.fileExists(atPath: direct.path) {
        return direct
      }
    }

    let nsPath = uri as NSString
    let ext = nsPath.pathExtension
    let base = nsPath.deletingPathExtension
    if !base.isEmpty {
      if let bundleUrl = Bundle.main.url(
        forResource: base,
        withExtension: ext.isEmpty ? nil : ext
      ) {
        return bundleUrl
      }
      let fileOnly = (base as NSString).lastPathComponent
      if !fileOnly.isEmpty,
         let bundleUrl = Bundle.main.url(
           forResource: fileOnly,
           withExtension: ext.isEmpty ? nil : ext
         ) {
        return bundleUrl
      }
    }

    return nil
  }

  private static func decodeImage(fromFileURL url: URL) -> DecodedAnimatedImage? {
    let sourceOptions: [CFString: Any] = [kCGImageSourceShouldCache: false]
    guard let source = CGImageSourceCreateWithURL(url as CFURL, sourceOptions as CFDictionary) else {
      return nil
    }
    return decodeImageSource(source)
  }

  private static func decodeImage(fromData data: Data) -> DecodedAnimatedImage? {
    let sourceOptions: [CFString: Any] = [kCGImageSourceShouldCache: false]
    guard let source = CGImageSourceCreateWithData(data as CFData, sourceOptions as CFDictionary) else {
      return nil
    }
    return decodeImageSource(source)
  }

  private static func decodeImageSource(_ source: CGImageSource) -> DecodedAnimatedImage? {
    let rawCount = CGImageSourceGetCount(source)
    guard rawCount > 0 else { return nil }
    let count = min(rawCount, maxFrameCount)

    var frames: [CGImage] = []
    var delays: [TimeInterval] = []
    frames.reserveCapacity(count)
    delays.reserveCapacity(count)

    var totalDuration: TimeInterval = 0
    var totalCostBytes = 0

    for index in 0..<count {
      guard let cgImage = decodeFrame(source: source, index: index) else { continue }
      let delay = frameDelaySeconds(source: source, index: index)
      frames.append(cgImage)
      delays.append(delay)
      totalDuration += delay
      totalCostBytes += cgImage.bytesPerRow * cgImage.height
    }

    guard !frames.isEmpty else { return nil }
    return DecodedAnimatedImage(
      frames: frames,
      delays: delays,
      totalDuration: totalDuration,
      costBytes: max(totalCostBytes, 1)
    )
  }

  private static func decodeFrame(source: CGImageSource, index: Int) -> CGImage? {
    let props = CGImageSourceCopyPropertiesAtIndex(source, index, nil) as? [CFString: Any]
    let width = (props?[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue ?? 0
    let height = (props?[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue ?? 0

    if max(width, height) > maxDecodedPixelDimension {
      let thumbOptions: [CFString: Any] = [
        kCGImageSourceCreateThumbnailFromImageAlways: true,
        kCGImageSourceCreateThumbnailWithTransform: true,
        kCGImageSourceThumbnailMaxPixelSize: maxDecodedPixelDimension,
        kCGImageSourceShouldCacheImmediately: true,
      ]
      if let thumb = CGImageSourceCreateThumbnailAtIndex(source, index, thumbOptions as CFDictionary) {
        return thumb
      }
    }

    let frameOptions: [CFString: Any] = [
      kCGImageSourceShouldCacheImmediately: true,
    ]
    return CGImageSourceCreateImageAtIndex(source, index, frameOptions as CFDictionary)
  }

  private static func frameDelaySeconds(source: CGImageSource, index: Int) -> TimeInterval {
    guard let props = CGImageSourceCopyPropertiesAtIndex(source, index, nil) as? [CFString: Any] else {
      return fallbackFrameDelaySeconds
    }

    var rawDelay: TimeInterval?

    if let webp = props[kCGImagePropertyWebPDictionary] as? [CFString: Any] {
      rawDelay = (webp[kCGImagePropertyWebPUnclampedDelayTime] as? NSNumber)?.doubleValue
        ?? (webp[kCGImagePropertyWebPDelayTime] as? NSNumber)?.doubleValue
    } else if let gif = props[kCGImagePropertyGIFDictionary] as? [CFString: Any] {
      rawDelay = (gif[kCGImagePropertyGIFUnclampedDelayTime] as? NSNumber)?.doubleValue
        ?? (gif[kCGImagePropertyGIFDelayTime] as? NSNumber)?.doubleValue
    } else if let png = props[kCGImagePropertyPNGDictionary] as? [CFString: Any] {
      rawDelay = (png[kCGImagePropertyAPNGUnclampedDelayTime] as? NSNumber)?.doubleValue
        ?? (png[kCGImagePropertyAPNGDelayTime] as? NSNumber)?.doubleValue
    }

    guard let value = rawDelay, value.isFinite, value >= minFrameDelaySeconds else {
      return fallbackFrameDelaySeconds
    }
    return value
  }
}
