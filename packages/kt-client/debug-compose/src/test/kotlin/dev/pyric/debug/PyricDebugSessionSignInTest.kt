package dev.pyric.debug

import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.firestore.FirebaseFirestore
import dev.pyric.auth.AuthLens
import dev.pyric.bridge.InMemoryBridgeTransport
import dev.pyric.bridge.PyricBridgeClient
import dev.pyric.codecs.JsonCodec
import dev.pyric.debug.model.PyricLocalSignInException
import dev.pyric.debug.model.SandboxUser
import dev.pyric.debug.model.SandboxUserDraft
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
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

@OptIn(ExperimentalCoroutinesApi::class)
class PyricDebugSessionSignInTest {

    private lateinit var testDispatcher: TestDispatcher
    private lateinit var testScope: TestScope
    private lateinit var transport: InMemoryBridgeTransport
    private lateinit var bridgeClient: PyricBridgeClient
    private lateinit var app: FirebaseApp
    private lateinit var auth: FirebaseAuth
    private lateinit var firestore: FirebaseFirestore
    private lateinit var controller: PyricDebugController

    private val sentOps = CopyOnWriteArrayList<Map<String, Any?>>()
    private val directory = LinkedHashMap<String, Map<String, Any?>>()
    private var activeRestoredUid: String? = null
    private var returnBlankUidOnCreate = false

    @BeforeEach
    fun setUp() {
        testDispatcher = StandardTestDispatcher()
        testScope = TestScope(testDispatcher)
        Dispatchers.setMain(testDispatcher)
        FirebaseAuth.clearInstancesForTest()
        FirebaseFirestore.clearInstancesForTest()
        FirebaseApp.clearInstancesForTest()

        sentOps.clear()
        directory.clear()
        activeRestoredUid = null
        returnBlankUidOnCreate = false

        directory["alice-1"] = mapOf(
            "uid" to "alice-1",
            "email" to "alice@example.com",
            "displayName" to "Alice Admin",
            "emailVerified" to true,
            "isAnonymous" to false,
            "tenantId" to "corp",
            "customClaims" to mapOf("role" to "admin", "hasAccess" to true)
        )
        directory["bob-2"] = mapOf(
            "uid" to "bob-2",
            "email" to "bob@example.com",
            "displayName" to "Bob Editor",
            "emailVerified" to false,
            "isAnonymous" to false,
            "customClaims" to mapOf("role" to "editor", "hasAccess" to false)
        )

        transport = InMemoryBridgeTransport()
        transport.onServerReceive { raw ->
            val msg = JsonCodec.decodeMap(raw)
            when (msg["type"] as? String) {
                "attach" -> transport.sendToClient(
                    """{"type":"attach-ack","protocol":1,"peerConnected":true}"""
                )
                "worker-op" -> handleOp(msg)
                "worker-sub" -> {
                    val subId = msg["subId"] as String
                    transport.sendToClient(
                        JsonCodec.encodeToString(
                            mapOf("type" to "worker-snap", "subId" to subId, "value" to null)
                        )
                    )
                }
            }
        }

        bridgeClient = PyricBridgeClient(transport)
        app = FirebaseApp.initializeApp(
            "test-session-signin-app",
            FirebaseOptions.Builder()
                .setApiKey("test-api-key")
                .setApplicationId("test-app-id")
                .setProjectId("test-project-id")
                .build()
        )
        auth = FirebaseAuth.getInstance(app, bridgeClient, testDispatcher)
        firestore = FirebaseFirestore(bridgeClient, app, "(default)", credentialsProvider = auth)
        controller = PyricDebugController(auth, firestore, bridgeClient, scope = testScope)
    }

    @AfterEach
    fun tearDown() {
        controller.close()
        bridgeClient.terminate()
        testScope.cancel()
        Dispatchers.resetMain()
        FirebaseAuth.clearInstancesForTest()
        FirebaseFirestore.clearInstancesForTest()
        FirebaseApp.clearInstancesForTest()
    }

