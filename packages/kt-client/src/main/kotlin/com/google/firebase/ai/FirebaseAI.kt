package com.google.firebase.ai

import com.google.firebase.Firebase
import com.google.firebase.FirebaseApp
import com.google.firebase.ai.type.Content
import com.google.firebase.ai.type.FirebaseAIException
import com.google.firebase.ai.type.GenerationConfig
import com.google.firebase.ai.type.GenerativeBackend as TypeGenerativeBackend
import com.google.firebase.ai.type.InferenceSource as TypeInferenceSource
import com.google.firebase.ai.type.InvalidStateException
import com.google.firebase.ai.type.RequestOptions
import com.google.firebase.ai.type.SafetySetting
import com.google.firebase.ai.type.Tool
import com.google.firebase.ai.type.ToolConfig
import com.google.firebase.app
import dev.pyric.bridge.BridgeTransportFactory
import dev.pyric.bridge.PyricBridgeClient
import kotlinx.coroutines.CompletableDeferred
import java.util.IdentityHashMap
import java.util.WeakHashMap
import java.util.concurrent.atomic.AtomicBoolean

/** Package-level alias so both `com.google.firebase.ai.type.GenerativeBackend` and `com.google.firebase.ai.GenerativeBackend` resolve. */
typealias GenerativeBackend = TypeGenerativeBackend

/** Package-level alias so both `com.google.firebase.ai.InferenceSource` and `com.google.firebase.ai.type.InferenceSource` resolve. */
typealias InferenceSource = TypeInferenceSource

