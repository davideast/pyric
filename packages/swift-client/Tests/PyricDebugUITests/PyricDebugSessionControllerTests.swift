import Foundation
import Testing
@testable import PyricFirestore
@testable import FirebaseAuth
@testable import PyricDebugUI

private final class LockedRecorder<Element: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var items: [Element] = []

    var values: [Element] {
        lock.lock()
        defer { lock.unlock() }
        return items
    }

    func append(_ element: Element) {
        lock.lock()
        items.append(element)
        lock.unlock()
    }
}

@Suite("Pyric Debug Session Controller & Copy Parity Tests")
struct PyricDebugSessionControllerTests {

    private func setupHarness() async throws -> (PyricDebugSessionController, Auth, PyricBridgeClient, MockDebugChannel) {
        let channel = MockDebugChannel()
        let client = PyricBridgeClient(channel: channel)

        let attachTask = Task {
            let frame = try await channel.awaitNextSentMessage()
            #expect(frame["type"]?.stringValue == "attach")
            try channel.simulateServerMessage([
                "type": "attach-ack",
                "protocol": 1,
                "peerConnected": true,
                "bridgeVersion": "0.1.0",
            ])
        }

        try await client.connect()
        _ = try await attachTask.value

        let app = FirebaseApp(name: "SessionControllerTest-\(UUID().uuidString)")
        let auth = Auth(app: app, bridgeClient: client)
        let controller = PyricDebugSessionController(auth: auth, bridgeClient: client)

        return (controller, auth, client, channel)
    }

    @Test("refreshUsers parses AuthUserRecord wire payload including photoUrl, claims, and flags")
    func testRefreshUsers() async throws {
        let (controller, _, client, channel) = try await setupHarness()
        defer { Task { await client.disconnect() } }

        let task = Task { try await controller.refreshUsers() }
        let frame = try await channel.awaitNextSentMessage()
        #expect(frame["op"]?["method"]?.stringValue == "auth.listUsers")
        let opId = try #require(frame["id"]?.stringValue)

        try channel.simulateServerMessage([
            "type": "worker-res",
            "id": opId,
            "ok": true,
            "res": [
                [
                    "uid": "u-alice",
                    "email": "alice@example.test",
                    "displayName": "Alice Dev",
                    "photoUrl": "https://example.test/alice.png",
                    "tenantId": "tenant-alpha",
                    "customClaims": ["role": "admin", "tier": 2],
                    "emailVerified": true,
                    "disabled": false,
                    "isAnonymous": false,
                ],
                [
                    "uid": "u-disabled",
                    "email": "disabled@example.test",
                    "disabled": true,
                ],
            ],
        ])

        let users = try await task.value
        #expect(users.count == 2)
        #expect(controller.users.count == 2)
        #expect(users[0].uid == "u-alice")
        #expect(users[0].photoURL == "https://example.test/alice.png")
        #expect(users[0].tenantId == "tenant-alpha")
        #expect(users[0].emailVerified == true)
        #expect(users[0].customClaims["role"]?.stringValue == "admin")
        #expect(users[0].customClaims["tier"]?.intValue == 2)
        #expect(users[1].disabled == true)
    }

