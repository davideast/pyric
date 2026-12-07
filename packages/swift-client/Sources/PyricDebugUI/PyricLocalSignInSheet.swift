import Foundation
import SwiftUI
import PyricFirestore
import FirebaseAuth

/// Embeddable SwiftUI picker for switching real local sandbox Auth sessions,
/// signing out, or creating and signing in a new local account with custom claims.
public struct PyricSignInPickerView: View {
    @ObservedObject public var manager: PyricDebugManager
    public var onSignedIn: ((User) -> Void)?

    @State private var searchText: String = ""
    @State private var newDisplayName: String = ""
    @State private var newEmail: String = ""
    @State private var newClaimsText: String = ""
    @State private var newUid: String = ""
    @State private var newTenantId: String = ""
    @State private var newPassword: String = ""
    @State private var newEmailVerified: Bool = false
    @State private var showAdvancedCreateFields: Bool = false
    @State private var localValidationError: String? = nil

    public init(
        manager: PyricDebugManager = .shared,
        onSignedIn: ((User) -> Void)? = nil
    ) {
        self.manager = manager
        self.onSignedIn = onSignedIn
    }

    public var body: some View {
        List {
            if let errorMessage = activeErrorMessage {
                Section {
                    HStack(alignment: .top, spacing: 8) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .foregroundColor(.red)
                        Text(errorMessage)
                            .font(.caption)
                            .foregroundColor(.red)
                        Spacer()
                        Button {
                            localValidationError = nil
                            manager.lastSignInError = nil
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .foregroundColor(.secondary)
                        }
                        .buttonStyle(.plain)
                    }
                }
            }

            activeSessionSection
            sandboxUsersSection
            createAccountSection
        }
        .searchable(text: $searchText, prompt: "Search by email, name, UID, or claim")
        .task {
            await manager.refreshUsers()
        }
    }

    private var activeErrorMessage: String? {
        if let localValidationError, !localValidationError.isEmpty {
            return localValidationError
        }
        if let signInError = manager.lastSignInError, !signInError.isEmpty {
            return signInError
        }
        return nil
    }

    private var filteredUsers: [SandboxUserRecord] {
        PyricDebugCopy.filterUsers(manager.users, matching: searchText)
    }

    // ─── Active Session Section ──────────────────────────────────────────────

    private var activeSessionSection: some View {
        Section(header: Text("Active Auth Session")) {
            if let user = manager.currentUser {
                HStack(spacing: 12) {
                    Circle()
                        .fill(Color.green)
                        .frame(width: 36, height: 36)
                        .overlay(
                            Text(
                                PyricDebugCopy.userInitials(
                                    displayName: user.displayName,
                                    email: user.email,
                                    uid: user.uid
                                )
                            )
                            .font(.subheadline.bold())
                            .foregroundColor(.white)
                        )

                    VStack(alignment: .leading, spacing: 3) {
                        Text(PyricDebugCopy.sessionPrimaryLabel(for: user))
                            .font(.subheadline.bold())
                        if let email = user.email, user.displayName != nil {
                            Text(email)
                                .font(.caption)
                                .foregroundColor(.secondary)
                        }
                        Text(user.uid)
                            .font(.caption2.monospaced())
                            .foregroundColor(.secondary)

                        let claimBadges = PyricDebugCopy.sortedClaimBadges(
                            for: user.claims,
                            excludingStandardClaims: true,
                            limit: 4
                        )
                        if !claimBadges.isEmpty {
                            claimBadgesRow(claimBadges)
                        }
                    }

                    Spacer()

                    Button("Sign Out", role: .destructive) {
                        localValidationError = nil
                        do {
                            try manager.signOut()
                        } catch {
                            localValidationError = error.localizedDescription
                        }
                    }
                    .buttonStyle(.bordered)
                    .font(.caption)
                    .disabled(manager.isSigningIn)
                }
            } else {
                HStack {
                    Label("Signed Out", systemImage: "person.crop.circle.badge.xmark")
                        .foregroundColor(.secondary)
                    Spacer()
                    Text("Select or create an account")
                        .font(.caption)
                        .foregroundColor(.secondary)
                }
            }
        }
    }

    // ─── Sandbox Accounts List ───────────────────────────────────────────────

    private var sandboxUsersSection: some View {
        Section(header: Text("Sandbox Accounts (\(filteredUsers.count))")) {
            if manager.isLoadingUsers && manager.users.isEmpty {
                HStack {
                    Spacer()
                    ProgressView("Loading sandbox accounts...")
                    Spacer()
                }
                .padding(.vertical, 8)
            } else if filteredUsers.isEmpty {
                let emptyMessage: String = {
                    if manager.users.isEmpty {
                        return PyricDebugCopy.emptyUsersHint
                    }
                    return "No accounts match '\(searchText)'."
                }()
                Text(emptyMessage)
                    .font(.caption)
                    .foregroundColor(.secondary)
            } else {
                ForEach(filteredUsers) { user in
                    accountRow(user)
                }
            }
        }
    }

    private func accountRow(_ user: SandboxUserRecord) -> some View {
        let isSignedIn = manager.currentUser?.uid == user.uid
        let claimBadges = PyricDebugCopy.sortedClaimBadges(for: user.customClaims, limit: 4)

        return Button {
            signInUser(user)
        } label: {
            HStack(spacing: 12) {
                Circle()
                    .fill(isSignedIn ? Color.green : Color.secondary.opacity(0.2))
                    .frame(width: 36, height: 36)
                    .overlay(
                        Text(PyricDebugCopy.userInitials(for: user))
                            .font(.subheadline.bold())
                            .foregroundColor(isSignedIn ? .white : .primary)
                    )

                VStack(alignment: .leading, spacing: 3) {
                    Text(PyricDebugCopy.userPrimaryLabel(for: user))
                        .font(.subheadline.bold())
                        .foregroundColor(.primary)

                    if let email = user.email, user.displayName != nil {
                        Text(email)
                            .font(.caption)
                            .foregroundColor(.secondary)
                    }

                    HStack(spacing: 4) {
                        Text(user.uid)
                            .font(.caption2.monospaced())
                            .foregroundColor(.secondary)

                        if let tenant = user.tenantId, !tenant.isEmpty {
                            Text("• \(tenant)")
                                .font(.caption2)
                                .foregroundColor(.purple)
                        }
                        if user.disabled {
                            Text("• Disabled")
                                .font(.caption2)
                                .foregroundColor(.red)
                        }
                    }

                    if !claimBadges.isEmpty {
                        claimBadgesRow(claimBadges)
                    }
                }

                Spacer()

                if isSignedIn {
                    Label("Active", systemImage: "checkmark.circle.fill")
                        .font(.caption.bold())
                        .foregroundColor(.green)
                } else {
                    Text("Sign In")
                        .font(.caption.bold())
                        .foregroundColor(.accentColor)
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(manager.isSigningIn || user.disabled)
    }

    // ─── Create & Sign In Form ───────────────────────────────────────────────

    private var createAccountSection: some View {
        Section(header: Text("Create & Sign In Local User")) {
            TextField("Display Name (optional)", text: $newDisplayName)
                .autocorrectionDisabled()

            TextField("Email (optional)", text: $newEmail)
                .autocorrectionDisabled()
                #if os(iOS)
                .textInputAutocapitalization(.never)
                .keyboardType(.emailAddress)
                #endif

            VStack(alignment: .leading, spacing: 4) {
                Text("Custom Claims (JSON object or key=value lines)")
                    .font(.caption2)
                    .foregroundColor(.secondary)
                TextField(
                    "{\"role\": \"admin\"} or role=admin",
                    text: $newClaimsText,
                    axis: .vertical
                )
                .font(.system(.caption, design: .monospaced))
                .lineLimit(2...5)
                .autocorrectionDisabled()
                #if os(iOS)
                .textInputAutocapitalization(.never)
                #endif
            }

            DisclosureGroup("Advanced (UID, Tenant, Password)", isExpanded: $showAdvancedCreateFields) {
                TextField("Custom UID (optional)", text: $newUid)
                    .font(.system(.caption, design: .monospaced))
                    .autocorrectionDisabled()
                    #if os(iOS)
                    .textInputAutocapitalization(.never)
                    #endif

                TextField("Tenant ID (optional)", text: $newTenantId)
                    .font(.system(.caption, design: .monospaced))
                    .autocorrectionDisabled()
                    #if os(iOS)
                    .textInputAutocapitalization(.never)
                    #endif

                SecureField("Password (optional, requires email)", text: $newPassword)

                Toggle("Email Verified", isOn: $newEmailVerified)
            }

            Button {
                createAndSignIn()
            } label: {
                HStack {
                    Spacer()
                    if manager.isSigningIn {
                        ProgressView()
                    } else {
                        Label("Create & Sign In", systemImage: "person.badge.plus")
                            .font(.subheadline.bold())
                    }
                    Spacer()
                }
            }
            .buttonStyle(.borderedProminent)
            .disabled(manager.isSigningIn)
        }
    }

    private func claimBadgesRow(_ badges: [PyricClaimBadge]) -> some View {
        HStack(spacing: 4) {
            ForEach(badges) { badge in
                Text(badge.formatted)
                    .font(.system(size: 9))
                    .padding(.horizontal, 4)
                    .padding(.vertical, 2)
                    .background(Color.blue.opacity(0.1))
                    .cornerRadius(3)
            }
        }
    }

    private func signInUser(_ user: SandboxUserRecord) {
        localValidationError = nil
        Task {
            do {
                let signedIn = try await manager.signIn(as: user)
                onSignedIn?(signedIn)
            } catch {
                // `manager.lastSignInError` already captures the failure for display.
            }
        }
    }

    private func createAndSignIn() {
        localValidationError = nil
        let parsedClaims: [String: AnySendable]
        do {
            parsedClaims = try PyricCustomClaimsParser.parseInput(newClaimsText)
        } catch {
            localValidationError = error.localizedDescription
            return
        }

        let draft = SandboxUserDraft(
            email: newEmail,
            displayName: newDisplayName,
            password: newPassword,
            uid: newUid,
            tenantId: newTenantId,
            emailVerified: newEmailVerified,
            customClaims: parsedClaims
        )

        Task {
            do {
                let result = try await manager.createAndSignInUser(draft)
                resetCreateForm()
                onSignedIn?(result.user)
            } catch {
                // `manager.lastSignInError` already captures the failure for display.
            }
        }
    }

    private func resetCreateForm() {
        newDisplayName = ""
        newEmail = ""
        newClaimsText = ""
        newUid = ""
        newTenantId = ""
        newPassword = ""
        newEmailVerified = false
    }
}

/// Drop-in SwiftUI sheet presenting `PyricSignInPickerView` with navigation chrome.
public struct PyricLocalSignInSheet: View {
    @ObservedObject public var manager: PyricDebugManager
    public var dismissOnSignIn: Bool
    public var onSignedIn: ((User) -> Void)?

    @Environment(\.dismiss) private var dismiss

    public init(
        manager: PyricDebugManager = .shared,
        dismissOnSignIn: Bool = true,
        onSignedIn: ((User) -> Void)? = nil
    ) {
        self.manager = manager
        self.dismissOnSignIn = dismissOnSignIn
        self.onSignedIn = onSignedIn
    }

    public var body: some View {
        NavigationStack {
            PyricSignInPickerView(manager: manager) { user in
                onSignedIn?(user)
                if dismissOnSignIn {
                    dismiss()
                }
            }
            .navigationTitle("Local Sign-In")
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") {
                        dismiss()
                    }
                }
                ToolbarItem(placement: .primaryAction) {
                    Button {
                        Task { await manager.refreshUsers() }
                    } label: {
                        Image(systemName: "arrow.clockwise")
                    }
                    .disabled(manager.isLoadingUsers)
                }
            }
        }
    }
}

