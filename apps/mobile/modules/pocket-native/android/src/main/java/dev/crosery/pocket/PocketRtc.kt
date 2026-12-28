package dev.crosery.pocket

import android.content.Context
import android.util.Base64
import java.nio.ByteBuffer
import java.util.ArrayDeque
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import org.webrtc.DataChannel
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription

/** Data-only connections. JNI callbacks must never dispose a peer on its own signaling thread. */
internal class PocketRtc {
  private val worker = Executors.newSingleThreadExecutor()
  private var factory: PeerConnectionFactory? = null
  private val peers = mutableMapOf<String, Peer>()

  private fun dispatch(body: () -> Unit) {
    try { worker.execute(body) } catch (_: RejectedExecutionException) { /* runtime destroyed */ }
  }

  fun open(context: Context, id: String, urls: List<String>, rpc: String, portal: String) = dispatch {
    val peer = Peer(id)
    peers.put(id, peer)?.dispose()
    try {
      val connectionFactory = factory ?: run {
        PeerConnectionFactory.initialize(PeerConnectionFactory.InitializationOptions.builder(context.applicationContext).createInitializationOptions())
        PeerConnectionFactory.builder().createPeerConnectionFactory().also { factory = it }
      }
      val config = PeerConnection.RTCConfiguration(urls.map { PeerConnection.IceServer.builder(it).createIceServer() })
      val connection = requireNotNull(connectionFactory.createPeerConnection(config, peer))
      peer.connection = connection
      peer.rpc = peer.channel(connection, rpc, true)
      peer.portal = peer.channel(connection, portal, false)
      connection.createOffer(peer, MediaConstraints())
    } catch (_: Throwable) { peer.fail() }
  }

  fun answer(id: String, sdp: String) = dispatch {
    peers[id]?.let { peer ->
      try { peer.connection?.setRemoteDescription(peer, SessionDescription(SessionDescription.Type.ANSWER, sdp)) }
      catch (_: Exception) { peer.fail() }
    }
  }

  fun send(id: String, text: String) = dispatch {
    peers[id]?.sendRpcText(text)
  }

  fun stats(id: String, callback: (Map<String, Any>?) -> Unit) = dispatch {
    val peer = peers[id]
    if (peer == null) callback(null) else peer.sampleStats(callback)
  }

  fun consumed(id: String, count: Int) = dispatch {
    if (count > 0) peers[id]?.consumed(count)
  }

  fun openChannel(id: String, chId: String, label: String, ordered: Boolean) = dispatch {
    val peer = peers[id]
    if (peer == null) {
      PocketBus.emit("onRtc", mapOf("id" to id, "kind" to "ch_closed", "ch" to chId, "data" to ""))
      return@dispatch
    }
    peer.openDynamicChannel(chId, label, ordered)
  }

  fun sendChannel(id: String, chId: String, data: String, binary: Boolean) = dispatch {
    peers[id]?.sendDynamicChannel(chId, data, binary)
  }

  fun closeChannel(id: String, chId: String) = dispatch {
    peers[id]?.closeDynamicChannel(chId, emitClosed = false)
  }

  fun channelConsumed(id: String, chId: String, count: Int) = dispatch {
    if (count > 0) peers[id]?.dynamicChannelConsumed(chId, count)
  }

  fun close(id: String) = dispatch { peers.remove(id)?.dispose() }
  fun destroy() {
    dispatch {
      peers.values.forEach { it.dispose() }
      peers.clear()
      factory?.dispose()
      factory = null
    }
    worker.shutdown()
  }

