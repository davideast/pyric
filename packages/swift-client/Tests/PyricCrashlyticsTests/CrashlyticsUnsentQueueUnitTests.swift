import Foundation
import Testing
@testable import PyricCrashlytics
import PyricFirestore

@Suite("PyricCrashlytics Unsent Queue Unit Suite", .serialized)
struct CrashlyticsUnsentQueueUnitTests {
    private static func makeApp(prefix: String) -> FirebaseApp {
        FirebaseApp(
            name: "\(prefix)-\(UUID().uuidString)",
            options: FirebaseOptions(
                projectID: "demo-unit-crashlytics",
                apiKey: "DemoUnitCrashlyticsKey0000",
                googleAppID: "1:888888888888:ios:unitunsent01"
            ),
            environment: [:]
        )
    }

    @Test("Enqueues completion-handler overloads synchronously in FIFO order and drains before disconnect")
    func completionHandlersEnqueueSynchronouslyInFifoOrder() async throws {
        let app = Self.makeApp(prefix: "unit-cb-fifo")
        let channel = MockCrashlyticsBridgeChannel()
        let crashlytics = Crashlytics.crashlytics(app: app, transport: channel)

        crashlytics.setCrashlyticsCollectionEnabled(false)
        crashlytics.record(error: NSError(domain: "dev.pyric.items", code: 1, userInfo: nil))

        let checkBeforeDelete = AsyncCallbackBox<Bool>()
        let updateBeforeFatal = AsyncCallbackBox<CrashlyticsReport?>()
        let updateBeforeDelete = AsyncCallbackBox<CrashlyticsReport?>()
        let checkAfterDelete = AsyncCallbackBox<Bool>()

        crashlytics.checkForUnsentReports { checkBeforeDelete.record($0) }
        crashlytics.checkAndUpdateUnsentReports { updateBeforeFatal.record($0) }
        crashlytics.record(
            exceptionModel: ExceptionModel(name: "ItemFatal", reason: "second", isFatal: true)
        )
        crashlytics.checkAndUpdateUnsentReports { updateBeforeDelete.record($0) }
        crashlytics.deleteUnsentReports()
        crashlytics.checkForUnsentReports { checkAfterDelete.record($0) }

        #expect(await checkBeforeDelete.wait() == true)
        let firstReport = await updateBeforeFatal.wait()
        #expect(firstReport?.hasCrash == false)
        let secondReport = await updateBeforeDelete.wait()
        #expect(secondReport?.hasCrash == true)
        #expect(await checkAfterDelete.wait() == false)
        #expect(crashlytics.didCrashDuringPreviousExecution() == true)

        // flush(completion:) stays before a synchronously following record(error:).
        crashlytics.setCrashlyticsCollectionEnabled(nil)
        crashlytics.record(error: NSError(domain: "dev.pyric.items", code: 10, userInfo: nil))
        let midFlush = AsyncCallbackBox<(any Error)?>()
        crashlytics.flush { midFlush.record($0) }
        crashlytics.record(error: NSError(domain: "dev.pyric.items", code: 11, userInfo: nil))
        #expect(await midFlush.wait() == nil)

        let afterMidFlush = try await crashlytics.getState()
        #expect(afterMidFlush.reports.map(\.flushed) == [true, false])

        // flush(completion:) and checkForUnsentReports(completion:) issued right before disconnect() drain.
        crashlytics.setCrashlyticsCollectionEnabled(false)
        crashlytics.record(error: NSError(domain: "dev.pyric.items", code: 12, userInfo: nil))
        let checkBeforeDisconnect = AsyncCallbackBox<Bool>()
        let flushBeforeDisconnect = AsyncCallbackBox<(any Error)?>()
        crashlytics.checkForUnsentReports { checkBeforeDisconnect.record($0) }
        crashlytics.flush { flushBeforeDisconnect.record($0) }
        await crashlytics.disconnect()

        #expect(await checkBeforeDisconnect.wait() == true)
        #expect(await flushBeforeDisconnect.wait() == nil)

        // Post-disconnect callbacks fire asynchronously (never re-entrantly on the calling frame).
        let probe = SyncReentrancyProbe()
        let reentrantCheck = AsyncCallbackBox<(Bool, Bool)>()
        let reentrantUpdate = AsyncCallbackBox<(Bool, Bool)>()
        let reentrantFlush = AsyncCallbackBox<(Bool, (any Error)?)>()
        probe.withActiveFrame {
            crashlytics.checkForUnsentReports { value in
                reentrantCheck.record((probe.isInsideActiveFrame(), value))
            }
            crashlytics.checkAndUpdateUnsentReports { report in
                reentrantUpdate.record((probe.isInsideActiveFrame(), report == nil))
            }
            crashlytics.flush { error in
                reentrantFlush.record((probe.isInsideActiveFrame(), error))
            }
        }

        let checkRes = await reentrantCheck.wait()
        #expect(checkRes.0 == false && checkRes.1 == false)
        let updateRes = await reentrantUpdate.wait()
        #expect(updateRes.0 == false && updateRes.1 == true)
        let flushRes = await reentrantFlush.wait()
        #expect(flushRes.0 == false)
        let flushErr = flushRes.1 as? CrashlyticsError
        #expect(flushErr?.code == .cancelled)

        await app.delete()
    }

