import Foundation
import Testing
import PyricAppCheck
import PyricFirestore
import PyricFunctions

extension FunctionsSerializationLiveHostTests {
    @Test("Rejects non-finite, non-String-keyed, unsupported, and cyclic payloads pre-flight and validates decoded responses")
    func nonFiniteAndDecodeValidationOverLiveHost() async throws {
        guard let env = try FunctionsSerializationLiveEnv.load() else { return }

        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            let guardApp = try env.configureApp(prefix: "swift-fn-ser-validation-guard")
            defer { Functions.reset() }
            let counter = try installCountingAppCheck(on: guardApp)
            let guardFn = Functions.functions(app: guardApp)
            let limitedOpts = HTTPSCallableOptions(requireLimitedUseAppCheckTokens: true)
            let sentinel = guardFn.httpsCallable("neverCalledSentinel", options: limitedOpts)
            let sentinelURL = guardFn.httpsCallable(
                try env.endpointURL(name: "neverCalledSentinel"),
                options: limitedOpts
            )

            let cyclicArray = NSMutableArray()
            cyclicArray.add(cyclicArray)
            let cyclicDict = NSMutableDictionary()
            cyclicDict["self"] = cyclicDict
            let interleaved = NSMutableArray()
            interleaved.add(["back": interleaved] as [String: Any])
            let optNaN: Double? = .nan
            let nestedOptInf: Float?? = .some(-.infinity)
            let nsBadNumKey = NSDictionary(object: "v", forKey: NSNumber(value: 1))
            let nsBadNullKey = NSDictionary(object: "v", forKey: NSNull())

            let invalidPayloads: [(String, Any)] = [
                ("double-nan", Double.nan),
                ("double-snan", Double.signalingNaN),
                ("double-inf", Double.infinity),
                ("double-ninf", -Double.infinity),
                ("float-nan", Float.nan),
                ("float-snan", Float.signalingNaN),
                ("float-inf", Float.infinity),
                ("float-ninf", -Float.infinity),
                ("cgfloat-nan", CGFloat.nan),
                ("cgfloat-inf", CGFloat.infinity),
                ("cgfloat-ninf", -CGFloat.infinity),
                ("nsnum-double-nan", NSNumber(value: Double.nan)),
                ("nsnum-double-inf", NSNumber(value: Double.infinity)),
                ("nsnum-double-ninf", NSNumber(value: -Double.infinity)),
                ("nsnum-float-nan", NSNumber(value: Float.nan)),
                ("nsnum-float-inf", NSNumber(value: Float.infinity)),
                ("nsnum-float-ninf", NSNumber(value: -Float.infinity)),
                ("nsdecimal-nan", NSDecimalNumber.notANumber),
                ("decimal-nan", Decimal.nan),
                ("double-array", [1.5, Double.nan] as [Double]),
                ("float-array", [1.5, Float.infinity] as [Float]),
                ("nested-dict", ["items": [["score": -Double.infinity]]] as [String: Any]),
                ("nsarray-nan", NSArray(array: [NSNumber(value: 1), NSNumber(value: Float.nan)])),
                ("nsdict-inf", NSDictionary(dictionary: ["bad": NSNumber(value: Double.infinity)])),
                ("anyhashable-nan", [AnyHashable("bad"): Double.nan] as [AnyHashable: Any]),
                ("opt-nan", optNaN as Any),
                ("nested-opt-inf", nestedOptInf as Any),
                ("int-key", [1: "a"] as [AnyHashable: Any]),
                ("bool-key", [true: "a"] as [AnyHashable: Any]),
                ("nsdict-num-key", nsBadNumKey),
                ("nsdict-null-key", nsBadNullKey),
                ("date", Date(timeIntervalSince1970: 0)),
                ("uuid", UUID()),
                ("data", Data([1, 2])),
                ("url", URL(string: "https://example.com/items/1")!),
                ("set", Set(["items/1"])),
                ("char", Character("x")),
                ("custom-class", UnsupportedItemObject()),
                ("custom-struct", UnsupportedItemStruct()),
                ("cyclic-array", cyclicArray),
                ("cyclic-dict", cyclicDict),
                ("cyclic-interleaved", interleaved),
            ]

            for (label, payload) in invalidPayloads {
                do {
                    _ = try await sentinel.call(payload)
                    Issue.record("Expected invalidArgument for call:\(label)")
                } catch {
                    assertFunctionsError(error, code: .invalidArgument, "call:\(label)")
                }

                do {
                    _ = try await sentinelURL.call(payload)
                    Issue.record("Expected invalidArgument for url:\(label)")
                } catch {
                    assertFunctionsError(error, code: .invalidArgument, "url:\(label)")
                }

                let (outcome, box) = await invokeUntypedCompletion(sentinel, data: payload)
                #expect(box.callCount == 1, "cb.count:\(label)")
                #expect(outcome.wasReentrant == false, "cb.reentrant:\(label)")
                #expect(outcome.result == nil, "cb.result:\(label)")
                if let err = outcome.error {
                    assertFunctionsError(err, code: .invalidArgument, "cb:\(label)")
                } else {
                    Issue.record("Expected error for cb:\(label)")
                }

                do {
                    for try await _ in sentinel.stream(payload) {
                        Issue.record("Unexpected stream event for \(label)")
                    }
                    Issue.record("Expected invalidArgument for stream:\(label)")
                } catch {
                    assertFunctionsError(error, code: .invalidArgument, "stream:\(label)")
                }
            }

            #expect(counter.standardCalls == 0)
            #expect(counter.limitedCalls == 0)
            await guardApp.delete()

            // Break retain cycles created for the test.
            cyclicArray.removeAllObjects()
            cyclicDict.removeAllObjects()
            interleaved.removeAllObjects()

            // Decode-side validation against live v2, v1, streaming, and raw-envelope handlers.
            let app = try env.configureApp(prefix: "swift-fn-ser-decode")
            let functions = Functions.functions(app: app)
            let raw = functions.httpsCallable("itemsRawEnvelope")

            for fnName in ["itemsEchoV2", "itemsEchoV1"] {
                let ref = functions.httpsCallable(fnName)
                for key in ["nan", "infinity", "neg-infinity"] {
                    do {
                        _ = try await ref.call(["mode": "return-value", "key": key])
                        Issue.record("Expected internal for \(fnName):\(key)")
                    } catch {
                        assertFunctionsError(error, code: .internal, "\(fnName):\(key)")
                    }
                }
            }

            for rawCase in [
                "overflow-pos-inf",
                "overflow-neg-inf",
                "overflow-nested",
                "overflow-huge-int",
                "data-bad-int64",
            ] {
                do {
                    _ = try await raw.call(["caseName": rawCase])
                    Issue.record("Expected internal for \(rawCase)")
                } catch {
                    assertFunctionsError(error, code: .internal, rawCase)
                }
            }

            let badWrappedStrings = [
                "int64-empty",
                "int64-abc",
                "int64-decimal",
                "int64-exp",
                "int64-hex",
                "int64-lead-space",
                "int64-trail-space",
                "int64-nan",
                "int64-inf",
                "int64-neg-inf",
                "int64-overflow",
                "int64-underflow",
                "uint64-empty",
                "uint64-abc",
                "uint64-neg-one",
                "uint64-overflow",
            ]
            for fnName in ["itemsEchoV2", "itemsEchoV1"] {
                let ref = functions.httpsCallable(fnName)
                for caseName in badWrappedStrings {
                    do {
                        _ = try await ref.call(["mode": "return-single-wrapper", "caseName": caseName])
                        Issue.record("Expected internal for \(fnName):\(caseName)")
                    } catch {
                        assertFunctionsError(error, code: .internal, "\(fnName):\(caseName)")
                    }
                }
            }

            // Swift Int/UInt parsing and upstream iOS WrappedNumber preservation rules.
            let echoV2 = functions.httpsCallable("itemsEchoV2")
            expectStrictInt(
                (try await echoV2.call(["mode": "return-single-wrapper", "caseName": "int64-plus"])).data,
                equals: 42,
                "int64-plus"
            )
            expectStrictUInt(
                (try await echoV2.call(["mode": "return-single-wrapper", "caseName": "uint64-plus"])).data,
                equals: 1,
                "uint64-plus"
            )
            expectStrictUInt(
                (try await echoV2.call(["mode": "return-single-wrapper", "caseName": "uint64-neg-zero"])).data,
                equals: 0,
                "uint64-neg-zero"
            )

            for preservedCase in [
                "unknown-type",
                "unknown-type-no-value",
                "timestamp-type",
                "empty-type",
                "int-type",
                "int64-missing-value",
                "int64-null-value",
                "int64-num-value",
                "int64-bool-value",
                "int64-double-value",
                "int64-list-value",
                "int64-map-value",
                "uint64-missing-value",
                "uint64-null-value",
                "uint64-num-value",
            ] {
                let res = try await echoV2.call(["mode": "return-single-wrapper", "caseName": preservedCase])
                let dict = try #require(res.data as? [String: Any], "\(preservedCase)")
                #expect(dict["@type"] != nil, "\(preservedCase)")
            }

            let nestedUnknown = try #require(
                (try await echoV2.call([
                    "mode": "return-single-wrapper",
                    "caseName": "unknown-type-with-nested-int64",
                ])).data as? [String: Any]
            )
            #expect((nestedUnknown["@type"] as? String) == "type.googleapis.com/unknown.Doc")
            expectStrictInt(nestedUnknown["value"], equals: 9_007_199_254_740_993, "unknown.nested")

