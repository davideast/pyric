import Foundation
import Testing
import PyricAppCheck
import PyricFirestore
import PyricCrashlytics

extension CrashlyticsErrorRecordingLiveHostTests {
    @Test("Proves NSError extraction, userInfo normalization, prototype keys, and cyclic cause chains against live HostedRuntime")
    func recordNSErrorCausesUserInfoAndNormalizationOverLiveHost() async throws {
        guard let control = try CrashlyticsHostControl.fromEnvironment() else { return }

        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            let app = try control.configureApp(name: "swift-err-nserror")
            let crashlytics = Crashlytics.crashlytics(app: app)

            crashlytics.setUserID("user-1")
            crashlytics.setCustomValue("users/u-1", forKey: "scope")
            crashlytics.log("opened items/item-1")

            let leaf = NSError(
                domain: "dev.pyric.io",
                code: 54,
                userInfo: [NSLocalizedDescriptionKey: "socket reset"]
            )
            let middle = NSError(
                domain: "dev.pyric.net",
                code: -1005,
                userInfo: [
                    NSLocalizedDescriptionKey: "stream closed",
                    NSUnderlyingErrorKey: leaf,
                ]
            )
            let extraSibling = NSError(domain: "dev.pyric.io", code: 1)
            let richError = NSError(
                domain: "dev.pyric.items",
                code: -1009,
                userInfo: [
                    NSLocalizedDescriptionKey: "item write failed",
                    NSUnderlyingErrorKey: middle,
                    "NSMultipleUnderlyingErrorsKey": [extraSibling],
                    "scope": "from-error",
                    "fromErrorOnly": "kept",
                    "clearedByNull": "remove-me",
                    "errU64Max": UInt64.max,
                    "errFloat": Float(0.1),
                ]
            )
            let mutableNote = NSMutableString(string: "before")
            let nilString: String? = nil
            let slice: Substring = "docs/doc-1".dropFirst(5)
            let sampleURL = try #require(URL(string: "https://example.test/items/item-1"))

            // 0: rich NSError + call-site userInfo overrides and scalar normalization.
            crashlytics.record(
                error: richError,
                userInfo: [
                    "scope": "items/item-1",
                    "clearedByNull": NSNull(),
                    "boxedNil": nilString as Any,
                    "u64Max": UInt64.max,
                    "u64Boundary": UInt64(Int64.max) + 1,
                    "uintMax": UInt.max,
                    "nsU64Max": NSNumber(value: UInt64.max),
                    "int64Max": Int64.max,
                    "callFloat": Float(0.1),
                    "int8Val": Int8(42),
                    "nsInt8Val": NSNumber(value: Int8(42)),
                    "nsZero": NSNumber(value: 0),
                    "nsOne": NSNumber(value: 1),
                    "nsTrue": NSNumber(value: true),
                    "nsFalse": NSNumber(value: false),
                    "dblNan": Double.nan,
                    "dblInf": Double.infinity,
                    "dblNegInf": -Double.infinity,
                    "fltNan": Float.nan,
                    "decNan": NSDecimalNumber.notANumber,
                    "decVal": NSDecimalNumber(string: "1.25"),
                    "largePos": Double(1e20),
                    "largeNeg": Double(-1e20),
                    "url": sampleURL,
                    "slice": slice,
                    "mutable": mutableNote,
                    "__proto__": "proto-v",
                    "constructor": "ctor-v",
                    "toString": "str-v",
                ]
            )
            mutableNote.append("-after")

            // 1 & 2: bare NSError (nil userInfo) and empty call-site userInfo.
            let bare = NSError(domain: "dev.pyric.docs", code: 0, userInfo: nil)
            crashlytics.record(error: bare)
            crashlytics.record(error: bare, userInfo: [:])

            // 3 & 4: extreme error codes.
            crashlytics.record(
                error: NSError(
                    domain: "dev.pyric.docs",
                    code: Int.min,
                    userInfo: [NSLocalizedDescriptionKey: "min code"]
                )
            )
            crashlytics.record(
                error: NSError(
                    domain: "dev.pyric.docs",
                    code: Int.max,
                    userInfo: [NSLocalizedDescriptionKey: "max code"]
                )
            )

            // 5: empty domain falls back to NSError.
            crashlytics.record(
                error: NSError(domain: "", code: 9, userInfo: [NSLocalizedDescriptionKey: "no domain"])
            )

            // 6: empty NSLocalizedDescriptionKey falls back to NSLocalizedFailureReasonErrorKey.
            crashlytics.record(
                error: NSError(
                    domain: "dev.pyric.docs",
                    code: 15,
                    userInfo: [
                        NSLocalizedDescriptionKey: "",
                        NSLocalizedFailureReasonErrorKey: "disk full",
                    ]
                )
            )

            // 7: plain Swift LocalizedError.
            crashlytics.record(error: ItemLocalizedError(detail: "item missing"))

            // 8: CrashlyticsError (CustomNSError).
            crashlytics.record(
                error: CrashlyticsError(
                    code: .invalidArgument,
                    message: "bad field",
                    wireCode: "invalid-argument"
                )
            )

            try await crashlytics.flush()
            let state = try await crashlytics.getState()
            #expect(state.didCrashOnPreviousExecution == false)
            #expect(state.customKeys["scope"] == .string("users/u-1"))
            #expect(state.reports.count == 9)
            #expect(state.reports.allSatisfy { $0.sdkPlatform == "ios" && !$0.fatal && $0.flushed })

            let r0 = state.reports[0]
            #expect(r0.name == "dev.pyric.items")
            #expect(r0.code == "-1009")
            #expect(r0.message == "item write failed")
            #expect(r0.cause == "dev.pyric.net(-1005): stream closed <- dev.pyric.io(54): socket reset")
            #expect(r0.customKeys["scope"] == .string("users/u-1"))
            #expect(r0.userID == "user-1")
            #expect(r0.breadcrumbs.map(\.message) == ["opened items/item-1"])
            #expect(r0.attributes[NSUnderlyingErrorKey] == nil)
            #expect(r0.attributes["NSMultipleUnderlyingErrorsKey"] == nil)
            #expect(r0.attributes["scope"] == .string("items/item-1"))
            #expect(r0.attributes["fromErrorOnly"] == .string("kept"))
            #expect(r0.attributes["clearedByNull"] == nil)
            #expect(r0.attributes["boxedNil"] == nil)
            #expect(r0.attributes["errU64Max"] == .string("18446744073709551615"))
            #expect(r0.attributes["u64Max"] == .string("18446744073709551615"))
            #expect(r0.attributes["u64Boundary"] == .string("9223372036854775808"))
            #expect(r0.attributes["uintMax"] == .string(String(UInt.max)))
            #expect(r0.attributes["nsU64Max"] == .string("18446744073709551615"))
            #expect(r0.attributes["int64Max"]?.doubleValue == Double(Int64.max))
            #expect(r0.attributes["errFloat"] == .double(0.1))
            #expect(r0.attributes["callFloat"] == .double(0.1))
            #expect(r0.attributes["int8Val"] == .int(42))
            #expect(r0.attributes["nsInt8Val"] == .int(42))
            #expect(r0.attributes["nsZero"] == .int(0))
            #expect(r0.attributes["nsOne"] == .int(1))
            #expect(r0.attributes["nsTrue"] == .bool(true))
            #expect(r0.attributes["nsFalse"] == .bool(false))
            #expect(r0.attributes["dblNan"] == .string("nan"))
            #expect(r0.attributes["dblInf"] == .string("inf"))
            #expect(r0.attributes["dblNegInf"] == .string("-inf"))
            #expect(r0.attributes["fltNan"] == .string("nan"))
            #expect(r0.attributes["decNan"] == .string("nan"))
            #expect(r0.attributes["decVal"] == .double(1.25))
            #expect(r0.attributes["largePos"]?.doubleValue == 1e20)
            #expect(r0.attributes["largeNeg"]?.doubleValue == -1e20)
            #expect(r0.attributes["url"] == .string("https://example.test/items/item-1"))
            #expect(r0.attributes["slice"] == .string("doc-1"))
            #expect(r0.attributes["mutable"] == .string("before"))
            #expect(r0.attributes["__proto__"] == .string("proto-v"))
            #expect(r0.attributes["constructor"] == .string("ctor-v"))
            #expect(r0.attributes["toString"] == .string("str-v"))

            for idx in [1, 2] {
                #expect(state.reports[idx].code == "0")
                #expect(state.reports[idx].message == bare.localizedDescription)
                #expect(state.reports[idx].cause == nil)
                #expect(state.reports[idx].attributes.isEmpty)
                #expect(state.reports[idx].customKeys["scope"] == .string("users/u-1"))
            }
            #expect(state.reports[3].code == String(Int.min))
            #expect(state.reports[4].code == String(Int.max))
            #expect(state.reports[5].name == "NSError")
            #expect(state.reports[6].message == "disk full")
            #expect(state.reports[7].message == "item missing")
            #expect(state.reports[8].name == CrashlyticsErrorDomain)
            #expect(state.reports[8].code == "-2")
            #expect(state.reports[8].message == "bad field")
            #expect(state.reports[8].attributes["FIRCrashlyticsWireErrorCode"] == .string("invalid-argument"))

            // Cause-chain cycles, depth-16 boundary, and distinct equal NSErrors.
            let cycleApp = try control.configureApp(name: "swift-err-nserror-cycles")
            let cycleCrash = Crashlytics.crashlytics(app: cycleApp)

            let selfNS = CyclicNSError(domain: "dev.pyric.items", code: 10, label: "self")
            selfNS.nextError = selfNS
            cycleCrash.record(error: selfNS)
            selfNS.nextError = nil

            let outerNS = CyclicNSError(domain: "dev.pyric.items", code: 11, label: "outer")
            let innerNS = CyclicNSError(domain: "dev.pyric.items", code: 12, label: "inner")
            outerNS.nextError = innerNS
            innerNS.nextError = outerNS
            cycleCrash.record(error: outerNS)
            outerNS.nextError = nil
            innerNS.nextError = nil

            let selfCls = CyclicClassError(code: 20, label: "self")
            selfCls.nextError = selfCls
            cycleCrash.record(error: selfCls)
            selfCls.nextError = nil

            let outerCls = CyclicClassError(code: 21, label: "outer")
            let innerCls = CyclicClassError(code: 22, label: "inner")
            outerCls.nextError = innerCls
            innerCls.nextError = outerCls
            cycleCrash.record(error: outerCls)
            outerCls.nextError = nil
            innerCls.nextError = nil

            let depth16 = makeCyclicNSErrorChain(domain: "dev.pyric.items", causeCount: 16)
            cycleCrash.record(error: depth16[0])
            breakCyclicNSErrorChain(depth16)

            cycleCrash.record(error: makeAcyclicNSErrorChain(domain: "dev.pyric.items", causeCount: 18))

            let dupLeaf = NSError(domain: "dev.pyric.items", code: 5, userInfo: [NSLocalizedDescriptionKey: "same"])
            let dupMid = NSError(
                domain: "dev.pyric.items",
                code: 5,
                userInfo: [NSLocalizedDescriptionKey: "same", NSUnderlyingErrorKey: dupLeaf]
            )
            let dupRoot = NSError(
                domain: "dev.pyric.items",
                code: 5,
                userInfo: [NSLocalizedDescriptionKey: "same", NSUnderlyingErrorKey: dupMid]
            )
            cycleCrash.record(error: dupRoot)

            let emptyUnderlying = NSError(domain: "", code: 99, userInfo: [NSLocalizedDescriptionKey: ""])
            cycleCrash.record(
                error: NSError(
                    domain: "dev.pyric.items",
                    code: 100,
                    userInfo: [
                        NSLocalizedDescriptionKey: "wrapper",
                        NSUnderlyingErrorKey: emptyUnderlying,
                    ]
                )
            )

            try await cycleCrash.flush()
            let cycleState = try await cycleCrash.getState()
            #expect(cycleState.reports.count == 8)
            #expect(cycleState.reports[0].cause == "[CIRCULAR REFERENCE: dev.pyric.items(10)]")
            #expect(
                cycleState.reports[1].cause ==
                    "dev.pyric.items(12): inner <- [CIRCULAR REFERENCE: dev.pyric.items(11)]"
            )
            #expect(cycleState.reports[2].cause == "[CIRCULAR REFERENCE: dev.pyric.docs(20)]")
            #expect(
                cycleState.reports[3].cause ==
                    "dev.pyric.docs(22): inner <- [CIRCULAR REFERENCE: dev.pyric.docs(21)]"
            )
            let depth16Parts = try #require(cycleState.reports[4].cause).components(separatedBy: " <- ")
            #expect(depth16Parts.count == 17)
            #expect(depth16Parts[15] == "dev.pyric.items(16): node-16")
            #expect(depth16Parts.last == "[CIRCULAR REFERENCE: dev.pyric.items(0)]")

            let acyclicParts = try #require(cycleState.reports[5].cause).components(separatedBy: " <- ")
            #expect(acyclicParts.count == 16)
            #expect(acyclicParts.last == "dev.pyric.items(16): node-16")

            #expect(
                cycleState.reports[6].cause ==
                    "dev.pyric.items(5): same <- dev.pyric.items(5): same"
            )
            #expect(cycleState.reports[7].cause == "NSError(99)")

            print("PYRIC_SWIFT_CRASHLYTICS_NSERROR_VERIFIED=1")

            await Crashlytics.evictInstance(for: app)
            await Crashlytics.evictInstance(for: cycleApp)
            await app.delete()
            await cycleApp.delete()
        }
    }

    @Test("Preserves FIFO ordering of setCustomValue, log, record, flush, and getState while AppCheckProvider suspends against live HostedRuntime")
    func recordErrorStaysOrderedUnderSuspendingAppCheckOverLiveHost() async throws {
        guard let control = try CrashlyticsHostControl.fromEnvironment() else { return }

        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            let gate = FirstCallGate()
            let previousFactory = AppCheck.providerFactory
            AppCheck.setAppCheckProviderFactory(GatedAppCheckProviderFactory(gate: gate))
            defer {
                AppCheck.setAppCheckProviderFactory(previousFactory)
            }

            let app = try control.configureApp(name: "swift-err-nserror-order")
            _ = AppCheck.appCheck(app: app)
            let crashlytics = Crashlytics.crashlytics(app: app)

            crashlytics.setCustomValue("users/u-ordered", forKey: "scope")
            await gate.waitUntilStarted()

            crashlytics.log("ordered-crumb")
            crashlytics.record(
                error: NSError(
                    domain: "dev.pyric.items",
                    code: 1,
                    userInfo: [NSLocalizedDescriptionKey: "first"]
                ),
                userInfo: ["scope": "items/item-1"]
            )
            crashlytics.record(
                exceptionModel: ExceptionModel(name: "OrderedFatal", reason: "second", isFatal: true)
            )
            let flushTask = Task { try await crashlytics.flush() }
            gate.release()
            try await flushTask.value

            let state = try await crashlytics.getState()
            #expect(state.customKeys["scope"] == .string("users/u-ordered"))
            #expect(state.reports.count == 2)
            #expect(state.reports[0].customKeys["scope"] == .string("users/u-ordered"))
            #expect(state.reports[0].attributes["scope"] == .string("items/item-1"))
            #expect(state.reports[0].breadcrumbs.map(\.message) == ["ordered-crumb"])
            #expect(state.reports[1].name == "OrderedFatal")
            #expect(state.reports[1].fatal == true)
            #expect(state.reports[1].customKeys["scope"] == .string("users/u-ordered"))
            #expect(state.didCrashOnPreviousExecution == true)

            print("PYRIC_SWIFT_CRASHLYTICS_NSERROR_ORDER_VERIFIED=1")

            await Crashlytics.evictInstance(for: app)
            await app.delete()
        }
    }
}
