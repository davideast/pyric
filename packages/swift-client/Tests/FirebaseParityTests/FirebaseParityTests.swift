import Foundation
import Testing
import FirebaseCore
import FirebaseAuth
import FirebaseFirestore
import FirebaseDatabase
import FirebaseAppCheck
import FirebaseStorage
import FirebaseAI
import FirebaseFunctions
import FirebaseMessaging
import FirebaseCrashlytics

@Suite("Firebase Parity Suite", .serialized)
enum FirebaseParitySuites {
    /// Exposes the package-scoped process-wide singleton gate to sibling files in
    /// `FirebaseParityTests` (such as `FirebaseCoreOnlyImportTests.swift`) without
    /// expanding their module imports beyond `FirebaseCore`.
    static func withExclusiveGlobalAccess<T>(
        isolation: isolated (any Actor)? = #isolation,
        _ operation: () async throws -> T
    ) async rethrows -> T {
        try await FirebaseGlobalTestGate.shared.withExclusiveAccess(isolation: isolation, operation)
    }

    @Suite("Firebase Multi-Module Drop-In Parity Suite", .serialized)
    struct FirebaseMultiModuleParityTests {

        @Test("Importing all Firebase* modules together compiles with zero symbol ambiguity")
        func multiModuleCombinedImportAndFactoryResolution() async throws {
            try await FirebaseParitySuites.withExclusiveGlobalAccess {
                Auth.reset()
                Firestore.reset()
                Database.reset()
                AppCheck.reset()
                Storage.reset()
                FirebaseAI.reset()
                Functions.reset()
                Crashlytics.reset()
                FirebaseApp.resetAppsForTesting()
                defer {
                    Auth.reset()
                    Firestore.reset()
                    Database.reset()
                    AppCheck.reset()
                    Storage.reset()
                    FirebaseAI.reset()
                    Functions.reset()
                    Crashlytics.reset()
                    FirebaseApp.resetAppsForTesting()
                }

                #expect(FirebaseApp.app() == nil)

                let options = FirebaseOptions(
                    googleAppID: "1:777888999000:ios:dropinparity01",
                    gcmSenderID: "777888999000"
                )
                options.projectID = "demo-dropin-parity"
                options.databaseURL = "https://demo-dropin-parity-default-rtdb.firebaseio.com"
                options.storageBucket = "demo-dropin-parity.appspot.com"
                options.apiKey = "demo-api-key"

                FirebaseApp.configure(options: options)
                let app = try #require(FirebaseApp.app())

                let auth = Auth.auth()
                let firestore = Firestore.firestore()
                let database = Database.database()
                let appCheck = AppCheck.appCheck()
                let storage = Storage.storage()
                let ai: FirebaseAI = FirebaseAI.firebaseAI()
                let functions = Functions.functions()
                let messaging = Messaging.messaging()
                let crashlytics = Crashlytics.crashlytics()

                #expect(auth.app === app)
                #expect(firestore.app === app)
                #expect(database.app === app)
                #expect(appCheck.app === app)
                #expect(storage.app === app)
                #expect(ai.app === app)
                #expect(functions.app === app)
                #expect(messaging.app === app)
                #expect(crashlytics.app === app)

                // Cross-module types remain unambiguous
                let ts = Timestamp(seconds: 1_700_000_000, nanoseconds: 0)
                let geo = GeoPoint(latitude: 37.7749, longitude: -122.4194)
                let fieldVal = FieldValue.serverTimestamp()
                #expect(ts.seconds == 1_700_000_000)
                #expect(geo.latitude == 37.7749)
                _ = fieldVal

                await Messaging.evictInstance(for: app)
                await Crashlytics.evictInstance(for: app)
            }
        }

