import Foundation
import Testing
import PyricAppCheck
import PyricFirestore
import PyricCrashlytics

@Suite("PyricCrashlytics Unsent Queue Live-Host Suite", .serialized)
struct CrashlyticsUnsentQueueLiveHostTests {
    @Test("Proves unsent report inspection, report-scoped CrashlyticsReport annotations, send, delete, and isolation against live HostedRuntime")
    func unsentReportInspectionAnnotationSendDeleteAndIsolationOverLiveHost() async throws {
        guard let control = try CrashlyticsUnsentQueueEnv.primaryControl() else { return }

        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            let primaryName = "swift-unsent-primary"
            let siblingName = "swift-unsent-sibling-persist"
            let primaryApp = try control.configureApp(name: primaryName)
            let siblingApp = try control.configureApp(name: siblingName)
            let primary = Crashlytics.crashlytics(app: primaryApp)
            let sibling = Crashlytics.crashlytics(app: siblingApp)

            // Empty queue checks and send/delete are safe no-ops.
            #expect(await primary.checkForUnsentReports() == false)
            #expect(await primary.checkAndUpdateUnsentReports() == nil)
            primary.sendUnsentReports()
            primary.deleteUnsentReports()
            #expect(await primary.checkForUnsentReports() == false)

            // Seed active session context, then queue two unsent reports (non-fatal then fatal).
            primary.setUserID("user-1")
            primary.setCustomKeysAndValues([
                "scope": "items/item-1",
                "dropNil": "remove-via-nil",
                "dropNull": "remove-via-nsnull",
                "dropBoxed": "remove-via-boxed",
            ])
            primary.log("session-crumb-1")
            primary.setCrashlyticsCollectionEnabled(false)
            primary.record(
                error: NSError(
                    domain: "dev.pyric.items",
                    code: 409,
                    userInfo: [NSLocalizedDescriptionKey: "older unsent"]
                )
            )
            primary.record(
                exceptionModel: ExceptionModel(
                    name: "ItemFatal",
                    reason: "newer unsent",
                    isFatal: true
                )
            )

            // Sibling app queues and annotates its own unsent report (left pending for restart check).
            sibling.setUserID("user-sibling")
            sibling.setCrashlyticsCollectionEnabled(false)
            sibling.record(
                error: NSError(
                    domain: "dev.pyric.docs",
                    code: 503,
                    userInfo: [NSLocalizedDescriptionKey: "sibling pending"]
                )
            )
            let siblingReport = try #require(await sibling.checkAndUpdateUnsentReports())
            siblingReport.log("sibling-post-crash")
            siblingReport.setCustomValue("docs/doc-9", forKey: "target")
            siblingReport.setUserID("user-sibling-annotated")
            try await sibling.flush()

            // Inspect newest unsent report and annotate via every CrashlyticsReport method.
            #expect(await primary.checkForUnsentReports() == true)
            let pending = try #require(await primary.checkAndUpdateUnsentReports())
            #expect(pending.hasCrash == true)

            pending.log("post-crash-plain")
            pending.log(format: "post-crash-fmt-%d-%.1f", 2, 1.5)
            withVaList([3 as CVarArg]) { ptr in
                pending.log(format: "post-crash-va-%d", arguments: ptr)
            }
            pending.setCustomValue("approved", forKey: "status")
            pending.setCustomValue(nil, forKey: "dropNil")
            let boxedNil: String? = nil
            pending.setCustomKeysAndValues([
                "retryCount": 4,
                "confirmed": true,
                "ratio": Float(0.1),
                42: "numeric-key",
                "dropNull": NSNull(),
                "dropBoxed": boxedNil as Any,
                "__proto__": "proto-v",
                "constructor": "ctor-v",
                "toString": "str-v",
            ])
            pending.setCustomKeysAndValues([:])
            pending.setUserID("user-2")

            // Mutating the active session must not overwrite queued unsent reports.
            primary.setUserID("user-session-2")
            primary.setCustomValue("items/item-2", forKey: "scope")

            let beforeSend = try await primary.getState()
            #expect(beforeSend.reports.isEmpty)
            #expect(beforeSend.unsentReports.count == 2)
            #expect(beforeSend.userID == "user-session-2")
            #expect(beforeSend.customKeys["scope"] == .string("items/item-2"))
            #expect(beforeSend.customKeys["status"] == nil)
            #expect(beforeSend.customKeys["dropNil"] == .string("remove-via-nil"))
            #expect(beforeSend.customKeys["__proto__"] == nil)
            #expect(beforeSend.logs.map(\.message) == ["session-crumb-1"])

            let olderUnsent = beforeSend.unsentReports[0]
            let newerUnsent = beforeSend.unsentReports[1]
            #expect(pending.reportID == newerUnsent.reportID)
            #expect(
                pending.dateCreated
                    == Date(timeIntervalSince1970: Double(newerUnsent.timestampMs) / 1000.0)
            )
            #expect(olderUnsent.userID == "user-1")
            #expect(olderUnsent.customKeys["status"] == nil)
            #expect(olderUnsent.customKeys["scope"] == .string("items/item-1"))
            #expect(olderUnsent.breadcrumbs.map(\.message) == ["session-crumb-1"])