    private fun handleOp(msg: Map<String, Any?>) {
        val id = msg["id"] as String
        @Suppress("UNCHECKED_CAST")
        val op = msg["op"] as Map<String, Any?>
        sentOps.add(op)

        when (op["method"] as String) {
            "auth.listUsers" -> sendOk(id, directory.values.toList())
            "auth.adminCreateUser" -> {
                if (returnBlankUidOnCreate) {
                    sendOk(id, mapOf("email" to "broken@example.com"))
                    return
                }
                @Suppress("UNCHECKED_CAST")
                val req = op["request"] as? Map<String, Any?> ?: emptyMap()
                val uid = (req["uid"] as? String)?.takeIf { it.isNotBlank() }
                    ?: "created-${directory.size + 1}"
                val record = linkedMapOf<String, Any?>(
                    "uid" to uid,
                    "email" to req["email"],
                    "displayName" to req["displayName"],
                    "emailVerified" to (req["emailVerified"] == true),
                    "isAnonymous" to false,
                    "customClaims" to (req["customClaims"] ?: emptyMap<String, Any?>())
                )
                val tenant = req["tenantId"] as? String
                if (!tenant.isNullOrBlank()) {
                    record["tenantId"] = tenant
                }
                directory[uid] = record
                sendOk(id, record)
            }
            "auth.restorePortSession" -> {
                val uid = op["uid"] as? String
                val userRecord = uid?.let { directory[it] }
                if (userRecord == null) {
                    activeRestoredUid = null
                    sendOk(id, null)
                } else {
                    activeRestoredUid = uid
                    val response = LinkedHashMap(userRecord)
                    val explicitTenant = op["tenantId"] as? String
                    if (explicitTenant != null) {
                        response["tenantId"] = explicitTenant
                    }
                    sendOk(id, response)
                }
            }
            "auth.getIdTokenResult" -> {
                val uid = activeRestoredUid
                val record = uid?.let { directory[it] }
                @Suppress("UNCHECKED_CAST")
                val custom = (record?.get("customClaims") as? Map<String, Any?>) ?: emptyMap()
                val claims = LinkedHashMap<String, Any?>()
                claims["sub"] = uid
                claims["user_id"] = uid
                claims["email"] = record?.get("email")
                claims["email_verified"] = record?.get("emailVerified") ?: false
                claims["firebase"] = mapOf("sign_in_provider" to "password")
                claims.putAll(custom)
                sendOk(
                    id,
                    mapOf(
                        "token" to "jwt-$uid",
                        "signInProvider" to "password",
                        "claims" to claims
                    )
                )
            }
            "auth.signOut" -> {
                activeRestoredUid = null
                sendOk(id, null)
            }
            else -> sendOk(id, emptyMap<String, Any?>())
        }
    }

    private fun sendOk(id: String, value: Any?) {
        transport.sendToClient(
            JsonCodec.encodeToString(
                mapOf("type" to "worker-res", "id" to id, "ok" to true, "value" to value)
            )
        )
    }

    @Test
    fun signInRestoresRealFirebaseUserClaimsFlowsAndListeners() = runTest(testDispatcher) {
        controller.refreshUsersAwait()
        advanceUntilIdle()

        val authStateHistory = CopyOnWriteArrayList<String?>()
        auth.addAuthStateListener { a -> authStateHistory.add(a.currentUser?.uid) }
        assertNull(controller.currentUser.value)

        val alice = controller.users.value.first { it.uid == "alice-1" }
        val signedIn = controller.signIn(alice)
        advanceUntilIdle()

        assertEquals("alice-1", signedIn.uid)
        assertEquals("alice-1", auth.currentUser?.uid)
        assertEquals("alice-1", controller.currentUser.value?.uid)
        assertEquals("corp", signedIn.tenantId)
        assertEquals(true, signedIn.customClaims["hasAccess"])
        assertEquals("admin", signedIn.customClaims["role"])
        assertEquals(listOf(null, "alice-1"), authStateHistory.toList())
        assertFalse(controller.isSessionBusy.value)
        assertNull(controller.sessionError.value)
        assertFalse(controller.hasRulesLensOverride.value)

        // Switching by uid + explicit null tenant overrides auth.tenantId cleanly.
        auth.tenantId = "corp"
        val bob = controller.signIn(uid = "bob-2", tenantId = null)
        advanceUntilIdle()

        assertEquals("bob-2", bob.uid)
        assertEquals("bob-2", controller.currentUser.value?.uid)
        assertEquals("editor", bob.customClaims["role"])
        assertEquals(false, bob.customClaims["hasAccess"])
        val restoreOp = sentOps.last { it["method"] == "auth.restorePortSession" }
        assertTrue(restoreOp.containsKey("tenantId"))
        assertNull(restoreOp["tenantId"])
    }

