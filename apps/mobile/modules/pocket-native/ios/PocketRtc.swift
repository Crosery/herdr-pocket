import Foundation
import WebRTC

/// One serial worker owns peer creation, sends and cleanup. The JS thread only queues operations.
final class PocketRtc {
  private let worker = DispatchQueue(label: "PocketNative.dataChannels", qos: .userInitiated)
  private var factory: RTCPeerConnectionFactory?
  private var peers: [String: Peer] = [:]

  func open(_ id: String, urls: [String], rpc: String, portal: String) {
    worker.async { [self] in
      if factory == nil { factory = RTCPeerConnectionFactory() }
      let peer = Peer(id: id, owner: self)
      peers.updateValue(peer, forKey: id)?.dispose()
      let config = RTCConfiguration()
      config.iceServers = urls.map { RTCIceServer(urlStrings: [$0]) }
      config.sdpSemantics = .unifiedPlan
      let constraints = RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
      guard let pc = factory?.peerConnection(with: config, constraints: constraints, delegate: peer) else {
        return peer.fail()
      }
      peer.connection = pc
      let unordered = RTCDataChannelConfiguration()
      unordered.isOrdered = false
      peer.rpc = pc.dataChannel(forLabel: rpc, configuration: RTCDataChannelConfiguration())
      peer.portal = pc.dataChannel(forLabel: portal, configuration: unordered)
      guard peer.rpc != nil, peer.portal != nil else { return peer.fail() }
      peer.rpc?.delegate = peer
      peer.portal?.delegate = peer
      pc.offer(for: constraints) { [weak peer] description, error in
        peer?.enqueue { p in
          guard let description, error == nil else { return p.fail() }
          p.connection?.setLocalDescription(description) { [weak p] error in
            p?.enqueue { live in
              guard error == nil, let sdp = live.connection?.localDescription?.sdp else { return live.fail() }
              live.emit("local", sdp)
            }
          }
        }
      }
    }
  }

  func answer(_ id: String, sdp: String) {
    worker.async { [self] in
      guard let peer = peers[id] else { return }
      peer.connection?.setRemoteDescription(RTCSessionDescription(type: .answer, sdp: sdp)) { [weak peer] error in
        if error != nil { peer?.fail() }
      }
    }
  }

  func send(_ id: String, text: String) {
    worker.async { [self] in
      guard let peer = peers[id] else { return }
      let bytes = Data(text.utf8)
      guard let dc = peer.rpc, dc.readyState == .open, dc.bufferedAmount <= Peer.highWater,
        dc.sendData(RTCDataBuffer(data: bytes, isBinary: false)) else { return peer.fail() }
      peer.emit("sent", String(bytes.count))
    }
  }

  func consumed(_ id: String, count: Int) {
    worker.async { [self] in peers[id]?.consumed(count) }
  }

  func close(_ id: String) {
    worker.async { [self] in peers.removeValue(forKey: id)?.dispose() }
  }

  func destroy() {
    worker.async { [self] in
      for peer in peers.values { peer.dispose() }
      peers.removeAll()
      factory = nil
    }
  }

  private final class Peer: NSObject, RTCPeerConnectionDelegate, RTCDataChannelDelegate {
    // Match Android's SCTP ceiling and native-to-JS budget, and MOBILE_RTC_LIMITS.highWater.
    static let maxPacket = 64 * 1024
    static let maxUnconsumed = 128
    static let highWater: UInt64 = 512 * 1024
    let id: String
    weak var owner: PocketRtc?
    var connection: RTCPeerConnection?
    var rpc: RTCDataChannel?
    var portal: RTCDataChannel?
    private let lock = NSLock()
    private var pending = 0
    private var closing = false

    init(id: String, owner: PocketRtc) { self.id = id; self.owner = owner }

    func enqueue(_ block: @escaping (Peer) -> Void) {
      owner?.worker.async { [weak self] in
        guard let self, owner?.peers[id] === self else { return }
        block(self)
      }
    }

    func emit(_ kind: String, _ data: String = "") {
      PocketBus.emit("onRtc", ["id": id, "kind": kind, "data": data])
    }

    func fail() {
      lock.lock()
      let wasClosing = closing
      closing = true
      lock.unlock()
      if wasClosing { return }
      enqueue { peer in
        peer.owner?.peers.removeValue(forKey: peer.id)
        peer.dispose()
        peer.emit("closed")
      }
    }

    func dispose() {
      lock.lock(); closing = true; lock.unlock()
      rpc?.delegate = nil
      portal?.delegate = nil
      connection?.delegate = nil
      rpc?.close()
      portal?.close()
      connection?.close()
    }

    func consumed(_ count: Int) {
      lock.lock(); defer { lock.unlock() }
      if count > 0 && count <= pending { pending -= count }
    }

    func dataChannelDidChangeState(_ dataChannel: RTCDataChannel) {
      if dataChannel.readyState == .closed || dataChannel.readyState == .closing { fail() }
    }

    func dataChannel(_ dataChannel: RTCDataChannel, didReceiveMessageWith buffer: RTCDataBuffer) {
      lock.lock()
      if closing { lock.unlock(); return }
      pending += 1
      let overflow = pending > Self.maxUnconsumed || buffer.data.count > Self.maxPacket
      lock.unlock()
      if overflow { return fail() }
      enqueue { p in
        if buffer.isBinary { p.emit("binary", buffer.data.base64EncodedString()) }
        else if dataChannel === p.rpc, let text = String(data: buffer.data, encoding: .utf8) { p.emit("text", text) }
        else { p.fail() }
      }
    }

    func peerConnection(_ pc: RTCPeerConnection, didGenerate candidate: RTCIceCandidate) {
      enqueue { $0.emit("candidate", candidate.sdp) }
    }
    func peerConnection(_ pc: RTCPeerConnection, didChange state: RTCIceGatheringState) {
      if state == .complete { enqueue { $0.emit("complete") } }
    }
    func peerConnection(_ pc: RTCPeerConnection, didChange state: RTCIceConnectionState) {
      if state == .failed || state == .closed { fail() }
    }
    func peerConnection(_ pc: RTCPeerConnection, didChange state: RTCPeerConnectionState) {
      if state == .failed || state == .closed { fail() }
    }
    func peerConnection(_ pc: RTCPeerConnection, didChange state: RTCSignalingState) {}
    func peerConnection(_ pc: RTCPeerConnection, didAdd stream: RTCMediaStream) {}
    func peerConnection(_ pc: RTCPeerConnection, didRemove stream: RTCMediaStream) {}
    func peerConnection(_ pc: RTCPeerConnection, didRemove candidates: [RTCIceCandidate]) {}
    func peerConnectionShouldNegotiate(_ pc: RTCPeerConnection) {}
    func peerConnection(_ pc: RTCPeerConnection, didOpen channel: RTCDataChannel) { fail() }
  }
}
