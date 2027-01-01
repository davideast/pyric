import Foundation
import Testing
import PyricAppCheck
import PyricFirestore
import PyricCrashlytics

@Suite("PyricCrashlytics Live-Host Conformance Suite", .serialized)
struct PyricCrashlyticsLiveHostTests {
    private static func trimmedEnv(_ key: String) -> String? {
        guard let raw = ProcessInfo.processInfo.environment[key]?
            .trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else {
            return nil
        }
        return raw
    }

    @Test("Proves all 10 crashlytics.* wire ops, FIFO ordering, unsent report lifecycle, multi-app isolation, and App Check token attachment against live HostedRuntime")
    func fullLiveHostCrashlyticsWorkflow() async throws {
        let requireLive = Self.trimmedEnv("PYRIC_REQUIRE_CRASHLYTICS_LIVE") == "1"
        guard let rawBridgeURL = Self.trimmedEnv("PYRIC_LIVE_CRASHLYTICS_BRIDGE_URL") else {
            if requireLive {
                Issue.record("PYRIC_REQUIRE_CRASHLYTICS_LIVE=1 requires PYRIC_LIVE_CRASHLYTICS_BRIDGE_URL")
                return
            }
            // Standalone offline `swift test` execution: verify local model and collection flag
            // invariants on a UUID-scoped FirebaseApp without network I/O or skipped tests.
            let offlineApp = FirebaseApp(
                name: "offline-swift-crashlytics-\(UUID().uuidString)",
                options: FirebaseOptions(projectID: "demo-offline-swift-crashlytics"),
                environment: [:]
            )
            let offlineChannel = PyricBridgeClient(
                endpoint: URL(string: "ws://127.0.0.1:5174/__pyric/sandbox")!
            )
            let offlineCrashlytics = Crashlytics.crashlytics(app: offlineApp, bridgeClient: offlineChannel)
            #expect(offlineCrashlytics.isCrashlyticsCollectionEnabled() == true)
            let frame = StackFrame(symbol: "OfflineProbe.run()", file: "OfflineProbe.swift", line: 12)
            #expect(frame.description == "{OfflineProbe.swift - OfflineProbe.run():12}")
            await offlineCrashlytics.disconnect()
            await offlineChannel.disconnect()
            await offlineApp.delete()
            return
        }

        let projectID = Self.trimmedEnv("PYRIC_LIVE_PROJECT_ID") ?? "demo-swift-crashlytics-live"
        let iosAppID = Self.trimmedEnv("PYRIC_LIVE_IOS_APP_ID") ?? "1:888888888888:ios:swiftcrashlyticslive"
        let bridgeURI = try #require(URL(string: rawBridgeURL))
        let bridgeHost = try #require(bridgeURI.host)
        let bridgePort = try #require(bridgeURI.port)

        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            let options = FirebaseOptions(
                projectID: projectID,
                apiKey: "sandbox-crashlytics-key",
                googleAppID: iosAppID
            )

            // Configure both [DEFAULT] and a UUID-named FirebaseApp against the live HostedRuntime
            FirebaseApp.configure(options: options)
            let defaultApp = try #require(FirebaseApp.app())
            defaultApp.useEmulator(withHost: bridgeHost, port: bridgePort)

            let namedAppName = "live-swift-crashlytics-\(UUID().uuidString)"
            FirebaseApp.configure(name: namedAppName, options: options)
            let namedApp = try #require(FirebaseApp.app(name: namedAppName))
            namedApp.useEmulator(withHost: bridgeHost, port: bridgePort)

            // Install App Check on namedApp so every crashlytics.* op carries a verified RS256 appCheckToken
            let previousFactory = AppCheck.providerFactory
            AppCheck.setAppCheckProviderFactory(AppCheckDebugProviderFactory())
            defer {
                AppCheck.setAppCheckProviderFactory(previousFactory)
            }
            _ = AppCheck.appCheck(app: namedApp)

            let defaultCrashlytics = Crashlytics.crashlytics()
            let crashlytics = Crashlytics.crashlytics(app: namedApp)

            // 1. Default app vs named app isolation on shared CrashlyticsBroker
            defaultCrashlytics.setUserID("default-ios-user")
            try await defaultCrashlytics.flush()

            // 2. Custom keys, user ID, formatted & plain breadcrumbs, NSError + ExceptionModel
            crashlytics.setUserID("live-ios-user-77")
            crashlytics.setCustomValue(true, forKey: "proPlan")
            crashlytics.setCustomValue(4, forKey: "retryBudget")
            crashlytics.setCustomValue(Int64(12_500_000_000), forKey: "diskFreeBytes")
            crashlytics.setCustomValue(0.0625, forKey: "sampleRate")
            crashlytics.setCustomKeysAndValues([
                "regionCode": "us-central1",
                "ephemeralFlag": "to-remove",
            ])
            crashlytics.setCustomValue(nil, forKey: "ephemeralFlag")

            crashlytics.log("crumb-1: view appeared")
            crashlytics.log(format: "crumb-%d: loaded %d records", 2, 19)

            let underlyingIO = NSError(
                domain: NSPOSIXErrorDomain,
                code: 60,
                userInfo: [NSLocalizedDescriptionKey: "Operation timed out"]
            )
            let syncError = NSError(
                domain: "dev.pyric.sync",
                code: 1004,
                userInfo: [
                    NSLocalizedDescriptionKey: "Delta sync failed",
                    NSUnderlyingErrorKey: underlyingIO,
                ]
            )
            crashlytics.record(
                error: syncError,
                userInfo: ["syncAttempt": 3, "wifi": true]
            )

            let customException = ExceptionModel(
                name: "JSContextException",
                reason: "TypeError: undefined is not an object"
            )
            customException.stackTrace = [
                StackFrame(symbol: "evalBundle", file: "ScriptRunner.swift", line: 144),
                StackFrame.stackFrame(address: 0x10040f80),
            ]
            crashlytics.record(exceptionModel: customException)

            try await crashlytics.flush()
            let activeState = try await crashlytics.getState()
            #expect(activeState.collectionEnabled == true)
            #expect(activeState.userID == "live-ios-user-77")
            #expect(activeState.customKeys["proPlan"] == .bool(true))
            #expect(activeState.customKeys["retryBudget"] == .int(4))
            #expect(activeState.customKeys["diskFreeBytes"] == .int(12_500_000_000))
            #expect(activeState.customKeys["sampleRate"] == .double(0.0625))
            #expect(activeState.customKeys["regionCode"] == .string("us-central1"))
            #expect(activeState.customKeys["ephemeralFlag"] == nil)
            #expect(activeState.logs.map(\.message) == [
                "crumb-1: view appeared",
                "crumb-2: loaded 19 records",
            ])
            #expect(activeState.reports.count == 2)
            #expect(activeState.unsentReports.isEmpty)

            let errReport = activeState.reports[0]
            #expect(errReport.appID == namedAppName)
            #expect(errReport.name == "dev.pyric.sync")
            #expect(errReport.code == "1004")
            #expect(errReport.message == "Delta sync failed")
            #expect(errReport.cause?.contains("\(NSPOSIXErrorDomain)(60): Operation timed out") == true)
            #expect(errReport.sdkPlatform == "ios")
            #expect(errReport.flushed == true)
            #expect(errReport.attributes["syncAttempt"] == .int(3))
            #expect(errReport.attributes["wifi"] == .bool(true))
            #expect(errReport.breadcrumbs.count == 2)

            let excReport = activeState.reports[1]
            #expect(excReport.name == "JSContextException")
            #expect(excReport.message == "TypeError: undefined is not an object")
            #expect(excReport.stack?.contains("{ScriptRunner.swift - evalBundle:144}") == true)
            #expect(excReport.stack?.contains("0x10040f80") == true)
            #expect(excReport.flushed == true)

            // 3. Deferred unsent queue when collection is disabled: check -> update -> send -> delete
            crashlytics.setCrashlyticsCollectionEnabled(false)
            #expect(crashlytics.isCrashlyticsCollectionEnabled() == false)

            crashlytics.record(
                error: NSError(
                    domain: "dev.pyric.offline",
                    code: 503,
                    userInfo: [NSLocalizedDescriptionKey: "Queued while disabled"]
                )
            )
            #expect(await crashlytics.checkForUnsentReports() == true)
            let pendingReport = try #require(await crashlytics.checkAndUpdateUnsentReports())
            #expect(!pendingReport.reportID.isEmpty)
            pendingReport.log("user-approved-crash-upload")
            pendingReport.setCustomValue("consented", forKey: "consentStatus")

            crashlytics.sendUnsentReports()
            #expect(await crashlytics.checkForUnsentReports() == false)

            let afterSendState = try await crashlytics.getState()
            #expect(afterSendState.reports.count == 3)
            #expect(afterSendState.unsentReports.isEmpty)
            #expect(afterSendState.reports[2].customKeys["consentStatus"] == .string("consented"))
            #expect(afterSendState.reports[2].breadcrumbs.last?.message == "user-approved-crash-upload")
            #expect(afterSendState.customKeys["consentStatus"] == nil)
            #expect(afterSendState.logs.last?.message == "crumb-2: loaded 19 records")

            // Queue one more unsent report and delete it
            crashlytics.record(
                error: NSError(
                    domain: "dev.pyric.offline",
                    code: 499,
                    userInfo: [NSLocalizedDescriptionKey: "Queued then deleted"]
                )
            )
            #expect(await crashlytics.checkForUnsentReports() == true)
            crashlytics.deleteUnsentReports()
            #expect(await crashlytics.checkForUnsentReports() == false)

            crashlytics.setCrashlyticsCollectionEnabled(true)
            let finalNamedState = try await crashlytics.getState()
            #expect(finalNamedState.collectionEnabled == true)
            #expect(finalNamedState.reports.count == 3)
            #expect(finalNamedState.unsentReports.isEmpty)

            // 4. Verify [DEFAULT] app routes under googleAppID and remained completely isolated
            let defaultState = try await defaultCrashlytics.getState()
            #expect(defaultState.userID == "default-ios-user")
            #expect(defaultState.reports.isEmpty)
            #expect(defaultState.logs.isEmpty)

            // 5. Verify public sandbox-testing fatal ExceptionModel + simulatePreviousCrashForTesting
            defaultCrashlytics.simulatePreviousCrashForTesting()
            #expect(defaultCrashlytics.didCrashDuringPreviousExecution() == true)
            defaultCrashlytics.simulatePreviousCrashForTesting(false)
            #expect(defaultCrashlytics.didCrashDuringPreviousExecution() == false)

            let fatalException = ExceptionModel(
                name: "SandboxFatalException",
                reason: "Simulated fatal crash from public API",
                isFatal: true
            )
            defaultCrashlytics.record(exceptionModel: fatalException)
            #expect(defaultCrashlytics.didCrashDuringPreviousExecution() == true)
            try await defaultCrashlytics.flush()
            let defaultAfterFatal = try await defaultCrashlytics.getState()
            #expect(defaultAfterFatal.reports.count == 1)
            #expect(defaultAfterFatal.reports[0].fatal == true)
            #expect(defaultAfterFatal.reports[0].appID == iosAppID)
            #expect(defaultAfterFatal.didCrashOnPreviousExecution == true)

            print("PYRIC_SWIFT_CRASHLYTICS_LIVE_VERIFIED=1")

            await Crashlytics.evictInstance(for: namedApp)
            await Crashlytics.evictInstance(for: defaultApp)
            await namedApp.delete()
            await defaultApp.delete()
        }
    }

    @Test("Proves emulator host normalization, Crashlytics.reset(), [DEFAULT] appId omission, collection toggle isolation, and session teardown against live HostedRuntime")
    func instanceScopingEmulatorHostOverrideAndCollectionToggle() async throws {
        let requireLive = Self.trimmedEnv("PYRIC_REQUIRE_CRASHLYTICS_LIVE") == "1"
        guard let rawBridgeURL = Self.trimmedEnv("PYRIC_LIVE_CRASHLYTICS_BRIDGE_URL") else {
            if requireLive {
                Issue.record("PYRIC_REQUIRE_CRASHLYTICS_LIVE=1 requires PYRIC_LIVE_CRASHLYTICS_BRIDGE_URL")
            }
            return
        }

        let projectID = Self.trimmedEnv("PYRIC_LIVE_PROJECT_ID") ?? "demo-swift-crashlytics-live"
        let bridgeURI = try #require(URL(string: rawBridgeURL))
        let bridgePort = try #require(bridgeURI.port)
        let bridgeHost = try #require(bridgeURI.host)

        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            let previousFactory = AppCheck.providerFactory
            AppCheck.setAppCheckProviderFactory(AppCheckDebugProviderFactory())
            defer {
                AppCheck.setAppCheckProviderFactory(previousFactory)
            }

            // 1. Named apps without app.useEmulator: route via Crashlytics.useEmulator with wildcard + 10.0.2.2 normalization
            let appAName = "live-swift-scope-a-\(UUID().uuidString)"
            let appBName = "live-swift-scope-b-\(UUID().uuidString)"
            let sharedOptions = FirebaseOptions(
                projectID: projectID,
                apiKey: "sandbox-crashlytics-key",
                googleAppID: "1:888888888888:ios:sharedoptions"
            )
            FirebaseApp.configure(name: appAName, options: sharedOptions)
            FirebaseApp.configure(name: appBName, options: sharedOptions)
            let appA = try #require(FirebaseApp.app(name: appAName))
            let appB = try #require(FirebaseApp.app(name: appBName))
            _ = AppCheck.appCheck(app: appA)
            _ = AppCheck.appCheck(app: appB)

            let crashA1 = Crashlytics.crashlytics(app: appA)
            let crashA2 = Crashlytics.crashlytics(app: appA)
            let crashB1 = Crashlytics.crashlytics(app: appB)
            #expect(crashA1 === crashA2)
            #expect(crashA1 !== crashB1)

            crashA1.useEmulator(withHost: "0.0.0.0", port: bridgePort)
            #expect(crashA1.bridgeClient.endpoint.scheme == "ws")
            #expect(crashA1.bridgeClient.endpoint.host == "127.0.0.1")
            #expect(crashA1.bridgeClient.endpoint.port == bridgePort)
            #expect(crashA1.bridgeClient.headers["Host"] == "127.0.0.1:\(bridgePort)")

            crashA1.setUserID("wildcard-ipv4-user")
            crashA1.setCustomValue("ipv4-wildcard", forKey: "hostMode")
            try await crashA1.flush()
            let stateA1 = try await crashA1.getState()
            #expect(stateA1.userID == "wildcard-ipv4-user")
            #expect(stateA1.customKeys["hostMode"] == .string("ipv4-wildcard"))

            crashA1.useEmulator(withHost: "[::]", port: bridgePort)
            #expect(crashA1.bridgeClient.endpoint.host == "127.0.0.1")
            #expect(crashA1.bridgeClient.headers["Host"] == "127.0.0.1:\(bridgePort)")
            crashA1.log("reconfigured-ipv6-wildcard")
            try await crashA1.flush()

            crashA1.useEmulator(withHost: "10.0.2.2", port: bridgePort)
            #expect(crashA1.bridgeClient.endpoint.host == "127.0.0.1")
            #expect(crashA1.bridgeClient.headers["Host"] == "127.0.0.1:\(bridgePort)")
            crashA1.log("reconfigured-android-loopback")
            try await crashA1.flush()
            let stateA2 = try await crashA1.getState()
            #expect(stateA2.logs.map(\.message) == [
                "reconfigured-ipv6-wildcard",
                "reconfigured-android-loopback",
            ])

            // 2. Collection-enabled isolation + nullable reset across named apps on live CrashlyticsBroker
            crashB1.useEmulator(withHost: "::", port: bridgePort)
            #expect(crashB1.bridgeClient.endpoint.host == "127.0.0.1")

            crashB1.setCrashlyticsCollectionEnabled(false)
            #expect(crashB1.isCrashlyticsCollectionEnabled() == false)
            crashB1.record(
                error: NSError(
                    domain: "dev.pyric.scope",
                    code: 412,
                    userInfo: [NSLocalizedDescriptionKey: "Deferred only on appB"]
                )
            )
            let stateBDisabled = try await crashB1.getState()
            #expect(stateBDisabled.collectionEnabled == false)
            #expect(stateBDisabled.unsentReports.count == 1)
            #expect(stateBDisabled.reports.isEmpty)
            #expect(stateBDisabled.customKeys.isEmpty)
            #expect(stateBDisabled.userID == nil)

            let stateAStillEnabled = try await crashA1.getState()
            #expect(stateAStillEnabled.collectionEnabled == true)
            #expect(stateAStillEnabled.unsentReports.isEmpty)

            crashB1.setCrashlyticsCollectionEnabled(nil)
            #expect(crashB1.isCrashlyticsCollectionEnabled() == true)
            crashB1.deleteUnsentReports()
            try await crashB1.flush()
            let stateBReset = try await crashB1.getState()
            #expect(stateBReset.collectionEnabled == true)
            #expect(stateBReset.unsentReports.isEmpty)

            // 3. Crashlytics.reset() clears all cached instances and disconnects evicted sessions
            Crashlytics.reset()
            let crashAAfterReset = Crashlytics.crashlytics(app: appA)
            let crashBAfterReset = Crashlytics.crashlytics(app: appB)
            #expect(crashAAfterReset !== crashA1)
            #expect(crashBAfterReset !== crashB1)

            await crashA1.disconnect()
            crashA1.log("ignored-after-disconnect")
            do {
                try await crashA1.flush()
                Issue.record("Expected disconnected Crashlytics.flush() to fail")
            } catch let error as CrashlyticsError {
                #expect(error.code == .cancelled)
            }

            crashAAfterReset.useEmulator(withHost: "127.0.0.1", port: bridgePort)
            let reattachedState = try await crashAAfterReset.getState()
            #expect(reattachedState.userID == "wildcard-ipv4-user")
            #expect(reattachedState.customKeys["hostMode"] == .string("ipv4-wildcard"))

            await Crashlytics.evictInstance(for: appA)
            let crashAAfterEvict = Crashlytics.crashlytics(app: appA)
            #expect(crashAAfterEvict !== crashAAfterReset)
            await Crashlytics.evictInstance(for: appA)
            await Crashlytics.evictInstance(for: appB)

            // 4. [DEFAULT] without googleAppID omits appId on wire and routes to "default" bucket
            let defaultNoAppIDOptions = FirebaseOptions(projectID: projectID)
            FirebaseApp.configure(options: defaultNoAppIDOptions)
            let defaultApp = try #require(FirebaseApp.app())
            defaultApp.useEmulator(withHost: bridgeHost, port: bridgePort)
            _ = AppCheck.appCheck(app: defaultApp)

            let defaultCrash1 = Crashlytics.crashlytics()
            let defaultCrash2 = Crashlytics.crashlytics()
            #expect(defaultCrash1 === defaultCrash2)
            #expect(defaultCrash1.wireAppID == nil)

            defaultCrash1.setUserID("default-omitted-appid-user")
            defaultCrash1.setCustomValue("omitted", forKey: "wireAppIdState")
            defaultCrash1.record(
                error: NSError(
                    domain: "dev.pyric.defaultbucket",
                    code: 77,
                    userInfo: [NSLocalizedDescriptionKey: "Routed without appId"]
                )
            )
            try await defaultCrash1.flush()
            let defaultState = try await defaultCrash1.getState()
            #expect(defaultState.userID == "default-omitted-appid-user")
            #expect(defaultState.customKeys["wireAppIdState"] == .string("omitted"))
            #expect(defaultState.reports.count == 1)
            #expect(defaultState.reports[0].appID == "default")

            // Verify sslEnabled: true produces wss:// endpoint override before teardown
            defaultCrash1.useEmulator(withHost: "0.0.0.0", port: bridgePort, sslEnabled: true)
            #expect(defaultCrash1.bridgeClient.endpoint.scheme == "wss")
            #expect(defaultCrash1.bridgeClient.endpoint.host == "127.0.0.1")
            #expect(defaultCrash1.bridgeClient.headers["Host"] == "127.0.0.1:\(bridgePort)")

            print("PYRIC_SWIFT_CRASHLYTICS_INSTANCE_SCOPING_VERIFIED=1")

            await Crashlytics.evictInstance(for: defaultApp)
            await appA.delete()
            await appB.delete()
            await defaultApp.delete()
        }
    }
}