            #expect(newerUnsent.flushed == false)
            #expect(newerUnsent.userID == "user-2")
            #expect(newerUnsent.customKeys["scope"] == .string("items/item-1"))
            #expect(newerUnsent.customKeys["status"] == .string("approved"))
            #expect(newerUnsent.customKeys["retryCount"] == .int(4))
            #expect(newerUnsent.customKeys["confirmed"] == .bool(true))
            #expect(newerUnsent.customKeys["ratio"] == .double(0.1))
            #expect(newerUnsent.customKeys["42"] == .string("numeric-key"))
            #expect(newerUnsent.customKeys["dropNil"] == nil)
            #expect(newerUnsent.customKeys["dropNull"] == nil)
            #expect(newerUnsent.customKeys["dropBoxed"] == nil)
            #expect(newerUnsent.customKeys["__proto__"] == .string("proto-v"))
            #expect(newerUnsent.customKeys["constructor"] == .string("ctor-v"))
            #expect(newerUnsent.customKeys["toString"] == .string("str-v"))
            #expect(newerUnsent.breadcrumbs.map(\.message) == [
                "session-crumb-1",
                "post-crash-plain",
                "post-crash-fmt-2-1.5",
                "post-crash-va-3",
            ])

            // Promote in FIFO order; late writes on the promoted handle are no-ops.
            primary.sendUnsentReports()
            pending.log("late-after-send")
            pending.setCustomValue("late", forKey: "lateKey")
            pending.setUserID("user-late")
            #expect(await primary.checkForUnsentReports() == false)
            #expect(await primary.checkAndUpdateUnsentReports() == nil)

            let afterSend = try await primary.getState()
            #expect(afterSend.unsentReports.isEmpty)
            #expect(afterSend.reports.map(\.reportID) == [olderUnsent.reportID, newerUnsent.reportID])
            #expect(afterSend.reports.allSatisfy { $0.flushed })
            #expect(afterSend.reports[1].userID == "user-2")
            #expect(afterSend.reports[1].customKeys["lateKey"] == nil)
            #expect(afterSend.reports[1].breadcrumbs.count == 4)
            #expect(afterSend.userID == "user-session-2")
            #expect(afterSend.customKeys["lateKey"] == nil)
            #expect(afterSend.logs.map(\.message) == ["session-crumb-1"])

            // Subsequent report does not inherit post-crash breadcrumbs; setUserID(nil) clears to "".
            primary.record(
                error: NSError(
                    domain: "dev.pyric.items",
                    code: 410,
                    userInfo: [NSLocalizedDescriptionKey: "to discard"]
                )
            )
            let discardHandle = try #require(await primary.checkAndUpdateUnsentReports())
            #expect(discardHandle.hasCrash == false)
            discardHandle.setUserID(nil)
            let beforeDelete = try await primary.getState()
            #expect(beforeDelete.unsentReports.count == 1)
            #expect(beforeDelete.unsentReports[0].breadcrumbs.map(\.message) == ["session-crumb-1"])
            #expect(beforeDelete.unsentReports[0].userID == "")
            #expect(beforeDelete.userID == "user-session-2")

            primary.deleteUnsentReports()
            discardHandle.log("late-after-delete")
            discardHandle.setCustomValue("late", forKey: "afterDelete")
            discardHandle.setUserID("user-after-delete")
            let afterDelete = try await primary.getState()
            #expect(afterDelete.unsentReports.isEmpty)
            #expect(afterDelete.reports.count == 2)
            #expect(afterDelete.userID == "user-session-2")
            #expect(afterDelete.logs.map(\.message) == ["session-crumb-1"])

            // Sibling app stayed isolated and ignores annotations after disconnect().
            let siblingState = try await sibling.getState()
            #expect(siblingState.userID == "user-sibling")
            #expect(siblingState.logs.isEmpty)
            #expect(siblingState.customKeys.isEmpty)
            #expect(siblingState.unsentReports.count == 1)
            #expect(siblingState.unsentReports[0].userID == "user-sibling-annotated")
            #expect(siblingState.unsentReports[0].customKeys["target"] == .string("docs/doc-9"))
            #expect(siblingState.unsentReports[0].breadcrumbs.map(\.message) == ["sibling-post-crash"])

            await sibling.disconnect()
            siblingReport.log("after-disconnect")
            siblingReport.setCustomValue("ignored", forKey: "disposedKey")
            siblingReport.setUserID("user-disposed")
            #expect(siblingReport.loggedMessagesSnapshot == ["sibling-post-crash"])
            #expect(siblingReport.customValuesSnapshot["disposedKey"] == nil)
            #expect(siblingReport.userIDSnapshot == "user-sibling-annotated")

            print("PYRIC_SWIFT_CRASHLYTICS_UNSENT_LIFECYCLE_VERIFIED=1")

            await Crashlytics.evictInstance(for: primaryApp)
            await Crashlytics.evictInstance(for: siblingApp)
            await primaryApp.delete()
            await siblingApp.delete()
        }
    }

    @Test("Selects newest unsent report by timestampMs with later-entry tie-break and handles concurrent delete race")
    func newestUnsentSelectionAndConcurrentDeleteRaceOverLiveHost() async throws {
        guard let control = try CrashlyticsUnsentQueueEnv.primaryControl() else { return }

        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            // Seeded by harness: [ts=1000, ts=5000 (tie-first), ts=5000 (tie-second, fatal), ts=2000 (backdated)].
            let orderedName = "swift-unsent-seeded-order"
            let orderedApp = try control.configureApp(name: orderedName)
            let ordered = Crashlytics.crashlytics(app: orderedApp)

            let seededState = try await ordered.getState()
            #expect(seededState.unsentReports.count == 4)
            let expectedNewest = seededState.unsentReports[2]
            #expect(expectedNewest.message == "tie-second")

            let selected = try #require(await ordered.checkAndUpdateUnsentReports())
            #expect(selected.reportID == expectedNewest.reportID)
            #expect(selected.hasCrash == true)
            #expect(selected.dateCreated == Date(timeIntervalSince1970: 1_700_000_005.0))

            // Hold checkForUnsentReports (true), delete via CLI method before getState runs -> nil.
            let raceName = "swift-unsent-delete-race"
            let raceApp = try control.configureApp(name: raceName)
            let race = Crashlytics.crashlytics(app: raceApp)
            race.setCrashlyticsCollectionEnabled(false)
            race.record(
                error: NSError(
                    domain: "dev.pyric.docs",
                    code: 1,
                    userInfo: [NSLocalizedDescriptionKey: "vanishing"]
                )
            )
            try await race.flush()

            try await control.holdNextOp(appID: raceName, method: "crashlytics.checkForUnsentReports")
            let checkTask = Task { await race.checkAndUpdateUnsentReports() }
            try await control.waitForHeldGetState(appID: raceName)

            let deleted = try await control.runMethod(
                "crashlytics.deleteUnsentReports",
                args: ["appId": raceName]
            )
            #expect((deleted["deletedCount"] as? Int) == 1)

            try await control.releaseHeldGetState(appID: raceName)
            #expect(await checkTask.value == nil)

            print("PYRIC_SWIFT_CRASHLYTICS_UNSENT_NEWEST_AND_RACE_VERIFIED=1")

            await Crashlytics.evictInstance(for: orderedApp)
            await Crashlytics.evictInstance(for: raceApp)
            await orderedApp.delete()
            await raceApp.delete()
        }
    }

    @Test("Proves flush FIFO barrier, non-promotion of unsent reports, and full CrashlyticsStateSnapshot decoding against live HostedRuntime")
    func flushFifoBarrierAndTypedStateSnapshotOverLiveHost() async throws {
        guard let control = try CrashlyticsUnsentQueueEnv.primaryControl() else { return }

        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            // 1. Read-only empty app defaults + no-op flush (must not allocate a broker bucket).
            let emptyName = "swift-unsent-empty-readonly"
            let emptyApp = try control.configureApp(name: emptyName)
            let empty = Crashlytics.crashlytics(app: emptyApp)
            let emptySnap = try await empty.getState()
            #expect(emptySnap.collectionEnabled == true)
            #expect(emptySnap.userID == nil)
            #expect(emptySnap.customKeys.isEmpty)
            #expect(emptySnap.appVersion == nil)
            #expect(emptySnap.region == nil)
            #expect(emptySnap.didCrashOnPreviousExecution == false)
            #expect(emptySnap.logs.isEmpty)
            #expect(emptySnap.reports.isEmpty)
            #expect(emptySnap.unsentReports.isEmpty)
            try await empty.flush()
            #expect(try await empty.getState() == emptySnap)

            // 2. Seeded cross-platform snapshot fields (appVersion, region, log/breadcrumb attributes, null omission).
            let seededName = "swift-unsent-seeded-snapshot"
            let seededApp = try control.configureApp(name: seededName)
            let seeded = Crashlytics.crashlytics(app: seededApp)
            let seededSnap = try await seeded.getState()
            #expect(seededSnap.appVersion == "3.4.5")
            #expect(seededSnap.region == "europe-west1")
            #expect(seededSnap.userID == "user-seeded")
            #expect(seededSnap.collectionEnabled == true)
            #expect(seededSnap.didCrashOnPreviousExecution == false)
            #expect(seededSnap.logs.count == 1)
            #expect(seededSnap.logs[0].message == "seeded-log")
            #expect(seededSnap.logs[0].timestampMs == 1_700_000_010_250)
            #expect(seededSnap.logs[0].attributes == [
                "route": .string("items/item-1"),
                "step": .int(3),
                "ok": .bool(true),
                "ratio": .double(0.5),
            ])
            #expect(seededSnap.reports.count == 1)
            let webReport = seededSnap.reports[0]
            #expect(webReport.appID == seededName)
            #expect(webReport.sdkPlatform == "web")
            #expect(webReport.appVersion == "3.4.5")
            #expect(webReport.region == "europe-west1")
            #expect(webReport.code == "E_ITEM")
            #expect(webReport.cause == "Error: root")
            #expect(webReport.stack == "Error: seeded\n  at run (app.js:1:1)")
            #expect(webReport.flushed == false)
            #expect(webReport.attributes == ["scope": .string("docs/doc-1")])
            #expect(webReport.breadcrumbs.count == 1)
            #expect(webReport.breadcrumbs[0].attributes == ["idx": .int(1)])

            // 3. FIFO barrier under suspending AppCheckProvider + held log + unsent non-promotion.
            let gate = FirstCallGate()
            let previousFactory = AppCheck.providerFactory
            AppCheck.setAppCheckProviderFactory(GatedAppCheckProviderFactory(gate: gate))
            defer { AppCheck.setAppCheckProviderFactory(previousFactory) }

            let flushName = "swift-unsent-flush-fifo"
            let flushApp = try control.configureApp(name: flushName)
            _ = AppCheck.appCheck(app: flushApp)
            let flushCrash = Crashlytics.crashlytics(app: flushApp)

            try await control.holdNextOp(appID: flushName, method: "crashlytics.log")
            flushCrash.setUserID("user-flush")
            flushCrash.setCustomKeysAndValues([
                "flag": true,
                "count": 9,
                "ratio": 0.25,
                "scope": "items/item-3",
            ])
            flushCrash.log("held-crumb")
            flushCrash.record(
                error: NSError(
                    domain: "dev.pyric.items",
                    code: 20,
                    userInfo: [NSLocalizedDescriptionKey: "active-report"]
                )
            )
            flushCrash.setCrashlyticsCollectionEnabled(false)
            flushCrash.record(
                error: NSError(
                    domain: "dev.pyric.items",
                    code: 21,
                    userInfo: [NSLocalizedDescriptionKey: "deferred-report"]
                )
            )
            let flushDone = AsyncCallbackBox<Bool>()
            let flushTask = Task {
                try await flushCrash.flush()
                flushDone.record(true)
            }

            await gate.waitUntilStarted()
            #expect(flushDone.hasFired == false)
            gate.release()

            try await control.waitForHeldGetState(appID: flushName)
            try await Task.sleep(nanoseconds: 30_000_000)
            #expect(flushDone.hasFired == false)

            try await control.releaseHeldGetState(appID: flushName)
            try await flushTask.value
            #expect(await flushDone.wait() == true)

            // Second flush is a no-op (flushedCount == 0 verified by harness).
            try await flushCrash.flush()

            let afterFlush = try await flushCrash.getState()
            #expect(afterFlush.collectionEnabled == false)
            #expect(afterFlush.userID == "user-flush")
            #expect(afterFlush.customKeys["flag"]?.boolValue == true)
            #expect(afterFlush.customKeys["count"]?.intValue == 9)
            #expect(afterFlush.customKeys["count"]?.doubleValue == 9.0)
            #expect(afterFlush.customKeys["ratio"]?.doubleValue == 0.25)
            #expect(afterFlush.customKeys["scope"]?.stringValue == "items/item-3")
            #expect(afterFlush.reports.count == 1)
            #expect(afterFlush.reports[0].message == "active-report")
            #expect(afterFlush.reports[0].flushed == true)
            #expect(afterFlush.unsentReports.count == 1)
            #expect(afterFlush.unsentReports[0].message == "deferred-report")
            #expect(afterFlush.unsentReports[0].flushed == false)

            // Clearing userID with nil yields "" on getState(); disconnect rejects flush & getState.
            flushCrash.setUserID(nil)
            #expect((try await flushCrash.getState()).userID == "")
            await flushCrash.disconnect()
            do {
                try await flushCrash.flush()
                Issue.record("Expected flush() after disconnect() to throw")
            } catch let err as CrashlyticsError {
                #expect(err.code == .cancelled)
            }
            do {
                _ = try await flushCrash.getState()
                Issue.record("Expected getState() after disconnect() to throw")
            } catch let err as CrashlyticsError {
                #expect(err.code == .cancelled)
            }

            print("PYRIC_SWIFT_CRASHLYTICS_FLUSH_AND_STATE_VERIFIED=1")

            await Crashlytics.evictInstance(for: emptyApp)
            await Crashlytics.evictInstance(for: seededApp)
            await Crashlytics.evictInstance(for: flushApp)
            await emptyApp.delete()
            await seededApp.delete()
            await flushApp.delete()
        }
    }
}