        @Test("AuthTokenResult.claims exposes [String: Any] with native Swift value casts and Sendable parity")
        func authTokenResultNativeClaimsParity() async throws {
            let wire: [String: AnySendable] = [
                "token": .string("header.payload.signature"),
                "signInProvider": .string("password"),
                "expirationTime": .string("2027-01-01T01:00:00.000Z"),
                "authTime": .string("2027-01-01T00:00:00.000Z"),
                "issuedAtTime": .string("2027-01-01T00:00:00.000Z"),
                "claims": .dictionary([
                    "role": .string("editor"),
                    "tier": .int(3),
                    "verified": .bool(true),
                    "score": .double(98.5),
                    "optionalNote": .null,
                    "scopes": .array([.string("read"), .string("write")]),
                    "mixed": .array([.string("a"), .int(2), .bool(false), .null]),
                    "firebase": .dictionary([
                        "sign_in_provider": .string("password"),
                        "tenant": .string("team-alpha"),
                    ]),
                ]),
            ]

            let result = AuthTokenResult.fromWire(wire)
            let claims: [String: Any] = result.claims

            #expect(claims["role"] as? String == "editor")
            #expect(claims["tier"] as? Int == 3)
            #expect(claims["verified"] as? Bool == true)
            #expect(claims["score"] as? Double == 98.5)
            #expect(claims["optionalNote"] is NSNull)
            #expect(claims["scopes"] as? [String] == ["read", "write"])

            let mixed = try #require(claims["mixed"] as? [Any])
            #expect(mixed.count == 4)
            #expect(mixed[0] as? String == "a")
            #expect(mixed[1] as? Int == 2)
            #expect(mixed[2] as? Bool == false)
            #expect(mixed[3] is NSNull)

            let firebaseMeta = try #require(claims["firebase"] as? [String: Any])
            #expect(firebaseMeta["sign_in_provider"] as? String == "password")
            #expect(firebaseMeta["tenant"] as? String == "team-alpha")

            // Sendable typed helper matches and AuthTokenResult crosses Task boundaries cleanly
            #expect(result.sendableClaims["role"]?.stringValue == "editor")
            #expect(result.sendableClaims["tier"]?.intValue == 3)
            let roleFromTask = await Task.detached { result.claims["role"] as? String }.value
            #expect(roleFromTask == "editor")

            // Direct public init with [String: Any] preserves native casts and Equatable
            let now = Date(timeIntervalSince1970: 1_700_000_000)
            let constructedA = AuthTokenResult(
                token: "tok-1",
                expirationDate: now.addingTimeInterval(3600),
                authDate: now,
                issuedAtDate: now,
                signInProvider: "custom",
                claims: [
                    "role": "admin",
                    "level": 7,
                    "active": true,
                    "weight": 1.25,
                    "empty": NSNull(),
                    "nested": ["k": "v"],
                ]
            )
            let constructedB = AuthTokenResult(
                token: "tok-1",
                expirationDate: now.addingTimeInterval(3600),
                authDate: now,
                issuedAtDate: now,
                signInProvider: "custom",
                sendableClaims: [
                    "role": .string("admin"),
                    "level": .int(7),
                    "active": .bool(true),
                    "weight": .double(1.25),
                    "empty": .null,
                    "nested": .dictionary(["k": .string("v")]),
                ]
            )
            #expect(constructedA == constructedB)
            #expect(constructedA.claims["role"] as? String == "admin")
            #expect(constructedA.claims["level"] as? Int == 7)
            #expect(constructedA.claims["active"] as? Bool == true)
            #expect(constructedA.claims["weight"] as? Double == 1.25)
            #expect(constructedA.claims["empty"] is NSNull)
            #expect((constructedA.claims["nested"] as? [String: Any])?["k"] as? String == "v")
        }

        @Test("Public Crashlytics sandbox-testing helpers work without @testable import")
        func publicCrashlyticsTestingHelpers() async {
            let app = FirebaseApp(
                name: FirebaseApp.defaultAppName,
                options: FirebaseOptions(
                    googleAppID: "1:444555666777:ios:crashpublic01",
                    gcmSenderID: "444555666777"
                ),
                environment: [:]
            )
            let bridgeClient = PyricBridgeClient(
                endpoint: URL(string: "ws://127.0.0.1:5174/__pyric/sandbox")!
            )
            let crashlytics = Crashlytics.crashlytics(app: app, bridgeClient: bridgeClient)

            let defaultModel = ExceptionModel(name: "NonFatalSample", reason: "Recoverable issue")
            #expect(defaultModel.isFatal == false)
            defaultModel.isFatal = true
            #expect(defaultModel.isFatal == true)

            let fatalViaInit = ExceptionModel(
                name: "FatalSample",
                reason: "Simulated fatal crash",
                isFatal: true
            )
            fatalViaInit.stackTrace = [
                StackFrame(symbol: "AppController.trigger()", file: "AppController.swift", line: 42),
            ]
            #expect(fatalViaInit.isFatal == true)

            #expect(crashlytics.didCrashDuringPreviousExecution() == false)
            crashlytics.simulatePreviousCrashForTesting()
            #expect(crashlytics.didCrashDuringPreviousExecution() == true)
            crashlytics.simulatePreviousCrashForTesting(false)
            #expect(crashlytics.didCrashDuringPreviousExecution() == false)

            await crashlytics.disconnect()
            await bridgeClient.disconnect()
            await app.delete()
        }
    }
}