    @Test("Preserves PyricBridgeError.rawCode in CrashlyticsError and recovers FIFO queue after failures")
    func preservesRawWireCodesAndRecoversAfterFailures() async throws {
        let cases: [(String, CrashlyticsErrorCode, String)] = [
            ("PYRIC_LIVE_REFUSED", .unknown, "PYRIC_LIVE_REFUSED"),
            ("crashlytics/invalid-argument", .invalidArgument, "crashlytics/invalid-argument"),
            ("crashlytics/invalid_argument", .invalidArgument, "crashlytics/invalid_argument"),
            ("INVALID_ARGUMENT", .invalidArgument, "INVALID_ARGUMENT"),
            ("crashlytics/unavailable", .network, "crashlytics/unavailable"),
            ("crashlytics/deadline-exceeded", .network, "crashlytics/deadline-exceeded"),
            ("crashlytics/cancelled", .cancelled, "crashlytics/cancelled"),
            ("crashlytics/canceled", .cancelled, "crashlytics/canceled"),
            ("crashlytics/invalid-endpoint", .unknown, "crashlytics/invalid-endpoint"),
            ("unavailable", .network, "unavailable"),
        ]
        for (raw, expectedCode, expectedWire) in cases {
            let bridgeErr = PyricBridgeError.fromCode(code: raw, message: "err:\(raw)")
            let mapped = CrashlyticsError.from(bridgeErr)
            #expect(mapped.code == expectedCode, "raw=\(raw)")
            #expect(mapped.wireCode == expectedWire, "raw=\(raw)")
            let nsErr = mapped as NSError
            #expect(nsErr.domain == CrashlyticsErrorDomain)
            #expect(nsErr.code == expectedCode.rawValue)
            #expect(nsErr.userInfo["FIRCrashlyticsWireErrorCode"] as? String == expectedWire)
        }

        let blankRaw = PyricBridgeError(code: .deadlineExceeded, rawCode: "   ", message: "timeout")
        let mappedBlank = CrashlyticsError.from(blankRaw)
        #expect(mappedBlank.code == .network)
        #expect(mappedBlank.wireCode == "deadline-exceeded")
        #expect(CrashlyticsError.from(CancellationError()).code == .cancelled)

        let app = Self.makeApp(prefix: "unit-err-recover")
        let channel = MockCrashlyticsBridgeChannel()
        let crashlytics = Crashlytics.crashlytics(app: app, transport: channel)

        // Failed fire-and-forget log must not stall later ops or flush.
        channel.failNextOp(forMethod: "crashlytics.log", code: "crashlytics/unavailable")
        crashlytics.log("dropped-log")
        crashlytics.log("kept-log")
        try await crashlytics.flush()

        // Failed flush(completion:) surfaces rawCode and does not poison subsequent flush/getState.
        channel.failNextOp(forMethod: "crashlytics.flush", code: "crashlytics/invalid-argument")
        let failedFlush = AsyncCallbackBox<(any Error)?>()
        crashlytics.flush { failedFlush.record($0) }
        let received = try #require(await failedFlush.wait() as? CrashlyticsError)
        #expect(received.code == .invalidArgument)
        #expect(received.wireCode == "crashlytics/invalid-argument")

        // Failed checkForUnsentReports / checkAndUpdateUnsentReports return false / nil without poisoning.
        channel.failNextOp(forMethod: "crashlytics.checkForUnsentReports", code: "unavailable")
        #expect(await crashlytics.checkForUnsentReports() == false)
        channel.failNextOp(forMethod: "crashlytics.checkForUnsentReports", code: "unavailable")
        #expect(await crashlytics.checkAndUpdateUnsentReports() == nil)

        try await crashlytics.flush()
        let state = try await crashlytics.getState()
        #expect(state.logs.map(\.message) == ["kept-log"])

        await crashlytics.disconnect()
        await app.delete()
    }

