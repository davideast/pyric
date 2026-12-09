package dev.pyric.debug

import com.google.android.gms.tasks.Tasks
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.FirebaseFirestoreException
import dev.pyric.auth.AuthLens
import dev.pyric.codecs.JsonCodec
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotEquals
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Assumptions
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import java.util.Base64
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit

class PyricDebugSessionLiveHostTest {

    @BeforeEach
    fun setUp() {
        val envUrl = System.getenv("PYRIC_LIVE_BRIDGE_URL")
        Assumptions.assumeTrue(
            !envUrl.isNullOrBlank(),
            "PYRIC_LIVE_BRIDGE_URL is unset; skipping live-host debug-compose session test"
        )
        FirebaseFirestore.clearInstancesForTest()
        FirebaseAuth.clearInstancesForTest()
        FirebaseApp.clearInstancesForTest()
    }

    @AfterEach
    fun tearDown() {
        FirebaseFirestore.clearInstancesForTest()
        FirebaseAuth.clearInstancesForTest()
        FirebaseApp.clearInstancesForTest()
    }

    @Test
    fun provesEndToEndCreateSignInSwitchJwtClaimsRulesLensAndSignOut() = runBlocking {
        val tag = System.nanoTime().toString()
        val app = FirebaseApp.initializeApp(
            "debug-compose-live-$tag",
            FirebaseOptions.Builder()
                .setProjectId(PROJECT_ID)
                .setApiKey("debug-compose-live-key")
                .setApplicationId("dev.pyric.debug.live")
                .setDatabaseUrl("https://$PROJECT_ID-default-rtdb.firebaseio.com")
                .build()
        )
        val auth = FirebaseAuth.getInstance(app)
        val firestore = FirebaseFirestore.getInstance(app)
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        val controller = PyricDebugController(auth = auth, firestore = firestore, scope = scope)

        try {
            // 1. Create and sign in a local user carrying custom claims (including hasAccess = true).
            val editorEmail = "editor-$tag@example.test"
            val editorUser = controller.createAndSignInUser(
                email = editorEmail,
                displayName = "Local Editor",
                emailVerified = true,
                customClaims = mapOf(
                    "role" to "editor",
                    "hasAccess" to true,
                    "tier" to 2L
                )
            )
            assertEquals(editorUser.uid, auth.currentUser?.uid)
            assertEquals(editorUser.uid, controller.currentUser.value?.uid)
            assertEquals(editorEmail, editorUser.email)
            assertEquals("Local Editor", editorUser.displayName)
            assertEquals(true, editorUser.customClaims["hasAccess"])
            assertEquals("editor", editorUser.customClaims["role"])

            // Verify user persisted in sandbox directory via auth.listUsers.
            val listed = controller.refreshUsersAwait()
            val persistedEditor = listed.firstOrNull { it.uid == editorUser.uid }
            assertNotNull(persistedEditor)
            assertEquals(true, persistedEditor!!.customClaims["hasAccess"])
            assertEquals("editor", persistedEditor.customClaims["role"])

            // Decode real signed sandbox JWT from getIdToken(true) and assert uid + custom claims.
            val editorTokenResult = Tasks.await(editorUser.getIdToken(true), 10, TimeUnit.SECONDS)
            val editorJwt = requireNotNull(editorTokenResult.token)
            val editorJwtPayload = decodeJwtPayload(editorJwt)
            assertEquals(editorUser.uid, editorJwtPayload["sub"])
            assertEquals(true, editorJwtPayload["hasAccess"])
            assertEquals("editor", editorJwtPayload["role"])
            assertEquals(2, (editorJwtPayload["tier"] as Number).toInt())
            assertEquals(true, editorTokenResult.claims["hasAccess"])

            // Firestore rules enforce the real session's custom claims.
            Tasks.await(
                firestore.document("role_items/editor/items/doc-$tag")
                    .set(mapOf("owner" to editorUser.uid)),
                10,
                TimeUnit.SECONDS
            )
            assertFirestoreDenied {
                Tasks.await(
                    firestore.document("role_items/reviewer/items/blocked-$tag")
                        .set(mapOf("blocked" to true)),
                    10,
                    TimeUnit.SECONDS
                )
            }

            // 2. Create a second user and verify real session switch.
            val reviewerUser = controller.createAndSignInUser(
                email = "reviewer-$tag@example.test",
                displayName = "Local Reviewer",
                customClaims = mapOf("role" to "reviewer", "hasAccess" to false)
            )
            assertNotEquals(editorUser.uid, reviewerUser.uid)
            assertEquals(reviewerUser.uid, auth.currentUser?.uid)
            assertEquals(reviewerUser.uid, controller.currentUser.value?.uid)

            val reviewerTokenResult = Tasks.await(reviewerUser.getIdToken(true), 10, TimeUnit.SECONDS)
            val reviewerJwtPayload = decodeJwtPayload(requireNotNull(reviewerTokenResult.token))
            assertEquals(reviewerUser.uid, reviewerJwtPayload["sub"])
            assertEquals(false, reviewerJwtPayload["hasAccess"])
            assertEquals("reviewer", reviewerJwtPayload["role"])

            // 3. Switch real session back to the first existing sandbox user via signIn(existingUser).
            val switchedBack = controller.signIn(persistedEditor)
            assertEquals(editorUser.uid, switchedBack.uid)
            assertEquals(editorUser.uid, auth.currentUser?.uid)
            assertEquals(editorUser.uid, controller.currentUser.value?.uid)

            val restoredToken = Tasks.await(switchedBack.getIdToken(true), 10, TimeUnit.SECONDS)
            val restoredPayload = decodeJwtPayload(requireNotNull(restoredToken.token))
            assertEquals(editorUser.uid, restoredPayload["sub"])
            assertEquals(true, restoredPayload["hasAccess"])
            assertEquals("editor", restoredPayload["role"])

            // 4. Rules Lens impersonation changes activeLens without modifying FirebaseAuth.currentUser.
            val persistedReviewer = controller.users.value.first { it.uid == reviewerUser.uid }
            controller.impersonateUser(persistedReviewer)
            assertTrue(controller.hasRulesLensOverride.value)
            assertEquals(reviewerUser.uid, (controller.activeLens.value as AuthLens.AsUser).uid)
            assertEquals(editorUser.uid, auth.currentUser?.uid)
            assertEquals(editorUser.uid, controller.currentUser.value?.uid)

            val stillEditorToken = Tasks.await(auth.currentUser!!.getIdToken(true), 10, TimeUnit.SECONDS)
            assertEquals(editorUser.uid, decodeJwtPayload(requireNotNull(stillEditorToken.token))["sub"])

            // Admin Bypass allows cross-role Firestore write while keeping currentUser unchanged.
            controller.toggleAdminBypass(true)
            assertTrue(controller.isAdminBypassActive.value)
            assertEquals(editorUser.uid, auth.currentUser?.uid)
            Tasks.await(
                firestore.document("role_items/reviewer/items/bypass-$tag")
                    .set(mapOf("bypassed" to true)),
                10,
                TimeUnit.SECONDS
            )
            controller.toggleAdminBypass(false)
            assertFalse(controller.isAdminBypassActive.value)

            // 5. Sign out clears currentUser and revokes authenticated Firestore access.
            controller.signOut()
            assertNull(auth.currentUser)
            assertNull(controller.currentUser.value)
            assertEquals(AuthLens.Anon, controller.activeLens.value)
            assertFirestoreDenied {
                Tasks.await(
                    firestore.document("role_items/editor/items/after-signout-$tag")
                        .set(mapOf("blocked" to true)),
                    10,
                    TimeUnit.SECONDS
                )
            }
        } finally {
            controller.close()
            scope.cancel()
        }
    }

    private fun decodeJwtPayload(jwt: String): Map<String, Any?> {
        val parts = jwt.split(".")
        assertEquals(3, parts.size, "Expected 3-segment JWT, got ${parts.size} parts")
        val decodedBytes = Base64.getUrlDecoder().decode(parts[1])
        return JsonCodec.decodeMap(String(decodedBytes, Charsets.UTF_8))
    }

    private fun assertFirestoreDenied(block: () -> Unit) {
        try {
            block()
            throw AssertionError("Expected Firestore PERMISSION_DENIED, but operation succeeded")
        } catch (err: ExecutionException) {
            val cause = err.cause
            assertTrue(
                cause is FirebaseFirestoreException &&
                    cause.code == FirebaseFirestoreException.Code.PERMISSION_DENIED,
                "Expected PERMISSION_DENIED, got: $cause"
            )
        }
    }

    companion object {
        private const val PROJECT_ID = "demo-kotlin-live"
    }
}