    @Test("signIn(as:) restores real Auth session, fires listeners, aligns rules lens, and mints token")
    func testSignInRestoresRealSessionAndFiresListeners() async throws {
        let (controller, auth, client, channel) = try await setupHarness()
        defer { Task { await client.disconnect() } }

        let stateUids = LockedRecorder<String?>()
        let tokenUids = LockedRecorder<String?>()
        let stateHandle = auth.addStateDidChangeListener { _, user in
            stateUids.append(user?.uid)
        }
        let tokenHandle = auth.addIDTokenDidChangeListener { _, user in
            tokenUids.append(user?.uid)
        }
        defer {
            auth.removeStateDidChangeListener(stateHandle)
            auth.removeIDTokenDidChangeListener(tokenHandle)
        }

        // Start with a non-admin impersonation override that should clear on real sign-in.
        controller.selectAnonLens()
        #expect(controller.hasRulesLensOverride == true)

        let alice = SandboxUserRecord(
            uid: "u-alice",
            email: "alice@example.test",
            displayName: "Alice",
            customClaims: ["role": .string("editor")]
        )

        let signInTask = Task { try await controller.signIn(as: alice) }
        let restoreFrame = try await channel.awaitNextSentMessage()
        #expect(restoreFrame["op"]?["method"]?.stringValue == "auth.restorePortSession")
        #expect(restoreFrame["op"]?["uid"]?.stringValue == "u-alice")
        let restoreId = try #require(restoreFrame["id"]?.stringValue)

        try channel.simulateServerMessage([
            "type": "worker-res",
            "id": restoreId,
            "ok": true,
            "res": [
                "uid": "u-alice",
                "email": "alice@example.test",
                "displayName": "Alice",
                "providerId": "password",
                "customClaims": ["role": "editor"],
            ],
        ])

        let signedInUser = try await signInTask.value
        #expect(signedInUser.uid == "u-alice")
        #expect(auth.currentUser?.uid == "u-alice")
        #expect(controller.currentUser?.uid == "u-alice")
        #expect(controller.hasRulesLensOverride == false)
        #expect(controller.activeLens == .asUser(uid: "u-alice", tenant: nil, token: ["role": .string("editor")]))
        #expect(stateUids.values == [nil, "u-alice"])
        #expect(tokenUids.values == [nil, "u-alice"])

        // Verify currentUser?.getIDToken() dispatches auth.getIdToken over the bridge.
        let tokenTask = Task { try await auth.currentUser?.getIDToken() }
        let tokenFrame = try await channel.awaitNextSentMessage()
        #expect(tokenFrame["op"]?["method"]?.stringValue == "auth.getIdToken")
        let tokenId = try #require(tokenFrame["id"]?.stringValue)
        try channel.simulateServerMessage([
            "type": "worker-res",
            "id": tokenId,
            "ok": true,
            "res": "header.payload.signature",
        ])

        let mintedToken = try await tokenTask.value
        #expect(mintedToken == "header.payload.signature")
    }

    @Test("signIn(as:) throws userNotFound when restoreSession returns null")
    func testSignInMissingUserThrows() async throws {
        let (controller, auth, client, channel) = try await setupHarness()
        defer { Task { await client.disconnect() } }

        let signInTask = Task { try await controller.signIn(uid: "missing-uid") }
        let frame = try await channel.awaitNextSentMessage()
        #expect(frame["op"]?["method"]?.stringValue == "auth.restorePortSession")
        let opId = try #require(frame["id"]?.stringValue)
        try channel.simulateServerMessage([
            "type": "worker-res",
            "id": opId,
            "ok": true,
            "res": NSNull(),
        ])

        do {
            _ = try await signInTask.value
            Issue.record("Expected PyricLocalSignInError.userNotFound")
        } catch let err as PyricLocalSignInError {
            #expect(err == .userNotFound(uid: "missing-uid"))
        }
        #expect(auth.currentUser == nil)
    }

    @Test("createAndSignInUser sends auth.adminCreateUser then auth.restorePortSession and updates directory")
    func testCreateAndSignInUser() async throws {
        let (controller, auth, client, channel) = try await setupHarness()
        defer { Task { await client.disconnect() } }

        let task = Task {
            try await controller.createAndSignInUser(
                email: "newdev@example.test",
                displayName: "New Dev",
                customClaims: ["role": .string("maintainer"), "level": .int(4)]
            )
        }

        let createFrame = try await channel.awaitNextSentMessage()
        #expect(createFrame["op"]?["method"]?.stringValue == "auth.adminCreateUser")
        let req = createFrame["op"]?["request"]?.dictionaryValue
        #expect(req?["email"]?.stringValue == "newdev@example.test")
        #expect(req?["displayName"]?.stringValue == "New Dev")
        #expect(req?["customClaims"]?["role"]?.stringValue == "maintainer")
        #expect(req?["customClaims"]?["level"]?.intValue == 4)

        let createId = try #require(createFrame["id"]?.stringValue)
        try channel.simulateServerMessage([
            "type": "worker-res",
            "id": createId,
            "ok": true,
            "res": [
                "uid": "user-generated-1",
                "email": "newdev@example.test",
                "displayName": "New Dev",
                "customClaims": ["role": "maintainer", "level": 4],
            ],
        ])

        let restoreFrame = try await channel.awaitNextSentMessage()
        #expect(restoreFrame["op"]?["method"]?.stringValue == "auth.restorePortSession")
        #expect(restoreFrame["op"]?["uid"]?.stringValue == "user-generated-1")
        let restoreId = try #require(restoreFrame["id"]?.stringValue)
        try channel.simulateServerMessage([
            "type": "worker-res",
            "id": restoreId,
            "ok": true,
            "res": [
                "uid": "user-generated-1",
                "email": "newdev@example.test",
                "displayName": "New Dev",
                "providerId": "password",
                "customClaims": ["role": "maintainer", "level": 4],
            ],
        ])

        let (record, user) = try await task.value
        #expect(record.uid == "user-generated-1")
        #expect(user.uid == "user-generated-1")
        #expect(user.claims["role"]?.stringValue == "maintainer")
        #expect(auth.currentUser?.uid == "user-generated-1")
        #expect(controller.users.contains(where: { $0.uid == "user-generated-1" }))
    }

