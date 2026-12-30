package app.uselexora.mobile.network

import okhttp3.OkHttpClient
import okhttp3.tls.HandshakeCertificates
import org.junit.Assert.*
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.net.SocketException
import java.net.SocketTimeoutException
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import javax.net.ssl.SSLSocket

class YamuxSessionTest {
    private val target = InetSocketAddress("127.0.0.1", 443)

    private fun tunnel(idleMs: Long = 15000, test: RelayTunnel.(RelaySocketFactory, Socket, RelayPeer) -> Unit) {
        val edge = edgeCertificate()
        val trust = HandshakeCertificates.Builder().addTrustedCertificate(edge.certificate).build()
        val server = HandshakeCertificates.Builder().heldCertificate(edge).build().sslContext().serverSocketFactory
        server.createServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { listener ->
            listener.soTimeout = 5000
            val client = OkHttpClient.Builder().sslSocketFactory(trust.sslSocketFactory(), trust.trustManager).build().routeRelay(listener.localPort)
            val issued = AtomicInteger()
            val tunnel = RelayTunnel(client, { issued.incrementAndGet(); RelayTicket(RELAY_ORIGIN, "fixture") }, idleMs = idleMs)
            RelaySocketFactory(tunnel).use { factory ->
                val first = factory.createSocket()
                val connecting = CompletableFuture.runAsync { first.connect(target, 5000) }
                (listener.accept() as SSLSocket).use { outer ->
                    outer.soTimeout = 5000
                    outer.tcpNoDelay = true
                    val reader = outer.inputStream.bufferedReader(Charsets.US_ASCII)
                    val request = generateSequence { reader.readLine() }.takeWhile { it.isNotEmpty() }.toList()
                    assertEquals("GET /v2/tunnel HTTP/1.1", request.first())
                    val peer = RelayPeer(outer)
                    connecting.get(5, TimeUnit.SECONDS)
                    first.soTimeout = 3000
                    peer.syn(1)
                    tunnel.test(factory, first, peer)
                    assertEquals(1, issued.get())
                }
            }
        }
    }

    @Test fun earlyDataRespectsTheInitialWindowAndResumesOnAnAdaptiveGrant() = tunnel { _, first, peer ->
        val payload = ByteArray(384 * 1024) { (it * 37).toByte() }
        val write = CompletableFuture.runAsync { first.outputStream.write(payload) }
        val received = ByteArrayOutputStream()
        fun readUntil(limit: Int) {
            while (received.size() < limit) {
                val frame = peer.next()
                assertEquals(0, frame.type)
                assertEquals(1, frame.id)
                assertTrue(frame.value in 1..32768)
                received.write(frame.bytes)
            }
            assertEquals(limit, received.size())
        }
        readUntil(256 * 1024)
        peer.outer.soTimeout = 200
        assertThrows(SocketTimeoutException::class.java) { peer.next() }
        peer.outer.soTimeout = 3000
        peer.send(1, 2, 1, 1024 * 1024)
        readUntil(payload.size)
        write.get(3, TimeUnit.SECONDS)
        assertArrayEquals(payload, received.toByteArray())
    }

    @Test fun aFastConsumerGrowsByHalfWindowBatchesAndNeverExceedsOneMiB() = tunnel { _, first, peer ->
        peer.send(1, 2, 1)
        val payload = ByteArray(32768) { (it * 11).toByte() }
        val input = DataInputStream(first.inputStream)
        for ((batches, deltaKiB) in listOf(4 to 384, 8 to 768, 16 to 512)) {
            repeat(batches) {
                peer.send(0, 0, 1, bytes = payload)
                assertArrayEquals(payload, ByteArray(payload.size).also(input::readFully))
            }
            val credit = peer.next()
            assertEquals(1, credit.type)
            assertEquals(0, credit.flags)
            assertEquals(1, credit.id)
            assertEquals(deltaKiB * 1024, credit.value)
        }
    }

    @Test fun slowDeliveryOnlyReplenishesConsumedCredit() = tunnel { _, first, peer ->
        val payload = ByteArray(32768)
        val input = DataInputStream(first.inputStream)
        repeat(4) {
            peer.send(0, if (it == 0) 2 else 0, 1, bytes = payload)
            input.readFully(payload)
            if (it == 0) {
                peer.outer.soTimeout = 600
                assertThrows(SocketTimeoutException::class.java) { peer.next() }
                peer.outer.soTimeout = 3000
            }
        }
        val credit = peer.next()
        assertEquals(1, credit.type)
        assertEquals(128 * 1024, credit.value)
    }

