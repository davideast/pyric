import Foundation
import SwiftUI
import PyricFirestore
import FirebaseAuth

/// Coordinates on-device debug companion state, real Auth sessions, rules-lens overrides,
/// and Security Rules diagnostics.
@MainActor
public final class PyricDebugManager: ObservableObject {
    public static let shared = PyricDebugManager()

    @Published public var isPresented: Bool = false
    @Published public var isSignInSheetPresented: Bool = false
    @Published public var users: [SandboxUserRecord] = []
    @Published public var isLoadingUsers: Bool = false
    @Published public var isSigningIn: Bool = false
    @Published public var lastSignInError: String? = nil
    @Published public var currentUser: User? = nil
    @Published public var activeLens: AuthLens = .anon
    @Published public var recentDenials: [RulesDenialReport] = []
    @Published public var selectedTab: Int = 0

    public let auth: Auth
    public let bridgeClient: PyricBridgeClient
    public let diagnostics: PyricDebugDiagnostics
    public let sessionController: PyricDebugSessionController

    private var lensObserverTask: Task<Void, Never>?
    private var denialObserverTask: Task<Void, Never>?
    private var userObserverTask: Task<Void, Never>?

    public var isAdminBypass: Bool {
        activeLens == .admin
    }

    public var hasActiveSession: Bool {
        currentUser != nil
    }

    public var hasRulesLensOverride: Bool {
        auth.impersonatedLens != nil
    }

    public var latestDenial: RulesDenialReport? {
        recentDenials.first
    }

    public var activeSessionTitle: String {
        PyricDebugCopy.sessionPrimaryLabel(for: currentUser)
    }

    public var activeIdentityTitle: String {
        PyricDebugCopy.lensDisplayTitle(for: activeLens, users: users, currentUser: currentUser)
    }

    public init(
        auth: Auth = .auth(),
        bridgeClient: PyricBridgeClient? = nil,
        diagnostics: PyricDebugDiagnostics = .shared
    ) {
        self.auth = auth
        let resolvedBridge = bridgeClient ?? auth.bridgeClient
        self.bridgeClient = resolvedBridge
        self.diagnostics = diagnostics
        self.sessionController = PyricDebugSessionController(auth: auth, bridgeClient: resolvedBridge)
        self.currentUser = auth.currentUser
        self.activeLens = auth.currentAuthLens()
        self.recentDenials = diagnostics.history

        diagnostics.attach(to: resolvedBridge)

        startObservers()
    }

    public convenience init(
        firestore: Firestore,
        auth: Auth = .auth(),
        diagnostics: PyricDebugDiagnostics = .shared
    ) {
        self.init(
            auth: auth,
            bridgeClient: firestore.bridgeClient,
            diagnostics: diagnostics
        )
    }

    deinit {
        lensObserverTask?.cancel()
        denialObserverTask?.cancel()
        userObserverTask?.cancel()
    }

    private func startObservers() {
        // Subscribe here, not inside the tasks. A task first runs when the
        // main actor is next free, and an event emitted before then would
        // never reach the published properties.
        let lensStream = auth.authLensStream
        let denialStream = diagnostics.denialStream
        let tokenStream = auth.idTokenDidChangeStream

        lensObserverTask?.cancel()
        lensObserverTask = Task { [weak self] in
            guard let self else { return }
            for await lens in lensStream {
                guard !Task.isCancelled else { break }
                self.activeLens = lens
            }
        }

        userObserverTask?.cancel()
        userObserverTask = Task { [weak self] in
            guard let self else { return }
            for await user in tokenStream {
                guard !Task.isCancelled else { break }
                self.currentUser = user
            }
        }

        denialObserverTask?.cancel()
        denialObserverTask = Task { [weak self] in
            guard let self else { return }
            for await report in denialStream {
                guard !Task.isCancelled else { break }
                self.recentDenials.insert(report, at: 0)
                if self.recentDenials.count > 20 {
                    self.recentDenials.removeLast()
                }
            }
        }
    }

    /// Fetches sandbox users from the bridge using `auth.listUsers`.
    public func refreshUsers() async {
        isLoadingUsers = true
        defer { isLoadingUsers = false }
        do {
            self.users = try await sessionController.refreshUsers()
        } catch {
            // Retain existing users if fetch fails
        }
    }