    @Test("Admin Bypass and impersonation lens remain distinct from active Auth session, and signOut clears currentUser")
    func testAdminBypassDistinctAndSignOutClearsSession() async throws {
        let (controller, auth, client, channel) = try await setupHarness()
        defer { Task { await client.disconnect() } }

        let alice = SandboxUserRecord(uid: "u-alice", email: "alice@example.test")
        let bob = SandboxUserRecord(uid: "u-bob", email: "bob@example.test", customClaims: ["role": .string("reviewer")])

        // Sign in as Alice
        let aliceTask = Task { try await controller.signIn(as: alice) }
        let frame1 = try await channel.awaitNextSentMessage()
        let id1 = try #require(frame1["id"]?.stringValue)
        try channel.simulateServerMessage([
            "type": "worker-res", "id": id1, "ok": true,
            "res": ["uid": "u-alice", "email": "alice@example.test", "providerId": "password"],
        ])
        _ = try await aliceTask.value
        #expect(auth.currentUser?.uid == "u-alice")

        // Enable Admin Bypass: currentUser stays Alice, lens becomes .admin
        controller.toggleAdminBypass(true)
        #expect(controller.isAdminBypass == true)
        #expect(controller.activeLens == .admin)
        #expect(auth.currentUser?.uid == "u-alice")

        // Switch real session to Bob while Admin Bypass is enabled: bypass stays ON
        let bobTask = Task { try await controller.signIn(as: bob, preserveAdminBypass: true) }
        let frame2 = try await channel.awaitNextSentMessage()
        let id2 = try #require(frame2["id"]?.stringValue)
        try channel.simulateServerMessage([
            "type": "worker-res", "id": id2, "ok": true,
            "res": ["uid": "u-bob", "email": "bob@example.test", "customClaims": ["role": "reviewer"]],
        ])
        _ = try await bobTask.value
        #expect(auth.currentUser?.uid == "u-bob")
        #expect(controller.isAdminBypass == true)

        // Disable Admin Bypass: lens returns to Bob's real session
        controller.toggleAdminBypass(false)
        #expect(controller.isAdminBypass == false)
        #expect(controller.activeLens == .asUser(uid: "u-bob", tenant: nil, token: ["role": .string("reviewer")]))

        // Rules-lens impersonation as Alice leaves currentUser on Bob
        controller.impersonateLens(alice)
        #expect(controller.activeLens == .asUser(uid: "u-alice", tenant: nil, token: nil))
        #expect(auth.currentUser?.uid == "u-bob")
        controller.clearRulesLensOverride()
        #expect(controller.activeLens == .asUser(uid: "u-bob", tenant: nil, token: ["role": .string("reviewer")]))

        // Sign out clears currentUser and resets activeLens to .anon
        try controller.signOut()
        #expect(auth.currentUser == nil)
        #expect(controller.currentUser == nil)
        #expect(controller.activeLens == .anon)
        let signOutFrame = try await channel.awaitNextSentMessage()
        #expect(signOutFrame["op"]?["method"]?.stringValue == "auth.signOut")
    }

