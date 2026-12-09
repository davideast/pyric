package dev.pyric.auth

import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.auth.FirebaseAuthException
import com.google.firebase.auth.FirebaseAuthInvalidUserException
import dev.pyric.bridge.InMemoryBridgeTransport
import dev.pyric.bridge.PyricBridgeClient
import dev.pyric.codecs.JsonCodec
import kotlinx.coroutines.runBlocking
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows
import java.util.concurrent.CopyOnWriteArrayList

class FirebaseAuthRestoreSessionTest {

    private lateinit var transport: InMemoryBridgeTransport
    private lateinit var bridgeClient: PyricBridgeClient
    private lateinit var app: FirebaseApp
    private lateinit var auth: FirebaseAuth
    private val sentOps = CopyOnWriteArrayList<Map<String, Any?>>()

    private var tokenClaimsByUid: MutableMap<String, Map<String, Any?>> = LinkedHashMap()
    private var activeRestoredUid: String? = null

    @BeforeEach
    fun setUp() {
        FirebaseAuth.clearInstancesForTest()
        FirebaseApp.clearInstancesForTest()
        sentOps.clear()
        tokenClaimsByUid.clear()
        activeRestoredUid = null

        transport = InMemoryBridgeTransport()
        transport.onServerReceive { raw ->
            val msg = JsonCodec.decodeMap(raw)
            when (msg["type"]) {
                "attach" -> transport.sendToClient(
                    """{"type":"attach-ack","protocol":1,"peerConnected":true,"clientSessionId":"restore-session-test"}"""
                )
                "worker-op" -> handleOp(msg)
            }
        }
        bridgeClient = PyricBridgeClient(transport)
        app = FirebaseApp.initializeApp(
            "restore-session-app",
            FirebaseOptions.Builder()
                .setProjectId("restore-session-proj")
                .setApiKey("restore-key")
                .setApplicationId("1:123456:android:restore")
                .build()
        )
        auth = FirebaseAuth.getInstance(app, bridgeClient)
    }

    @AfterEach
    fun tearDown() {
        FirebaseAuth.clearInstancesForTest()
        FirebaseApp.clearInstancesForTest()
    }

    private fun handleOp(msg: Map<String, Any?>) {
        val id = msg["id"] as String
        @Suppress("UNCHECKED_CAST")
        val op = msg["op"] as Map<String, Any?>
        sentOps.add(op)

        when (op["method"] as String) {
            "auth.restorePortSession" -> {
                val uid = op["uid"] as? String
                val tenantId = op["tenantId"] as? String
                when (uid) {
                    "missing-uid" -> {
                        activeRestoredUid = null
                        sendOk(id, null)
                    }
                    "disabled-uid" -> {
                        sendError(id, "auth/user-disabled", "The user account has been disabled.")
                    }
                    else -> {
                        activeRestoredUid = uid
                        val user = linkedMapOf<String, Any?>(
                            "uid" to uid,
                            "email" to "$uid@example.com",
                            "displayName" to "User $uid",
                            "emailVerified" to true,
                            "isAnonymous" to false,
                            "providerId" to "firebase"
                        )
                        if (tenantId != null) {
                            user["tenantId"] = tenantId
                        }
                        sendOk(id, user)
                    }
                }
            }
            "auth.getIdTokenResult" -> {
                val uid = activeRestoredUid
                val custom = uid?.let { tokenClaimsByUid[it] } ?: emptyMap()
                val claims = LinkedHashMap<String, Any?>()
                claims["sub"] = uid
                claims["user_id"] = uid
                claims["email"] = uid?.let { "$it@example.com" }
                claims["firebase"] = mapOf("sign_in_provider" to "google.com")
                claims.putAll(custom)
                sendOk(
                    id,
                    mapOf(
                        "token" to "jwt-$uid",
                        "signInProvider" to "google.com",
                        "claims" to claims
                    )
                )
            }
            "auth.adminCreateUser" -> {
                @Suppress("UNCHECKED_CAST")
                val req = op["request"] as? Map<String, Any?> ?: emptyMap()
                val created = linkedMapOf<String, Any?>(
                    "uid" to (req["uid"] ?: "admin-created-1"),
                    "email" to req["email"],
                    "displayName" to req["displayName"],
                    "emailVerified" to (req["emailVerified"] ?: false),
                    "customClaims" to (req["customClaims"] ?: emptyMap<String, Any?>())
                )
                sendOk(id, created)
            }
            else -> sendOk(id, null)
        }
    }

    private fun sendOk(id: String, value: Any?) {
        transport.sendToClient(
            JsonCodec.encodeToString(mapOf("type" to "worker-res", "id" to id, "ok" to true, "value" to value))
        )
    }

    private fun sendError(id: String, code: String, message: String) {
        transport.sendToClient(
            JsonCodec.encodeToString(
                mapOf(
                    "type" to "worker-res",
                    "id" to id,
                    "ok" to false,
                    "error" to mapOf("code" to code, "message" to message)
                )
            )
        )
    }

