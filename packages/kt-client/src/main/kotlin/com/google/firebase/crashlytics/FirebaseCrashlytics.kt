package com.google.firebase.crashlytics

import com.google.android.gms.tasks.Task
import com.google.android.gms.tasks.TaskCompletionSource
import com.google.android.gms.tasks.Tasks
import com.google.firebase.FirebaseApp
import dev.pyric.bridge.PyricBridgeClient
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.io.PrintWriter
import java.io.StringWriter
import java.util.ArrayDeque
import java.util.IdentityHashMap
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean

class FirebaseCrashlytics internal constructor(
    val app: FirebaseApp,
    private val explicitBridgeClient: PyricBridgeClient? = null,
    dispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val clockMillis: () -> Long = { System.currentTimeMillis() }
) {
    @OptIn(ExperimentalCoroutinesApi::class)
    private val serialDispatcher = dispatcher.limitedParallelism(1)
    private val scope = CoroutineScope(SupervisorJob() + serialDispatcher)
    // limitedParallelism(1) only caps active threads, not suspended coroutines;
    // opMutex keeps bridgeClient.op calls strictly FIFO across suspensions such
    // as App Check token attachment so flush() and recordError never overtake
    // earlier state mutations.
    private val opMutex = Mutex()
    private val stateLock = Any()

    private var collectionOverride: Boolean? = null
    private val sessionCustomKeys = LinkedHashMap<String, Any>()
    private val breadcrumbs = ArrayDeque<BreadcrumbEntry>()

    @Volatile
    private var previousExecutionCrashed: Boolean = false
    private val closed = AtomicBoolean(false)

    @Volatile
    private var overrideBridgeClient: PyricBridgeClient? = null

    val bridgeClient: PyricBridgeClient
        get() = overrideBridgeClient ?: explicitBridgeClient ?: app.getOrCreateBridgeClient()

    internal val wireAppId: String?
        get() = resolveWireAppId(app)

    init {
        if (explicitBridgeClient != null) {
            app.getOrCreateBridgeClient(explicitBridgeClient)
        }
    }

    /**
     * Routes this [FirebaseCrashlytics] instance to the local Pyric sandbox emulator at
     * `ws(s)://<host>:<port>/__pyric/sandbox`, delegating to [FirebaseApp.useEmulator]
     * when bound to the shared app bridge.
     */
    @JvmOverloads
    fun useEmulator(host: String, port: Int, sslEnabled: Boolean = false) {
        if (explicitBridgeClient == null) {
            app.useEmulator(host, port, sslEnabled)
            return
        }
        val targetUrl = FirebaseApp.formatEmulatorBridgeUrl(host, port, sslEnabled)
        val dedicated = PyricBridgeClient(url = targetUrl)
        val stale = synchronized(stateLock) {
            val prev = overrideBridgeClient
            overrideBridgeClient = dedicated
            prev
        }
        stale?.terminate()
    }

    private data class BreadcrumbEntry(
        val message: String,
        val timestampMs: Long
    ) {
        fun toWireMap(): Map<String, Any?> = mapOf(
            "message" to message,
            "timestampMs" to timestampMs
        )
    }

    fun isCrashlyticsCollectionEnabled(): Boolean = synchronized(stateLock) {
        collectionOverride ?: app.isDataCollectionDefaultEnabled
    }

    fun setCrashlyticsCollectionEnabled(enabled: Boolean) {
        applyCollectionEnabled(enabled)
    }

    fun setCrashlyticsCollectionEnabled(enabled: Boolean?) {
        applyCollectionEnabled(enabled)
    }

    private fun applyCollectionEnabled(enabled: Boolean?) {
        synchronized(stateLock) {
            collectionOverride = enabled
            enqueueOpLocked {
                val params = baseParams()
                // Send explicit boolean or null override matching shared contract { appId?, enabled: boolean | null }
                params["enabled"] = enabled
                bridgeClient.op("crashlytics.setCollectionEnabled", params)
            }
        }
    }

    fun log(message: String) {
        val ts = clockMillis()
        synchronized(stateLock) {
            if (breadcrumbs.size >= MAX_BREADCRUMBS) {
                breadcrumbs.removeFirst()
            }
            breadcrumbs.addLast(BreadcrumbEntry(message = message, timestampMs = ts))
            enqueueOpLocked {
                val params = baseParams()
                params["message"] = message
                params["timestampMs"] = ts
                bridgeClient.op("crashlytics.log", params)
            }
        }
    }

    fun setUserId(identifier: String) {
        synchronized(stateLock) {
            enqueueOpLocked {
                val params = baseParams()
                params["userId"] = identifier
                bridgeClient.op("crashlytics.setUserId", params)
            }
        }
    }

    fun setCustomKey(key: String, value: Boolean) {
        putSingleCustomKey(key, value)
    }

    fun setCustomKey(key: String, value: Double) {
        putSingleCustomKey(key, CustomKeysAndValues.Builder.normalizeFiniteDouble(value))
    }

    fun setCustomKey(key: String, value: Float) {
        putSingleCustomKey(key, CustomKeysAndValues.Builder.normalizeFiniteFloat(value))
    }

    fun setCustomKey(key: String, value: Int) {
        putSingleCustomKey(key, value)
    }

    fun setCustomKey(key: String, value: Long) {
        putSingleCustomKey(key, value)
    }

    fun setCustomKey(key: String, value: String) {
        putSingleCustomKey(key, value)
    }

    private fun putSingleCustomKey(key: String, value: Any) {
        synchronized(stateLock) {
            sessionCustomKeys[key] = value
            dispatchCustomKeysLocked(mapOf(key to value))
        }
    }

    fun setCustomKeys(keysAndValues: CustomKeysAndValues) {
        if (keysAndValues.keysAndValues.isEmpty()) {
            return
        }
        val snapshot = LinkedHashMap(keysAndValues.keysAndValues)
        synchronized(stateLock) {
            sessionCustomKeys.putAll(snapshot)
            dispatchCustomKeysLocked(snapshot)
        }
    }

    private fun dispatchCustomKeysLocked(keys: Map<String, Any>) {
        enqueueOpLocked {
            val params = baseParams()
            params["keys"] = LinkedHashMap<String, Any?>(keys)
            bridgeClient.op("crashlytics.setCustomKeys", params)
        }
    }

    fun recordException(throwable: Throwable) {
        enqueueExceptionReport(throwable, extraKeys = emptyMap(), fatal = false)
    }

    fun recordException(throwable: Throwable, keysAndValues: CustomKeysAndValues) {
        enqueueExceptionReport(throwable, extraKeys = keysAndValues.keysAndValues, fatal = false)
    }

    @JvmOverloads
    fun recordException(
        throwable: Throwable,
        isFatal: Boolean,
        keysAndValues: CustomKeysAndValues? = null
    ) {
        enqueueExceptionReport(
            throwable = throwable,
            extraKeys = keysAndValues?.keysAndValues ?: emptyMap(),
            fatal = isFatal
        )
    }

    @JvmOverloads
    fun recordFatalException(
        throwable: Throwable,
        keysAndValues: CustomKeysAndValues? = null
    ) {
        enqueueExceptionReport(
            throwable = throwable,
            extraKeys = keysAndValues?.keysAndValues ?: emptyMap(),
            fatal = true
        )
    }

    private fun enqueueExceptionReport(
        throwable: Throwable,
        extraKeys: Map<String, Any>,
        fatal: Boolean
    ) {
        val ts = clockMillis()
        val errorName = throwable.javaClass.name
        val errorMessage = throwable.message ?: errorName
        val stackString = formatStackTrace(throwable)
        val causeSummary = formatCauseChain(throwable.cause, owner = throwable)
        val extraSnapshot = if (extraKeys.isEmpty()) emptyMap() else LinkedHashMap(extraKeys)

        synchronized(stateLock) {
            if (closed.get()) {
                return
            }
            if (fatal) {
                previousExecutionCrashed = true
            }
            val enabledNow = collectionOverride ?: app.isDataCollectionDefaultEnabled
            val mergedAttributes = LinkedHashMap<String, Any?>()
            mergedAttributes.putAll(sessionCustomKeys)
            mergedAttributes.putAll(extraSnapshot)
            val breadcrumbSnapshot = breadcrumbs.map { it.toWireMap() }

            enqueueOpLocked {
                val params = baseParams()
                params["name"] = errorName
                params["message"] = errorMessage
                params["stack"] = stackString
                if (causeSummary != null) {
                    params["cause"] = causeSummary
                }
                params["fatal"] = fatal
                if (mergedAttributes.isNotEmpty()) {
                    params["attributes"] = mergedAttributes
                }
                if (breadcrumbSnapshot.isNotEmpty()) {
                    params["breadcrumbs"] = breadcrumbSnapshot
                }
                params["timestampMs"] = ts
                params["sdkPlatform"] = SDK_PLATFORM_ANDROID
                params["deferred"] = !enabledNow
                bridgeClient.op("crashlytics.recordError", params)
            }
        }
    }

    fun checkForUnsentReports(): Task<Boolean> = launchTask {
        val raw = bridgeClient.op("crashlytics.checkForUnsentReports", baseParams()) as? Map<*, *>
        (raw?.get("hasUnsentReports") as? Boolean)
            ?: (((raw?.get("count") as? Number)?.toInt() ?: 0) > 0)
    }

    fun sendUnsentReports() {
        synchronized(stateLock) {
            enqueueOpLocked {
                bridgeClient.op("crashlytics.sendUnsentReports", baseParams())
            }
        }
    }

    fun deleteUnsentReports() {
        synchronized(stateLock) {
            enqueueOpLocked {
                bridgeClient.op("crashlytics.deleteUnsentReports", baseParams())
            }
        }
    }

    fun didCrashOnPreviousExecution(): Boolean = previousExecutionCrashed

    @JvmOverloads
    fun simulatePreviousCrashForTesting(didCrash: Boolean = true) {
        previousExecutionCrashed = didCrash
    }

    @JvmOverloads
    fun simulatePreviousCrashForTest(didCrash: Boolean = true) {
        simulatePreviousCrashForTesting(didCrash)
    }

    fun flush(): Task<Void?> = launchTask {
        bridgeClient.op("crashlytics.flush", baseParams())
        null
    }

    fun getState(): Task<Map<String, Any?>> = launchTask {
        @Suppress("UNCHECKED_CAST")
        val raw = (bridgeClient.op("crashlytics.getState", baseParams()) as? Map<String, Any?>)
            ?: emptyMap()
        val remoteDidCrash = raw["didCrashOnPreviousExecution"] as? Boolean
        if (remoteDidCrash != null) {
            previousExecutionCrashed = remoteDidCrash
        }
        raw
    }

    private fun enqueueOpLocked(block: suspend () -> Unit) {
        if (closed.get()) {
            return
        }
        scope.launch {
            opMutex.withLock {
                try {
                    block()
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    // Fire-and-forget telemetry failures must not abort subsequent ops.
                }
            }
        }
    }

    private fun <T> launchTask(block: suspend () -> T): Task<T> {
        val tcs = TaskCompletionSource<T>()
        val job = synchronized(stateLock) {
            if (closed.get()) {
                return Tasks.forException(IllegalStateException(CLOSED_MESSAGE))
            }
            scope.launch {
                try {
                    val result = opMutex.withLock { block() }
                    tcs.trySetResult(result)
                } catch (e: CancellationException) {
                    tcs.trySetException(IllegalStateException(CLOSED_MESSAGE, e))
                } catch (e: Exception) {
                    tcs.trySetException(e)
                }
            }
        }
        job.invokeOnCompletion { cause ->
            if (cause is CancellationException) {
                tcs.trySetException(IllegalStateException(CLOSED_MESSAGE, cause))
            } else if (cause != null) {
                tcs.trySetException((cause as? Exception) ?: RuntimeException(cause))
            }
        }
        return tcs.task
    }

    private fun baseParams(): LinkedHashMap<String, Any?> {
        val map = LinkedHashMap<String, Any?>()
        val id = wireAppId
        if (id != null) {
            map["appId"] = id
        }
        return map
    }

    fun close() {
        val owned = synchronized(stateLock) {
            closed.set(true)
            val prev = overrideBridgeClient
            overrideBridgeClient = null
            prev
        }
        owned?.terminate()
        scope.cancel()
    }

    companion object {
        private const val CLOSED_MESSAGE: String = "FirebaseCrashlytics instance has been closed."
        internal const val SDK_PLATFORM_ANDROID: String = "android"
        internal const val MAX_BREADCRUMBS: Int = 64
        private const val MAX_CAUSE_DEPTH: Int = 16

        private val instances = ConcurrentHashMap<String, FirebaseCrashlytics>()

        @JvmStatic
        @Synchronized
        fun getInstance(): FirebaseCrashlytics = getInstance(FirebaseApp.getInstance())

        @JvmStatic
        @Synchronized
        fun getInstance(app: FirebaseApp): FirebaseCrashlytics {
            val existing = instances[app.name]
            if (existing != null && existing.app === app) {
                return existing
            }
            existing?.close()
            val created = FirebaseCrashlytics(app = app)
            instances[app.name] = created
            return created
        }

        @JvmStatic
        @Synchronized
        internal fun getInstance(
            app: FirebaseApp,
            bridgeClient: PyricBridgeClient
        ): FirebaseCrashlytics {
            val existing = instances[app.name]
            if (existing != null && existing.app === app && existing.bridgeClient === bridgeClient) {
                return existing
            }
            existing?.close()
            val created = FirebaseCrashlytics(app = app, explicitBridgeClient = bridgeClient)
            instances[app.name] = created
            return created
        }

        internal fun resolveWireAppId(app: FirebaseApp): String? {
            if (app.name != FirebaseApp.DEFAULT_APP_NAME) {
                return app.name
            }
            val configured = app.options.applicationId.trim()
            if (configured.isNotEmpty() && configured != FirebaseApp.DEFAULT_PLACEHOLDER_APPLICATION_ID) {
                return configured
            }
            return null
        }

        @Synchronized
        internal fun onAppDeleted(app: FirebaseApp) {
            val existing = instances[app.name]
            if (existing != null && existing.app === app) {
                instances.remove(app.name, existing)
                existing.close()
            }
        }

        @JvmStatic
        @Synchronized
        fun clearInstancesForTest() {
            for (instance in instances.values) {
                instance.close()
            }
            instances.clear()
        }

        internal fun formatStackTrace(throwable: Throwable): String {
            val sw = StringWriter()
            PrintWriter(sw).use { pw ->
                throwable.printStackTrace(pw)
            }
            return sw.toString().trimEnd()
        }

        internal fun formatCauseChain(
            rootCause: Throwable?,
            owner: Throwable? = null
        ): String? {
            if (rootCause == null) {
                return null
            }
            val seen = IdentityHashMap<Throwable, Boolean>()
            if (owner != null) {
                seen[owner] = true
            }
            val parts = ArrayList<String>()
            var current: Throwable? = rootCause
            var depth = 0
            while (current != null) {
                if (seen.put(current, true) != null) {
                    parts.add("[CIRCULAR REFERENCE: ${current.javaClass.name}]")
                    break
                }
                if (depth >= MAX_CAUSE_DEPTH) {
                    break
                }
                val msg = current.message
                if (msg.isNullOrEmpty()) {
                    parts.add(current.javaClass.name)
                } else {
                    parts.add("${current.javaClass.name}: $msg")
                }
                current = current.cause
                depth += 1
            }
            return parts.joinToString(" <- ")
        }
    }
}
