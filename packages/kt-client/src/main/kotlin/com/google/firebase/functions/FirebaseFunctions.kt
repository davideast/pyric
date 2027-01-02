package com.google.firebase.functions

import com.google.android.gms.tasks.Task
import com.google.android.gms.tasks.TaskCompletionSource
import kotlinx.coroutines.tasks.await
import com.google.firebase.FirebaseApp
import com.google.firebase.appcheck.FirebaseAppCheck
import com.google.firebase.auth.FirebaseAuth
import dev.pyric.auth.AuthLens
import dev.pyric.codecs.JsonCodec
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.buffer
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.IOException
import java.io.InterruptedIOException
import java.net.URL
import java.util.Collections
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

class FirebaseFunctions internal constructor(
    val app: FirebaseApp,
    regionOrCustomDomain: String = FunctionsUrlResolver.DEFAULT_REGION,
    private val baseHttpClient: OkHttpClient = defaultHttpClient(),
    private val dispatcher: CoroutineDispatcher = Dispatchers.IO
) {
    private val scope = CoroutineScope(SupervisorJob() + dispatcher)
    private val disposed = AtomicBoolean(false)
    private val activeClosers: MutableSet<() -> Unit> =
        Collections.newSetFromMap(ConcurrentHashMap())
    internal val serializer = FunctionsSerializer()
    internal val isDisposed: Boolean
        get() = disposed.get() || app.isDeleted

    val region: String
    val customDomain: String?
    private val cacheKey: InstanceKey

    @Volatile
    private var emulatorOrigin: String? = null

    init {
        val parsed = FunctionsUrlResolver.parseRegionOrCustomDomain(regionOrCustomDomain)
        region = parsed.region
        customDomain = parsed.customDomain
        cacheKey = InstanceKey(app.name, region, customDomain)
    }

    fun useEmulator(host: String, port: Int) {
        check(!isDisposed) { DELETED_MESSAGE }
        emulatorOrigin = FunctionsUrlResolver.formatEmulatorOrigin(host, port)
    }

    @Deprecated("Use useEmulator(host, port) instead.")
    fun useFunctionsEmulator(origin: String) {
        check(!isDisposed) { DELETED_MESSAGE }
        emulatorOrigin = FunctionsUrlResolver.formatLegacyEmulatorOrigin(origin)
    }

    fun getHttpsCallable(name: String): HttpsCallableReference {
        return HttpsCallableReference(this, name, HttpsCallOptions())
    }

    fun getHttpsCallable(name: String, options: HttpsCallableOptions): HttpsCallableReference {
        return HttpsCallableReference(
            this,
            name,
            HttpsCallOptions(limitedUseAppCheckTokens = options.limitedUseAppCheckTokens)
        )
    }

    fun getHttpsCallableFromUrl(url: URL): HttpsCallableReference {
        return HttpsCallableReference(this, url, HttpsCallOptions())
    }

    fun getHttpsCallableFromUrl(url: URL, options: HttpsCallableOptions): HttpsCallableReference {
        return HttpsCallableReference(
            this,
            url,
            HttpsCallOptions(limitedUseAppCheckTokens = options.limitedUseAppCheckTokens)
        )
    }

    internal fun getURL(function: String): URL {
        val resolved = resolveNamedTarget(function)
        return URL(resolved.fetchUrl)
    }

    private fun currentGatewayOrigin(): String? =
        FunctionsUrlResolver.bridgeUrlToHttpOrigin(app.sharedBridgeClientUrlOrNull())
            ?: FunctionsUrlResolver.resolveDefaultGatewayOrigin()

    private fun resolveNamedTarget(name: String): ResolvedCallableTarget {
        val projectId = app.options.projectId.orEmpty()
        return FunctionsUrlResolver.resolveNamedTarget(
            projectId = projectId,
            region = region,
            customDomain = customDomain,
            name = name,
            gatewayOrigin = currentGatewayOrigin(),
            emulatorOrigin = emulatorOrigin
        )
    }

    private fun resolveUrlTarget(url: URL): ResolvedCallableTarget {
        val projectId = app.options.projectId.orEmpty()
        return FunctionsUrlResolver.resolveUrlTarget(
            projectId = projectId,
            region = region,
            url = url,
            gatewayOrigin = currentGatewayOrigin(),
            emulatorOrigin = emulatorOrigin
        )
    }

    private suspend fun buildContextHeaders(limitedUseAppCheckTokens: Boolean): Map<String, String> {
        val headers = LinkedHashMap<String, String>()

        val authToken = resolveAuthIdToken()
        if (!authToken.isNullOrEmpty()) {
            headers["Authorization"] = "Bearer $authToken"
        }

        val appCheckToken = resolveAppCheckToken(limitedUseAppCheckTokens)
        if (!appCheckToken.isNullOrEmpty()) {
            headers["X-Firebase-AppCheck"] = appCheckToken
        }

        return headers
    }

    private suspend fun resolveAuthIdToken(): String? {
        val auth = FirebaseAuth.existingInstanceOrNull(app) ?: return null
        if (auth.app !== app) return null
        val activeUser = when (val lens = auth.getEffectiveLens()) {
            is AuthLens.Anon, is AuthLens.Admin -> return null
            is AuthLens.AsUser -> {
                val user = auth.currentUser ?: return null
                if (user.uid != lens.uid) return null
                if (lens.tenant != null && user.tenantId != lens.tenant) return null
                user
            }
            is AuthLens.AppSession -> auth.currentUser ?: return null
        }
        return try {
            activeUser.getIdToken(false).await().token.takeIf { it.isNotEmpty() }
        } catch (e: CancellationException) {
            throw e
        } catch (_: Throwable) {
            null
        }
    }

    private suspend fun resolveAppCheckToken(limitedUse: Boolean): String? {
        val sharedProvider = app.appCheckTokenProvider ?: return null
        if (!limitedUse) {
            return try {
                sharedProvider.invoke()
            } catch (e: CancellationException) {
                throw e
            } catch (_: Throwable) {
                FirebaseAppCheck.APP_CHECK_PLACEHOLDER_TOKEN
            }
        }
        return try {
            FirebaseAppCheck.getInstance(app).getLimitedUseAppCheckToken().await().token
        } catch (e: CancellationException) {
            throw e
        } catch (e: Throwable) {
            if (e.message == FirebaseAppCheck.NO_PROVIDER_INSTALLED_MESSAGE) {
                null
            } else {
                FirebaseAppCheck.APP_CHECK_PLACEHOLDER_TOKEN
            }
        }
    }

    internal fun call(
        name: String,
        data: Any?,
        options: HttpsCallOptions
    ): Task<HttpsCallableResult> = executeCall({ resolveNamedTarget(name) }, data, options)

    internal fun call(
        url: URL,
        data: Any?,
        options: HttpsCallOptions
    ): Task<HttpsCallableResult> = executeCall({ resolveUrlTarget(url) }, data, options)

    private fun executeCall(
        resolveTarget: () -> ResolvedCallableTarget,
        data: Any?,
        options: HttpsCallOptions
    ): Task<HttpsCallableResult> {
        val tcs = TaskCompletionSource<HttpsCallableResult>()
        if (isDisposed) {
            tcs.setException(deletedException())
            return tcs.task
        }
        val encodedData = try {
            serializer.encode(data)
        } catch (e: Exception) {
            tcs.setException(e)
            return tcs.task
        }
        val target = try {
            resolveTarget()
        } catch (e: Exception) {
            tcs.setException(e)
            return tcs.task
        }

        val payloadJson = JsonCodec.encodeToString(mapOf("data" to encodedData))
        val timeoutMs = options.getTimeout()

        val job = scope.launch {
            try {
                if (isDisposed) throw deletedException()
                val headers = buildContextHeaders(options.limitedUseAppCheckTokens)
                if (isDisposed) throw deletedException()
                val reqBuilder = Request.Builder()
                    .url(target.fetchUrl)
                    .post(payloadJson.toRequestBody(JSON_MEDIA_TYPE))
                for ((k, v) in headers) {
                    reqBuilder.header(k, v)
                }

                val callClient = baseHttpClient.newBuilder()
                    .callTimeout(timeoutMs, TimeUnit.MILLISECONDS)
                    .connectTimeout(timeoutMs, TimeUnit.MILLISECONDS)
                    .readTimeout(timeoutMs, TimeUnit.MILLISECONDS)
                    .writeTimeout(timeoutMs, TimeUnit.MILLISECONDS)
                    .build()

                val httpCall = callClient.newCall(reqBuilder.build())
                val cancelCall: () -> Unit = {
                    tcs.trySetException(deletedException())
                    httpCall.cancel()
                }
                activeClosers.add(cancelCall)
                if (isDisposed) {
                    activeClosers.remove(cancelCall)
                    cancelCall()
                    return@launch
                }
                val result = try {
                    httpCall.execute().use { response ->
                        val rawBody = response.body?.string()
                        val statusCode = FirebaseFunctionsException.Code.fromHttpStatus(response.code)
                        val responseErr = FirebaseFunctionsException.fromResponse(statusCode, rawBody, serializer)
                        if (responseErr != null) throw responseErr
                        if (rawBody.isNullOrBlank()) throw internalException("Response is not valid JSON object.")
                        val parsed = try {
                            JsonCodec.decode(rawBody) as? Map<*, *>
                        } catch (e: IllegalArgumentException) {
                            throw internalException("Response is not valid JSON object.", e)
                        } ?: throw internalException("Response is not valid JSON object.")
                        val hasData = parsed.containsKey("data")
                        val hasResult = parsed.containsKey("result")
                        if (!hasData && !hasResult) throw internalException("Response is missing data field.")
                        val rawResult = if (hasData) parsed["data"] else parsed["result"]
                        HttpsCallableResult(decodeResponseValue(rawResult))
                    }
                } finally {
                    activeClosers.remove(cancelCall)
                }
                tcs.trySetResult(result)
            } catch (e: FirebaseFunctionsException) {
                tcs.trySetException(e)
            } catch (e: CancellationException) {
                tcs.trySetException(if (isDisposed) deletedException() else e)
            } catch (e: InterruptedIOException) {
                val err = if (isDisposed) deletedException() else {
                    FirebaseFunctionsException("DEADLINE_EXCEEDED", FirebaseFunctionsException.Code.DEADLINE_EXCEEDED, null, e)
                }
                tcs.trySetException(err)
            } catch (e: IOException) {
                val err = if (isDisposed) deletedException() else {
                    FirebaseFunctionsException("INTERNAL", FirebaseFunctionsException.Code.INTERNAL, null, e)
                }
                tcs.trySetException(err)
            } catch (e: Exception) {
                tcs.trySetException(e)
            }
        }
        job.invokeOnCompletion { cause ->
            if (cause is CancellationException) {
                tcs.trySetException(if (isDisposed) deletedException() else cause)
            }
        }
        return tcs.task
    }

    private fun decodeResponseValue(raw: Any?): Any? {
        return try {
            serializer.decode(raw)
        } catch (iae: IllegalArgumentException) {
            throw FirebaseFunctionsException(
                "Response contains an invalid value.",
                FirebaseFunctionsException.Code.INTERNAL,
                null,
                iae
            )
        }
    }

    internal fun stream(
        name: String,
        data: Any?,
        options: HttpsCallOptions
    ): Flow<StreamResponse> = executeStream({ resolveNamedTarget(name) }, data, options)

    internal fun stream(
        url: URL,
        data: Any?,
        options: HttpsCallOptions
    ): Flow<StreamResponse> = executeStream({ resolveUrlTarget(url) }, data, options)

    private fun executeStream(
        resolveTarget: () -> ResolvedCallableTarget,
        data: Any?,
        options: HttpsCallOptions
    ): Flow<StreamResponse> = callbackFlow {
        if (isDisposed) {
            close(deletedException())
            return@callbackFlow
        }
        val encodedData = serializer.encode(data)
        val target = resolveTarget()
        val payloadJson = JsonCodec.encodeToString(mapOf("data" to encodedData))
        val headers = buildContextHeaders(options.limitedUseAppCheckTokens)
        if (isDisposed) {
            close(deletedException())
            return@callbackFlow
        }

        val reqBuilder = Request.Builder()
            .url(target.fetchUrl)
            .post(payloadJson.toRequestBody(JSON_MEDIA_TYPE))
            .header("Accept", "text/event-stream")
        for ((k, v) in headers) {
            reqBuilder.header(k, v)
        }

        val streamClient = baseHttpClient.newBuilder()
            .callTimeout(0L, TimeUnit.MILLISECONDS)
            .readTimeout(0L, TimeUnit.MILLISECONDS)
            .connectTimeout(options.getTimeout(), TimeUnit.MILLISECONDS)
            .writeTimeout(options.getTimeout(), TimeUnit.MILLISECONDS)
            .build()

        val httpCall = streamClient.newCall(reqBuilder.build())
        val workerJob = launch(dispatcher) {
            try {
                httpCall.execute().use { response ->
                    if (response.code !in 200..299) {
                        val errBody = response.body?.string()
                        val code = FirebaseFunctionsException.Code.fromHttpStatus(response.code)
                        val mapped = FirebaseFunctionsException.fromResponse(code, errBody, serializer)
                            ?: FirebaseFunctionsException(code.name, code, null)
                        close(mapped)
                        return@use
                    }
                    val body = response.body
                    if (body == null) {
                        close(
                            FirebaseFunctionsException(
                                "Response body is missing.",
                                FirebaseFunctionsException.Code.INTERNAL,
                                null
                            )
                        )
                        return@use
                    }
                    body.charStream().buffered().use { reader ->
                        while (isActive) {
                            val rawLine = reader.readLine() ?: break
                            val trimmed = rawLine.trim()
                            if (!trimmed.startsWith("data:")) {
                                continue
                            }
                            val jsonPart = trimmed.removePrefix("data:").trim()
                            if (jsonPart.isEmpty()) {
                                continue
                            }
                            val parsed = runCatching { JsonCodec.decode(jsonPart) as? Map<*, *> }.getOrNull()
                                ?: continue
                            if (parsed.containsKey("error")) {
                                val streamErr = FirebaseFunctionsException.fromParsedErrorEnvelope(
                                    defaultCode = FirebaseFunctionsException.Code.INTERNAL,
                                    parsedBody = parsed,
                                    serializer = serializer
                                ) ?: FirebaseFunctionsException(
                                    "INTERNAL",
                                    FirebaseFunctionsException.Code.INTERNAL,
                                    null
                                )
                                close(streamErr)
                                return@use
                            }
                            if (parsed.containsKey("message")) {
                                val decodedChunk = decodeResponseValue(parsed["message"])
                                send(StreamResponse.Message(HttpsCallableResult(decodedChunk)))
                            }
                            if (parsed.containsKey("result")) {
                                val decodedFinal = decodeResponseValue(parsed["result"])
                                send(StreamResponse.Result(HttpsCallableResult(decodedFinal)))
                            }
                        }
                    }
                }
                close()
            } catch (e: FirebaseFunctionsException) {
                close(e)
            } catch (e: InterruptedIOException) {
                if (isActive && !httpCall.isCanceled()) {
                    close(
                        FirebaseFunctionsException(
                            "DEADLINE_EXCEEDED",
                            FirebaseFunctionsException.Code.DEADLINE_EXCEEDED,
                            null,
                            e
                        )
                    )
                } else {
                    close()
                }
            } catch (e: IOException) {
                if (isActive && !httpCall.isCanceled()) {
                    close(
                        FirebaseFunctionsException(
                            "INTERNAL",
                            FirebaseFunctionsException.Code.INTERNAL,
                            null,
                            e
                        )
                    )
                } else {
                    close()
                }
            } catch (e: Throwable) {
                close(e)
            }
        }

        val disposeCloser: () -> Unit = {
            close(deletedException())
            httpCall.cancel()
            workerJob.cancel()
        }
        activeClosers.add(disposeCloser)
        if (isDisposed) {
            disposeCloser()
        }

        awaitClose {
            activeClosers.remove(disposeCloser)
            httpCall.cancel()
            workerJob.cancel()
        }
    }.buffer(Channel.UNLIMITED).flowOn(dispatcher)

    internal fun dispose() {
        disposed.set(true)
        synchronized(registryLock) {
            if (instances[cacheKey] === this) {
                instances.remove(cacheKey)
            }
        }
        val snapshot = activeClosers.toList()
        activeClosers.clear()
        for (closer in snapshot) {
            runCatching { closer() }
        }
        scope.cancel()
    }

    companion object {
        private const val DELETED_MESSAGE = "Firebase Functions instance was deleted."
        private val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType()
        private val registryLock = Any()
        private val instances = HashMap<InstanceKey, FirebaseFunctions>()
        private val sharedHttpClient = OkHttpClient()

        private data class InstanceKey(val appName: String, val region: String, val customDomain: String?)

        private fun defaultHttpClient(): OkHttpClient = sharedHttpClient

        private fun deletedException(): FirebaseFunctionsException =
            FirebaseFunctionsException(DELETED_MESSAGE, FirebaseFunctionsException.Code.CANCELLED, null)

        private fun internalException(message: String, cause: Throwable? = null): FirebaseFunctionsException =
            FirebaseFunctionsException(message, FirebaseFunctionsException.Code.INTERNAL, null, cause)

        @JvmStatic
        fun getInstance(): FirebaseFunctions =
            getInstance(FirebaseApp.getInstance(), FunctionsUrlResolver.DEFAULT_REGION)

        @JvmStatic
        fun getInstance(app: FirebaseApp): FirebaseFunctions =
            getInstance(app, FunctionsUrlResolver.DEFAULT_REGION)

        @JvmStatic
        fun getInstance(regionOrCustomDomain: String): FirebaseFunctions =
            getInstance(FirebaseApp.getInstance(), regionOrCustomDomain)

        @JvmStatic
        fun getInstance(app: FirebaseApp, regionOrCustomDomain: String): FirebaseFunctions {
            val parsed = FunctionsUrlResolver.parseRegionOrCustomDomain(regionOrCustomDomain)
            val key = InstanceKey(app.name, parsed.region, parsed.customDomain)
            var evicted: FirebaseFunctions? = null
            val resolved = synchronized(registryLock) {
                check(!app.isDeleted) { "FirebaseApp '${app.name}' has been deleted." }
                val existing = instances[key]
                if (existing != null && existing.app === app && !existing.isDisposed) {
                    return@synchronized existing
                }
                if (existing != null) {
                    existing.disposed.set(true)
                    instances.remove(key)
                    evicted = existing
                }
                val created = FirebaseFunctions(app = app, regionOrCustomDomain = regionOrCustomDomain)
                instances[key] = created
                created
            }
            evicted?.dispose()
            return resolved
        }

        internal fun onAppDeleted(app: FirebaseApp) {
            val toDispose = ArrayList<FirebaseFunctions>()
            synchronized(registryLock) {
                val iterator = instances.entries.iterator()
                while (iterator.hasNext()) {
                    val entry = iterator.next()
                    if (entry.value.app === app) {
                        entry.value.disposed.set(true)
                        toDispose.add(entry.value)
                        iterator.remove()
                    }
                }
            }
            for (fn in toDispose) {
                fn.dispose()
            }
        }

        @JvmStatic
        fun clearInstancesForTest() {
            val snapshot = synchronized(registryLock) {
                val copy = instances.values.toList()
                for (fn in copy) {
                    fn.disposed.set(true)
                }
                instances.clear()
                copy
            }
            for (fn in snapshot) {
                fn.dispose()
            }
        }
    }
}