    @Test
    fun signInClearsNonAdminLensOverrideAndRespectsPreserveAdminBypass() = runTest(testDispatcher) {
        controller.refreshUsersAwait()
        advanceUntilIdle()

        val alice = controller.users.value.first { it.uid == "alice-1" }
        val bob = controller.users.value.first { it.uid == "bob-2" }

        // Non-admin impersonation override is cleared on real sign-in.
        controller.impersonateUser(bob)
        assertTrue(controller.hasRulesLensOverride.value)
        assertEquals("bob-2", (controller.activeLens.value as AuthLens.AsUser).uid)

        controller.signIn(alice)
        advanceUntilIdle()
        assertFalse(controller.hasRulesLensOverride.value)
        assertEquals("alice-1", (controller.activeLens.value as AuthLens.AsUser).uid)

        // Admin Bypass is preserved when preserveAdminBypass = true.
        controller.toggleAdminBypass(true)
        assertTrue(controller.isAdminBypassActive.value)
        assertTrue(controller.hasRulesLensOverride.value)

        controller.signIn(bob, preserveAdminBypass = true)
        advanceUntilIdle()
        assertEquals("bob-2", controller.currentUser.value?.uid)
        assertTrue(controller.isAdminBypassActive.value)
        assertEquals(AuthLens.Admin, controller.activeLens.value)
        assertTrue(controller.hasRulesLensOverride.value)

        // Admin Bypass is cleared when preserveAdminBypass = false.
        controller.signIn(alice, preserveAdminBypass = false)
        advanceUntilIdle()
        assertEquals("alice-1", controller.currentUser.value?.uid)
        assertFalse(controller.isAdminBypassActive.value)
        assertFalse(controller.hasRulesLensOverride.value)
        assertEquals("alice-1", (controller.activeLens.value as AuthLens.AsUser).uid)
    }

    @Test
    fun createAndSignInUserDispatchesAdminCreateUpsertsCacheAndSignsIn() = runTest(testDispatcher) {
        controller.refreshUsersAwait()
        advanceUntilIdle()

        val createdUser = controller.createAndSignInUser(
            email = "carol@example.com",
            password = "CarolPassword!123",
            displayName = "Carol Access",
            customClaims = mapOf("hasAccess" to true, "tier" to 2L),
            emailVerified = true
        )
        advanceUntilIdle()

        assertEquals("carol@example.com", createdUser.email)
        assertEquals("Carol Access", createdUser.displayName)
        assertEquals(true, createdUser.customClaims["hasAccess"])
        assertEquals(createdUser.uid, auth.currentUser?.uid)
        assertEquals(createdUser.uid, controller.currentUser.value?.uid)

        // Newly created user was upserted into controller.users cache at index 0.
        val cached = controller.users.value.firstOrNull { it.uid == createdUser.uid }
        assertNotNull(cached)
        assertEquals("Carol Access", cached!!.displayName)
        assertEquals(true, cached.customClaims["hasAccess"])

        val createOp = sentOps.last { it["method"] == "auth.adminCreateUser" }
        @Suppress("UNCHECKED_CAST")
        val request = createOp["request"] as Map<String, Any?>
        assertEquals("carol@example.com", request["email"])
        assertEquals("Carol Access", request["displayName"])
        assertEquals(true, request["emailVerified"])
    }

    @Test
    fun signInAndCreateErrorsPopulateSessionErrorAndClearCleanly() = runTest(testDispatcher) {
        assertThrows<PyricLocalSignInException> {
            controller.signIn(uid = "does-not-exist")
        }
        assertFalse(controller.isSessionBusy.value)
        assertNotNull(controller.sessionError.value)
        assertTrue(controller.sessionError.value!!.contains("does-not-exist"))

        controller.clearSessionError()
        assertNull(controller.sessionError.value)

        // Invalid draft (password without email) records error and never dispatches bridge op.
        val opCountBefore = sentOps.size
        assertThrows<PyricLocalSignInException> {
            controller.createAndSignInUser(SandboxUserDraft(password = "secret"))
        }
        assertEquals(opCountBefore, sentOps.size)
        assertNotNull(controller.sessionError.value)

        // Blank UID returned by bridge throws PyricLocalSignInException.
        returnBlankUidOnCreate = true
        assertThrows<PyricLocalSignInException> {
            controller.createAndSignInUser(email = "broken@example.com")
        }
        assertNotNull(controller.sessionError.value)
        assertFalse(controller.isSessionBusy.value)
    }