    @Test("CrashlyticsReport skips empty batches, ignores nil or disconnected owners, and orders concurrent logs")
    func reportSkipsEmptyBatchIgnoresDisposedOwnerAndOrdersLogs() async throws {
        let orphan = CrashlyticsReport(
            reportID: "crash-orphan",
            dateCreated: Date(timeIntervalSince1970: 1_700_000_000),
            hasCrash: false,
            owner: nil
        )
        orphan.log("ignored")
        orphan.setCustomValue("v", forKey: "k")
        orphan.setCustomKeysAndValues(["a": 1])
        orphan.setUserID("user-orphan")
        #expect(orphan.loggedMessagesSnapshot.isEmpty)
        #expect(orphan.customValuesSnapshot.isEmpty)
        #expect(orphan.userIDSnapshot == nil)

        let app = Self.makeApp(prefix: "unit-report-guard")
        let channel = MockCrashlyticsBridgeChannel()
        let crashlytics = Crashlytics.crashlytics(app: app, transport: channel)
        crashlytics.setCrashlyticsCollectionEnabled(false)
        crashlytics.record(error: NSError(domain: "dev.pyric.docs", code: 7, userInfo: nil))
        let report = try #require(await crashlytics.checkAndUpdateUnsentReports())

        let opsBeforeEmpty = channel.snapshotOps().count
        report.setCustomKeysAndValues([:])
        try await crashlytics.flush()
        let afterEmpty = channel.snapshotOps().dropFirst(opsBeforeEmpty).map(\.method)
        #expect(afterEmpty == ["crashlytics.flush"])

        await withTaskGroup(of: Void.self) { group in
            for idx in 0..<16 {
                group.addTask {
                    report.log("note-\(idx)")
                }
            }
        }
        report.log(format: "fmt-%d", 1)
        withVaList([2 as CVarArg]) { ptr in
            report.log(format: "va-%d", arguments: ptr)
        }
        try await crashlytics.flush()

        let wireLogs = channel.snapshotOps()
            .filter { $0.method == "crashlytics.log" }
        #expect(wireLogs.allSatisfy { $0.payload["reportId"]?.stringValue == report.reportID })
        let wireMessages = wireLogs.compactMap { $0.payload["message"]?.stringValue }
        #expect(report.loggedMessagesSnapshot == wireMessages)
        #expect(wireMessages.suffix(2) == ["fmt-1", "va-2"])

        let countBeforeDisconnect = report.loggedMessagesSnapshot.count
        await crashlytics.disconnect()
        let opsAtDisconnect = channel.snapshotOps().count
        report.log("after-disconnect")
        report.setCustomValue("late", forKey: "k")
        report.setCustomKeysAndValues(["k2": "late"])
        report.setUserID("user-late")
        #expect(report.loggedMessagesSnapshot.count == countBeforeDisconnect)
        #expect(report.customValuesSnapshot.isEmpty)
        #expect(report.userIDSnapshot == nil)
        #expect(channel.snapshotOps().count == opsAtDisconnect)

        await app.delete()
    }

    @Test("CrashlyticsStateSnapshot rejects non-object payloads and decodes typed custom-value accessors")
    func stateSnapshotDecodingAndMalformedPayloads() throws {
        for bad: AnySendable in [.null, .array([]), .string("invalid"), .int(1), .bool(true)] {
            #expect(throws: CrashlyticsError.self) {
                _ = try CrashlyticsStateSnapshot.fromWire(bad)
            }
        }

