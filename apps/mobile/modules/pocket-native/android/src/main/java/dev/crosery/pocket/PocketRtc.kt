package dev.crosery.pocket

import android.content.Context
import android.util.Base64
import java.nio.ByteBuffer
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.atomic.AtomicInteger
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
    peers[id]?.let { peer ->
      try {
        val channel = requireNotNull(peer.rpc)
        val bytes = text.toByteArray(Charsets.UTF_8)
        if (channel.state() != DataChannel.State.OPEN || channel.bufferedAmount() > SEND_HIGH_WATER ||
          !channel.send(DataChannel.Buffer(ByteBuffer.wrap(bytes), false))) peer.fail()
        else peer.emit("sent", bytes.size.toString())
      } catch (_: Exception) { peer.fail() }
    }
  }

  fun consumed(id: String, count: Int) = dispatch {
    if (count in 1..MAX_UNCONSUMED) peers[id]?.pending?.addAndGet(-count)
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
    val pending = AtomicInteger()
    private var sentLocal = false
    @Volatile private var closing = false

    fun emit(kind: String, data: String = "") {
      PocketBus.emit("onRtc", mapOf("id" to id, "kind" to kind, "data" to data))
    }

    private fun enqueue(body: () -> Unit) {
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
      closing = true
      for (channel in listOfNotNull(rpc, portal)) {
        channel.unregisterObserver()
        channel.close()
        channel.dispose()
      }
      connection?.dispose()
    }

    fun channel(pc: PeerConnection, label: String, ordered: Boolean): DataChannel {
      val channel = requireNotNull(pc.createDataChannel(label, DataChannel.Init().also { it.ordered = ordered }))
      channel.registerObserver(object : DataChannel.Observer {
        override fun onStateChange() = enqueue {
          if (channel.state() == DataChannel.State.CLOSED || channel.state() == DataChannel.State.CLOSING) fail()
        }
        override fun onBufferedAmountChange(previous: Long) {}
        override fun onMessage(buffer: DataChannel.Buffer) {
          if (closing || (!ordered && !buffer.binary)) return
          if (buffer.data.remaining() > MAX_PACKET_BYTES || pending.incrementAndGet() > MAX_UNCONSUMED) return fail()
          // WebRTC releases the buffer when the callback returns. Bound the queue before copying it.
          val copy = ByteArray(buffer.data.remaining()).also { buffer.data.get(it) }
          val binary = buffer.binary
          enqueue {
            if (binary) emit("binary", Base64.encodeToString(copy, Base64.NO_WRAP))
            else emit("text", copy.toString(Charsets.UTF_8))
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
    override fun onDataChannel(channel: DataChannel) = fail() // Both negotiated lanes are viewer-created.
  }

  private companion object {
    const val MAX_PACKET_BYTES = 64 * 1024 // SCTP message ceiling
    const val MAX_UNCONSUMED = 128 // <= 8 MiB awaiting the JS consumer; close instead of dropping RPCs
    const val SEND_HIGH_WATER = 512 * 1024L // Same as MOBILE_RTC_LIMITS.highWater
  }
}
