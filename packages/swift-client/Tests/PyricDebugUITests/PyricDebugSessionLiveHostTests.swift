import Foundation
import Testing
@testable import PyricFirestore
import FirebaseAuth
import PyricDatabase
import PyricDebugUI

private final class LiveRecorder<Element: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var items: [Element] = []

    var values: [Element] {
        lock.lock()
        defer { lock.unlock() }
        return items
    }

    func append(_ value: Element) {
        lock.lock()
        items.append(value)
        lock.unlock()
    }
}

@Suite("Pyric Debug UI Live-Host Session Switching Tests", .serialized)
struct PyricDebugSessionLiveHostTests {

    private func liveHostEndpoint() throws -> (host: String, port: Int)? {
        guard let rawBridgeURL = ProcessInfo.processInfo.environment["PYRIC_LIVE_BRIDGE_URL"],
              !rawBridgeURL.isEmpty else {
            return nil
        }
        let bridgeURL = try #require(URL(string: rawBridgeURL))
        let host = bridgeURL.host ?? "127.0.0.1"
        let port = try #require(bridgeURL.port)
        return (host, port)
    }

    private func makeLiveApp(prefix: String, host: String, port: Int) -> FirebaseApp {
        let app = FirebaseApp(
            name: "swift-debugui-\(prefix)-\(UUID().uuidString)",
            options: FirebaseOptions(
                projectID: "demo-swift-debug-ui-live",
                databaseURL: "https://demo-swift-debug-ui-live-default-rtdb.firebaseio.com",
                apiKey: "swift-debug-ui-key",
                googleAppID: "1:501:ios:debugui"
            )
        )
        app.useEmulator(withHost: host, port: port)
        return app
    }

    private func decodeJWTPayload(_ jwt: String) throws -> [String: AnySendable] {
        let parts = jwt.split(separator: ".")
        try #require(parts.count == 3, "Expected 3-segment JWT, got \(parts.count) parts")
        var base64 = String(parts[1])
            .replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
        let remainder = base64.count % 4
        if remainder != 0 {
            base64.append(String(repeating: "=", count: 4 - remainder))
        }
        let data = try #require(Data(base64Encoded: base64))
        let decoded = try JSONDecoder().decode(AnySendable.self, from: data)
        return try #require(decoded.dictionaryValue)
    }

    private func expectPermissionDenied(_ operation: () async throws -> Void) async {
        do {
            try await operation()
            Issue.record("Expected permission-denied error, but operation succeeded")
        } catch let bridgeError as PyricBridgeError {
            let isDenied = bridgeError.code == .permissionDenied
                || bridgeError.rawCode == "PERMISSION_DENIED"
                || bridgeError.rawCode == "permission-denied"
            #expect(isDenied, "Unexpected bridge error: \(bridgeError.rawCode)")
        } catch {
            Issue.record("Expected PyricBridgeError permission-denied, got: \(error)")
        }
    }