            let dataUnknown = try #require((try await raw.call(["caseName": "data-unknown-type"])).data as? [String: Any])
            #expect((dataUnknown["@type"] as? String) == "type.googleapis.com/unknown.Item")
            #expect((dataUnknown["value"] as? String) == "1")

            do {
                _ = try await raw.call(["caseName": "overflow-error-details"])
                Issue.record("Expected invalidArgument for overflow-error-details")
            } catch {
                assertFunctionsError(error, code: .invalidArgument, "overflow-error-details")
            }

            // SSE malformed wrapped numbers and overflow frames map to FunctionsError(.internal).
            let streamRef = functions.httpsCallable("itemsStreamV2")
            for (kind, caseName) in [("bad-chunk", "int64-abc"), ("bad-result", "uint64-overflow")] {
                var seenBefore: [String] = []
                do {
                    for try await event in streamRef.stream(["kind": kind, "caseName": caseName]) {
                        if case .message(let msg) = event, let text = msg as? String {
                            seenBefore.append(text)
                        }
                    }
                    Issue.record("Expected internal error for SSE \(kind):\(caseName)")
                } catch {
                    assertFunctionsError(error, code: .internal, "sse:\(kind):\(caseName)")
                }
                if kind == "bad-result" {
                    #expect(seenBefore == ["before-bad"])
                } else {
                    #expect(seenBefore.isEmpty)
                }
            }

            for sseCase in ["sse-overflow-chunk", "sse-overflow-result"] {
                do {
                    for try await _ in raw.stream(["caseName": sseCase]) {
                        Issue.record("Unexpected event for \(sseCase)")
                    }
                    Issue.record("Expected internal error for \(sseCase)")
                } catch {
                    assertFunctionsError(error, code: .internal, sseCase)
                }
            }

            do {
                for try await _ in raw.stream(["caseName": "sse-bad-error-details"]) {
                    Issue.record("Unexpected event for sse-bad-error-details")
                }
                Issue.record("Expected failedPrecondition for sse-bad-error-details")
            } catch {
                let fnErr = assertFunctionsError(error, code: .failedPrecondition, "sse-bad-error-details")
                let details = try #require(fnErr?.details as? [String: Any])
                #expect((details["@type"] as? String) == FunctionsSerializationConstants.int64Type)
                #expect((details["value"] as? String) == "abc")
            }

            await app.delete()
            emitFunctionsMarker("PYRIC_SWIFT_FUNCTIONS_PAYLOAD_VALIDATION_VERIFIED=1")
        }
    }
}
