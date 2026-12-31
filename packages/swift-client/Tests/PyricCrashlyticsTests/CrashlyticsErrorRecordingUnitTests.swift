import Foundation
import Testing
@testable import PyricCrashlytics
import PyricFirestore

@Suite("PyricCrashlytics Error Recording Unit Suite", .serialized)
struct CrashlyticsErrorRecordingUnitTests {
    private static func makeApp(prefix: String) -> FirebaseApp {
        FirebaseApp(
            name: "\(prefix)-\(UUID().uuidString)",
            options: FirebaseOptions(
                projectID: "demo-unit-crashlytics",
                apiKey: "DemoUnitCrashlyticsKey0000",
                googleAppID: "1:888888888888:ios:uniterr01"
            ),
            environment: [:]
        )
    }

    @Test("Normalizes UInt64 above Int64.max, Float precision, Int8, NSNumber, and NSDecimalNumber without bridging truncation")
    func normalizesNumericAndFoundationScalars() {
        #expect(CrashlyticsValueNormalizer.normalizeCustomValue(UInt64.max) == .string("18446744073709551615"))
        #expect(CrashlyticsValueNormalizer.normalizeCustomValue(UInt64(Int64.max) + 1) == .string("9223372036854775808"))
        #expect(CrashlyticsValueNormalizer.normalizeCustomValue(UInt64(Int64.max)) == .int(Int64.max))
        #expect(CrashlyticsValueNormalizer.normalizeCustomValue(UInt.max) == .string(String(UInt.max)))
        #expect(CrashlyticsValueNormalizer.normalizeCustomValue(NSNumber(value: UInt64.max)) == .string("18446744073709551615"))
        #expect(CrashlyticsValueNormalizer.normalizeCustomValue(NSNumber(value: Int64(-1))) == .int(-1))
        #expect(CrashlyticsValueNormalizer.normalizeCustomValue(NSNumber(value: Int64.min)) == .int(Int64.min))
        #expect(CrashlyticsValueNormalizer.normalizeCustomValue(Float(0.1)) == .double(0.1))
        #expect(CrashlyticsValueNormalizer.normalizeCustomValue(NSNumber(value: Float(0.1))) == .double(0.1))
        #expect(CrashlyticsValueNormalizer.normalizeCustomValue(Float.nan) == .string("nan"))
        #expect(CrashlyticsValueNormalizer.normalizeCustomValue(-Float.infinity) == .string("-inf"))
        #expect(CrashlyticsValueNormalizer.normalizeCustomValue(Int8(42)) == .int(42))
        #expect(CrashlyticsValueNormalizer.normalizeCustomValue(NSNumber(value: Int8(42))) == .int(42))
        #expect(CrashlyticsValueNormalizer.normalizeCustomValue(NSNumber(value: 0)) == .int(0))
        #expect(CrashlyticsValueNormalizer.normalizeCustomValue(NSNumber(value: 1)) == .int(1))
        #expect(CrashlyticsValueNormalizer.normalizeCustomValue(NSNumber(value: true)) == .bool(true))
        #expect(CrashlyticsValueNormalizer.normalizeCustomValue(NSNumber(value: false)) == .bool(false))
        #expect(CrashlyticsValueNormalizer.normalizeCustomValue(NSDecimalNumber.notANumber) == .string("nan"))
        #expect(CrashlyticsValueNormalizer.normalizeCustomValue(NSDecimalNumber(string: "1.25")) == .double(1.25))
    }

    @Test("Detects cyclic Swift class errors, depth-16 cycles, boxed optional causes, and avoids false cycles on struct chains")
    func normalizesCauseChainCyclesAndStructChains() {
        let selfCls = CyclicClassError(code: 1, label: "self")
        selfCls.nextError = selfCls
        let selfNorm = CrashlyticsValueNormalizer.normalizeError(
            selfCls,
            extraUserInfo: nil,
            capturedStackSymbols: []
        )
        selfCls.nextError = nil
        #expect(selfNorm.cause == "[CIRCULAR REFERENCE: dev.pyric.docs(1)]")
        #expect(selfNorm.stack == "dev.pyric.docs (1): self")

        let depth16 = makeCyclicNSErrorChain(domain: "dev.pyric.items", causeCount: 16)
        let depth16Norm = CrashlyticsValueNormalizer.normalizeError(
            depth16[0],
            extraUserInfo: nil,
            capturedStackSymbols: []
        )
        breakCyclicNSErrorChain(depth16)
        let parts = depth16Norm.cause?.components(separatedBy: " <- ") ?? []
        #expect(parts.count == 17)
        #expect(parts.last == "[CIRCULAR REFERENCE: dev.pyric.items(0)]")

        // Mixed NSError -> Swift class -> same Swift class cycle.
        let clsNode = CyclicClassError(code: 7, label: "loop")
        clsNode.nextError = clsNode
        let wrapper = NSError(
            domain: "dev.pyric.items",
            code: 6,
            userInfo: [
                NSLocalizedDescriptionKey: "wrap",
                NSUnderlyingErrorKey: Optional<any Error>.some(clsNode) as Any,
            ]
        )
        let mixedNorm = CrashlyticsValueNormalizer.normalizeError(
            wrapper,
            extraUserInfo: nil,
            capturedStackSymbols: []
        )
        clsNode.nextError = nil
        #expect(mixedNorm.cause == "dev.pyric.docs(7): loop <- [CIRCULAR REFERENCE: dev.pyric.docs(7)]")

        // 16-deep value-type CustomNSError chain must never report a false circular reference.
        var structChain: any Error = ItemStructError(errorCode: 16, label: "s-16", underlying: nil)
        for idx in stride(from: 15, through: 0, by: -1) {
            structChain = ItemStructError(errorCode: idx, label: "s-\(idx)", underlying: structChain)
        }
        let structNorm = CrashlyticsValueNormalizer.normalizeError(
            structChain,
            extraUserInfo: nil,
            capturedStackSymbols: []
        )
        let structParts = structNorm.cause?.components(separatedBy: " <- ") ?? []
        #expect(structParts.count == 16)
        #expect(structNorm.cause?.contains("[CIRCULAR REFERENCE:") == false)
    }