    @Test("Live host: create user with custom claims, switch real Auth sessions, mint Bearer JWTs, keep Admin Bypass distinct, and sign out")
    func testLiveHostSessionLifecycle() async throws {
        guard let endpoint = try liveHostEndpoint() else {
            return
        }

        let app = makeLiveApp(prefix: "session", host: endpoint.host, port: endpoint.port)
        let auth = Auth.auth(app: app)
        let firestore = Firestore.firestore(app: app)
        let database = Database.database(app: app)
        let controller = PyricDebugSessionController(auth: auth)
        defer { Task { await auth.bridgeClient.disconnect() } }

        let stateEvents = LiveRecorder<String?>()
        let tokenEvents = LiveRecorder<String?>()
        let stateHandle = auth.addStateDidChangeListener { _, user in
            stateEvents.append(user?.uid)
        }
        let tokenHandle = auth.addIDTokenDidChangeListener { _, user in
            tokenEvents.append(user?.uid)
        }
        defer {
            auth.removeStateDidChangeListener(stateHandle)
            auth.removeIDTokenDidChangeListener(tokenHandle)
        }

        let tag = UUID().uuidString.prefix(8).lowercased()

        // 1. Create and immediately sign in a local user with custom claims.
        let (editorRecord, editorUser) = try await controller.createAndSignInUser(
            email: "editor-\(tag)@example.test",
            displayName: "Local Editor",
            emailVerified: true,
            customClaims: [
                "role": .string("editor"),
                "tier": .int(2),
                "beta": .bool(true),
            ]
        )

        #expect(auth.currentUser?.uid == editorRecord.uid)
        #expect(editorUser.email == "editor-\(tag)@example.test")
        #expect(editorUser.displayName == "Local Editor")

        // Verify persistence in sandbox directory via auth.listUsers.
        let listedUsers = try await controller.refreshUsers()
        let persistedEditor = try #require(listedUsers.first(where: { $0.uid == editorRecord.uid }))
        #expect(persistedEditor.email == "editor-\(tag)@example.test")
        #expect(persistedEditor.customClaims["role"] == .string("editor"))
        #expect(persistedEditor.customClaims["tier"] == .int(2))
        #expect(persistedEditor.customClaims["beta"] == .bool(true))

        // Verify real signed sandbox Bearer JWT and getIDTokenResult().claims.
        let editorJWT = try await editorUser.getIDToken()
        let editorPayload = try decodeJWTPayload(editorJWT)
        #expect(editorPayload["sub"]?.stringValue == editorRecord.uid)
        #expect(editorPayload["user_id"]?.stringValue == editorRecord.uid)
        #expect(editorPayload["role"]?.stringValue == "editor")
        #expect(editorPayload["tier"]?.intValue == 2)
        #expect(editorPayload["beta"]?.boolValue == true)

        let editorTokenResult = try await editorUser.getIDTokenResult()
        #expect(editorTokenResult.claims["role"] as? String == "editor")
        #expect(editorTokenResult.claims["tier"] as? Int == 2)
        #expect(editorTokenResult.claims["beta"] as? Bool == true)

        // Verify Firestore and Realtime Database Security Rules enforce the real session's custom claims.
        try await firestore.document("role_items/editor/items/doc-\(tag)").setData(["owner": editorRecord.uid])
        let allowedDoc = try await firestore.document("role_items/editor/items/doc-\(tag)").getDocument()
        #expect(allowedDoc.exists == true)
        try await database.reference(withPath: "role_items/editor/doc-\(tag)").setValue(["owner": editorRecord.uid] as [String: Any])

        await expectPermissionDenied {
            try await firestore.document("role_items/reviewer/items/blocked-\(tag)").setData(["x": 1])
        }
        await expectPermissionDenied {
            try await database.reference(withPath: "role_items/reviewer/blocked-\(tag)").setValue(["x": 1] as [String: Any])
        }

        // 2. Create a second user with different claims and switch real sessions back and forth.
        let (reviewerRecord, reviewerUser) = try await controller.createAndSignInUser(
            email: "reviewer-\(tag)@example.test",
            displayName: "Local Reviewer",
            customClaims: ["role": .string("reviewer")]
        )
        #expect(auth.currentUser?.uid == reviewerRecord.uid)
        #expect(reviewerUser.uid == reviewerRecord.uid)

        let reviewerToken = try await reviewerUser.getIDTokenResult()
        #expect(reviewerToken.claims["role"] as? String == "reviewer")

        // Switch real session back to the first existing sandbox user via restoreSession(uid:).
        let restoredEditor = try await controller.signIn(as: persistedEditor)
        #expect(restoredEditor.uid == editorRecord.uid)
        #expect(auth.currentUser?.uid == editorRecord.uid)

        let restoredJWT = try await restoredEditor.getIDToken()
        let restoredPayload = try decodeJWTPayload(restoredJWT)
        #expect(restoredPayload["sub"]?.stringValue == editorRecord.uid)
        #expect(restoredPayload["role"]?.stringValue == "editor")

        // 3. Admin Bypass remains distinct from Active Auth Session.
        controller.toggleAdminBypass(true)
        #expect(controller.isAdminBypass == true)
        #expect(auth.currentUser?.uid == editorRecord.uid)

        // With Admin Bypass ON, writing to a different role succeeds in both Firestore and RTDB
        // while currentUser JWT stays editor.
        try await firestore.document("role_items/reviewer/items/admin-bypass-\(tag)").setData(["bypassed": true])
        try await database.reference(withPath: "role_items/reviewer/admin-bypass-\(tag)").setValue(["bypassed": true] as [String: Any])
        let stillEditorToken = try await auth.currentUser?.getIDTokenResult()
        #expect(stillEditorToken?.claims["role"] as? String == "editor")

        // Turning Admin Bypass OFF restores real session rules enforcement across Firestore and RTDB.
        controller.toggleAdminBypass(false)
        #expect(controller.isAdminBypass == false)
        await expectPermissionDenied {
            try await firestore.document("role_items/reviewer/items/after-bypass-\(tag)").setData(["x": 2])
        }
        await expectPermissionDenied {
            try await database.reference(withPath: "role_items/reviewer/after-bypass-\(tag)").setValue(["x": 2] as [String: Any])
        }

        // 4. Sign out clears currentUser, notifies listeners, and revokes authenticated Firestore access.
        try controller.signOut()
        #expect(auth.currentUser == nil)
        #expect(controller.activeLens == .anon)
        #expect(stateEvents.values == [nil, editorRecord.uid, reviewerRecord.uid, editorRecord.uid, nil])
        #expect(tokenEvents.values.last == Optional<String>.none)

        await expectPermissionDenied {
            try await firestore.document("role_items/editor/items/signed-out-\(tag)").setData(["x": 3])
        }
    }
}