/// ViewModifier that presents `PyricLocalSignInSheet` bound to an external presentation flag.
public struct PyricSignInSheetModifier: ViewModifier {
    @Binding public var isPresented: Bool
    @ObservedObject public var manager: PyricDebugManager
    public var dismissOnSignIn: Bool
    public var onSignedIn: ((User) -> Void)?

    public init(
        isPresented: Binding<Bool>,
        manager: PyricDebugManager = .shared,
        dismissOnSignIn: Bool = true,
        onSignedIn: ((User) -> Void)? = nil
    ) {
        self._isPresented = isPresented
        self.manager = manager
        self.dismissOnSignIn = dismissOnSignIn
        self.onSignedIn = onSignedIn
    }

    public func body(content: Content) -> some View {
        content.sheet(isPresented: $isPresented) {
            PyricLocalSignInSheet(
                manager: manager,
                dismissOnSignIn: dismissOnSignIn,
                onSignedIn: onSignedIn
            )
        }
    }
}

extension View {
    /// Presents the local Pyric sandbox Sign-In account picker sheet.
    public func pyricSignInSheet(
        isPresented: Binding<Bool>,
        manager: PyricDebugManager = .shared,
        dismissOnSignIn: Bool = true,
        onSignedIn: ((User) -> Void)? = nil
    ) -> some View {
        modifier(
            PyricSignInSheetModifier(
                isPresented: isPresented,
                manager: manager,
                dismissOnSignIn: dismissOnSignIn,
                onSignedIn: onSignedIn
            )
        )
    }
}