  private inner class Peer(val id: String) : PeerConnection.Observer, SdpObserver {
    var connection: PeerConnection? = null
    var rpc: DataChannel? = null
    var portal: DataChannel? = null
    val channels = mutableMapOf<String, DynamicChannel>()

    private val flowLock = Any()
    private var rpcPending = 0
    private var portalPending = 0
    private val emittedKinds = ArrayDeque<Int>() // 0 = rpc, 1 = portal
    private val rpcQueue = ArrayDeque<Pair<Boolean, ByteArray>>()
    private var rpcQueueBytes = 0
    private val rpcSendQueue = ArrayDeque<ByteArray>()
    private var rpcSendQueueBytes = 0
    private val portalQueue = ArrayDeque<ByteArray>()
    private var sentLocal = false
    @Volatile private var closing = false

    fun emit(kind: String, data: String = "", buffered: Long? = null) {
      val payload = mutableMapOf<String, Any>("id" to id, "kind" to kind, "data" to data)
      if (buffered != null) payload["buffered"] = buffered.toDouble()
      PocketBus.emit("onRtc", payload)
    }

    fun emitChannel(kind: String, chId: String, data: String = "", buffered: Long? = null) {
      val payload = mutableMapOf<String, Any>("id" to id, "kind" to kind, "ch" to chId, "data" to data)
      if (buffered != null) payload["buffered"] = buffered.toDouble()
      PocketBus.emit("onRtc", payload)
    }

    fun enqueue(body: () -> Unit) {
      if (!closing) dispatch { if (peers[id] === this && !closing) body() }
    }

    fun fail() {
      if (closing) return
      closing = true
      dispatch {
        if (peers[id] !== this) return@dispatch
        peers.remove(id)
        dispose()
        emit("closed")
      }
    }

    fun dispose() {
      synchronized(flowLock) {
        closing = true
        emittedKinds.clear()
        rpcQueue.clear()
        rpcQueueBytes = 0
        rpcSendQueue.clear()
        rpcSendQueueBytes = 0
        portalQueue.clear()
        rpcPending = 0
        portalPending = 0
      }
      for (dyn in channels.values.toList()) {
        dyn.dispose(emitClosed = false)
      }
      channels.clear()
      for (channel in listOfNotNull(rpc, portal)) {
        channel.unregisterObserver()
        channel.close()
        channel.dispose()
      }
      connection?.dispose()
    }

    fun sendRpcText(text: String) {
      val channel = rpc
      if (closing || channel == null || channel.state() != DataChannel.State.OPEN) {
        fail()
        return
      }
      val bytes = text.toByteArray(Charsets.UTF_8)
      if (rpcSendQueue.isEmpty() && channel.bufferedAmount() <= SEND_HIGH_WATER) {
        val ok = try {
          channel.send(DataChannel.Buffer(ByteBuffer.wrap(bytes), false))
        } catch (_: Throwable) {
          false
        }
        if (ok) emit("sent", bytes.size.toString(), buffered = channel.bufferedAmount())
        else fail()
        return
      }
      // Never kill a healthy PeerConnection on temporary congestion: buffer up to 2 MiB and sync bufferedAmount.
      if (rpcSendQueueBytes + bytes.size > RPC_SEND_MAX_QUEUE_BYTES) {
        val totalBuffered = channel.bufferedAmount() + rpcSendQueueBytes.toLong()
        emit("buffered", totalBuffered.toString(), buffered = totalBuffered)
        return
      }
      rpcSendQueue.addLast(bytes)
      rpcSendQueueBytes += bytes.size
      val totalBuffered = channel.bufferedAmount() + rpcSendQueueBytes.toLong()
      emit("buffered", totalBuffered.toString(), buffered = totalBuffered)
    }

    fun drainRpcSendQueue() {
      val channel = rpc ?: return
      if (closing || channel.state() != DataChannel.State.OPEN) return
      while (rpcSendQueue.isNotEmpty() && channel.bufferedAmount() <= SEND_HIGH_WATER) {
        val next = rpcSendQueue.removeFirst()
        rpcSendQueueBytes = (rpcSendQueueBytes - next.size).coerceAtLeast(0)
        val ok = try {
          channel.send(DataChannel.Buffer(ByteBuffer.wrap(next), false))
        } catch (_: Throwable) {
          false
        }
        val totalAfterSend = channel.bufferedAmount() + rpcSendQueueBytes.toLong()
        if (ok) emit("sent", next.size.toString(), buffered = totalAfterSend)
        else {
          fail()
          return
        }
      }
      val totalBuffered = channel.bufferedAmount() + rpcSendQueueBytes.toLong()
      emit("buffered", totalBuffered.toString(), buffered = totalBuffered)
    }

    fun sampleStats(callback: (Map<String, Any>?) -> Unit) {
      val pc = connection
      if (closing || pc == null) {
        callback(null)
        return
      }
      try {
        pc.getStats { report ->
          val locals = mutableMapOf<String, Map<String, Any>>()
          val remotes = mutableMapOf<String, Map<String, Any>>()
          var selected: Map<String, Any>? = null
          for (stat in report.statsMap.values) {
            when (stat.type) {
              "local-candidate" -> locals[stat.id] = stat.members
              "remote-candidate" -> remotes[stat.id] = stat.members
              "candidate-pair" -> {
                val nominated = stat.members["nominated"] as? Boolean == true
                val isSelected = stat.members["selected"] as? Boolean == true
                val succeeded = stat.members["state"] as? String == "succeeded"
                if (nominated || isSelected) selected = stat.members
                else if (selected == null && succeeded) selected = stat.members
              }
            }
          }
          val pair = selected
          if (pair == null) {
            callback(null)
            return@getStats
          }
          val loc = (pair["localCandidateId"] as? String)?.let { locals[it] }
          val rem = (pair["remoteCandidateId"] as? String)?.let { remotes[it] }
          val out = mutableMapOf<String, Any>()
          (loc?.get("candidateType") as? String)?.takeIf { it.isNotEmpty() }?.let { out["localCandidateType"] = it }
          (rem?.get("candidateType") as? String)?.takeIf { it.isNotEmpty() }?.let { out["remoteCandidateType"] = it }
          ((loc?.get("address") as? String) ?: (loc?.get("ip") as? String))?.takeIf { it.isNotEmpty() }?.let { out["localIp"] = it }
          ((rem?.get("address") as? String) ?: (rem?.get("ip") as? String))?.takeIf { it.isNotEmpty() }?.let { out["remoteIp"] = it }
          val rttSec = (pair["currentRoundTripTime"] as? Number)?.toDouble()
          if (rttSec != null && rttSec.isFinite() && rttSec >= 0.0) {
            out["iceRttMs"] = Math.round(rttSec * 1000.0).toInt()
          }
          val reqSent = (pair["requestsSent"] as? Number)?.toLong()
          val resRecv = (pair["responsesReceived"] as? Number)?.toLong()
          val pktsSent = (pair["packetsSent"] as? Number)?.toLong()
          val pktsLost = (pair["packetsLost"] as? Number)?.toLong()
          if (reqSent != null && resRecv != null && reqSent >= 4L) {
            val lost = (reqSent - resRecv).coerceAtLeast(0L)
            out["udpLossRate"] = if (lost >= 2L) minOf(1.0, lost.toDouble() / reqSent.toDouble()) else 0.0
          } else if (pktsSent != null && pktsLost != null && pktsSent >= 4L) {
            out["udpLossRate"] = if (pktsLost >= 2L) minOf(1.0, pktsLost.toDouble() / pktsSent.toDouble()) else 0.0
          }
          callback(out)
        }
      } catch (_: Throwable) {
        callback(null)
      }
    }

    fun consumed(count: Int) {
      if (count <= 0) return
      val rpcToEmit = mutableListOf<Pair<Boolean, ByteArray>>()
      val portalToEmit = mutableListOf<ByteArray>()
      synchronized(flowLock) {
        if (closing) return
        val ack = minOf(count, emittedKinds.size)
        repeat(ack) {
          val kind = emittedKinds.removeFirst()
          if (kind == 0) {
            if (rpcPending > 0) rpcPending -= 1
          } else {
            if (portalPending > 0) portalPending -= 1
          }
        }
        // Control RPC always drains before unordered portal frames.
        while (rpcPending < MAX_RPC_PENDING && rpcQueue.isNotEmpty()) {
          val next = rpcQueue.removeFirst()
          rpcQueueBytes = (rpcQueueBytes - next.second.size).coerceAtLeast(0)
          rpcPending += 1
          emittedKinds.addLast(0)
          rpcToEmit.add(next)
        }
        while (portalPending < MAX_PORTAL_PENDING && portalQueue.isNotEmpty()) {
          val next = portalQueue.removeFirst()
          portalPending += 1
          emittedKinds.addLast(1)
          portalToEmit.add(next)
        }
      }
      for (item in rpcToEmit) {
        if (item.first) emit("binary", Base64.encodeToString(item.second, Base64.NO_WRAP))
        else emit("text", item.second.toString(Charsets.UTF_8))
      }
      for (raw in portalToEmit) emit("binary", Base64.encodeToString(raw, Base64.NO_WRAP))
    }

    fun openDynamicChannel(chId: String, label: String, ordered: Boolean) {
      val pc = connection
      if (closing || pc == null) {
        emitChannel("ch_closed", chId)
        return
      }
      channels.remove(chId)?.dispose(emitClosed = false)
      try {
        val dc = pc.createDataChannel(label, DataChannel.Init().also { it.ordered = ordered })
        if (dc == null) {
          emitChannel("ch_closed", chId)
          return
        }
        val dyn = DynamicChannel(chId, this, dc)
        channels[chId] = dyn
        dc.registerObserver(dyn)
        if (dc.state() == DataChannel.State.OPEN) {
          dyn.notifyOpenIfNeeded()
        }
      } catch (_: Throwable) {
        emitChannel("ch_closed", chId)
      }
    }

    fun sendDynamicChannel(chId: String, data: String, binary: Boolean) {
      val dyn = channels[chId]
      if (dyn == null) {
        emitChannel("ch_closed", chId)
        return
      }
      val bytes = try {
        if (binary) Base64.decode(data, Base64.DEFAULT) else data.toByteArray(Charsets.UTF_8)
      } catch (_: IllegalArgumentException) {
        closeDynamicChannel(chId, emitClosed = true)
        return
      }
      dyn.send(bytes, binary)
    }

    fun closeDynamicChannel(chId: String, emitClosed: Boolean) {
      channels.remove(chId)?.dispose(emitClosed = emitClosed)
    }

    fun dynamicChannelConsumed(chId: String, count: Int) {
      channels[chId]?.consumed(count)
    }

    fun channel(pc: PeerConnection, label: String, ordered: Boolean): DataChannel {
      val init = DataChannel.Init().also {
        it.ordered = ordered
        if (!ordered) it.maxRetransmits = 0
      }
      val channel = requireNotNull(pc.createDataChannel(label, init))
      channel.registerObserver(object : DataChannel.Observer {
        override fun onStateChange() = enqueue {
          if (channel.state() == DataChannel.State.CLOSED || channel.state() == DataChannel.State.CLOSING) fail()
        }
        override fun onBufferedAmountChange(previous: Long) {
          if (ordered) enqueue { drainRpcSendQueue() }
        }
        override fun onMessage(buffer: DataChannel.Buffer) {
          if (closing) return
          val size = buffer.data.remaining()
          if (!ordered) {
            // Unordered portal media: drop oversized or excess packets (drop-oldest) instead of killing the PeerConnection.
            if (!buffer.binary || size > MAX_PACKET_BYTES) return
            val copy = ByteArray(size).also { buffer.data.get(it) }
            var emitNow = false
            synchronized(flowLock) {
              if (closing) return
              if (portalPending < MAX_PORTAL_PENDING && portalQueue.isEmpty()) {
                portalPending += 1
                emittedKinds.addLast(1)
                emitNow = true
              } else {
                if (portalQueue.size >= MAX_PORTAL_QUEUE) {
                  portalQueue.removeFirst()
                }
                portalQueue.addLast(copy)
              }
            }
            if (emitNow) {
              enqueue { emit("binary", Base64.encodeToString(copy, Base64.NO_WRAP)) }
            }
            return
          }

          if (size > MAX_PACKET_BYTES) return fail()
          val copy = ByteArray(size).also { buffer.data.get(it) }
          val isBinary = buffer.binary
          var emitNow = false
          var overflow = false
          synchronized(flowLock) {
            if (closing) return
            if (rpcPending < MAX_RPC_PENDING && rpcQueue.isEmpty()) {
              rpcPending += 1
              emittedKinds.addLast(0)
              emitNow = true
            } else if (rpcQueue.size >= MAX_RPC_QUEUE_COUNT || rpcQueueBytes + size > MAX_RPC_QUEUE_BYTES) {
              overflow = true
            } else {
              rpcQueue.addLast(Pair(isBinary, copy))
              rpcQueueBytes += size
            }
          }
          if (overflow) return fail()
          if (emitNow) {
            enqueue {
              if (isBinary) emit("binary", Base64.encodeToString(copy, Base64.NO_WRAP))
              else emit("text", copy.toString(Charsets.UTF_8))
            }
          }
        }
      })
      return channel
    }

    override fun onCreateSuccess(desc: SessionDescription) = enqueue { connection?.setLocalDescription(this, desc) }
    override fun onSetSuccess() = enqueue {
      if (!sentLocal) {
        sentLocal = true
        val sdp = connection?.localDescription?.description
        if (sdp.isNullOrBlank()) fail() else emit("local", sdp)
      }
    }
    override fun onCreateFailure(message: String) = fail()
    override fun onSetFailure(message: String) = fail()
    override fun onIceCandidate(candidate: IceCandidate) = enqueue { emit("candidate", candidate.sdp) }
    override fun onIceGatheringChange(state: PeerConnection.IceGatheringState) {
      if (state == PeerConnection.IceGatheringState.COMPLETE) enqueue { emit("complete") }
    }
    override fun onConnectionChange(state: PeerConnection.PeerConnectionState) {
      if (state == PeerConnection.PeerConnectionState.FAILED || state == PeerConnection.PeerConnectionState.CLOSED) fail()
    }
    override fun onIceConnectionChange(state: PeerConnection.IceConnectionState) {
      if (state == PeerConnection.IceConnectionState.FAILED || state == PeerConnection.IceConnectionState.CLOSED) fail()
    }
    override fun onSignalingChange(state: PeerConnection.SignalingState) {}
    override fun onIceConnectionReceivingChange(receiving: Boolean) {}
    override fun onIceCandidatesRemoved(candidates: Array<IceCandidate>) {}
    override fun onAddStream(stream: MediaStream) {}
    override fun onRemoveStream(stream: MediaStream) {}
    override fun onRenegotiationNeeded() {}
    override fun onDataChannel(channel: DataChannel) {
      // Viewer creates all negotiated lanes; close unexpected remote channels without tearing down the peer.
      try {
        channel.close()
        channel.dispose()
      } catch (_: Throwable) {
        // ignore
      }
    }
  }