        let raw: AnySendable = .dictionary([
            "collectionEnabled": .bool(false),
            "userId": .string("user-1"),
            "appVersion": .string("2.3.4"),
            "region": .string("us-central1"),
            "didCrashOnPreviousExecution": .bool(true),
            "customKeys": .dictionary([
                "flag": .bool(true),
                "count": .int(5),
                "ratio": .double(0.25),
                "label": .string("items/item-1"),
                "nilVal": .null,
                "arrVal": .array([.int(1)]),
                "objVal": .dictionary(["a": .string("b")]),
            ]),
            "logs": .array([
                .dictionary(["timestampMs": .int(1)]),
                .dictionary([
                    "message": .string("ok"),
                    "timestampMs": .int(1_700_000_000_500),
                    "attributes": .dictionary(["step": .int(2), "empty": .null]),
                ]),
            ]),
            "reports": .array([
                .dictionary(["name": .string("missing-id")]),
                .dictionary(["reportId": .string("crash-1")]),
            ]),
            "unsentReports": .array([
                .string("not-an-object"),
            ]),
        ])
        let snap = try CrashlyticsStateSnapshot.fromWire(raw)
        #expect(snap.collectionEnabled == false)
        #expect(snap.userID == "user-1")
        #expect(snap.appVersion == "2.3.4")
        #expect(snap.region == "us-central1")
        #expect(snap.didCrashOnPreviousExecution == true)
        #expect(snap.customKeys.count == 4)
        #expect(snap.customKeys["flag"]?.boolValue == true)
        #expect(snap.customKeys["flag"]?.intValue == nil)
        #expect(snap.customKeys["count"]?.intValue == 5)
        #expect(snap.customKeys["count"]?.doubleValue == 5.0)
        #expect(snap.customKeys["ratio"]?.doubleValue == 0.25)
        #expect(snap.customKeys["ratio"]?.intValue == nil)
        #expect(snap.customKeys["label"]?.stringValue == "items/item-1")
        #expect(snap.logs == [
            CrashlyticsBreadcrumbEntry(
                message: "ok",
                timestampMs: 1_700_000_000_500,
                attributes: ["step": .int(2)]
            ),
        ])
        try #require(snap.reports.count == 1)
        #expect(snap.reports[0].reportID == "crash-1")
        #expect(snap.reports[0].appID == "default")
        #expect(snap.reports[0].name == "Error")
        #expect(snap.reports[0].sdkPlatform == "ios")
        #expect(snap.reports[0].flushed == false)
        #expect(snap.unsentReports.isEmpty)
    }

    @Test("Parses Info.plist FirebaseCrashlyticsCollectionEnabled as Bool, NSNumber, or NSString and scopes override to task")
    func parsesInfoPlistCollectionEnabledAndScopesOverrideToTask() async throws {
        let key = "<key>FirebaseCrashlyticsCollectionEnabled</key>"
        let cases: [(String?, Bool)] = [
            (nil, true),
            ("\(key)<false/>", false),
            ("\(key)<true/>", true),
            ("\(key)<integer>0</integer>", false),
            ("\(key)<integer>1</integer>", true),
            ("\(key)<integer>2</integer>", true),
            ("\(key)<string>NO</string>", false),
            ("\(key)<string>false</string>", false),
            ("\(key)<string>0</string>", false),
            ("\(key)<string>YES</string>", true),
            ("\(key)<string>true</string>", true),
            ("\(key)<string>1</string>", true),
            ("\(key)<string>  true</string>", true),
            ("\(key)<string></string>", false),
            ("\(key)<array/>", true),
        ]
        for (xml, expected) in cases {
            try await CrashlyticsInfoPlistBundleFixture.withBundle(entryXml: xml) { bundle in
                #expect(Crashlytics.defaultCollectionEnabled(in: bundle) == expected, "xml=\(xml ?? "nil")")
            }
        }

        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            try await CrashlyticsInfoPlistBundleFixture.withBundle(
                entryXml: "\(key)<string>NO</string>"
            ) { noBundle in
                let app = Self.makeApp(prefix: "unit-plist")
                let cached = try await Crashlytics.withInfoBundleForTesting(noBundle) {
                    let channel = MockCrashlyticsBridgeChannel()
                    let crash = Crashlytics.crashlytics(app: app, transport: channel)
                    #expect(crash.isCrashlyticsCollectionEnabled() == false)
                    crash.setCrashlyticsCollectionEnabled(true)
                    #expect(crash.isCrashlyticsCollectionEnabled() == true)
                    crash.setCrashlyticsCollectionEnabled(nil)
                    #expect(crash.isCrashlyticsCollectionEnabled() == false)
                    try await crash.flush()
                    await crash.disconnect()

                    let registered = Crashlytics.crashlytics(app: app)
                    #expect(registered.isCrashlyticsCollectionEnabled() == false)
                    return registered
                }

                // Leaving the task-local scope restores Bundle.main for newly created instances.
                let mainDefault = Crashlytics.defaultCollectionEnabled(in: .main)
                let afterScope = Crashlytics.crashlytics(app: app, transport: MockCrashlyticsBridgeChannel())
                #expect(afterScope.isCrashlyticsCollectionEnabled() == mainDefault)
                await afterScope.disconnect()

                // Crashlytics.reset() evicts cached instances created under the override.
                Crashlytics.reset()
                let afterReset = Crashlytics.crashlytics(app: app)
                #expect(afterReset !== cached)
                #expect(afterReset.isCrashlyticsCollectionEnabled() == mainDefault)
                await Crashlytics.evictInstance(for: app)
                await app.delete()
            }
        }
    }

    @Test("Info.plist test bundle override does not leak into concurrent sibling tasks")
    func infoBundleOverrideDoesNotLeakToConcurrentTasks() async throws {
        let key = "<key>FirebaseCrashlyticsCollectionEnabled</key>"
        try await CrashlyticsInfoPlistBundleFixture.withBundle(
            entryXml: "\(key)<string>NO</string>"
        ) { noBundle in
            let overrideActive = AsyncCallbackBox<Void>()
            let releaseOverride = AsyncCallbackBox<Void>()

            let scopedTask = Task {
                defer { overrideActive.record(()) }
                try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
                    try await Crashlytics.withInfoBundleForTesting(noBundle) {
                        let scopedApp = Self.makeApp(prefix: "unit-plist-scoped")
                        let scopedChannel = MockCrashlyticsBridgeChannel()
                        let scoped = Crashlytics.crashlytics(app: scopedApp, transport: scopedChannel)
                        #expect(scoped.isCrashlyticsCollectionEnabled() == false)
                        scoped.record(error: NSError(domain: "dev.pyric.items", code: 1, userInfo: nil))
                        try await scoped.flush()
                        let scopedState = try await scoped.getState()
                        #expect(scopedState.reports.isEmpty)
                        #expect(scopedState.unsentReports.count == 1)

                        overrideActive.record(())
                        await releaseOverride.wait()

                        // Override remains active on the owning task after resuming across await.
                        let stillScoped = Crashlytics.crashlytics(
                            app: scopedApp,
                            transport: MockCrashlyticsBridgeChannel()
                        )
                        #expect(stillScoped.isCrashlyticsCollectionEnabled() == false)
                        await stillScoped.disconnect()
                        await scoped.disconnect()
                        await scopedApp.delete()
                    }
                }
            }

            let siblingTask = Task {
                defer { releaseOverride.record(()) }
                await overrideActive.wait()

                let siblingApp = FirebaseApp(
                    name: FirebaseApp.defaultAppName,
                    options: FirebaseOptions(
                        projectID: "demo-default-wire",
                        googleAppID: "1:999999999999:ios:itemsdefault01"
                    ),
                    environment: [:]
                )
                let siblingChannel = MockCrashlyticsBridgeChannel()
                let sibling = Crashlytics.crashlytics(app: siblingApp, transport: siblingChannel)
                #expect(
                    sibling.isCrashlyticsCollectionEnabled()
                        == Crashlytics.defaultCollectionEnabled(in: .main)
                )
                sibling.setUserID("user-1")
                sibling.record(error: NSError(domain: "dev.pyric.items", code: 10, userInfo: nil))
                try await sibling.flush()

                let ops = siblingChannel.snapshotOps()
                try #require(ops.count == 3)
                #expect(ops[1].payload["deferred"] == nil)

                let state = try await sibling.getState()
                try #require(state.reports.count == 1)
                #expect(state.reports[0].appID == "1:999999999999:ios:itemsdefault01")
                #expect(state.unsentReports.isEmpty)
                await sibling.disconnect()
            }

            let siblingResult = await siblingTask.result
            let scopedResult = await scopedTask.result
            try siblingResult.get()
            try scopedResult.get()
        }
    }
}