    @Test
    fun restoreSessionEnrichesClaimsUpdatesCurrentUserFlowAndFiresListeners() = runBlocking {
        tokenClaimsByUid["uid-alice"] = mapOf("role" to "editor", "orgId" to "org-42")

        val authStateHistory = CopyOnWriteArrayList<String?>()
        val idTokenHistory = CopyOnWriteArrayList<String?>()
        auth.addAuthStateListener { a -> authStateHistory.add(a.currentUser?.uid) }
        auth.addIdTokenListener { a -> idTokenHistory.add(a.currentUser?.uid) }

        assertEquals(listOf<String?>(null), authStateHistory.toList())
        assertEquals(listOf<String?>(null), idTokenHistory.toList())
        assertNull(auth.authStateFlow().value)

        val restored = auth.restoreSession("uid-alice")
        assertNotNull(restored)
        assertEquals("uid-alice", restored!!.uid)
        assertEquals("uid-alice@example.com", restored.email)
        assertEquals("User uid-alice", restored.displayName)
        assertEquals("editor", restored.customClaims["role"])
        assertEquals("org-42", restored.customClaims["orgId"])

        assertEquals("uid-alice", auth.currentUser?.uid)
        assertEquals("uid-alice", auth.authStateFlow().value?.uid)
        assertEquals(listOf(null, "uid-alice"), authStateHistory.toList())
        assertEquals(listOf(null, "uid-alice"), idTokenHistory.toList())

        val lens = auth.getEffectiveLens() as AuthLens.AsUser
        assertEquals("uid-alice", lens.uid)
        assertEquals("editor", lens.token?.get("role"))
        assertEquals("org-42", lens.token?.get("orgId"))

        // Switching to a missing uid returns null, clears currentUser/flow, and notifies listeners
        val missing = auth.restoreSession("missing-uid")
        assertNull(missing)
        assertNull(auth.currentUser)
        assertNull(auth.authStateFlow().value)
        assertEquals(AuthLens.Anon, auth.getEffectiveLens())
        assertEquals(listOf(null, "uid-alice", null), authStateHistory.toList())
        assertEquals(listOf(null, "uid-alice", null), idTokenHistory.toList())
    }

    @Test
    fun restoreSessionForwardsExplicitTenantAndSendsNullTenantToOverrideAuthTenant() = runBlocking {
        val tenantUser = auth.restoreSession("uid-tenant", tenantId = "tenant-alpha")
        assertNotNull(tenantUser)
        assertEquals("tenant-alpha", tenantUser!!.tenantId)

        val tenantOp = sentOps.last { it["method"] == "auth.restorePortSession" }
        assertEquals("uid-tenant", tenantOp["uid"])
        assertEquals("tenant-alpha", tenantOp["tenantId"])

        // When auth.tenantId is set, passing tenantId = null must emit explicit "tenantId": null on wire
        auth.tenantId = "tenant-alpha"
        val projectUser = auth.restoreSession("uid-project", tenantId = null)
        assertNotNull(projectUser)

        val nullTenantOp = sentOps.last { it["method"] == "auth.restorePortSession" }
        assertEquals("uid-project", nullTenantOp["uid"])
        assertTrue(nullTenantOp.containsKey("tenantId"))
        assertNull(nullTenantOp["tenantId"])

        // When auth.tenantId is null and tenantId is omitted, wire map omits tenantId cleanly
        auth.tenantId = null
        auth.restoreSession("uid-default")
        val defaultOp = sentOps.last { it["method"] == "auth.restorePortSession" }
        assertFalse(defaultOp.containsKey("tenantId"))
    }

    @Test
    fun restoreSessionWrapsBridgeErrorsIntoFirebaseAuthException(): Unit = runBlocking {
        val ex: FirebaseAuthException = assertThrows<FirebaseAuthInvalidUserException> {
            runBlocking { auth.restoreSession("disabled-uid") }
        }
        assertEquals("ERROR_USER_DISABLED", ex.errorCode)
    }

    @Test
    fun bridgeAuthOperationsAdminCreateUserDispatchesExpectedWireRequest() = runBlocking {
        val created = BridgeAuthOperations.adminCreateUser(
            client = bridgeClient,
            request = mapOf(
                "uid" to "seeded-1",
                "email" to "seeded@example.com",
                "displayName" to "Seeded User",
                "emailVerified" to true,
                "customClaims" to mapOf("tier" to "pro")
            )
        )
        assertEquals("seeded-1", created["uid"])
        assertEquals("seeded@example.com", created["email"])

        val op = sentOps.last { it["method"] == "auth.adminCreateUser" }
        @Suppress("UNCHECKED_CAST")
        val requestMap = op["request"] as Map<String, Any?>
        assertEquals("seeded-1", requestMap["uid"])
        assertEquals("seeded@example.com", requestMap["email"])
    }
}