    @Test("PyricCustomClaimsParser parses JSON objects, key=value lines, and rejects invalid or reserved claims")
    func testCustomClaimsParserAndDraftValidation() throws {
        #expect(try PyricCustomClaimsParser.parseInput("   ").isEmpty)

        let fromJSON = try PyricCustomClaimsParser.parseInput(#"{"role":"admin","tier":3,"beta":true,"tags":["a","b"]}"#)
        #expect(fromJSON["role"] == .string("admin"))
        #expect(fromJSON["tier"] == .int(3))
        #expect(fromJSON["beta"] == .bool(true))
        #expect(fromJSON["tags"] == .array([.string("a"), .string("b")]))

        let fromLines = try PyricCustomClaimsParser.parseInput("""
            role=editor
            level=2
            ratio=1.5
            active=true
            scopes=["read","write"]
            """)
        #expect(fromLines["role"] == .string("editor"))
        #expect(fromLines["level"] == .int(2))
        #expect(fromLines["ratio"] == .double(1.5))
        #expect(fromLines["active"] == .bool(true))
        #expect(fromLines["scopes"] == .array([.string("read"), .string("write")]))

        #expect(throws: PyricLocalSignInError.reservedCustomClaim("sub")) {
            _ = try PyricCustomClaimsParser.parseInput(#"{"sub":"forged"}"#)
        }
        #expect(throws: PyricLocalSignInError.reservedCustomClaim("firebase")) {
            _ = try PyricCustomClaimsParser.parseInput("firebase=override")
        }
        #expect(throws: PyricLocalSignInError.self) {
            _ = try PyricCustomClaimsParser.parseJSONObject("[1, 2, 3]")
        }
        #expect(throws: PyricLocalSignInError.self) {
            _ = try PyricCustomClaimsParser.parseInput("missing-equals-sign")
        }

        let invalidDraft = SandboxUserDraft(password: "secret123")
        #expect(throws: PyricLocalSignInError.passwordRequiresEmail) {
            _ = try invalidDraft.toCreateUserRequest()
        }
    }

    @Test("PyricDebugCopy accurately covers both Firestore and Realtime Database and formats deterministically")
    func testDebugCopyParityAndFormatting() {
        #expect(PyricDebugCopy.adminBypassSubtitle.contains("Firestore"))
        #expect(PyricDebugCopy.adminBypassSubtitle.contains("Realtime Database"))
        #expect(PyricDebugCopy.emptyDenialsSubtitle.contains("Firestore"))
        #expect(PyricDebugCopy.emptyDenialsSubtitle.contains("Realtime Database"))

        #expect(PyricDebugCopy.engineDisplayName(for: "firestore") == "Firestore")
        #expect(PyricDebugCopy.engineDisplayName(for: "rtdb") == "Realtime Database")
        #expect(PyricDebugCopy.engineDisplayName(for: "storage") == "Cloud Storage")

        let fsReport = RulesDenialReport(engine: "firestore")
        let rtdbReport = RulesDenialReport(engine: "rtdb")
        #expect(PyricDebugCopy.proposedDataTitle(for: fsReport) == "Proposed Data (request.resource.data)")
        #expect(PyricDebugCopy.proposedDataTitle(for: rtdbReport) == "Proposed Value (newData)")
        #expect(PyricDebugCopy.existingDataTitle(for: fsReport) == "Existing Data (resource.data)")
        #expect(PyricDebugCopy.existingDataTitle(for: rtdbReport) == "Existing Data (data)")

        let badges = PyricDebugCopy.sortedClaimBadges(
            for: [
                "z_flag": .bool(true),
                "aud": .string("demo"),
                "a_role": .string("editor"),
                "sub": .string("u1"),
            ],
            excludingStandardClaims: true
        )
        #expect(badges.map(\.key) == ["a_role", "z_flag"])
        #expect(badges.map(\.formatted) == ["a_role: editor", "z_flag: true"])

        let users = [
            SandboxUserRecord(uid: "u-1", email: "alice@example.test", displayName: "Alice", customClaims: ["role": .string("ops")]),
            SandboxUserRecord(uid: "u-2", email: "bob@example.test", displayName: "Bob", tenantId: "tenant-west"),
        ]
        #expect(PyricDebugCopy.filterUsers(users, matching: "ops").map(\.uid) == ["u-1"])
        #expect(PyricDebugCopy.filterUsers(users, matching: "tenant-west").map(\.uid) == ["u-2"])
        #expect(PyricDebugCopy.filterUsers(users, matching: "").count == 2)
    }
}
