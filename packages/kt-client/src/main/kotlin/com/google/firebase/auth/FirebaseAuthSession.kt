package com.google.firebase.auth

import dev.pyric.auth.AuthLens
import dev.pyric.auth.BridgeAuthOperations
import dev.pyric.bridge.PyricBridgeClient
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch

internal class AuthBridgeSubscriptionBindings(
    private val scope: CoroutineScope,
    private val onRemoteLens: (AuthLens?) -> Unit,
    private val onAuthStateSnapshot: suspend (Map<String, Any?>?, Long) -> Unit,
    private val onIdTokenSnapshot: suspend (Map<String, Any?>?, Long) -> Unit
) {
    private val lock = Any()
    private var cleanups: List<() -> Unit> = emptyList()
    private var jobs: List<Job> = emptyList()
    private var completionHookRegistered = false

    fun stop() {
        val (prevCleanups, prevJobs) = synchronized(lock) {
            val pair = cleanups to jobs
            cleanups = emptyList()
            jobs = emptyList()
            pair
        }
        prevCleanups.forEach { runCatching { it() } }
        prevJobs.forEach { it.cancel() }
    }

    fun start(client: PyricBridgeClient) {
        // Register authState, idToken, and remoteLens synchronously before FirebaseAuth()
        // returns (D7). authState and idToken keep independent unlimited channels because
        // both suspend on auth.getIdTokenResult enrichment and order updates via wireSeq.
        val authSub = runCatching { client.openSequencedSubscription("authState") }.getOrNull()
        val idTokenSub = runCatching { client.openSequencedSubscription("idToken") }.getOrNull()
        val unregisterRemoteLens = client.addRemoteLensObserver { remoteLens ->
            onRemoteLens(if (remoteLens is AuthLens.AppSession) null else remoteLens)
        }
        val nextCleanups = buildList<() -> Unit> {
            add(unregisterRemoteLens)
            if (authSub != null) add { authSub.cancel() }
            if (idTokenSub != null) add { idTokenSub.cancel() }
        }
        val nextJobs = buildList {
            if (authSub != null) {
                add(scope.launch {
                    try {
                        for (snap in authSub.channel) {
                            @Suppress("UNCHECKED_CAST")
                            onAuthStateSnapshot(snap.value as? Map<String, Any?>, snap.wireSeq)
                        }
                    } catch (_: Throwable) {
                    } finally {
                        authSub.cancel()
                    }
                })
            }
            if (idTokenSub != null) {
                add(scope.launch {
                    try {
                        for (snap in idTokenSub.channel) {
                            @Suppress("UNCHECKED_CAST")
                            onIdTokenSnapshot(snap.value as? Map<String, Any?>, snap.wireSeq)
                        }
                    } catch (_: Throwable) {
                    } finally {
                        idTokenSub.cancel()
                    }
                })
            }
        }
        val registerCompletion = synchronized(lock) {
            cleanups = nextCleanups
            jobs = nextJobs
            if (!completionHookRegistered) {
                completionHookRegistered = true
                true
            } else {
                false
            }
        }
        if (registerCompletion) {
            scope.coroutineContext[Job]?.invokeOnCompletion { stop() }
        }
    }
}

internal suspend fun restoreAuthSession(
    auth: FirebaseAuth,
    sync: FirebaseAuthBridgeSync,
    uid: String,
    tenantId: String?
): FirebaseUser? {
    val uidBeforeRestore = auth.currentUser?.uid
    val sendNullTenant = (tenantId == null && auth.tenantId != null)
    try {
        val restored = BridgeAuthOperations.restorePortSessionSequenced(
            client = auth.bridgeClient,
            uid = uid,
            tenantId = tenantId,
            sendNullTenant = sendNullTenant
        )
        val raw = restored.data
        @Suppress("UNCHECKED_CAST")
        val userMap = when {
            raw == null -> null
            (raw["uid"] as? String)?.isNotEmpty() == true -> raw
            raw["user"] is Map<*, *> -> raw["user"] as Map<String, Any?>
            else -> null
        }
        val resolvedUid = userMap?.get("uid") as? String
        if (userMap == null || resolvedUid.isNullOrEmpty()) {
            return sync.applyRestoredSession(
                user = null,
                wireSeq = restored.wireSeq,
                uidBeforeRestore = uidBeforeRestore
            )
        }

        val tokenRes = try {
            BridgeAuthOperations.getIdTokenResultSequenced(auth.bridgeClient, forceRefresh = false)
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            null
        }

        @Suppress("UNCHECKED_CAST")
        val tokenClaims = tokenRes?.data?.get("claims") as? Map<String, Any?>
        val tokenSub = tokenClaims?.get("sub") as? String
        val tokenMatchesUser = tokenSub.isNullOrBlank() || tokenSub == resolvedUid

        @Suppress("UNCHECKED_CAST")
        val firebaseClaimMap = if (tokenMatchesUser) {
            tokenClaims?.get("firebase") as? Map<String, Any?>
        } else {
            null
        }
        val enrichedProvider = if (tokenMatchesUser) {
            (tokenRes?.data?.get("signInProvider") as? String)?.takeIf { it.isNotBlank() }
                ?: (firebaseClaimMap?.get("sign_in_provider") as? String)?.takeIf { it.isNotBlank() }
        } else {
            null
        }
        val explicitProvider = (userMap["signInProvider"] as? String)?.takeIf { it.isNotBlank() }
            ?: enrichedProvider

        val user = FirebaseUser(
            auth = auth,
            rawData = userMap,
            signInProviderOverride = explicitProvider
        )
        if (tokenMatchesUser && tokenClaims != null) {
            val extracted = FirebaseUser.extractCustomClaims(tokenClaims)
            if (extracted.isNotEmpty() || user.customClaims.isEmpty()) {
                user.customClaims = extracted
            }
        }

        val effectiveWireSeq = maxOf(restored.wireSeq, tokenRes?.wireSeq ?: 0L)
        return sync.applyRestoredSession(
            user = user,
            wireSeq = effectiveWireSeq,
            uidBeforeRestore = uidBeforeRestore
        )
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) {
        throw auth.wrapException(e)
    }
}
