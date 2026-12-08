import Foundation
import Testing
import FirebaseCore

extension FirebaseParitySuites {
    @Suite("FirebaseCore Standalone Parity Suite", .serialized)
    struct FirebaseCoreOnlyImportTests {
        private static func writeTempFile(name: String, contents: String) throws -> URL {
            let dir = FileManager.default.temporaryDirectory
                .appendingPathComponent("pyric-firebase-options-\(UUID().uuidString)", isDirectory: true)
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            let fileURL = dir.appendingPathComponent(name)
            try contents.write(to: fileURL, atomically: true, encoding: .utf8)
            return fileURL
        }

        @Test("FirebaseApp.app() returns nil before configure(), non-nil after, and nil after delete/reset")
        func defaultAppOptionalityLifecycle() async throws {
            try await FirebaseParitySuites.withExclusiveGlobalAccess {
                FirebaseApp.resetAppsForTesting()
                defer { FirebaseApp.resetAppsForTesting() }

                #expect(FirebaseApp.app() == nil)
                #expect(FirebaseApp.allApps == nil)

                // Standard firebase-ios-sdk idempotent guard pattern
                if FirebaseApp.app() == nil {
                    let options = FirebaseOptions(
                        googleAppID: "1:1234567890:ios:abcdef123456",
                        gcmSenderID: "1234567890"
                    )
                    options.projectID = "demo-core-parity"
                    FirebaseApp.configure(options: options)
                }

                let configured = try #require(FirebaseApp.app())
                #expect(configured.name == FirebaseApp.defaultAppName)
                #expect(configured.options.googleAppID == "1:1234567890:ios:abcdef123456")
                #expect(configured.options.gcmSenderID == "1234567890")
                #expect(configured.options.projectID == "demo-core-parity")

                await configured.delete()
                #expect(FirebaseApp.app() == nil)
                #expect(FirebaseApp.allApps == nil)

                FirebaseApp.configure()
                let bareDefault = try #require(FirebaseApp.app())
                #expect(bareDefault.name == "[DEFAULT]")

                FirebaseApp.resetAppsForTesting()
                #expect(FirebaseApp.app() == nil)
            }
        }

        @Test("FirebaseOptions(contentsOfFile:) parses all GoogleService-Info.plist keys and defaults optional keys")
        func optionsFromValidPlistFiles() throws {
            let fullPlist = """
            <?xml version="1.0" encoding="UTF-8"?>
            <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
            <plist version="1.0">
            <dict>
                <key>PROJECT_ID</key>
                <string>demo-plist-project</string>
                <key>DATABASE_URL</key>
                <string>https://demo-plist-project-default-rtdb.firebaseio.com</string>
                <key>API_KEY</key>
                <string>AIzaSyDemoKeyValue12345</string>
                <key>GOOGLE_APP_ID</key>
                <string>1:555666777888:ios:1122334455667788</string>
                <key>GCM_SENDER_ID</key>
                <string>555666777888</string>
                <key>CLIENT_ID</key>
                <string>555666777888-client.apps.googleusercontent.com</string>
                <key>STORAGE_BUCKET</key>
                <string>demo-plist-project.firebasestorage.app</string>
                <key>BUNDLE_ID</key>
                <string>com.example.demoapp</string>
            </dict>
            </plist>
            """
            let fullURL = try Self.writeTempFile(name: "GoogleService-Info.plist", contents: fullPlist)
            defer { try? FileManager.default.removeItem(at: fullURL.deletingLastPathComponent()) }

            let parsed = try #require(FirebaseOptions(contentsOfFile: fullURL.path))
            #expect(parsed.projectID == "demo-plist-project")
            #expect(parsed.databaseURL == "https://demo-plist-project-default-rtdb.firebaseio.com")
            #expect(parsed.apiKey == "AIzaSyDemoKeyValue12345")
            #expect(parsed.googleAppID == "1:555666777888:ios:1122334455667788")
            #expect(parsed.gcmSenderID == "555666777888")
            #expect(parsed.clientID == "555666777888-client.apps.googleusercontent.com")
            #expect(parsed.storageBucket == "demo-plist-project.firebasestorage.app")
            #expect(parsed.bundleID == "com.example.demoapp")

            // Minimal plist with only required GOOGLE_APP_ID + GCM_SENDER_ID
            let minimalPlist = """
            <?xml version="1.0" encoding="UTF-8"?>
            <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
            <plist version="1.0">
            <dict>
                <key>GOOGLE_APP_ID</key>
                <string>1:111222333444:ios:minimal001</string>
                <key>GCM_SENDER_ID</key>
                <string>111222333444</string>
            </dict>
            </plist>
            """
            let minimalURL = try Self.writeTempFile(name: "GoogleService-Info-Minimal.plist", contents: minimalPlist)
            defer { try? FileManager.default.removeItem(at: minimalURL.deletingLastPathComponent()) }

            let minimal = try #require(FirebaseOptions(contentsOfFile: minimalURL.path))
            #expect(minimal.googleAppID == "1:111222333444:ios:minimal001")
            #expect(minimal.gcmSenderID == "111222333444")
            #expect(minimal.projectID == nil)
            #expect(minimal.databaseURL == nil)
            #expect(minimal.apiKey == nil)
            #expect(minimal.clientID == nil)
            #expect(minimal.storageBucket == nil)
            #expect(!minimal.bundleID.isEmpty)
        }