  /** Isolated ordered DataChannel for dynamic file transfers (`hp-get` / `hp-put`). */
  private inner class DynamicChannel(
    val chId: String,
    val peer: Peer,
    val channel: DataChannel,
  ) : DataChannel.Observer {
    private val lock = Any()
    @Volatile private var closed = false
    private var openEmitted = false
    private val sendQueue = ArrayDeque<Pair<ByteArray, Boolean>>()
    private var sendQueueBytes = 0
    private var rxPending = 0
    private val rxQueue = ArrayDeque<Pair<ByteArray, Boolean>>()
    private var rxQueueBytes = 0

    fun notifyOpenIfNeeded() {
      val shouldEmit = synchronized(lock) {
        if (!closed && !openEmitted && channel.state() == DataChannel.State.OPEN) {
          openEmitted = true
          true
        } else {
          false
        }
      }
      if (shouldEmit) peer.emitChannel("ch_open", chId)
    }

    fun send(bytes: ByteArray, binary: Boolean) {
      if (closed || channel.state() != DataChannel.State.OPEN) {
        peer.closeDynamicChannel(chId, emitClosed = true)
        return
      }
      if (sendQueue.isEmpty() && channel.bufferedAmount() <= DYN_SEND_HIGH_WATER) {
        val ok = try {
          channel.send(DataChannel.Buffer(ByteBuffer.wrap(bytes), binary))
        } catch (_: Throwable) {
          false
        }
        if (ok) {
          peer.emitChannel("ch_sent", chId, bytes.size.toString(), buffered = channel.bufferedAmount())
        } else {
          peer.closeDynamicChannel(chId, emitClosed = true)
        }
        return
      }
      if (sendQueueBytes + bytes.size > DYN_SEND_MAX_QUEUE_BYTES) {
        peer.closeDynamicChannel(chId, emitClosed = true)
        return
      }
      sendQueue.addLast(Pair(bytes, binary))
      sendQueueBytes += bytes.size
      val totalQueued = channel.bufferedAmount() + sendQueueBytes.toLong()
      peer.emitChannel("ch_buffered", chId, totalQueued.toString(), buffered = totalQueued)
    }

    fun drainSendQueue() {
      if (closed || channel.state() != DataChannel.State.OPEN) return
      while (sendQueue.isNotEmpty() && channel.bufferedAmount() <= DYN_SEND_HIGH_WATER) {
        val next = sendQueue.removeFirst()
        sendQueueBytes = (sendQueueBytes - next.first.size).coerceAtLeast(0)
        val ok = try {
          channel.send(DataChannel.Buffer(ByteBuffer.wrap(next.first), next.second))
        } catch (_: Throwable) {
          false
        }
        val totalAfterSend = channel.bufferedAmount() + sendQueueBytes.toLong()
        if (ok) {
          peer.emitChannel("ch_sent", chId, next.first.size.toString(), buffered = totalAfterSend)
        } else {
          peer.closeDynamicChannel(chId, emitClosed = true)
          return
        }
      }
      val totalBuffered = channel.bufferedAmount() + sendQueueBytes.toLong()
      if (!closed && channel.state() == DataChannel.State.OPEN && totalBuffered <= DYN_SEND_LOW_WATER) {
        peer.emitChannel("ch_buffered", chId, totalBuffered.toString(), buffered = totalBuffered)
      }
    }

    fun consumed(count: Int) {
      if (count <= 0) return
      val toEmit = mutableListOf<Pair<ByteArray, Boolean>>()
      synchronized(lock) {
        if (closed) return
        rxPending = (rxPending - count).coerceAtLeast(0)
        while (rxPending < DYN_RX_MAX_PENDING && rxQueue.isNotEmpty()) {
          val next = rxQueue.removeFirst()
          rxQueueBytes = (rxQueueBytes - next.first.size).coerceAtLeast(0)
          rxPending += 1
          toEmit.add(next)
        }
      }
      for (item in toEmit) emitRx(item.first, item.second)
    }

    private fun emitRx(bytes: ByteArray, binary: Boolean) {
      if (closed) return
      if (binary) {
        peer.emitChannel("ch_binary", chId, Base64.encodeToString(bytes, Base64.NO_WRAP))
      } else {
        peer.emitChannel("ch_text", chId, bytes.toString(Charsets.UTF_8))
      }
    }

    fun dispose(emitClosed: Boolean) {
      val wasClosed = synchronized(lock) {
        if (closed) {
          true
        } else {
          closed = true
          sendQueue.clear()
          sendQueueBytes = 0
          rxQueue.clear()
          rxQueueBytes = 0
          rxPending = 0
          false
        }
      }
      if (wasClosed) return
      try {
        channel.unregisterObserver()
        channel.close()
        channel.dispose()
      } catch (_: Throwable) {
        // ignore
      }
      if (emitClosed) {
        peer.emitChannel("ch_closed", chId)
      }
    }

    override fun onStateChange() = peer.enqueue {
      if (closed) return@enqueue
      when (channel.state()) {
        DataChannel.State.OPEN -> {
          notifyOpenIfNeeded()
          drainSendQueue()
        }
        DataChannel.State.CLOSING, DataChannel.State.CLOSED -> {
          peer.closeDynamicChannel(chId, emitClosed = true)
        }
        else -> {}
      }
    }

    override fun onBufferedAmountChange(previous: Long) = peer.enqueue {
      if (!closed) drainSendQueue()
    }

    override fun onMessage(buffer: DataChannel.Buffer) {
      if (closed) return
      val size = buffer.data.remaining()
      if (size > MAX_PACKET_BYTES) {
        peer.enqueue { peer.closeDynamicChannel(chId, emitClosed = true) }
        return
      }
      val copy = ByteArray(size).also { buffer.data.get(it) }
      val binary = buffer.binary
      var emitNow = false
      var overflow = false
      synchronized(lock) {
        if (closed) return
        if (rxPending < DYN_RX_MAX_PENDING && rxQueue.isEmpty()) {
          rxPending += 1
          emitNow = true
        } else if (rxQueueBytes + size > DYN_RX_MAX_QUEUE_BYTES) {
          overflow = true
        } else {
          rxQueue.addLast(Pair(copy, binary))
          rxQueueBytes += size
        }
      }
      if (overflow) {
        peer.enqueue { peer.closeDynamicChannel(chId, emitClosed = true) }
      } else if (emitNow) {
        peer.enqueue { emitRx(copy, binary) }
      }
    }
  }

  private companion object {
    const val MAX_PACKET_BYTES = 256 * 1024 // SCTP message ceiling
    const val MAX_RPC_PENDING = 128 // In-flight ordered RPC events awaiting JS rtcConsumed
    const val MAX_RPC_QUEUE_COUNT = 1024
    const val MAX_RPC_QUEUE_BYTES = 8 * 1024 * 1024
    const val MAX_PORTAL_PENDING = 64 // In-flight unordered portal frames awaiting JS rtcConsumed
    const val MAX_PORTAL_QUEUE = 32 // Drop-oldest bounded queue for unordered portal frames
    const val SEND_HIGH_WATER = 512 * 1024L // Same as MOBILE_RTC_LIMITS.highWater
    const val RPC_SEND_MAX_QUEUE_BYTES = 2 * 1024 * 1024
    const val DYN_SEND_HIGH_WATER = 512 * 1024L
    const val DYN_SEND_LOW_WATER = 256 * 1024L
    const val DYN_SEND_MAX_QUEUE_BYTES = 4 * 1024 * 1024
    const val DYN_RX_MAX_PENDING = 64
    const val DYN_RX_MAX_QUEUE_BYTES = 16 * 1024 * 1024
  }
}
