package com.google.firebase

import com.google.firebase.ai.FirebaseAI
import com.google.firebase.appcheck.FirebaseAppCheck
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.crashlytics.FirebaseCrashlytics
import com.google.firebase.database.FirebaseDatabase
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.functions.FirebaseFunctions
import com.google.firebase.messaging.FirebaseMessaging
import com.google.firebase.storage.FirebaseStorage
import dev.pyric.bridge.PyricBridgeClient
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicBoolean

class FirebaseApp private constructor(
    val name: String,
    val options: FirebaseOptions
) {
    private val bridgeLock = Any()
    private val deleted = AtomicBoolean(false)
    private val bridgeObservers = CopyOnWriteArrayList<(PyricBridgeClient) -> Unit>()

    @Volatile
    private var sharedBridgeClient: PyricBridgeClient? = null

    @field:Volatile
    var isDataCollectionDefaultEnabled: Boolean = true
        set(value) {
            if (field == value) return
            field = value
            runCatching { FirebaseAppCheck.onDataCollectionDefaultChanged(this) }
        }

    @Volatile
    internal var appCheckTokenProvider: (suspend () -> String?)? = null

    internal val isDeleted: Boolean
        get() = deleted.get()

    internal fun bindBridgeClient(client: PyricBridgeClient): PyricBridgeClient {
        client.appCheckTokenProvider = { appCheckTokenProvider?.invoke() }
        return client
    }

    internal fun ownsSharedBridgeClient(client: PyricBridgeClient): Boolean =
        synchronized(bridgeLock) { sharedBridgeClient === client }

    internal fun clearSharedBridgeClientIfSame(client: PyricBridgeClient) {
        synchronized(bridgeLock) {
            if (sharedBridgeClient === client) {
                sharedBridgeClient = null
            }
        }
    }

    internal fun existingSharedBridgeClientOrNull(): PyricBridgeClient? =
        synchronized(bridgeLock) { sharedBridgeClient?.takeIf { !it.isDisposed } }

    internal fun sharedBridgeClientUrlOrNull(): String? =
        synchronized(bridgeLock) { sharedBridgeClient?.url }

    internal fun addBridgeObserver(observer: (PyricBridgeClient) -> Unit): () -> Unit {
        bridgeObservers.add(observer)
        return { bridgeObservers.remove(observer) }
    }

    internal fun getOrCreateBridgeClient(explicit: PyricBridgeClient? = null): PyricBridgeClient {
        synchronized(bridgeLock) {
            if (explicit != null) {
                val current = sharedBridgeClient
                if (current == null || current.isDisposed) {
                    sharedBridgeClient = explicit
                }
                return bindBridgeClient(explicit)
            }
            val existing = sharedBridgeClient
            if (existing != null && !existing.isDisposed) {
                return bindBridgeClient(existing)
            }
            val created = PyricBridgeClient.createDefault()
            sharedBridgeClient = created
            return bindBridgeClient(created)
        }
    }

    /**
     * Configures or repoints this app's shared [PyricBridgeClient] to the local Pyric sandbox
     * emulator at `ws(s)://<host>:<port>/__pyric/sandbox` and returns the active bridge client.
     */
    @JvmOverloads
    fun useEmulator(
        host: String,
        port: Int,
        sslEnabled: Boolean = false
    ): PyricBridgeClient {
        check(!deleted.get()) { "FirebaseApp '$name' has been deleted." }
        val targetUrl = formatEmulatorBridgeUrl(host, port, sslEnabled)
        var previous: PyricBridgeClient? = null
        val observersSnapshot: List<(PyricBridgeClient) -> Unit>
        val active = synchronized(bridgeLock) {
            val existing = sharedBridgeClient
            if (existing != null && !existing.isDisposed && existing.url == targetUrl) {
                return bindBridgeClient(existing)
            }
            val next = PyricBridgeClient(url = targetUrl)
            previous = existing
            sharedBridgeClient = next
            observersSnapshot = bridgeObservers.toList()
            bindBridgeClient(next)
        }
        previous?.terminate()
        for (observer in observersSnapshot) {
            runCatching { observer(active) }
        }
        return active
    }

    /**
     * Removes this [FirebaseApp] from the registry, disposes all registered per-app Firebase
     * service instances bound to it, and terminates its shared [PyricBridgeClient].
     */
    fun delete() {
        if (!deleted.compareAndSet(false, true)) {
            return
        }
        val removedFromRegistry = apps.remove(name, this)
        if (removedFromRegistry && name == DEFAULT_APP_NAME) {
            defaultAppDeleted = true
        }
        clearRegisteredServices()
        terminateSharedBridgeClient()
    }

    internal fun clearRegisteredServices() {
        runCatching { FirebaseAppCheck.onAppDeleted(this) }
        runCatching { FirebaseAuth.onAppDeleted(this) }
        runCatching { FirebaseCrashlytics.onAppDeleted(this) }
        runCatching { FirebaseAI.onAppDeleted(this) }
        runCatching { FirebaseFirestore.onAppDeleted(this) }
        runCatching { FirebaseDatabase.onAppDeleted(this) }
        runCatching { FirebaseStorage.onAppDeleted(this) }
        runCatching { FirebaseFunctions.onAppDeleted(this) }
        runCatching { FirebaseMessaging.onAppDeleted(this) }
    }

    internal fun terminateSharedBridgeClient() {
        appCheckTokenProvider = null
        bridgeObservers.clear()
        val existing = synchronized(bridgeLock) {
            val client = sharedBridgeClient
            sharedBridgeClient = null
            client
        }
        existing?.terminate()
    }

    companion object {
        const val DEFAULT_APP_NAME = "[DEFAULT]"
        internal const val DEFAULT_PLACEHOLDER_APPLICATION_ID = "dev.pyric.app"
        internal const val SANDBOX_BRIDGE_PATH = "/__pyric/sandbox"

        private val apps = ConcurrentHashMap<String, FirebaseApp>()

        @Volatile
        private var defaultAppDeleted: Boolean = false

        private fun defaultSandboxOptions(): FirebaseOptions =
            FirebaseOptions.Builder()
                .setProjectId("pyric-sandbox")
                .setApiKey("sandbox-api-key")
                .setApplicationId(DEFAULT_PLACEHOLDER_APPLICATION_ID)
                .build()

        internal fun formatEmulatorBridgeUrl(
            host: String,
            port: Int,
            sslEnabled: Boolean = false
        ): String {
            val trimmed = host.trim()
            require(trimmed.isNotEmpty()) { "Emulator host must not be empty." }
            require(port in 1..65535) { "Emulator port must be in 1..65535: $port" }
            val withoutScheme = trimmed.substringAfter("://", trimmed)
            val hostOnly = withoutScheme.substringBefore('/').trim()
            require(hostOnly.isNotEmpty()) { "Emulator host must not be empty." }
            val formattedHost = if (hostOnly.contains(':') && !hostOnly.startsWith("[")) {
                "[$hostOnly]"
            } else {
                hostOnly
            }
            val scheme = if (sslEnabled) "wss" else "ws"
            return "$scheme://$formattedHost:$port$SANDBOX_BRIDGE_PATH"
        }

        /**
         * Returns the `[DEFAULT]` [FirebaseApp].
         *
         * In pure-JVM tests that do not explicitly invoke [initializeApp] beforehand, this lazily
         * creates a default sandbox app on first access (unless `[DEFAULT]` was explicitly deleted
         * via [delete]). Standard Android startup checks (`if (FirebaseApp.getApps(context).isEmpty())`)
         * observe an empty app list prior to initialization so programmatic [FirebaseOptions] are
         * never skipped.
         */
        @JvmStatic
        fun getInstance(): FirebaseApp = getInstance(DEFAULT_APP_NAME)

        @JvmStatic
        fun getInstance(name: String): FirebaseApp {
            apps[name]?.let { return it }
            if (name == DEFAULT_APP_NAME && !defaultAppDeleted) {
                return apps.computeIfAbsent(DEFAULT_APP_NAME) {
                    FirebaseApp(DEFAULT_APP_NAME, defaultSandboxOptions())
                }
            }
            throw IllegalStateException(
                "Default FirebaseApp is not initialized in this process. Make sure to call FirebaseApp.initializeApp() first."
            )
        }

        @JvmStatic
        @Suppress("UNUSED_PARAMETER")
        fun initializeApp(context: Any): FirebaseApp {
            val existing = apps[DEFAULT_APP_NAME]
            if (existing != null) {
                return existing
            }
            return initializeApp(DEFAULT_APP_NAME, defaultSandboxOptions())
        }

        @JvmStatic
        fun initializeApp(options: FirebaseOptions): FirebaseApp =
            initializeApp(DEFAULT_APP_NAME, options)

        @JvmStatic
        @Suppress("UNUSED_PARAMETER")
        fun initializeApp(context: Any, options: FirebaseOptions): FirebaseApp =
            initializeApp(DEFAULT_APP_NAME, options)

        @JvmStatic
        @Suppress("UNUSED_PARAMETER")
        fun initializeApp(context: Any, options: FirebaseOptions, name: String): FirebaseApp =
            initializeApp(name, options)

        @JvmStatic
        fun initializeApp(name: String, options: FirebaseOptions): FirebaseApp {
            if (name == DEFAULT_APP_NAME) {
                defaultAppDeleted = false
            }
            val previous = apps.remove(name)
            if (previous != null) {
                previous.deleted.set(true)
                previous.clearRegisteredServices()
                previous.terminateSharedBridgeClient()
            } else {
                FirebaseAppCheck.onAppCleared(name)
            }
            val app = FirebaseApp(name, options)
            apps[name] = app
            return app
        }

        @JvmStatic
        fun getApps(): List<FirebaseApp> = apps.values.toList()

        @JvmStatic
        @Suppress("UNUSED_PARAMETER")
        fun getApps(context: Any): List<FirebaseApp> = getApps()

        @JvmStatic
        fun clearInstancesForTest() {
            val snapshot = apps.values.toList()
            apps.clear()
            defaultAppDeleted = false
            FirebaseAppCheck.clearInstancesForTest()
            for (app in snapshot) {
                app.deleted.set(true)
                app.clearRegisteredServices()
                app.terminateSharedBridgeClient()
            }
        }
    }
}

object Firebase

val Firebase.app: FirebaseApp
    get() = FirebaseApp.getInstance()

fun Firebase.app(name: String): FirebaseApp = FirebaseApp.getInstance(name)

fun Firebase.initialize(context: Any): FirebaseApp? = FirebaseApp.initializeApp(context)

fun Firebase.initialize(context: Any, options: FirebaseOptions): FirebaseApp =
    FirebaseApp.initializeApp(context, options)

fun Firebase.initialize(context: Any, options: FirebaseOptions, name: String): FirebaseApp =
    FirebaseApp.initializeApp(context, options, name)