        @Test("FirebaseOptions(contentsOfFile:) returns nil for missing, directory, malformed, or incomplete plists")
        func optionsFromInvalidPlistInputs() throws {
            // Missing file & empty path
            #expect(FirebaseOptions(contentsOfFile: "") == nil)
            #expect(FirebaseOptions(contentsOfFile: "/nonexistent/path/GoogleService-Info-\(UUID().uuidString).plist") == nil)

            // Directory path
            let tempDir = FileManager.default.temporaryDirectory
                .appendingPathComponent("pyric-plist-dir-\(UUID().uuidString)", isDirectory: true)
            try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
            defer { try? FileManager.default.removeItem(at: tempDir) }
            #expect(FirebaseOptions(contentsOfFile: tempDir.path) == nil)

            // Malformed XML
            let malformedURL = try Self.writeTempFile(name: "Malformed.plist", contents: "<plist><dict><key>broken")
            defer { try? FileManager.default.removeItem(at: malformedURL.deletingLastPathComponent()) }
            #expect(FirebaseOptions(contentsOfFile: malformedURL.path) == nil)

            // Non-dictionary plist root (<array>)
            let arrayPlist = """
            <?xml version="1.0" encoding="UTF-8"?>
            <plist version="1.0"><array><string>not-a-dict</string></array></plist>
            """
            let arrayURL = try Self.writeTempFile(name: "Array.plist", contents: arrayPlist)
            defer { try? FileManager.default.removeItem(at: arrayURL.deletingLastPathComponent()) }
            #expect(FirebaseOptions(contentsOfFile: arrayURL.path) == nil)

            // Missing GOOGLE_APP_ID
            let missingAppIDPlist = """
            <?xml version="1.0" encoding="UTF-8"?>
            <plist version="1.0"><dict>
                <key>GCM_SENDER_ID</key><string>123456</string>
                <key>PROJECT_ID</key><string>demo-missing-app-id</string>
            </dict></plist>
            """
            let missingAppIDURL = try Self.writeTempFile(name: "MissingAppID.plist", contents: missingAppIDPlist)
            defer { try? FileManager.default.removeItem(at: missingAppIDURL.deletingLastPathComponent()) }
            #expect(FirebaseOptions(contentsOfFile: missingAppIDURL.path) == nil)

            // Missing GCM_SENDER_ID
            let missingSenderPlist = """
            <?xml version="1.0" encoding="UTF-8"?>
            <plist version="1.0"><dict>
                <key>GOOGLE_APP_ID</key><string>1:123456:ios:abcdef</string>
                <key>PROJECT_ID</key><string>demo-missing-sender</string>
            </dict></plist>
            """
            let missingSenderURL = try Self.writeTempFile(name: "MissingSender.plist", contents: missingSenderPlist)
            defer { try? FileManager.default.removeItem(at: missingSenderURL.deletingLastPathComponent()) }
            #expect(FirebaseOptions(contentsOfFile: missingSenderURL.path) == nil)

            // Blank GOOGLE_APP_ID
            let blankAppIDPlist = """
            <?xml version="1.0" encoding="UTF-8"?>
            <plist version="1.0"><dict>
                <key>GOOGLE_APP_ID</key><string>   </string>
                <key>GCM_SENDER_ID</key><string>123456</string>
            </dict></plist>
            """
            let blankAppIDURL = try Self.writeTempFile(name: "BlankAppID.plist", contents: blankAppIDPlist)
            defer { try? FileManager.default.removeItem(at: blankAppIDURL.deletingLastPathComponent()) }
            #expect(FirebaseOptions(contentsOfFile: blankAppIDURL.path) == nil)
        }
    }
}
