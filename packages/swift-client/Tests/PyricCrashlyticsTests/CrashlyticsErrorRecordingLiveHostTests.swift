import Foundation
import Testing
import PyricFirestore
import PyricCrashlytics

@Suite("PyricCrashlytics Error Recording Live-Host Suite", .serialized)
struct CrashlyticsErrorRecordingLiveHostTests {
    @Test("Proves fatal ExceptionModel lifecycle, restart sync, broker clear, sibling isolation, and disposed guard against live HostedRuntime")
    func fatalExceptionLifecycleRestartSyncAndIsolationOverLiveHost() async throws {
        guard let control = try CrashlyticsHostControl.fromEnvironment() else { return }

        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            let primaryName = "swift-err-fatal-primary"
            let siblingName = "swift-err-fatal-sibling"
            let primaryApp = try control.configureApp(name: primaryName)
            let siblingApp = try control.configureApp(name: siblingName)
            let primary = Crashlytics.crashlytics(app: primaryApp)
            let sibling = Crashlytics.crashlytics(app: siblingApp)

            #expect(primary.didCrashDuringPreviousExecution() == false)
            let initial = try await primary.getState()
            #expect(initial.didCrashOnPreviousExecution == false)
            #expect(initial.reports.isEmpty)

            // Non-fatal NSError and default ExceptionModel leave didCrashDuringPreviousExecution false.
            primary.log("opened items/item-1")
            primary.record(
                error: NSError(
                    domain: "dev.pyric.items",
                    code: 404,
                    userInfo: [NSLocalizedDescriptionKey: "item missing"]
                )
            )
            let nonFatalModel = ExceptionModel(name: "ItemWarning", reason: "recoverable")
            #expect(nonFatalModel.isFatal == false)
            primary.record(exceptionModel: nonFatalModel)
            #expect(primary.didCrashDuringPreviousExecution() == false)
            try await primary.flush()
            let afterNonFatal = try await primary.getState()
            #expect(afterNonFatal.didCrashOnPreviousExecution == false)
            #expect(afterNonFatal.reports.map(\.fatal) == [false, false])
            #expect(primary.didCrashDuringPreviousExecution() == false)

            // Fatal via setter (mutated back to false right after record) and via convenience init.
            let fatalViaSetter = ExceptionModel(name: "ItemFatalSetter", reason: "setter crash")
            fatalViaSetter.isFatal = true
            primary.record(exceptionModel: fatalViaSetter)
            fatalViaSetter.isFatal = false
            #expect(primary.didCrashDuringPreviousExecution() == true)

            let fatalViaInit = ExceptionModel(
                name: "ItemFatalInit",
                reason: "init crash",
                isFatal: true
            )
            primary.record(exceptionModel: fatalViaInit)

            // Subsequent non-fatal reports must not clear the crash flag.
            primary.record(
                error: NSError(
                    domain: "dev.pyric.items",
                    code: 409,
                    userInfo: [NSLocalizedDescriptionKey: "follow-up conflict"]
                )
            )
            primary.record(
                exceptionModel: ExceptionModel(name: "ItemAfter", reason: "still non-fatal")
            )
            #expect(primary.didCrashDuringPreviousExecution() == true)
            try await primary.flush()

            let afterFatal = try await primary.getState()
            #expect(afterFatal.didCrashOnPreviousExecution == true)
            #expect(afterFatal.reports.map(\.fatal) == [false, false, true, true, false, false])
            #expect(afterFatal.reports.allSatisfy { $0.sdkPlatform == "ios" && $0.flushed })
            #expect(primary.didCrashDuringPreviousExecution() == true)

            // Sibling app remains isolated.
            #expect(sibling.didCrashDuringPreviousExecution() == false)
            let siblingState = try await sibling.getState()
            #expect(siblingState.didCrashOnPreviousExecution == false)
            #expect(siblingState.reports.isEmpty)

            // Simulated app restart starts false locally, then syncs true from broker getState().
            await Crashlytics.evictInstance(for: primaryApp)
            await primaryApp.delete()
            let restartedApp = try control.configureApp(name: primaryName)
            let restarted = Crashlytics.crashlytics(app: restartedApp)
            #expect(restarted.didCrashDuringPreviousExecution() == false)
            let restartedState = try await restarted.getState()
            #expect(restartedState.didCrashOnPreviousExecution == true)
            #expect(restarted.didCrashDuringPreviousExecution() == true)

            // Clearing only logs preserves the crash flag; clearing reports syncs it back to false.
            let clearedLogs = try await control.clearApp(appID: primaryName, scope: "logs")
            #expect(clearedLogs == [primaryName])
            let afterLogClear = try await restarted.getState()
            #expect(afterLogClear.logs.isEmpty)
            #expect(afterLogClear.didCrashOnPreviousExecution == true)
            #expect(restarted.didCrashDuringPreviousExecution() == true)

            let clearedReports = try await control.clearApp(appID: primaryName, scope: "reports")
            #expect(clearedReports == [primaryName])
            let afterReportClear = try await restarted.getState()
            #expect(afterReportClear.reports.isEmpty)
            #expect(afterReportClear.didCrashOnPreviousExecution == false)
            #expect(restarted.didCrashDuringPreviousExecution() == false)

            // Local simulation toggles and reconciles back to false against a clean broker.
            restarted.simulatePreviousCrashForTesting()
            #expect(restarted.didCrashDuringPreviousExecution() == true)
            restarted.simulatePreviousCrashForTesting(false)
            #expect(restarted.didCrashDuringPreviousExecution() == false)
            restarted.simulatePreviousCrashForTesting(true)
            _ = try await restarted.getState()
            #expect(restarted.didCrashDuringPreviousExecution() == false)

            // Disconnected instance ignores fatal record, NSError record, and simulation.
            await sibling.disconnect()
            sibling.record(
                exceptionModel: ExceptionModel(
                    name: "DisposedFatal",
                    reason: "must be ignored",
                    isFatal: true
                )
            )
            #expect(sibling.didCrashDuringPreviousExecution() == false)
            sibling.record(
                error: NSError(
                    domain: "dev.pyric.items",
                    code: 500,
                    userInfo: [NSLocalizedDescriptionKey: "must be ignored"]
                )
            )
            sibling.simulatePreviousCrashForTesting(true)
            #expect(sibling.didCrashDuringPreviousExecution() == false)

            let freshSibling = Crashlytics.crashlytics(app: siblingApp)
            #expect(freshSibling !== sibling)
            let freshSiblingState = try await freshSibling.getState()
            #expect(freshSiblingState.didCrashOnPreviousExecution == false)
            #expect(freshSiblingState.reports.isEmpty)

            print("PYRIC_SWIFT_CRASHLYTICS_FATAL_LIFECYCLE_VERIFIED=1")

            await Crashlytics.evictInstance(for: restartedApp)
            await Crashlytics.evictInstance(for: siblingApp)
            await restartedApp.delete()
            await siblingApp.delete()
        }
    }

    @Test("Proves in-flight getState and checkAndUpdateUnsentReports do not clobber newer fatal crashes and deferred fatals sync and clear against live HostedRuntime")
    func deferredFatalCrashAndInFlightGetStateRaceOverLiveHost() async throws {
        guard let control = try CrashlyticsHostControl.fromEnvironment() else { return }

        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            // 1. Held getState() must not overwrite a newer local fatal ExceptionModel.
            let raceName = "swift-err-fatal-race"
            let raceApp = try control.configureApp(name: raceName)
            let raceCrash = Crashlytics.crashlytics(app: raceApp)

            try await control.holdNextGetState(appID: raceName)
            let staleStateTask = Task { try await raceCrash.getState() }
            try await control.waitForHeldGetState(appID: raceName)

            raceCrash.record(
                exceptionModel: ExceptionModel(
                    name: "RaceFatal",
                    reason: "recorded while getState in flight",
                    isFatal: true
                )
            )
            #expect(raceCrash.didCrashDuringPreviousExecution() == true)

            try await control.releaseHeldGetState(appID: raceName)
            let staleState = try await staleStateTask.value
            #expect(staleState.didCrashOnPreviousExecution == false)
            #expect(raceCrash.didCrashDuringPreviousExecution() == true)

            try await raceCrash.flush()
            #expect(raceCrash.didCrashDuringPreviousExecution() == true)
            let settledRace = try await raceCrash.getState()
            #expect(settledRace.didCrashOnPreviousExecution == true)
            #expect(settledRace.reports.count == 1)
            #expect(settledRace.reports[0].fatal == true)

            // 2. Held checkAndUpdateUnsentReports() race + deferred fatal restart sync & promotion.
            let deferredName = "swift-err-fatal-deferred"
            let deferredApp = try control.configureApp(name: deferredName)
            let deferredCrash = Crashlytics.crashlytics(app: deferredApp)
            deferredCrash.setCrashlyticsCollectionEnabled(false)
            deferredCrash.record(
                error: NSError(
                    domain: "dev.pyric.docs",
                    code: 503,
                    userInfo: [NSLocalizedDescriptionKey: "queued non-fatal"]
                )
            )
            try await deferredCrash.flush()

            try await control.holdNextGetState(appID: deferredName)
            let checkTask = Task { await deferredCrash.checkAndUpdateUnsentReports() }
            try await control.waitForHeldGetState(appID: deferredName)

            deferredCrash.record(
                exceptionModel: ExceptionModel(
                    name: "DeferredFatal",
                    reason: "queued while disabled",
                    isFatal: true
                )
            )
            #expect(deferredCrash.didCrashDuringPreviousExecution() == true)

            try await control.releaseHeldGetState(appID: deferredName)
            let earlierUnsent = try #require(await checkTask.value)
            #expect(earlierUnsent.hasCrash == false)
            #expect(deferredCrash.didCrashDuringPreviousExecution() == true)

            try await deferredCrash.flush()
            await Crashlytics.evictInstance(for: deferredApp)
            await deferredApp.delete()

            let restartedDeferredApp = try control.configureApp(name: deferredName)
            let restartedDeferred = Crashlytics.crashlytics(app: restartedDeferredApp)
            #expect(restartedDeferred.didCrashDuringPreviousExecution() == false)
            let newestUnsent = try #require(await restartedDeferred.checkAndUpdateUnsentReports())
            #expect(newestUnsent.hasCrash == true)
            #expect(restartedDeferred.didCrashDuringPreviousExecution() == true)

            restartedDeferred.sendUnsentReports()
            try await restartedDeferred.flush()
            let promoted = try await restartedDeferred.getState()
            #expect(promoted.unsentReports.isEmpty)
            #expect(promoted.reports.map(\.fatal) == [false, true])
            #expect(promoted.reports.allSatisfy { $0.flushed })
            #expect(promoted.didCrashOnPreviousExecution == true)

            // 3. Deferred fatal deleted via deleteUnsentReports() keeps flag until crashlytics.clear.
            let deleteName = "swift-err-fatal-deferred-delete"
            let deleteApp = try control.configureApp(name: deleteName)
            let deleteCrash = Crashlytics.crashlytics(app: deleteApp)
            deleteCrash.setCrashlyticsCollectionEnabled(false)
            deleteCrash.record(
                exceptionModel: ExceptionModel(
                    name: "DiscardedFatal",
                    reason: "deleted before send",
                    isFatal: true
                )
            )
            deleteCrash.deleteUnsentReports()
            try await deleteCrash.flush()
            let afterDelete = try await deleteCrash.getState()
            #expect(afterDelete.reports.isEmpty)
            #expect(afterDelete.unsentReports.isEmpty)
            #expect(afterDelete.didCrashOnPreviousExecution == true)
            #expect(deleteCrash.didCrashDuringPreviousExecution() == true)

            let clearedAppIDs = try await control.clearApp(appID: deleteName, scope: "reports")
            #expect(clearedAppIDs == [deleteName])
            let afterClear = try await deleteCrash.getState()
            #expect(afterClear.didCrashOnPreviousExecution == false)
            #expect(deleteCrash.didCrashDuringPreviousExecution() == false)

            print("PYRIC_SWIFT_CRASHLYTICS_FATAL_RACE_AND_DEFERRED_VERIFIED=1")

            await Crashlytics.evictInstance(for: raceApp)
            await Crashlytics.evictInstance(for: restartedDeferredApp)
            await Crashlytics.evictInstance(for: deleteApp)
            await raceApp.delete()
            await restartedDeferredApp.delete()
            await deleteApp.delete()
        }
    }

    @Test("Proves ExceptionModel and StackFrame serialization, snapshot isolation, empty defaults, and 64-bit addresses against live HostedRuntime")
    func exceptionModelAndStackFramesSerializeAndSnapshotOverLiveHost() async throws {
        guard let control = try CrashlyticsHostControl.fromEnvironment() else { return }

        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            let appName = "swift-err-exception-model"
            let app = try control.configureApp(name: appName)
            let crashlytics = Crashlytics.crashlytics(app: app)

            crashlytics.setUserID("user-1")
            crashlytics.setCustomValue("items/item-1", forKey: "scope")
            crashlytics.log("before-model")

            var frames: [StackFrame] = [
                StackFrame(symbol: "ItemStore.save()", file: "ItemStore.swift", line: 88),
                StackFrame(symbol: "ItemStore.zero()", file: "ItemStore.swift", line: 0),
                StackFrame(symbol: "ItemStore.maxLine()", file: "ItemStore.swift", line: Int(UInt32.max)),
                StackFrame(symbol: "ItemStore.negLine()", file: "ItemStore.swift", line: -100),
                StackFrame.stackFrame(address: 0),
                StackFrame.stackFrame(address: 0x1040a2b0),
                StackFrame.stackFrame(withAddress: 0x7fff123456789abc),
                StackFrame(address: UInt.max),
                StackFrame.stackFrame(symbol: "_items_main"),
            ]
            #expect(frames[3].lineNumber == 4_294_967_196)
            #expect(frames[6].address == 0x7fff123456789abc)
            #expect(frames[6].isSymbolicated == false)
            #expect(frames[8].rawSymbol == "_items_main")

            let model = ExceptionModel(name: "ItemRuntimeException", reason: "invalid item state")
            model.stackTrace = frames
            frames.append(StackFrame(symbol: "CallerMutation", file: "Caller.swift", line: 9))
            crashlytics.record(exceptionModel: model)

            // Mutating model after record must not alter the queued report or crash flag.
            model.stackTrace = [StackFrame(symbol: "LateMutation", file: "Late.swift", line: 1)]
            model.isFatal = true
            #expect(crashlytics.didCrashDuringPreviousExecution() == false)

            // Empty name, empty reason, and empty stackTrace.
            let emptyModel = ExceptionModel(name: "", reason: "")
            crashlytics.record(exceptionModel: emptyModel)

            // Fatal ExceptionModel with an added breadcrumb and raw address frame.
            crashlytics.log("before-fatal-model")
            let fatalModel = ExceptionModel(
                name: "FatalFrameException",
                reason: "unhandled abort",
                isFatal: true
            )
            fatalModel.stackTrace = [StackFrame.stackFrame(address: 0x1040a2b0)]
            crashlytics.record(exceptionModel: fatalModel)

            try await crashlytics.flush()
            let state = try await crashlytics.getState()
            #expect(state.reports.count == 3)
            #expect(state.didCrashOnPreviousExecution == true)

            let expectedStack = [
                "{ItemStore.swift - ItemStore.save():88}",
                "{ItemStore.swift - ItemStore.zero():0}",
                "{ItemStore.swift - ItemStore.maxLine():4294967295}",
                "{ItemStore.swift - ItemStore.negLine():4294967196}",
                "{[0x0 + 0] (null)}",
                "{[0x1040a2b0 + 0] (null)}",
                "{[0x7fff123456789abc + 0] (null)}",
                "{[0x\(String(UInt.max, radix: 16)) + 0] (null)}",
                "{[0x0 + 0] _items_main}",
            ].joined(separator: "\n")

            let first = state.reports[0]
            #expect(first.name == "ItemRuntimeException")
            #expect(first.message == "invalid item state")
            #expect(first.stack == expectedStack)
            #expect(first.fatal == false)
            #expect(first.code == nil)
            #expect(first.cause == nil)
            #expect(first.attributes.isEmpty)
            #expect(first.sdkPlatform == "ios")
            #expect(first.userID == "user-1")
            #expect(first.customKeys["scope"] == .string("items/item-1"))
            #expect(first.breadcrumbs.map(\.message) == ["before-model"])

            let second = state.reports[1]
            #expect(second.name == "ExceptionModel")
            #expect(second.message == "")
            #expect(second.stack == nil)
            #expect(second.code == nil)
            #expect(second.cause == nil)
            #expect(second.attributes.isEmpty)
            #expect(second.fatal == false)
            #expect(second.sdkPlatform == "ios")

            let third = state.reports[2]
            #expect(third.name == "FatalFrameException")
            #expect(third.fatal == true)
            #expect(third.stack == "{[0x1040a2b0 + 0] (null)}")
            #expect(third.breadcrumbs.map(\.message) == ["before-model", "before-fatal-model"])

            print("PYRIC_SWIFT_CRASHLYTICS_EXCEPTION_MODEL_VERIFIED=1")

            await Crashlytics.evictInstance(for: app)
            await app.delete()
        }
    }
}
