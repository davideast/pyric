import Foundation
import SwiftUI
import PyricFirestore
import FirebaseAuth

/// Bottom sheet modal containing real Auth Session Switching, Rules Lens controls,
/// and Security Rules Denial Diagnostics (Firestore and Realtime Database).
public struct PyricDebugSheetView: View {
    @ObservedObject public var manager: PyricDebugManager
    @State private var searchText: String = ""
    @State private var showLocalSignInSheet: Bool = false

    public init(manager: PyricDebugManager = .shared) {
        self.manager = manager
    }

    public var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                // Segmented Tab Picker
                Picker("Tab", selection: $manager.selectedTab) {
                    Text("Identity").tag(0)
                    HStack {
                        Text("Rules Denials")
                        if !manager.recentDenials.isEmpty {
                            Text("(\(manager.recentDenials.count))")
                                .foregroundColor(.red)
                        }
                    }
                    .tag(1)
                }
                .pickerStyle(.segmented)
                .padding(.horizontal)
                .padding(.vertical, 8)

                if manager.selectedTab == 0 {
                    identityView
                } else {
                    denialsView
                }
            }
            .navigationTitle("Pyric Companion")
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") {
                        manager.isPresented = false
                    }
                }
                ToolbarItem(placement: .primaryAction) {
                    if manager.selectedTab == 0 {
                        Button {
                            Task { await manager.refreshUsers() }
                        } label: {
                            Image(systemName: "arrow.clockwise")
                        }
                        .disabled(manager.isLoadingUsers)
                    } else if !manager.recentDenials.isEmpty {
                        Button("Clear") {
                            manager.clearDenials()
                        }
                    }
                }
            }
            .sheet(isPresented: $showLocalSignInSheet) {
                PyricLocalSignInSheet(manager: manager, dismissOnSignIn: true)
            }
            .task {
                if manager.users.isEmpty {
                    await manager.refreshUsers()
                }
            }
        }
    }

    // ─── Identity, Active Session & Rules Lens Tab ───────────────────────────

    private var identityView: some View {
        List {
            if let signInError = manager.lastSignInError, !signInError.isEmpty {
                Section {
                    HStack(alignment: .top, spacing: 8) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .foregroundColor(.red)
                        Text(signInError)
                            .font(.caption)
                            .foregroundColor(.red)
                        Spacer()
                        Button {
                            manager.lastSignInError = nil
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .foregroundColor(.secondary)
                        }
                        .buttonStyle(.plain)
                    }
                }
            }

            // Active Auth Session Section (real Auth.currentUser + Bearer ID token)
            Section(header: Text("Active Auth Session")) {
                if let user = manager.currentUser {
                    VStack(alignment: .leading, spacing: 4) {
                        HStack {
                            Label(PyricDebugCopy.sessionPrimaryLabel(for: user), systemImage: "person.crop.circle.fill")
                                .font(.subheadline.bold())
                                .foregroundColor(.primary)
                            Spacer()
                            Text("Signed In")
                                .font(.caption2.bold())
                                .foregroundColor(.green)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(Color.green.opacity(0.14))
                                .cornerRadius(4)
                        }
                        Text(user.uid)
                            .font(.caption2.monospaced())
                            .foregroundColor(.secondary)
                        if manager.hasRulesLensOverride {
                            HStack {
                                Text("Rules lens override: \(manager.activeIdentityTitle)")
                                    .font(.caption2)
                                    .foregroundColor(.purple)
                                Spacer()
                                Button("Use Session") {
                                    manager.clearRulesLensOverride()
                                }
                                .font(.caption2.bold())
                            }
                        }
                    }

                    HStack {
                        Button {
                            showLocalSignInSheet = true
                        } label: {
                            Label("Switch / Create Account", systemImage: "person.2.fill")
                                .font(.caption.bold())
                        }
                        .buttonStyle(.bordered)

                        Spacer()

                        Button("Sign Out", role: .destructive) {
                            try? manager.signOut()
                        }
                        .buttonStyle(.bordered)
                        .font(.caption)
                    }
                } else {
                    HStack {
                        Label(PyricDebugCopy.signedOutSessionLabel, systemImage: "person.crop.circle.badge.xmark")
                            .foregroundColor(.secondary)
                        Spacer()
                        Button {
                            showLocalSignInSheet = true
                        } label: {
                            Label("Local Sign-In", systemImage: "person.badge.plus")
                                .font(.caption.bold())
                        }
                        .buttonStyle(.borderedProminent)
                    }
                }
            }

            // Admin Bypass Section
            Section(header: Text("Rules Lens & Admin Bypass")) {
                Toggle(isOn: Binding(
                    get: { manager.isAdminBypass },
                    set: { manager.toggleAdminBypass($0) }
                )) {
                    VStack(alignment: .leading, spacing: 2) {
                        HStack {
                            Text("Admin Bypass")
                                .font(.headline)
                            Image(systemName: "shield.fill")
                                .foregroundColor(.purple)
                        }
                        Text(PyricDebugCopy.adminBypassSubtitle)
                            .font(.caption)
                            .foregroundColor(.secondary)
                    }
                }
                .tint(.purple)

                Button(action: { manager.selectAnon() }) {
                    HStack {
                        Label("Anonymous (Rules Lens)", systemImage: "person.slash")
                        Spacer()
                        if manager.activeLens == .anon {
                            Image(systemName: "checkmark")
                                .foregroundColor(.accentColor)
                        }
                    }
                }

                Button(action: { manager.selectAppSession() }) {
                    HStack {
                        Label("App Session (Mirror Browser)", systemImage: "desktopcomputer")
                        Spacer()
                        if manager.activeLens == .appSession {
                            Image(systemName: "checkmark")
                                .foregroundColor(.accentColor)
                        }
                    }
                }
            }

            // Sandbox Users Directory
            Section(header: Text("Sandbox Users (\(filteredUsers.count))")) {
                if manager.isLoadingUsers && manager.users.isEmpty {
                    HStack {
                        Spacer()
                        ProgressView("Loading users...")
                        Spacer()
                    }
                    .padding(.vertical, 8)
                } else if filteredUsers.isEmpty {
                    let emptyMessage: String = {
                        if manager.users.isEmpty {
                            return PyricDebugCopy.emptyUsersHint
                        }
                        return "No users match '\(searchText)'."
                    }()
                    Text(emptyMessage)
                        .foregroundColor(.secondary)
                        .font(.caption)
                } else {
                    ForEach(filteredUsers) { user in
                        userRow(user)
                    }
                }

                Button {
                    showLocalSignInSheet = true
                } label: {
                    Label("Create & Sign In Local User...", systemImage: "person.badge.plus")
                        .font(.subheadline)
                }
            }
        }
        .searchable(text: $searchText, prompt: "Search by email, name, or UID")
    }

    private var filteredUsers: [SandboxUserRecord] {
        PyricDebugCopy.filterUsers(manager.users, matching: searchText)
    }

    private func userRow(_ user: SandboxUserRecord) -> some View {
        let isSignedInSession = manager.currentUser?.uid == user.uid
        let isSelectedLens: Bool = {
            if case .asUser(let uid, _, _) = manager.activeLens {
                return uid == user.uid
            }
            return false
        }()
        let avatarFill: Color
        if isSignedInSession {
            avatarFill = Color.green
        } else if isSelectedLens {
            avatarFill = Color.accentColor
        } else {
            avatarFill = Color.secondary.opacity(0.2)
        }

        let avatarTextColor: Color
        if isSignedInSession || isSelectedLens {
            avatarTextColor = .white
        } else {
            avatarTextColor = .primary
        }

        let claimBadges = PyricDebugCopy.sortedClaimBadges(for: user.customClaims, limit: 3)

        return HStack(spacing: 12) {
            Button {
                Task {
                    _ = try? await manager.signIn(as: user)
                }
            } label: {
                HStack(spacing: 12) {
                    Circle()
                        .fill(avatarFill)
                        .frame(width: 38, height: 38)
                        .overlay(
                            Text(PyricDebugCopy.userInitials(for: user))
                                .font(.subheadline.bold())
                                .foregroundColor(avatarTextColor)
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
                        }

                        if !claimBadges.isEmpty {
                            HStack(spacing: 4) {
                                ForEach(claimBadges) { badge in
                                    Text(badge.formatted)
                                        .font(.system(size: 9))
                                        .padding(.horizontal, 4)
                                        .padding(.vertical, 2)
                                        .background(Color.blue.opacity(0.1))
                                        .cornerRadius(3)
                                }
                            }
                        }
                    }

                    Spacer()

                    if isSignedInSession {
                        Image(systemName: "checkmark.circle.fill")
                            .foregroundColor(.green)
                    } else if isSelectedLens {
                        Text("Lens")
                            .font(.caption2.bold())
                            .foregroundColor(.accentColor)
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(manager.isSigningIn || user.disabled)

            Button {
                manager.selectUser(user)
            } label: {
                Image(systemName: "eyeglasses")
                    .font(.caption)
            }
            .buttonStyle(.borderless)
            .help("Impersonate rules lens only")
        }
    }

    // ─── Rules Denials Tab ───────────────────────────────────────────────────

    private var denialsView: some View {
        Group {
            if manager.recentDenials.isEmpty {
                VStack(spacing: 12) {
                    Spacer()
                    Image(systemName: "checkmark.shield.fill")
                        .font(.system(size: 48))
                        .foregroundColor(.green)
                    Text("Zero Rules Denials")
                        .font(.headline)
                    Text(PyricDebugCopy.emptyDenialsSubtitle)
                        .font(.caption)
                        .foregroundColor(.secondary)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 32)
                    Spacer()
                }
            } else {
                ScrollView {
                    LazyVStack(spacing: 12) {
                        ForEach(manager.recentDenials) { report in
                            RulesDenialCardView(report: report, manager: manager)
                        }
                    }
                    .padding()
                }
            }
        }
    }
}