    @Test
    fun rulesLensControlsDoNotMutateCurrentUserAndSignOutClearsSession() = runTest(testDispatcher) {
        controller.refreshUsersAwait()
        advanceUntilIdle()

        val alice = controller.users.value.first { it.uid == "alice-1" }
        val bob = controller.users.value.first { it.uid == "bob-2" }

        controller.signIn(alice)
        advanceUntilIdle()
        assertEquals("alice-1", auth.currentUser?.uid)
        assertEquals("alice-1", controller.currentUser.value?.uid)

        // Impersonate another user: lens changes, currentUser stays alice-1.
        controller.impersonateUser(bob)
        assertTrue(controller.hasRulesLensOverride.value)
        assertEquals("bob-2", (controller.activeLens.value as AuthLens.AsUser).uid)
        assertEquals("alice-1", auth.currentUser?.uid)
        assertEquals("alice-1", controller.currentUser.value?.uid)

        // Toggle Admin Bypass: lens is Admin, currentUser stays alice-1.
        controller.toggleAdminBypass(true)
        assertTrue(controller.isAdminBypassActive.value)
        assertTrue(controller.hasRulesLensOverride.value)
        assertEquals("alice-1", auth.currentUser?.uid)

        // Impersonate Anonymous: lens is Anon, currentUser stays alice-1.
        controller.impersonateAnonymous()
        assertEquals(AuthLens.Anon, controller.activeLens.value)
        assertTrue(controller.hasRulesLensOverride.value)
        assertEquals("alice-1", auth.currentUser?.uid)

        // Reset to App Session: override cleared, lens returns to alice-1.
        controller.resetToAppSession()
        assertFalse(controller.hasRulesLensOverride.value)
        assertEquals("alice-1", (controller.activeLens.value as AuthLens.AsUser).uid)
        assertEquals("alice-1", auth.currentUser?.uid)

        // Sign out clears both auth.currentUser and controller.currentUser.
        controller.signOut()
        advanceUntilIdle()
        assertNull(auth.currentUser)
        assertNull(controller.currentUser.value)
        assertEquals(AuthLens.Anon, controller.activeLens.value)
        assertNull(controller.sessionError.value)
    }

    @Test
    fun signInSheetVisibilityAndCopyAndClaimSearchHelpersWorkAsExpected() = runTest(testDispatcher) {
        assertFalse(controller.isSignInSheetVisible.value)
        controller.setSignInSheetVisible(true)
        assertTrue(controller.isSignInSheetVisible.value)
        controller.setSignInSheetVisible(false)
        assertFalse(controller.isSignInSheetVisible.value)

        // Copy parity covers both Firestore and Realtime Database without CEL-only wording.
        assertTrue(PyricDebugCopy.EMPTY_DENIALS_SUBTITLE.contains("Firestore"))
        assertTrue(PyricDebugCopy.EMPTY_DENIALS_SUBTITLE.contains("Realtime Database"))
        assertFalse(PyricDebugCopy.EMPTY_DENIALS_SUBTITLE.contains("CEL"))
        assertTrue(PyricDebugCopy.ADMIN_BYPASS_SUBTITLE.contains("Firestore"))
        assertTrue(PyricDebugCopy.ADMIN_BYPASS_SUBTITLE.contains("Realtime Database"))
        assertEquals("Signed Out", PyricDebugCopy.sessionPrimaryLabel(null))

        // Claim badge sorting, standard-claim exclusion, and limit.
        val badges = PyricDebugCopy.sortedClaimBadges(
            claims = mapOf(
                "sub" to "u1",
                "email" to "u1@example.com",
                "firebase" to mapOf("sign_in_provider" to "password"),
                "tier" to 2,
                "hasAccess" to true,
                "role" to "editor"
            ),
            excludingStandardClaims = true,
            limit = 2
        )
        assertEquals(listOf("hasAccess: true", "role: editor"), badges.map { it.formatted })

        // User filtering matches custom claim keys and values via controller.filteredUsers.
        controller.refreshUsersAwait()
        controller.setUserSearchQuery("hasAccess")
        advanceUntilIdle()
        assertEquals(2, controller.filteredUsers.first().size)

        val directMatches = PyricDebugCopy.filterUsers(
            listOf(
                SandboxUser(uid = "u1", customClaims = mapOf("hasAccess" to true)),
                SandboxUser(uid = "u2", customClaims = mapOf("plan" to "starter"))
            ),
            "hasAccess"
        )
        assertEquals(listOf("u1"), directMatches.map { it.uid })
    }
}
