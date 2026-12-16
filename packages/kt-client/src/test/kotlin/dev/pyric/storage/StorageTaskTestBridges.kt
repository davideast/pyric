package dev.pyric.storage

import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.google.firebase.storage.FirebaseStorage
import dev.pyric.bridge.InMemoryBridgeTransport
import dev.pyric.bridge.PyricBridgeClient
import dev.pyric.codecs.JsonCodec
import org.junit.jupiter.api.Assertions.assertTrue
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

internal class GatedStorageBridge(appName: String) {
    private val transport = InMemoryBridgeTransport()
    private val opId = AtomicReference<String?>()
    private val opArrived = CountDownLatch(1)
    private val client: PyricBridgeClient
    val storage: FirebaseStorage

    init {
        transport.onServerReceive { raw ->
            val frame = JsonCodec.decodeMap(raw)
            when (frame["type"]) {
                "attach" -> transport.sendToClient(
                    JsonCodec.encodeToString(
                        mapOf(
                            "type" to "attach-ack",
                            "protocol" to 1,
                            "clientSessionId" to (frame["clientSessionId"] ?: appName),
                            "peerConnected" to true
                        )
                    )
                )
                "worker-op" -> {
                    opId.set(frame["id"] as String)
                    opArrived.countDown()
                }
            }
        }
        client = PyricBridgeClient(transport)
        val app = FirebaseApp.initializeApp(
            appName,
            FirebaseOptions.Builder()
                .setProjectId("edge-proj")
                .setApiKey("edge-key")
                .setApplicationId("1:777:android:$appName")
                .setStorageBucket("edge-proj.appspot.com")
                .build()
        )
        storage = FirebaseStorage.getInstance(app, client)
    }

    fun respondOk(fullPath: String, size: Int) {
        assertTrue(opArrived.await(5, TimeUnit.SECONDS))
        transport.sendToClient(
            JsonCodec.encodeToString(
                mapOf(
                    "type" to "worker-res",
                    "id" to opId.get()!!,
                    "ok" to true,
                    "value" to mapOf(
                        "bucket" to "edge-proj.appspot.com",
                        "fullPath" to fullPath,
                        "name" to fullPath.substringAfterLast('/'),
                        "size" to size,
                        "generation" to "1",
                        "metageneration" to "1",
                        "contentType" to "application/octet-stream"
                    )
                )
            )
        )
    }

    fun respondError(code: String, message: String) {
        assertTrue(opArrived.await(5, TimeUnit.SECONDS))
        transport.sendToClient(
            JsonCodec.encodeToString(
                mapOf(
                    "type" to "worker-res",
                    "id" to opId.get()!!,
                    "ok" to false,
                    "error" to mapOf("code" to code, "message" to message)
                )
            )
        )
    }

    fun close() {
        client.terminate()
    }
}

internal class InMemoryMultipartFailOnceHarness {
    val methods = CopyOnWriteArrayList<String>()
    private val transport = InMemoryBridgeTransport()
    val client = PyricBridgeClient(transport)

    init {
        transport.onServerReceive { raw ->
            val frame = JsonCodec.decodeMap(raw)
            when (frame["type"]) {
                "attach" -> transport.sendToClient(
                    JsonCodec.encodeToString(
                        mapOf(
                            "type" to "attach-ack",
                            "protocol" to 1,
                            "clientSessionId" to (frame["clientSessionId"] ?: "s"),
                            "peerConnected" to true
                        )
                    )
                )
                "worker-op" -> {
                    val id = frame["id"] as String
                    @Suppress("UNCHECKED_CAST")
                    val op = frame["op"] as Map<String, Any?>
                    val method = op["method"] as String
                    methods.add(method)
                    when (method) {
                        "storage.beginUpload" -> transport.sendToClient(
                            JsonCodec.encodeToString(
                                mapOf("type" to "worker-res", "id" to id, "ok" to true, "value" to mapOf("uploadId" to "u-fail"))
                            )
                        )
                        "storage.putPart" -> transport.sendToClient(
                            JsonCodec.encodeToString(
                                mapOf(
                                    "type" to "worker-res",
                                    "id" to id,
                                    "ok" to false,
                                    "error" to mapOf("code" to "storage/retry-limit-exceeded", "message" to "part timeout")
                                )
                            )
                        )
                        else -> transport.sendToClient(
                            JsonCodec.encodeToString(mapOf("type" to "worker-res", "id" to id, "ok" to true, "value" to null))
                        )
                    }
                }
            }
        }
    }
}
