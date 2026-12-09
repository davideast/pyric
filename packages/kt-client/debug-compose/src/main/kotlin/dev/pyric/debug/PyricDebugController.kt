package dev.pyric.debug

import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.auth.FirebaseUser
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.FirebaseFirestoreException
import com.google.firebase.firestore.ListenerRegistration
import dev.pyric.auth.AuthLens
import dev.pyric.auth.BridgeAuthOperations
import dev.pyric.bridge.PyricBridgeClient
import dev.pyric.debug.model.PyricLocalSignInException
import dev.pyric.debug.model.RulesDenialContext
import dev.pyric.debug.model.RulesDenialRecord
import dev.pyric.debug.model.SandboxUser
import dev.pyric.debug.model.SandboxUserDraft
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

enum class DebugTab {
    IDENTITY,
    RULES_DENIALS
}

class PyricDebugController(
    val auth: FirebaseAuth,
    val firestore: FirebaseFirestore? = null,
    val bridgeClient: PyricBridgeClient = auth.bridgeClient,
    scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
) {
    private val controllerJob = SupervisorJob(scope.coroutineContext[Job])
    private val controllerScope = CoroutineScope(scope.coroutineContext + controllerJob)
    private val refreshMutex = Mutex()
    private val sessionMutex = Mutex()

    private val _users = MutableStateFlow<List<SandboxUser>>(emptyList())
    val users: StateFlow<List<SandboxUser>> = _users.asStateFlow()

    private val _isLoadingUsers = MutableStateFlow(false)
    val isLoadingUsers: StateFlow<Boolean> = _isLoadingUsers.asStateFlow()

    private val _userSearchQuery = MutableStateFlow("")
    val userSearchQuery: StateFlow<String> = _userSearchQuery.asStateFlow()

    val filteredUsers: StateFlow<List<SandboxUser>> = combine(
        _users,
        _userSearchQuery
    ) { userList, query ->
        PyricDebugCopy.filterUsers(userList, query)
    }.stateIn(controllerScope, SharingStarted.Eagerly, emptyList())

    val currentUser: StateFlow<FirebaseUser?> = auth.authStateFlow()

    private val _activeLens = MutableStateFlow<AuthLens>(auth.getEffectiveLens())
    val activeLens: StateFlow<AuthLens> = _activeLens.asStateFlow()

    private val _isAdminBypassActive = MutableStateFlow(auth.getEffectiveLens() is AuthLens.Admin)
    val isAdminBypassActive: StateFlow<Boolean> = _isAdminBypassActive.asStateFlow()

    private val _hasRulesLensOverride = MutableStateFlow(auth.lensOverrideFlow.value != null)
    val hasRulesLensOverride: StateFlow<Boolean> = _hasRulesLensOverride.asStateFlow()

    private val _isSignInSheetVisible = MutableStateFlow(false)
    val isSignInSheetVisible: StateFlow<Boolean> = _isSignInSheetVisible.asStateFlow()

    private val _isSessionBusy = MutableStateFlow(false)
    val isSessionBusy: StateFlow<Boolean> = _isSessionBusy.asStateFlow()

    private val _sessionError = MutableStateFlow<String?>(null)
    val sessionError: StateFlow<String?> = _sessionError.asStateFlow()

    private val _denials = MutableStateFlow<List<RulesDenialRecord>>(emptyList())
    val denials: StateFlow<List<RulesDenialRecord>> = _denials.asStateFlow()

    val unviewedDenialsCount: StateFlow<Int> = _denials.map { list ->
        list.count { !it.isViewed }
    }.stateIn(controllerScope, SharingStarted.Eagerly, 0)

    private val _isSheetVisible = MutableStateFlow(false)
    val isSheetVisible: StateFlow<Boolean> = _isSheetVisible.asStateFlow()

    private val _selectedTab = MutableStateFlow(DebugTab.IDENTITY)
    val selectedTab: StateFlow<DebugTab> = _selectedTab.asStateFlow()

    private val denialListenerRegistration: ListenerRegistration?

    init {
        controllerScope.launch(start = CoroutineStart.UNDISPATCHED) {
            auth.authLensFlow.collect { lens ->
                _activeLens.value = lens
                _isAdminBypassActive.value = (lens is AuthLens.Admin)
            }
        }

        controllerScope.launch(start = CoroutineStart.UNDISPATCHED) {
            auth.lensOverrideFlow.collect { overrideLens ->
                _hasRulesLensOverride.value = overrideLens != null
            }
        }

        controllerScope.launch {
            var initialized = false
            var lastSessionUid: String? = null
            auth.authStateFlow().collect { user ->
                val nextUid = user?.uid
                if (initialized && nextUid != lastSessionUid) {
                    clearDenials()
                }
                lastSessionUid = nextUid
                initialized = true
            }
        }

        if (firestore != null) {
            denialListenerRegistration = firestore.addRulesDenialListener { exception, contextMap ->
                recordDenial(exception, contextMap)
            }
        } else {
            denialListenerRegistration = null
            controllerScope.launch(start = CoroutineStart.UNDISPATCHED) {
                bridgeClient.denialEvents.collect { exception ->
                    @Suppress("UNCHECKED_CAST")
                    val contextMap = (exception.denialContext as? Map<String, Any?>) ?: emptyMap()
                    recordDenial(exception, contextMap)
                }
            }
        }

        refreshUsers()
    }

    fun refreshUsers(): Job {
        return controllerScope.launch(start = CoroutineStart.UNDISPATCHED) {
            refreshUsersAwait()
        }
    }

    suspend fun refreshUsersAwait(): List<SandboxUser> {
        return refreshMutex.withLock {
            _isLoadingUsers.value = true
            try {
                val rawUsers = BridgeAuthOperations.listUsers(bridgeClient)
                val parsed = rawUsers.map { SandboxUser.fromMap(it) }
                _users.value = parsed
                parsed
            } catch (_: Exception) {
                // Keep previously loaded users on transient list failure.
                _users.value
            } finally {
                _isLoadingUsers.value = false
            }
        }
    }

    fun close() {
        denialListenerRegistration?.remove()
        controllerJob.cancel()
    }

    fun setUserSearchQuery(query: String) {
        _userSearchQuery.value = query
    }

    fun setSignInSheetVisible(visible: Boolean) {
        _isSignInSheetVisible.value = visible
    }

    fun clearSessionError() {
        _sessionError.value = null
    }

    // ─── Real Auth Session Controls (FirebaseAuth.currentUser) ───────────────

    /**
     * Switches the active [FirebaseAuth] session to an existing sandbox user via [FirebaseAuth.restoreSession].
     *
     * Non-admin rules-lens overrides are cleared so rules evaluation stays aligned with the new
     * session; when [preserveAdminBypass] is `true`, an active [AuthLens.Admin] bypass stays enabled.
     */
    suspend fun signIn(
        user: SandboxUser,
        preserveAdminBypass: Boolean = true
    ): FirebaseUser = signIn(
        uid = user.uid,
        tenantId = user.tenantId,
        preserveAdminBypass = preserveAdminBypass
    )

    /**
     * Switches the active [FirebaseAuth] session to the sandbox user identified by [uid].
     */
    suspend fun signIn(
        uid: String,
        tenantId: String? = null,
        preserveAdminBypass: Boolean = true
    ): FirebaseUser = sessionMutex.withLock {
        _isSessionBusy.value = true
        _sessionError.value = null
        try {
            signInLocked(
                uid = uid,
                tenantId = tenantId,
                preserveAdminBypass = preserveAdminBypass
            )
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            _sessionError.value = e.message ?: "Failed to sign in."
            throw e
        } finally {
            _isSessionBusy.value = false
        }
    }

    /**
     * Creates a new local sandbox user via `auth.adminCreateUser`, caches it in [users],
     * and immediately signs into that user's real [FirebaseAuth] session.
     */
    suspend fun createAndSignInUser(
        draft: SandboxUserDraft,
        preserveAdminBypass: Boolean = true
    ): FirebaseUser = sessionMutex.withLock {
        _isSessionBusy.value = true
        _sessionError.value = null
        try {
            val request = draft.toCreateUserRequest()
            val createdMap = BridgeAuthOperations.adminCreateUser(bridgeClient, request)
            val record = SandboxUser.fromMap(createdMap)
            if (record.uid.isBlank()) {
                throw PyricLocalSignInException(
                    "Sandbox auth.adminCreateUser did not return a valid user record."
                )
            }
            upsertCachedUser(record)
            signInLocked(
                uid = record.uid,
                tenantId = record.tenantId,
                preserveAdminBypass = preserveAdminBypass
            )
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            _sessionError.value = e.message ?: "Failed to create and sign in user."
            throw e
        } finally {
            _isSessionBusy.value = false
        }
    }

    /**
     * Convenience overload to create a local sandbox user and immediately sign in as that user.
     */
    suspend fun createAndSignInUser(
        email: String? = null,
        password: String? = null,
        displayName: String? = null,
        customClaims: Map<String, Any?> = emptyMap(),
        uid: String? = null,
        tenantId: String? = null,
        emailVerified: Boolean = false,
        preserveAdminBypass: Boolean = true
    ): FirebaseUser = createAndSignInUser(
        draft = SandboxUserDraft(
            email = email ?: "",
            displayName = displayName ?: "",
            password = password ?: "",
            uid = uid ?: "",
            tenantId = tenantId ?: "",
            emailVerified = emailVerified,
            customClaims = customClaims
        ),
        preserveAdminBypass = preserveAdminBypass
    )

    /**
     * Signs out the active [FirebaseAuth] session and clears any session error.
     */
    fun signOut() {
        _sessionError.value = null
        auth.signOut()
        syncLensSnapshot()
    }

    private suspend fun signInLocked(
        uid: String,
        tenantId: String?,
        preserveAdminBypass: Boolean
    ): FirebaseUser {
        val trimmedUid = uid.trim()
        if (trimmedUid.isEmpty()) {
            throw PyricLocalSignInException("Sandbox user UID cannot be blank.")
        }
        val restored = auth.restoreSession(uid = trimmedUid, tenantId = tenantId)
            ?: throw PyricLocalSignInException(
                "Sandbox user '$trimmedUid' could not be restored. Verify the account exists and is enabled."
            )
        alignRulesLensAfterSignIn(preserveAdminBypass = preserveAdminBypass)
        return restored
    }

    private fun alignRulesLensAfterSignIn(preserveAdminBypass: Boolean) {
        val overrideLens = auth.lensOverrideFlow.value
        if (overrideLens != null) {
            val keepAdminBypass = preserveAdminBypass && overrideLens is AuthLens.Admin
            if (!keepAdminBypass) {
                auth.clearAuthLensOverride()
            }
        }
        syncLensSnapshot()
    }

    private fun upsertCachedUser(record: SandboxUser) {
        val current = _users.value
        val existingIndex = current.indexOfFirst { it.uid == record.uid }
        _users.value = if (existingIndex >= 0) {
            current.toMutableList().apply { this[existingIndex] = record }
        } else {
            listOf(record) + current
        }
    }

    private fun syncLensSnapshot() {
        val effective = auth.getEffectiveLens()
        _activeLens.value = effective
        _isAdminBypassActive.value = (effective is AuthLens.Admin)
        _hasRulesLensOverride.value = (auth.lensOverrideFlow.value != null)
    }

    // ─── Rules Lens Controls (Distinct from FirebaseAuth.currentUser) ────────

    private fun buildHydratedToken(
        user: SandboxUser?,
        explicitClaims: Map<String, Any?> = emptyMap()
    ): Map<String, Any?>? {
        val merged = LinkedHashMap<String, Any?>()
        if (user != null) {
            merged.putAll(user.customClaims)
            val email = user.email?.takeIf { it.isNotBlank() }
            if (email != null) {
                merged.putIfAbsent("email", email)
                merged.putIfAbsent("email_verified", user.emailVerified)
            }
            val displayName = user.displayName?.takeIf { it.isNotBlank() }
            if (displayName != null) {
                merged.putIfAbsent("name", displayName)
            }
        }
        merged.putAll(explicitClaims)
        return merged.takeIf { it.isNotEmpty() }
    }

    fun impersonateUser(user: SandboxUser) {
        val claims = buildHydratedToken(user)
        val tenant = user.tenantId ?: auth.tenantId
        auth.setAuthLens(AuthLens.AsUser(uid = user.uid, token = claims, tenant = tenant))
        syncLensSnapshot()
    }

    fun impersonateUid(uid: String, claims: Map<String, Any?> = emptyMap(), tenant: String? = null) {
        val knownUser = _users.value.firstOrNull { it.uid == uid }
        val resolvedClaims = buildHydratedToken(knownUser, claims)
        val resolvedTenant = tenant ?: knownUser?.tenantId ?: auth.tenantId
        auth.setAuthLens(
            AuthLens.AsUser(
                uid = uid,
                token = resolvedClaims,
                tenant = resolvedTenant
            )
        )
        syncLensSnapshot()
    }

    fun impersonateAnonymous() {
        auth.setAuthLens(AuthLens.Anon)
        syncLensSnapshot()
    }

    fun toggleAdminBypass(enable: Boolean) {
        if (enable) {
            auth.setAuthLens(AuthLens.Admin)
        } else {
            auth.clearAuthLensOverride()
        }
        syncLensSnapshot()
    }

    fun resetToAppSession() {
        auth.clearAuthLensOverride()
        syncLensSnapshot()
    }

    // ─── Rules Denials & Sheet State ─────────────────────────────────────────

    fun recordDenial(exception: FirebaseFirestoreException, contextMap: Map<String, Any?>) {
        val parsedContext = RulesDenialContext.fromException(
            exception = exception,
            contextMap = contextMap,
            activeLens = _activeLens.value
        )
        val record = RulesDenialRecord(
            exception = exception,
            context = parsedContext,
            isViewed = _isSheetVisible.value && _selectedTab.value == DebugTab.RULES_DENIALS
        )
        val currentList = _denials.value.toMutableList()
        currentList.add(0, record)
        if (currentList.size > 100) {
            _denials.value = currentList.subList(0, 100)
        } else {
            _denials.value = currentList
        }
    }

    fun setSheetVisible(visible: Boolean) {
        _isSheetVisible.value = visible
        if (visible && _selectedTab.value == DebugTab.RULES_DENIALS) {
            markDenialsViewed()
        }
    }

    fun setSelectedTab(tab: DebugTab) {
        _selectedTab.value = tab
        if (tab == DebugTab.RULES_DENIALS) {
            markDenialsViewed()
        }
    }

    fun markDenialsViewed() {
        val current = _denials.value
        if (current.any { !it.isViewed }) {
            _denials.value = current.map { it.copy(isViewed = true) }
        }
    }

    fun clearDenials() {
        _denials.value = emptyList()
    }
}