    @Test("Matches upstream FIRStackFrame uint32_t line conversion and description formatting")
    func stackFrameLineConversionAndFormatting() {
        let positive = StackFrame(symbol: "ItemStore.load()", file: "ItemStore.swift", line: 100)
        #expect(positive.lineNumber == 100)
        #expect(positive.description == "{ItemStore.swift - ItemStore.load():100}")

        let negative = StackFrame(symbol: "ItemStore.load()", file: "ItemStore.swift", line: -100)
        #expect(negative.lineNumber == 4_294_967_196)
        #expect(negative.description == "{ItemStore.swift - ItemStore.load():4294967196}")

        let overflow = StackFrame(
            symbol: "ItemStore.load()",
            file: "ItemStore.swift",
            line: Int(UInt32.max) + 1
        )
        #expect(overflow.lineNumber == 0)

        let addr = StackFrame.stackFrame(address: 0x1040a2b0)
        let alias = StackFrame.stackFrame(withAddress: 0x1040a2b0)
        let direct = StackFrame(address: 0x1040a2b0)
        #expect(addr.description == "{[0x1040a2b0 + 0] (null)}")
        #expect(alias.description == addr.description)
        #expect(direct.description == addr.description)
    }

    @Test("Ignores fatal ExceptionModel, NSError, and simulation after disconnect without flipping crash flag")
    func disposedInstanceIgnoresFatalRecordAndSimulation() async throws {
        let app = Self.makeApp(prefix: "unit-disposed")
        let channel = MockCrashlyticsBridgeChannel()
        let crashlytics = Crashlytics.crashlytics(app: app, transport: channel)

        await crashlytics.disconnect()
        crashlytics.record(
            exceptionModel: ExceptionModel(name: "LateFatal", reason: "dropped", isFatal: true)
        )
        #expect(crashlytics.didCrashDuringPreviousExecution() == false)
        crashlytics.record(
            error: NSError(domain: "dev.pyric.items", code: 1, userInfo: nil)
        )
        crashlytics.simulatePreviousCrashForTesting(true)

        #expect(crashlytics.didCrashDuringPreviousExecution() == false)
        #expect(channel.snapshotOps().isEmpty)
        await app.delete()
    }

    @Test("Keeps concurrent log and recordError breadcrumb snapshots ordered with wire enqueue order")
    func concurrentLogAndRecordKeepConsistentBreadcrumbOrder() async throws {
        let app = Self.makeApp(prefix: "unit-concurrent")
        let channel = MockCrashlyticsBridgeChannel()
        let crashlytics = Crashlytics.crashlytics(app: app, transport: channel)

        await withTaskGroup(of: Void.self) { group in
            for idx in 0..<24 {
                group.addTask {
                    crashlytics.log("crumb-\(idx)")
                }
                group.addTask {
                    if idx.isMultiple(of: 2) {
                        crashlytics.record(
                            exceptionModel: ExceptionModel(name: "ItemErr", reason: "r-\(idx)")
                        )
                    } else {
                        crashlytics.record(
                            error: NSError(
                                domain: "dev.pyric.items",
                                code: idx,
                                userInfo: [NSLocalizedDescriptionKey: "e-\(idx)"]
                            )
                        )
                    }
                }
            }
        }
        try await crashlytics.flush()

        var seenLogs: [String] = []
        for op in channel.snapshotOps() {
            if op.method == "crashlytics.log", let msg = op.payload["message"]?.stringValue {
                seenLogs.append(msg)
            } else if op.method == "crashlytics.recordError" {
                let crumbs = (op.payload["breadcrumbs"]?.arrayValue ?? [])
                    .compactMap { $0["message"]?.stringValue }
                #expect(crumbs == seenLogs)
            }
        }
        #expect(seenLogs.count == 24)

        await crashlytics.disconnect()
        await app.delete()
    }

    @Test("Clamps out-of-range and NaN Double timestampMs values when decoding snapshots")
    func clampsOutOfRangeDoubleTimestamps() throws {
        let raw: AnySendable = .dictionary([
            "logs": .array([
                .dictionary(["message": .string("hi"), "timestampMs": .double(1e20)]),
                .dictionary(["message": .string("lo"), "timestampMs": .double(-1e20)]),
                .dictionary(["message": .string("nan"), "timestampMs": .double(.nan)]),
            ]),
            "reports": .array([
                .dictionary([
                    "reportId": .string("crash-1"),
                    "timestampMs": .double(Double(Int64.max)),
                ]),
                .dictionary([
                    "reportId": .string("crash-2"),
                    "timestampMs": .double(-1e20),
                ]),
            ]),
        ])
        let snapshot = try CrashlyticsStateSnapshot.fromWire(raw)
        #expect(snapshot.logs.map(\.timestampMs) == [Int64.max, Int64.min, 0])
        #expect(snapshot.reports.map(\.timestampMs) == [Int64.max, Int64.min])
    }
}