/** Entry point for Firebase AI Logic (`com.google.firebase.ai`). */
class FirebaseAI internal constructor(
    val app: FirebaseApp,
    val backend: TypeGenerativeBackend,
    val useLimitedUseAppCheckTokens: Boolean = false,
    private val explicitBridgeClient: PyricBridgeClient? = null
) {
    private val disposed = AtomicBoolean(false)

    @Volatile
    private var disposedReason: String? = null

    internal val disposalSignal: CompletableDeferred<FirebaseAIException> = CompletableDeferred()

    init {
        if (explicitBridgeClient != null) {
            app.getOrCreateBridgeClient(explicitBridgeClient)
        }
    }

    internal val isDisposed: Boolean
        get() = disposed.get() || app.isDeleted

    internal fun markDisposed(reason: String): Boolean {
        if (disposed.compareAndSet(false, true)) {
            disposedReason = reason
            return true
        }
        return false
    }

    internal fun completeDisposal() {
        val reason = disposedReason ?: RESET_REASON
        disposalSignal.complete(InvalidStateException(reason))
    }

    internal fun requireUsable() {
        if (app.isDeleted) {
            throw InvalidStateException(deletedAppReason(app))
        }
        if (disposed.get()) {
            throw InvalidStateException(disposedReason ?: RESET_REASON)
        }
    }

    internal val bridgeClient: PyricBridgeClient
        get() {
            requireUsable()
            return resolveBridge(this, app, explicitBridgeClient)
        }

    /** Optional per-stream transport factory override used by unit tests to avoid real sockets. */
    internal var streamTransportFactory: BridgeTransportFactory? = null

    /** Instantiates a [GenerativeModel] configured against this [FirebaseAI] backend. */
    @JvmOverloads
    fun generativeModel(
        modelName: String,
        generationConfig: GenerationConfig? = null,
        safetySettings: List<SafetySetting>? = null,
        tools: List<Tool>? = null,
        toolConfig: ToolConfig? = null,
        systemInstruction: Content? = null,
        requestOptions: RequestOptions = RequestOptions()
    ): GenerativeModel {
        requireUsable()
        val normalized = backend.normalizeModelResource(modelName)
        return GenerativeModel(
            firebaseAI = this,
            modelName = modelName,
            normalizedModelName = normalized,
            generationConfig = generationConfig,
            safetySettings = safetySettings?.toList(),
            tools = tools?.toList(),
            toolConfig = toolConfig,
            systemInstruction = systemInstruction,
            requestOptions = requestOptions
        )
    }

    companion object {
        private const val RESET_REASON = "FirebaseAI instance has been reset."
        private const val DISPOSED_BRIDGE_REASON = "FirebaseAI bridge client has been terminated."

        private data class InstanceKey(
            val appName: String,
            val backend: TypeGenerativeBackend,
            val useLimitedUseAppCheckTokens: Boolean
        )

        private val registryLock = Any()
        private val instances = HashMap<InstanceKey, FirebaseAI>()
        private val trackedInstances = WeakHashMap<FirebaseAI, Boolean>()
        private val explicitAppBridges = IdentityHashMap<FirebaseApp, PyricBridgeClient>()
        private val ownedAppBridges = IdentityHashMap<FirebaseApp, PyricBridgeClient>()

        private fun deletedAppReason(app: FirebaseApp): String =
            "FirebaseApp '${app.name}' has been deleted."

        /** Default [FirebaseAI] instance for [FirebaseApp.getInstance] using [TypeGenerativeBackend.googleAI]. */
        @get:JvmName("defaultInstance")
        val instance: FirebaseAI
            get() = getInstance()

        /** Returns the [FirebaseAI] instance for the default [FirebaseApp] and Google AI backend. */
        @JvmStatic
        fun getInstance(): FirebaseAI =
            getInstance(FirebaseApp.getInstance(), TypeGenerativeBackend.googleAI(), false)

        /** Returns the [FirebaseAI] instance for [app] using the Google AI backend. */
        @JvmStatic
        fun getInstance(app: FirebaseApp): FirebaseAI =
            getInstance(app, TypeGenerativeBackend.googleAI(), false)

        /** Returns the [FirebaseAI] instance for [backend] on the default [FirebaseApp]. */
        @JvmStatic
        fun getInstance(backend: TypeGenerativeBackend): FirebaseAI =
            getInstance(FirebaseApp.getInstance(), backend, false)

        /** Returns the [FirebaseAI] instance for [backend] and [useLimitedUseAppCheckTokens] on the default [FirebaseApp]. */
        @JvmStatic
        fun getInstance(
            backend: TypeGenerativeBackend,
            useLimitedUseAppCheckTokens: Boolean
        ): FirebaseAI =
            getInstance(FirebaseApp.getInstance(), backend, useLimitedUseAppCheckTokens)

        /** Returns the [FirebaseAI] instance for [app] and [backend]. */
        @JvmStatic
        fun getInstance(app: FirebaseApp, backend: TypeGenerativeBackend): FirebaseAI =
            getInstance(app, backend, false)

        /** Returns the [FirebaseAI] instance for [app], [backend], and [useLimitedUseAppCheckTokens]. */
        @JvmStatic
        fun getInstance(
            app: FirebaseApp,
            backend: TypeGenerativeBackend,
            useLimitedUseAppCheckTokens: Boolean
        ): FirebaseAI = getOrCreateInstance(
            app = app,
            backend = backend,
            useLimitedUseAppCheckTokens = useLimitedUseAppCheckTokens,
            explicitBridge = null
        )

        /** Returns or binds a [FirebaseAI] instance using an explicit [PyricBridgeClient]. */
        @JvmStatic
        @JvmOverloads
        fun getInstance(
            app: FirebaseApp = FirebaseApp.getInstance(),
            bridgeClient: PyricBridgeClient,
            backend: TypeGenerativeBackend = TypeGenerativeBackend.googleAI(),
            useLimitedUseAppCheckTokens: Boolean = false
        ): FirebaseAI = getOrCreateInstance(
            app = app,
            backend = backend,
            useLimitedUseAppCheckTokens = useLimitedUseAppCheckTokens,
            explicitBridge = bridgeClient
        )

        private fun resolveAiOverrideUrl(): String? {
            val sysProp = System.getProperty("pyric.ai.bridge.url")?.trim()
            if (!sysProp.isNullOrEmpty()) return sysProp
            val liveAiEnv = System.getenv("PYRIC_LIVE_AI_BRIDGE_URL")?.trim()
            if (!liveAiEnv.isNullOrEmpty()) return liveAiEnv
            return null
        }

        private fun resolveBridge(
            owner: FirebaseAI,
            app: FirebaseApp,
            explicitBridge: PyricBridgeClient?
        ): PyricBridgeClient {
            var staleOwned: PyricBridgeClient? = null
            val resolved = synchronized(registryLock) {
                owner.requireUsable()
                if (explicitBridge != null) {
                    if (explicitBridge.isDisposed) {
                        throw InvalidStateException(DISPOSED_BRIDGE_REASON)
                    }
                    explicitAppBridges[app] = explicitBridge
                    return@synchronized app.getOrCreateBridgeClient(explicitBridge)
                }
                val explicitCached = explicitAppBridges[app]
                if (explicitCached != null) {
                    if (!explicitCached.isDisposed) {
                        return@synchronized app.getOrCreateBridgeClient(explicitCached)
                    }
                    explicitAppBridges.remove(app)
                }
                val aiOverrideUrl = resolveAiOverrideUrl()
                val existingOwned = ownedAppBridges[app]
                if (existingOwned != null) {
                    val matchesOverride = aiOverrideUrl != null && existingOwned.url == aiOverrideUrl
                    if (!existingOwned.isDisposed && matchesOverride) {
                        return@synchronized app.getOrCreateBridgeClient(existingOwned)
                    }
                    ownedAppBridges.remove(app)
                    app.clearSharedBridgeClientIfSame(existingOwned)
                    if (!existingOwned.isDisposed) {
                        staleOwned = existingOwned
                    }
                }
                val appBridge = app.existingSharedBridgeClientOrNull()
                if (appBridge != null && (aiOverrideUrl == null || appBridge.url == aiOverrideUrl)) {
                    return@synchronized app.bindBridgeClient(appBridge)
                }
                if (aiOverrideUrl != null) {
                    val created = PyricBridgeClient(url = aiOverrideUrl)
                    ownedAppBridges[app] = created
                    return@synchronized app.getOrCreateBridgeClient(created)
                }
                app.getOrCreateBridgeClient()
            }
            if (staleOwned != null) {
                runCatching { staleOwned!!.terminate() }
            }
            return resolved
        }

        private fun getOrCreateInstance(
            app: FirebaseApp,
            backend: TypeGenerativeBackend,
            useLimitedUseAppCheckTokens: Boolean,
            explicitBridge: PyricBridgeClient?
        ): FirebaseAI {
            var evictedToComplete: FirebaseAI? = null
            val result = synchronized(registryLock) {
                check(!app.isDeleted) { deletedAppReason(app) }
                if (explicitBridge != null) {
                    check(!explicitBridge.isDisposed) { "PyricBridgeClient is disposed." }
                }
                val key = InstanceKey(app.name, backend, useLimitedUseAppCheckTokens)
                val existing = instances[key]
                val matchesBridge = explicitBridge == null || existing?.explicitBridgeClient === explicitBridge
                val existingBridgeDisposed = existing?.explicitBridgeClient?.isDisposed == true
                if (
                    existing != null &&
                    existing.app === app &&
                    !existing.isDisposed &&
                    !existingBridgeDisposed &&
                    matchesBridge
                ) {
                    return@synchronized existing
                }
                if (existing != null) {
                    instances.remove(key)
                    if (existing.app !== app || existingBridgeDisposed) {
                        trackedInstances.remove(existing)
                        val reason = when {
                            existing.app.isDeleted -> deletedAppReason(existing.app)
                            existingBridgeDisposed -> DISPOSED_BRIDGE_REASON
                            else -> RESET_REASON
                        }
                        if (existing.markDisposed(reason)) {
                            evictedToComplete = existing
                        }
                    }
                }
                if (explicitBridge != null) {
                    explicitAppBridges[app] = explicitBridge
                }
                val created = FirebaseAI(
                    app = app,
                    backend = backend,
                    useLimitedUseAppCheckTokens = useLimitedUseAppCheckTokens,
                    explicitBridgeClient = explicitBridge
                )
                instances[key] = created
                trackedInstances[created] = true
                created
            }
            evictedToComplete?.completeDisposal()
            return result
        }

        internal fun onAppDeleted(app: FirebaseApp) {
            val reason = deletedAppReason(app)
            val evicted = ArrayList<FirebaseAI>()
            val ownedToClose: PyricBridgeClient?
            synchronized(registryLock) {
                val iterator = instances.entries.iterator()
                while (iterator.hasNext()) {
                    val entry = iterator.next()
                    if (entry.value.app === app) {
                        if (entry.value.markDisposed(reason)) {
                            evicted.add(entry.value)
                        }
                        iterator.remove()
                    }
                }
                val trackedIter = trackedInstances.keys.iterator()
                while (trackedIter.hasNext()) {
                    val candidate = trackedIter.next()
                    if (candidate.app === app) {
                        if (candidate.markDisposed(reason)) {
                            evicted.add(candidate)
                        }
                        trackedIter.remove()
                    }
                }
                explicitAppBridges.remove(app)
                ownedToClose = ownedAppBridges.remove(app)
                if (ownedToClose != null) {
                    app.clearSharedBridgeClientIfSame(ownedToClose)
                }
            }
            for (item in evicted) {
                item.completeDisposal()
            }
            if (ownedToClose != null) {
                runCatching { ownedToClose.terminate() }
            }
        }

        /** Clears cached [FirebaseAI] instances and terminates any standalone bridges created here. */
        @JvmStatic
        fun reset() {
            val evicted = ArrayList<FirebaseAI>()
            val bridgesToClose = ArrayList<PyricBridgeClient>()
            synchronized(registryLock) {
                for (item in instances.values) {
                    if (item.markDisposed(RESET_REASON)) {
                        evicted.add(item)
                    }
                }
                instances.clear()
                for (item in trackedInstances.keys) {
                    if (item.markDisposed(RESET_REASON)) {
                        evicted.add(item)
                    }
                }
                trackedInstances.clear()
                explicitAppBridges.clear()
                for ((ownerApp, bridge) in ownedAppBridges) {
                    ownerApp.clearSharedBridgeClientIfSame(bridge)
                    bridgesToClose.add(bridge)
                }
                ownedAppBridges.clear()
            }
            for (item in evicted) {
                item.completeDisposal()
            }
            for (bridge in bridgesToClose) {
                runCatching { bridge.terminate() }
            }
        }

        /** Alias matching other `packages/kt-client` services for test teardown. */
        @JvmStatic
        fun clearInstancesForTest() = reset()
    }
}

/** Default [FirebaseAI] instance for [Firebase.app] using [TypeGenerativeBackend.googleAI]. */
val Firebase.ai: FirebaseAI
    get() = FirebaseAI.instance

/** Returns the [FirebaseAI] instance for [app] and [backend]. */
fun Firebase.ai(
    app: FirebaseApp = Firebase.app,
    backend: TypeGenerativeBackend = TypeGenerativeBackend.googleAI()
): FirebaseAI = FirebaseAI.getInstance(app, backend)

/** Returns the [FirebaseAI] instance for [app], [backend], and [useLimitedUseAppCheckTokens]. */
fun Firebase.ai(
    app: FirebaseApp = Firebase.app,
    backend: TypeGenerativeBackend = TypeGenerativeBackend.googleAI(),
    useLimitedUseAppCheckTokens: Boolean
): FirebaseAI = FirebaseAI.getInstance(app, backend, useLimitedUseAppCheckTokens)
