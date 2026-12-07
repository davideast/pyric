import Foundation
import PyricFirestore
import FirebaseAuth

/// Cross-platform controller coordinating real sandbox Auth sessions, user creation,
/// and rules-evaluation lens controls without SwiftUI dependencies.
public final class PyricDebugSessionController: @unchecked Sendable {
    public let auth: Auth
    public let bridgeClient: PyricBridgeClient

    private let lock = NSLock()
    private var _users: [SandboxUserRecord] = []

    public init(
        auth: Auth = .auth(),
        bridgeClient: PyricBridgeClient? = nil
    ) {
        self.auth = auth
        self.bridgeClient = bridgeClient ?? auth.bridgeClient
    }

    /// Cached sandbox user directory from the latest `refreshUsers()` or user creation.
    public var users: [SandboxUserRecord] {
        lock.lock()
        defer { lock.unlock() }
        return _users
    }

    /// Active signed-in `FirebaseAuth.User` session (`nil` when signed out).
    public var currentUser: User? {
        auth.currentUser
    }

    /// Effective rules-evaluation lens (override if set, otherwise derived from `currentUser`).
    public var activeLens: AuthLens {
        auth.currentAuthLens()
    }

    /// True when Firestore/RTDB Security Rules Admin Bypass is currently active.
    public var isAdminBypass: Bool {
        auth.currentAuthLens() == .admin
    }

    /// True when an explicit rules-lens override (`switchLens`) is active independently of `currentUser`.
    public var hasRulesLensOverride: Bool {
        auth.impersonatedLens != nil
    }

    /// Fetches the current sandbox user directory via `auth.listUsers`.
    @discardableResult
    public func refreshUsers() async throws -> [SandboxUserRecord] {
        let rawUsers = try await bridgeClient.authListUsers()
        let parsed = rawUsers.compactMap { SandboxUserRecord.fromWire($0) }
        setCachedUsers(parsed)
        return parsed
    }

    /// Switches the active `FirebaseAuth` session to an existing sandbox user via `restoreSession`.
    ///
    /// Updates `auth.currentUser` so `currentUser?.getIDToken()` mints a real signed sandbox JWT
    /// carrying the user's `uid` and custom claims, and triggers Auth state/ID token listeners.
    ///
    /// Non-admin rules-lens overrides are cleared so rules evaluation stays aligned with the new
    /// session; when `preserveAdminBypass` is `true`, an active `.admin` bypass stays enabled.
    @discardableResult
    public func signIn(
        as user: SandboxUserRecord,
        preserveAdminBypass: Bool = true
    ) async throws -> User {
        try await signIn(
            uid: user.uid,
            tenantId: user.tenantId,
            preserveAdminBypass: preserveAdminBypass
        )
    }

    /// Switches the active `FirebaseAuth` session to the sandbox user identified by `uid`.
    @discardableResult
    public func signIn(
        uid: String,
        tenantId: String? = nil,
        preserveAdminBypass: Bool = true
    ) async throws -> User {
        let restored: User?
        if let tenantId {
            restored = try await auth.restoreSession(uid: uid, tenantId: tenantId)
        } else if auth.tenantId != nil {
            restored = try await auth.restoreSession(uid: uid, tenantId: nil)
        } else {
            restored = try await auth.restoreSession(uid: uid)
        }

        guard let signedInUser = restored else {
            throw PyricLocalSignInError.userNotFound(uid: uid)
        }

        alignRulesLensAfterSignIn(preserveAdminBypass: preserveAdminBypass)
        return signedInUser
    }

    /// Creates a new local sandbox user via `auth.adminCreateUser` and immediately signs in
    /// as that user so `auth.currentUser` and Bearer ID tokens reflect all custom claims.
    @discardableResult
    public func createAndSignInUser(
        _ draft: SandboxUserDraft,
        preserveAdminBypass: Bool = true
    ) async throws -> (record: SandboxUserRecord, user: User) {
        let request = try draft.toCreateUserRequest()
        let createdWire = try await bridgeClient.authAdminCreateUser(request: request)
        guard let record = SandboxUserRecord.fromWire(createdWire) else {
            throw PyricLocalSignInError.createUserReturnedInvalidRecord
        }

        upsertCachedUser(record)
        let user = try await signIn(as: record, preserveAdminBypass: preserveAdminBypass)
        return (record, user)
    }

    /// Convenience overload to create and immediately sign in a local sandbox user.
    @discardableResult
    public func createAndSignInUser(
        email: String? = nil,
        displayName: String? = nil,
        password: String? = nil,
        uid: String? = nil,
        tenantId: String? = nil,
        emailVerified: Bool = false,
        customClaims: [String: AnySendable] = [:],
        preserveAdminBypass: Bool = true
    ) async throws -> (record: SandboxUserRecord, user: User) {
        let draft = SandboxUserDraft(
            email: email ?? "",
            displayName: displayName ?? "",
            password: password ?? "",
            uid: uid ?? "",
            tenantId: tenantId ?? "",
            emailVerified: emailVerified,
            customClaims: customClaims
        )
        return try await createAndSignInUser(draft, preserveAdminBypass: preserveAdminBypass)
    }

    /// Signs out the active `FirebaseAuth` session cleanly, clearing `auth.currentUser`.
    public func signOut() throws {
        try auth.signOut()
    }

    // ─── Rules-Lens Controls (Distinct from Active Auth Session) ─────────────

    /// Sets the rules-evaluation lens to impersonate `user` without changing `auth.currentUser`.
    public func impersonateLens(_ user: SandboxUserRecord) {
        let claims = user.customClaims.isEmpty ? nil : user.customClaims
        auth.switchLens(.asUser(uid: user.uid, tenant: user.tenantId, token: claims))
    }

    /// Enables or disables the Firestore/RTDB Admin Bypass rules lens without signing out `currentUser`.
    public func toggleAdminBypass(_ enabled: Bool) {
        if enabled {
            auth.switchLens(.admin)
        } else {
            auth.switchLens(nil)
        }
    }

    /// Overrides the rules-evaluation lens to unauthenticated (`.anon`).
    public func selectAnonLens() {
        auth.switchLens(.anon)
    }

    /// Overrides the rules-evaluation lens to mirror the browser sandbox session (`.appSession`).
    public func selectAppSessionLens() {
        auth.switchLens(.appSession)
    }

    /// Clears any rules-lens override so rules evaluation tracks `auth.currentUser` (or `.anon`).
    public func clearRulesLensOverride() {
        auth.switchLens(nil)
    }

    // ─── Internal Helpers ────────────────────────────────────────────────────

    private func alignRulesLensAfterSignIn(preserveAdminBypass: Bool) {
        guard let overrideLens = auth.impersonatedLens else {
            return
        }
        let keepAdminBypass = preserveAdminBypass && overrideLens == .admin
        if !keepAdminBypass {
            auth.switchLens(nil)
        }
    }

    private func setCachedUsers(_ users: [SandboxUserRecord]) {
        lock.lock()
        defer { lock.unlock() }
        _users = users
    }

    private func upsertCachedUser(_ record: SandboxUserRecord) {
        lock.lock()
        defer { lock.unlock() }
        if let index = _users.firstIndex(where: { $0.uid == record.uid }) {
            _users[index] = record
        } else {
            _users.insert(record, at: 0)
        }
    }
}