    @Test fun unreadStreamAndResetDoNotBlockPingOrTheOtherHalfClosedStream() = tunnel { factory, first, peer ->
        first.receiveBufferSize = 1024
        val other = factory.createSocket().apply { connect(target, 3000); soTimeout = 3000 }
        peer.syn(3)
        peer.send(1, 2, 1)
        repeat(8) { peer.send(0, 0, 1, bytes = ByteArray(32768)) }
        peer.send(2, 1, 0, Int.MIN_VALUE + 5)
        peer.send(0, 6, 3, bytes = byteArrayOf(45))
        fun next() = generateSequence { peer.next() }.first { it.id != 1 }
        val pong = next()
        assertEquals(2, pong.type)
        assertEquals(2, pong.flags)
        assertEquals(0, pong.id)
        assertEquals(Int.MIN_VALUE + 5, pong.value)
        peer.send(1, 8, 1, Int.MIN_VALUE)
        assertEquals(45, other.inputStream.read())
        assertEquals(-1, other.inputStream.read())
        other.outputStream.write(23)
        other.shutdownOutput()
        assertArrayEquals(byteArrayOf(23), next().bytes)
        val fin = next()
        assertEquals(3, fin.id)
        assertEquals(4, fin.flags)
    }

    @Test fun aCancelledBridgeCannotSendASynOrConsumeAStreamId() = tunnel { factory, _, peer ->
        val opening = reserve()
        val bridge = RelayBridge(Socket())
        bridge.socket.close()
        assertThrows(SocketException::class.java) { opening.open(bridge) {} }
        factory.createSocket().connect(target, 3000)
        peer.syn(3)
    }

    @Test fun capacityRejectsOnlyTheExtraStreamAndResetReturnsItsSlot() = tunnel { factory, first, peer ->
        repeat(23) { index ->
            factory.createSocket().connect(target, 3000)
            peer.syn(3 + 2 * index)
        }
        val overflow = factory.createSocket()
        val error = assertThrows(IOException::class.java) { overflow.connect(target, 3000) }
        assertEquals("RELAY_RATE_LIMITED", error.relayFailure()?.code)
        assertTrue(overflow.isClosed)
        peer.send(1, 8, 1)
        assertEquals(-1, first.inputStream.read())
        factory.createSocket().connect(target, 3000)
        peer.syn(49)
    }

    @Test fun oversizedDataEndsThePhysicalSessionAndUnblocksEveryReader() = tunnel { factory, first, peer ->
        val second = factory.createSocket().apply { connect(target, 3000); soTimeout = 3000 }
        peer.syn(3)
        peer.send(0, 0, 1, 32769)
        assertEquals(-1, first.inputStream.read())
        assertEquals(-1, second.inputStream.read())
    }

    @Test fun blockedWriterIsTerminatedEvenWhenThePeerKeepsSendingPings() {
        val writing = CountDownLatch(1)
        val closed = CountDownLatch(1)
        val wire = object : Socket() {
            override fun getInputStream() = object : InputStream() {
                override fun read(): Int = error("Expected buffered read")
                override fun read(bytes: ByteArray, offset: Int, length: Int): Int {
                    if (closed.await(15, TimeUnit.MILLISECONDS)) return -1
                    byteArrayOf(0, 2, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1).copyInto(bytes, offset)
                    return 12
                }
            }
            override fun getOutputStream() = object : OutputStream() {
                override fun write(value: Int) {
                    writing.countDown()
                    closed.await(4, TimeUnit.SECONDS)
                    throw IOException("closed")
                }
            }
            override fun close() { closed.countDown() }
        }
        YamuxSession(wire, timeoutMs = 300) {}.use { session ->
            session.start()
            assertTrue(writing.await(1, TimeUnit.SECONDS))
            assertTrue(closed.await(2, TimeUnit.SECONDS))
        }
    }

    @Test fun aSessionWithNoUsersClosesEvenWhenTheFactoryIsStillOpen() = tunnel(150) { _, first, peer ->
        first.close()
        assertEquals(8, peer.next().flags)
        peer.outer.soTimeout = 3000
        try { assertEquals(-1, peer.outer.inputStream.read()) }
        catch (timeout: SocketTimeoutException) { throw timeout }
        catch (_: IOException) { }
    }
}
