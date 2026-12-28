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
      unordered.maxRetransmits = 0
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
      peer.sendRpcText(text)
    }
  }

  func stats(_ id: String, completion: @escaping ([String: Any]?) -> Void) {
    worker.async { [self] in
      guard let peer = peers[id] else {
        completion(nil)
        return
      }
      peer.sampleStats(completion)
    }
  }

  func consumed(_ id: String, count: Int) {
    worker.async { [self] in peers[id]?.consumed(count) }
  }

  func openChannel(_ id: String, chId: String, label: String, ordered: Bool) {
    worker.async { [self] in
      guard let peer = peers[id] else {
        PocketBus.emit("onRtc", ["id": id, "kind": "ch_closed", "ch": chId, "data": ""])
        return
      }
      peer.openDynamicChannel(chId: chId, label: label, ordered: ordered)
    }
  }

  func sendChannel(_ id: String, chId: String, data: String, binary: Bool) {
    worker.async { [self] in
      peers[id]?.sendDynamicChannel(chId: chId, data: data, binary: binary)
    }
  }

  func closeChannel(_ id: String, chId: String) {
    worker.async { [self] in
      peers[id]?.closeDynamicChannel(chId: chId, emitClosed: false)
    }
  }

  func channelConsumed(_ id: String, chId: String, count: Int) {
    worker.async { [self] in
      peers[id]?.dynamicChannelConsumed(chId: chId, count: count)
    }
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
    // Per-lane bounded flow control: unordered portal frames drop-oldest instead of killing the PeerConnection,
    // reliable RPC queues under temporary JS pauses, and dynamic file channels (hp-get/hp-put) isolate lifecycle.
    static let maxPacket = 256 * 1024
    static let maxRpcPending = 128
    static let maxRpcQueueCount = 1024
    static let maxRpcQueueBytes = 8 * 1024 * 1024
    static let maxPortalPending = 64
    static let maxPortalQueueCount = 32
    static let highWater: UInt64 = 512 * 1024
    static let rpcSendMaxQueueBytes = 2 * 1024 * 1024
    static let dynSendHighWater: UInt64 = 512 * 1024
    static let dynSendLowWater: UInt64 = 256 * 1024
    static let dynSendMaxQueueBytes = 4 * 1024 * 1024
    static let dynRxMaxPending = 64
    static let dynRxMaxQueueBytes = 16 * 1024 * 1024

    let id: String
    weak var owner: PocketRtc?
    var connection: RTCPeerConnection?
    var rpc: RTCDataChannel?
    var portal: RTCDataChannel?
    var channels: [String: DynamicChannel] = [:]

    private let lock = NSLock()
    private var rpcPending = 0
    private var portalPending = 0
    private var emittedKinds: [UInt8] = [] // 0 = rpc, 1 = portal
    private var rpcQueue: [(Bool, Data)] = []
    private var rpcQueueBytes = 0
    private var rpcSendQueue: [Data] = []
    private var rpcSendQueueBytes = 0
    private var portalQueue: [Data] = []
    private var closing = false

    init(id: String, owner: PocketRtc) { self.id = id; self.owner = owner }

    func enqueue(_ block: @escaping (Peer) -> Void) {
      owner?.worker.async { [weak self] in
        guard let self, owner?.peers[id] === self else { return }
        block(self)
      }
    }

    func emit(_ kind: String, _ data: String = "", buffered: UInt64? = nil) {
      var payload: [String: Any] = ["id": id, "kind": kind, "data": data]
      if let buffered { payload["buffered"] = Double(buffered) }
      PocketBus.emit("onRtc", payload)
    }

    func emitChannel(_ kind: String, chId: String, data: String = "", buffered: UInt64? = nil) {
      var payload: [String: Any] = ["id": id, "kind": kind, "ch": chId, "data": data]
      if let buffered { payload["buffered"] = Double(buffered) }
      PocketBus.emit("onRtc", payload)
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
      lock.lock()
      closing = true
      emittedKinds.removeAll()
      rpcQueue.removeAll()
      rpcQueueBytes = 0
      rpcSendQueue.removeAll()
      rpcSendQueueBytes = 0
      portalQueue.removeAll()
      rpcPending = 0
      portalPending = 0
      lock.unlock()
      for ch in channels.values { ch.dispose(emitClosed: false) }
      channels.removeAll()
      rpc?.delegate = nil
      portal?.delegate = nil
      connection?.delegate = nil
      rpc?.close()
      portal?.close()
      connection?.close()
    }

    func sendRpcText(_ text: String) {
      guard let dc = rpc, dc.readyState == .open else { return fail() }
      let bytes = Data(text.utf8)
      if rpcSendQueue.isEmpty && dc.bufferedAmount <= Self.highWater {
        guard dc.sendData(RTCDataBuffer(data: bytes, isBinary: false)) else { return fail() }
        emit("sent", String(bytes.count), buffered: dc.bufferedAmount)
        return
      }
      // Never kill a healthy PeerConnection on temporary congestion: buffer up to 2 MiB and sync bufferedAmount.
      if rpcSendQueueBytes + bytes.count > Self.rpcSendMaxQueueBytes {
        let total = dc.bufferedAmount + UInt64(rpcSendQueueBytes)
        emit("buffered", String(total), buffered: total)
        return
      }
      rpcSendQueue.append(bytes)
      rpcSendQueueBytes += bytes.count
      emit("buffered", String(dc.bufferedAmount + UInt64(rpcSendQueueBytes)), buffered: dc.bufferedAmount + UInt64(rpcSendQueueBytes))
    }

    func drainRpcSendQueue() {
      guard let dc = rpc, dc.readyState == .open else { return }
      while !rpcSendQueue.isEmpty && dc.bufferedAmount <= Self.highWater {
        let next = rpcSendQueue.removeFirst()
        rpcSendQueueBytes = max(0, rpcSendQueueBytes - next.count)
        guard dc.sendData(RTCDataBuffer(data: next, isBinary: false)) else { return fail() }
        let totalAfterSend = dc.bufferedAmount + UInt64(rpcSendQueueBytes)
        emit("sent", String(next.count), buffered: totalAfterSend)
      }
      let total = dc.bufferedAmount + UInt64(rpcSendQueueBytes)
      emit("buffered", String(total), buffered: total)
    }

    func sampleStats(_ completion: @escaping ([String: Any]?) -> Void) {
      guard let pc = connection else {
        completion(nil)
        return
      }
      pc.statistics { report in
        var locals: [String: [String: NSObject]] = [:]
        var remotes: [String: [String: NSObject]] = [:]
        var selected: [String: NSObject]? = nil
        for (_, stat) in report.statistics {
          if stat.type == "local-candidate" {
            locals[stat.id] = stat.values
          } else if stat.type == "remote-candidate" {
            remotes[stat.id] = stat.values
          } else if stat.type == "candidate-pair" {
            let nominated = (stat.values["nominated"] as? NSNumber)?.boolValue == true
            let isSelected = (stat.values["selected"] as? NSNumber)?.boolValue == true
            let succeeded = (stat.values["state"] as? String) == "succeeded"
            if nominated || isSelected {
              selected = stat.values
            } else if selected == nil && succeeded {
              selected = stat.values
            }
          }
        }
        guard let pair = selected else {
          completion(nil)
          return
        }
        let loc = (pair["localCandidateId"] as? String).flatMap { locals[$0] }
        let rem = (pair["remoteCandidateId"] as? String).flatMap { remotes[$0] }
        var out: [String: Any] = [:]
        if let v = loc?["candidateType"] as? String, !v.isEmpty { out["localCandidateType"] = v }
        if let v = rem?["candidateType"] as? String, !v.isEmpty { out["remoteCandidateType"] = v }
        if let v = (loc?["address"] as? String) ?? (loc?["ip"] as? String), !v.isEmpty { out["localIp"] = v }
        if let v = (rem?["address"] as? String) ?? (rem?["ip"] as? String), !v.isEmpty { out["remoteIp"] = v }
        if let rttSec = (pair["currentRoundTripTime"] as? NSNumber)?.doubleValue, rttSec.isFinite && rttSec >= 0 {
          out["iceRttMs"] = Int((rttSec * 1000.0).rounded())
        }
        let reqSent = (pair["requestsSent"] as? NSNumber)?.intValue
        let resRecv = (pair["responsesReceived"] as? NSNumber)?.intValue
        let pktsSent = (pair["packetsSent"] as? NSNumber)?.intValue
        let pktsLost = (pair["packetsLost"] as? NSNumber)?.intValue
        if let s = reqSent, let r = resRecv, s >= 4 {
          let lost = max(0, s - r)
          out["udpLossRate"] = lost >= 2 ? min(1.0, Double(lost) / Double(s)) : 0.0
        } else if let s = pktsSent, let l = pktsLost, s >= 4 {
          out["udpLossRate"] = l >= 2 ? min(1.0, Double(l) / Double(s)) : 0.0
        }
        completion(out)
      }
    }

    func consumed(_ count: Int) {
      guard count > 0 else { return }
      var rpcToEmit: [(Bool, Data)] = []
      var portalToEmit: [Data] = []
      lock.lock()
      if !closing {
        let ack = min(count, emittedKinds.count)
        if ack > 0 {
          for i in 0..<ack {
            if emittedKinds[i] == 0 {
              if rpcPending > 0 { rpcPending -= 1 }
            } else {
              if portalPending > 0 { portalPending -= 1 }
            }
          }
          emittedKinds.removeFirst(ack)
        }
        // Control RPC always drains before unordered portal frames.
        while rpcPending < Self.maxRpcPending && !rpcQueue.isEmpty {
          let next = rpcQueue.removeFirst()
          rpcQueueBytes = max(0, rpcQueueBytes - next.1.count)
          rpcPending += 1
          emittedKinds.append(0)
          rpcToEmit.append(next)
        }
        while portalPending < Self.maxPortalPending && !portalQueue.isEmpty {
          let next = portalQueue.removeFirst()
          portalPending += 1
          emittedKinds.append(1)
          portalToEmit.append(next)
        }
      }
      lock.unlock()
      for item in rpcToEmit {
        if item.0 { emit("binary", item.1.base64EncodedString()) }
        else if let text = String(data: item.1, encoding: .utf8) { emit("text", text) }
      }
      for raw in portalToEmit { emit("binary", raw.base64EncodedString()) }
    }

    func openDynamicChannel(chId: String, label: String, ordered: Bool) {
      lock.lock()
      let isClosing = closing
      lock.unlock()
      guard !isClosing, let pc = connection else {
        emitChannel("ch_closed", chId: chId)
        return
      }
      channels.removeValue(forKey: chId)?.dispose(emitClosed: false)
      let cfg = RTCDataChannelConfiguration()
      cfg.isOrdered = ordered
      guard let dc = pc.dataChannel(forLabel: label, configuration: cfg) else {
        emitChannel("ch_closed", chId: chId)
        return
      }
      let dyn = DynamicChannel(chId: chId, peer: self, channel: dc)
      channels[chId] = dyn
      dc.delegate = dyn
      if dc.readyState == .open {
        dyn.notifyOpenIfNeeded()
      }
    }

    func sendDynamicChannel(chId: String, data: String, binary: Bool) {
      guard let dyn = channels[chId] else {
        emitChannel("ch_closed", chId: chId)
        return
      }
      let bytes: Data
      if binary {
        guard let decoded = Data(base64Encoded: data, options: .ignoreUnknownCharacters) else {
          closeDynamicChannel(chId: chId, emitClosed: true)
          return
        }
        bytes = decoded
      } else {
        bytes = Data(data.utf8)
      }
      dyn.send(bytes, binary: binary)
    }

    func closeDynamicChannel(chId: String, emitClosed: Bool) {
      guard let dyn = channels.removeValue(forKey: chId) else { return }
      dyn.dispose(emitClosed: emitClosed)
    }

    func dynamicChannelConsumed(chId: String, count: Int) {
      channels[chId]?.consumed(count)
    }

    func dataChannelDidChangeState(_ dataChannel: RTCDataChannel) {
      guard dataChannel === rpc || dataChannel === portal else { return }
      if dataChannel.readyState == .closed || dataChannel.readyState == .closing { fail() }
    }

    func dataChannel(_ dataChannel: RTCDataChannel, didChangeBufferedAmount amount: UInt64) {
      guard dataChannel === rpc else { return }
      enqueue { $0.drainRpcSendQueue() }
    }

    func dataChannel(_ dataChannel: RTCDataChannel, didReceiveMessageWith buffer: RTCDataBuffer) {
      if dataChannel === portal {
        // Unordered portal media: drop oversized or excess frames (drop-oldest) instead of killing the PeerConnection.
        guard buffer.isBinary, buffer.data.count <= Self.maxPacket else { return }
        let payload = Data(buffer.data)
        var emitNow = false
        lock.lock()
        if !closing {
          if portalPending < Self.maxPortalPending && portalQueue.isEmpty {
            portalPending += 1
            emittedKinds.append(1)
            emitNow = true
          } else {
            if portalQueue.count >= Self.maxPortalQueueCount {
              portalQueue.removeFirst()
            }
            portalQueue.append(payload)
          }
        }
        lock.unlock()
        if emitNow {
          enqueue { p in p.emit("binary", payload.base64EncodedString()) }
        }
        return
      }

      guard dataChannel === rpc else { return }
      guard buffer.data.count <= Self.maxPacket else { return fail() }
      let payload = Data(buffer.data)
      let isBinary = buffer.isBinary
      if !isBinary && String(data: payload, encoding: .utf8) == nil {
        return fail()
      }
      var emitNow = false
      var rpcOverflow = false
      lock.lock()
      if !closing {
        if rpcPending < Self.maxRpcPending && rpcQueue.isEmpty {
          rpcPending += 1
          emittedKinds.append(0)
          emitNow = true
        } else if rpcQueue.count >= Self.maxRpcQueueCount || rpcQueueBytes + payload.count > Self.maxRpcQueueBytes {
          rpcOverflow = true
        } else {
          rpcQueue.append((isBinary, payload))
          rpcQueueBytes += payload.count
        }
      }
      lock.unlock()
      if rpcOverflow { return fail() }
      if emitNow {
        enqueue { p in
          if isBinary { p.emit("binary", payload.base64EncodedString()) }
          else if let text = String(data: payload, encoding: .utf8) { p.emit("text", text) }
        }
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
    func peerConnection(_ pc: RTCPeerConnection, didOpen channel: RTCDataChannel) {
      // Viewer creates all negotiated lanes; close unexpected remote channels without tearing down the peer.
      channel.close()
    }
  }

  /// Isolated ordered DataChannel for dynamic file transfers (`hp-get` / `hp-put`).
  /// Closing or overflowing a dynamic channel NEVER tears down the parent PeerConnection.
  private final class DynamicChannel: NSObject, RTCDataChannelDelegate {
    let chId: String
    weak var peer: Peer?
    let channel: RTCDataChannel
    private let lock = NSLock()
    private var closed = false
    private var openEmitted = false
    private var sendQueue: [(Data, Bool)] = []
    private var sendQueueBytes = 0
    private var rxPending = 0
    private var rxQueue: [(Data, Bool)] = []
    private var rxQueueBytes = 0

    init(chId: String, peer: Peer, channel: RTCDataChannel) {
      self.chId = chId
      self.peer = peer
      self.channel = channel
    }

    func notifyOpenIfNeeded() {
      lock.lock()
      let shouldEmit = !closed && !openEmitted && channel.readyState == .open
      if shouldEmit { openEmitted = true }
      lock.unlock()
      if shouldEmit {
        peer?.emitChannel("ch_open", chId: chId)
      }
    }

    func send(_ bytes: Data, binary: Bool) {
      if closed || channel.readyState != .open {
        closeFromWorker()
        return
      }
      if sendQueue.isEmpty && channel.bufferedAmount <= Peer.dynSendHighWater {
        if channel.sendData(RTCDataBuffer(data: bytes, isBinary: binary)) {
          peer?.emitChannel("ch_sent", chId: chId, data: String(bytes.count), buffered: channel.bufferedAmount)
        } else {
          closeFromWorker()
        }
        return
      }
      if sendQueueBytes + bytes.count > Peer.dynSendMaxQueueBytes {
        closeFromWorker()
        return
      }
      sendQueue.append((bytes, binary))
      sendQueueBytes += bytes.count
      let totalQueued = channel.bufferedAmount + UInt64(sendQueueBytes)
      peer?.emitChannel("ch_buffered", chId: chId, data: String(totalQueued), buffered: totalQueued)
    }

    func drainSendQueue() {
      if closed || channel.readyState != .open { return }
      while !sendQueue.isEmpty && channel.bufferedAmount <= Peer.dynSendHighWater {
        let next = sendQueue.removeFirst()
        sendQueueBytes = max(0, sendQueueBytes - next.0.count)
        if channel.sendData(RTCDataBuffer(data: next.0, isBinary: next.1)) {
          let totalAfterSend = channel.bufferedAmount + UInt64(sendQueueBytes)
          peer?.emitChannel("ch_sent", chId: chId, data: String(next.0.count), buffered: totalAfterSend)
        } else {
          closeFromWorker()
          return
        }
      }
      let totalBuffered = channel.bufferedAmount + UInt64(sendQueueBytes)
      if !closed && channel.readyState == .open && totalBuffered <= Peer.dynSendLowWater {
        peer?.emitChannel("ch_buffered", chId: chId, data: String(totalBuffered), buffered: totalBuffered)
      }
    }

    func consumed(_ count: Int) {
      guard count > 0 else { return }
      var toEmit: [(Data, Bool)] = []
      lock.lock()
      if !closed {
        rxPending = max(0, rxPending - count)
        while rxPending < Peer.dynRxMaxPending && !rxQueue.isEmpty {
          let next = rxQueue.removeFirst()
          rxQueueBytes = max(0, rxQueueBytes - next.0.count)
          rxPending += 1
          toEmit.append(next)
        }
      }
      lock.unlock()
      for item in toEmit { emitRx(item.0, binary: item.1) }
    }

    private func emitRx(_ data: Data, binary: Bool) {
      guard !closed else { return }
      if binary {
        peer?.emitChannel("ch_binary", chId: chId, data: data.base64EncodedString())
      } else if let text = String(data: data, encoding: .utf8) {
        peer?.emitChannel("ch_text", chId: chId, data: text)
      } else {
        closeFromWorker()
      }
    }

    private func closeFromWorker() {
      guard let p = peer else { return }
      p.closeDynamicChannel(chId: chId, emitClosed: true)
    }

    func dispose(emitClosed: Bool) {
      lock.lock()
      let wasClosed = closed
      closed = true
      sendQueue.removeAll()
      sendQueueBytes = 0
      rxQueue.removeAll()
      rxQueueBytes = 0
      rxPending = 0
      lock.unlock()
      if wasClosed { return }
      channel.delegate = nil
      channel.close()
      if emitClosed {
        peer?.emitChannel("ch_closed", chId: chId)
      }
    }

    func dataChannelDidChangeState(_ dataChannel: RTCDataChannel) {
      let state = dataChannel.readyState
      peer?.enqueue { [weak self] _ in
        guard let self else { return }
        if state == .open {
          self.notifyOpenIfNeeded()
          self.drainSendQueue()
        } else if state == .closing || state == .closed {
          self.closeFromWorker()
        }
      }
    }

    func dataChannel(_ dataChannel: RTCDataChannel, didChangeBufferedAmount amount: UInt64) {
      peer?.enqueue { [weak self] _ in
        self?.drainSendQueue()
      }
    }

    func dataChannel(_ dataChannel: RTCDataChannel, didReceiveMessageWith buffer: RTCDataBuffer) {
      guard buffer.data.count <= Peer.maxPacket else {
        peer?.enqueue { [weak self] _ in self?.closeFromWorker() }
        return
      }
      let payload = Data(buffer.data)
      let isBinary = buffer.isBinary
      var emitNow = false
      var overflow = false
      lock.lock()
      if !closed {
        if rxPending < Peer.dynRxMaxPending && rxQueue.isEmpty {
          rxPending += 1
          emitNow = true
        } else if rxQueueBytes + payload.count > Peer.dynRxMaxQueueBytes {
          overflow = true
        } else {
          rxQueue.append((payload, isBinary))
          rxQueueBytes += payload.count
        }
      }
      lock.unlock()
      if overflow {
        peer?.enqueue { [weak self] _ in self?.closeFromWorker() }
      } else if emitNow {
        peer?.enqueue { [weak self] _ in self?.emitRx(payload, binary: isBinary) }
      }
    }
  }
}