    // ─── Real Auth Session Switching ─────────────────────────────────────────

    /// Switches the active `FirebaseAuth` session to an existing sandbox user via `restoreSession`.
    /// Updates `Auth.currentUser`, mints a real sandbox Bearer ID token on `getIDToken()`,
    /// and notifies Auth state and ID token listeners.
    @discardableResult
    public func signIn(
        as user: SandboxUserRecord,
        preserveAdminBypass: Bool = true
    ) async throws -> User {
        isSigningIn = true
        lastSignInError = nil
        defer { isSigningIn = false }
        do {
            let signedInUser = try await sessionController.signIn(
                as: user,
                preserveAdminBypass: preserveAdminBypass
            )
            self.currentUser = signedInUser
            self.activeLens = auth.currentAuthLens()
            return signedInUser
        } catch {
            self.lastSignInError = error.localizedDescription
            throw error
        }
    }

    /// Switches the active `FirebaseAuth` session to the sandbox user identified by `uid`.
    @discardableResult
    public func signIn(
        uid: String,
        tenantId: String? = nil,
        preserveAdminBypass: Bool = true
    ) async throws -> User {
        isSigningIn = true
        lastSignInError = nil
        defer { isSigningIn = false }
        do {
            let signedInUser = try await sessionController.signIn(
                uid: uid,
                tenantId: tenantId,
                preserveAdminBypass: preserveAdminBypass
            )
            self.currentUser = signedInUser
            self.activeLens = auth.currentAuthLens()
            return signedInUser
        } catch {
            self.lastSignInError = error.localizedDescription
            throw error
        }
    }

    /// Creates a new local sandbox user (with optional email, display name, and custom claims)
    /// and immediately signs into that user's real Auth session.
    @discardableResult
    public func createAndSignInUser(
        _ draft: SandboxUserDraft,
        preserveAdminBypass: Bool = true
    ) async throws -> (record: SandboxUserRecord, user: User) {
        isSigningIn = true
        lastSignInError = nil
        defer { isSigningIn = false }
        do {
            let result = try await sessionController.createAndSignInUser(
                draft,
                preserveAdminBypass: preserveAdminBypass
            )
            self.users = sessionController.users
            self.currentUser = result.user
            self.activeLens = auth.currentAuthLens()
            return result
        } catch {
            self.users = sessionController.users
            self.lastSignInError = error.localizedDescription
            throw error
        }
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

    /// Signs out the active `FirebaseAuth` session cleanly.
    public func signOut() throws {
        lastSignInError = nil
        try sessionController.signOut()
        self.currentUser = nil
        self.activeLens = auth.currentAuthLens()
    }

    // ─── Rules-Lens Impersonation & Admin Bypass ─────────────────────────────

    /// Switches the active rules-evaluation impersonation lens to the given sandbox user
    /// without replacing `Auth.currentUser`.
    public func selectUser(_ user: SandboxUserRecord) {
        sessionController.impersonateLens(user)
    }

    /// Toggles the Admin Bypass lens mode (Firestore & Realtime Database Security Rules).
    public func toggleAdminBypass(_ enabled: Bool) {
        sessionController.toggleAdminBypass(enabled)
    }

    /// Switches the rules-evaluation lens to Anonymous (unauthenticated).
    public func selectAnon() {
        sessionController.selectAnonLens()
    }

    /// Switches the rules-evaluation lens to App Session (mirroring the browser sandbox session).
    public func selectAppSession() {
        sessionController.selectAppSessionLens()
    }

    /// Clears any explicit rules-lens override so rules evaluation follows `currentUser`.
    public func clearRulesLensOverride() {
        sessionController.clearRulesLensOverride()
    }

    // ─── Diagnostics ─────────────────────────────────────────────────────────

    /// Flushes all recorded rule denial reports.
    public func clearDenials() {
        recentDenials.removeAll()
        diagnostics.clear()
    }

    /// Manually records a denial report for testing or diagnostics.
    public func recordDenial(_ report: RulesDenialReport) {
        diagnostics.record(denial: report)
    }
}
