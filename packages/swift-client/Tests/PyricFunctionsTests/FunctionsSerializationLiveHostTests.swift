import Foundation
import Testing
import PyricAppCheck
import PyricFirestore
import PyricFunctions

@Suite("PyricFunctions Serialization Live-Host Suite", .serialized)
struct FunctionsSerializationLiveHostTests {
    @Test("Invokes v2, v1, grouped, underscore, and regional callables and unwraps result and data envelopes")
    func untypedCallableV2AndV1OverLiveHost() async throws {
        guard let env = try FunctionsSerializationLiveEnv.load() else { return }

        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            let app = try env.configureApp(prefix: "swift-fn-ser-untyped")
            defer { Functions.reset() }

            // Bridge-derived origin (PYRIC_LIVE_FUNCTIONS_URL is unset by the harness).
            let functions = Functions.functions(app: app)
            let regional = Functions.functions(app: app, region: "europe-west1")

            let targets: [(Functions, String, String, String)] = [
                (functions, "itemsEchoV2", "us-central1", "v2"),
                (functions, "itemsEchoV1", "us-central1", "v1"),
                (functions, "items-echo", "us-central1", "v2-grouped"),
                (functions, " /items-echo ", "us-central1", "v2-grouped"),
                (functions, "items_underscore_v2", "us-central1", "v2-underscore"),
                (regional, "regionalItemsV2", "europe-west1", "v2"),
                (regional, "regionalItemsV1", "europe-west1", "v1"),
            ]
            for (client, name, expectedRegion, expectedVersion) in targets {
                let res = try await client.httpsCallable(name).call()
                let map = try #require(res.data as? [String: Any], "\(name)")
                #expect((map["version"] as? String) == expectedVersion, "\(name)")
                #expect((map["region"] as? String) == expectedRegion, "\(name)")
                #expect((map["dataType"] as? String) == "null", "\(name)")
                #expect(map["data"] is NSNull, "\(name)")
                #expect((map["method"] as? String) == "POST", "\(name)")
                #expect((map["contentType"] as? String) == "application/json", "\(name)")
                expectStrictBool(map["hasAcceptEventStream"], equals: false, "\(name).sse")
            }

            // Explicit call(nil) and rich scalar/UTF-8/control-char/nested payloads on v2 and v1.
            let nilRes = try await functions.httpsCallable("itemsEchoV2").call(nil)
            let nilMap = try #require(nilRes.data as? [String: Any])
            #expect(nilMap["data"] is NSNull)
            #expect((nilMap["rawBodyText"] as? String) == #"{"data":null}"#)

            let utf8Sample = "caf\u{00E9} \u{1F680} \"quote\" \\ \n\t\r\u{0000}\u{0008}\u{000C}\u{001F}"
            for fnName in ["itemsEchoV2", "itemsEchoV1"] {
                let textRes = try await functions.httpsCallable(fnName).call(utf8Sample)
                let textMap = try #require(textRes.data as? [String: Any])
                #expect((textMap["dataType"] as? String) == "string")
                #expect((textMap["data"] as? String) == utf8Sample)

                let nestedRes = try await functions.httpsCallable(fnName).call([
                    "user": "users/user-1",
                    "items": ["items/item-1", Int32(2), true, false, NSNull(), 3.5] as [Any],
                    "emptyMap": [String: Any](),
                    "emptyList": [Any](),
                ] as [String: Any])
                let nestedData = try #require((nestedRes.data as? [String: Any])?["data"] as? [String: Any])
                #expect((nestedData["user"] as? String) == "users/user-1")
                let items = try #require(nestedData["items"] as? [Any])
                #expect(items.count == 6)
                expectStrictInt(items[1], equals: 2, "\(fnName).items[1]")
                expectStrictBool(items[2], equals: true, "\(fnName).items[2]")
                expectStrictBool(items[3], equals: false, "\(fnName).items[3]")
                #expect(items[4] is NSNull)
                expectStrictDouble(items[5], equals: 3.5, "\(fnName).items[5]")
            }

            // Server return-value shapes via default HTTPSCallableOptions().
            let defaultOpts = HTTPSCallableOptions()
            #expect(defaultOpts.requireLimitedUseAppCheckTokens == false)
            let echo = functions.httpsCallable("itemsEchoV2", options: defaultOpts)
            #expect(echo.options?.requireLimitedUseAppCheckTokens == false)
            #expect(echo.timeoutInterval == HTTPSCallable.defaultTimeoutInterval)

            #expect((try await echo.call(["mode": "return-value", "key": "undefined"])).data is NSNull)
            #expect((try await echo.call(["mode": "return-value", "key": "null"])).data is NSNull)
            expectStrictBool((try await echo.call(["mode": "return-value", "key": "true"])).data, equals: true, "ret.true")
            expectStrictBool((try await echo.call(["mode": "return-value", "key": "false"])).data, equals: false, "ret.false")
            expectStrictInt((try await echo.call(["mode": "return-value", "key": "zero"])).data, equals: 0, "ret.zero")
            expectStrictInt((try await echo.call(["mode": "return-value", "key": "neg-zero"])).data, equals: 0, "ret.negZero")
            expectStrictInt((try await echo.call(["mode": "return-value", "key": "int"])).data, equals: 42, "ret.int")
            expectStrictDouble((try await echo.call(["mode": "return-value", "key": "double"])).data, equals: 3.5, "ret.double")
            #expect((try await echo.call(["mode": "return-value", "key": "empty-string"])).data as? String == "")
            #expect((try await echo.call(["mode": "return-value", "key": "string"])).data as? String == "items/item-1")
            #expect((try await echo.call(["mode": "return-value", "key": "utf8"])).data as? String == "caf\u{00E9} \u{1F680}")
            let retList = try #require((try await echo.call(["mode": "return-value", "key": "list"])).data as? [Any])
            #expect(retList.count == 5)
            #expect(((retList[4] as? [String: Any])?["doc"] as? String) == "docs/doc-1")
            let retNested = try #require((try await echo.call(["mode": "return-value", "key": "nested"])).data as? [String: Any])
            expectStrictInt((retNested["inner"] as? [String: Any])?["count"], equals: 7, "ret.nested.count")
            let retDate = try #require((try await echo.call(["mode": "return-value", "key": "date"])).data as? [String: Any])
            #expect(retDate.isEmpty)

            // Raw result/data envelopes, precedence, gzip, 200 error envelopes, and malformed bodies.
            let raw = functions.httpsCallable("itemsRawEnvelope")
            let dataEnv = try #require((try await raw.call(["caseName": "data-envelope"])).data as? [String: Any])
            #expect((dataEnv["envelope"] as? String) == "data")
            #expect((dataEnv["item"] as? String) == "items/item-1")
            expectStrictInt(dataEnv["big"], equals: 9_007_199_254_740_993, "dataEnv.big")
            expectStrictUInt(dataEnv["ubig"], equals: UInt.max, "dataEnv.ubig")

            #expect((try await raw.call(["caseName": "data-null"])).data is NSNull)
            #expect((try await raw.call(["caseName": "result-null"])).data is NSNull)
            #expect((try await raw.call(["caseName": "data-and-result"])).data as? String == "from-data")
            #expect((try await raw.call(["caseName": "data-null-and-result"])).data is NSNull)
            #expect((try await raw.call(["caseName": "error-ok-with-result-200"])).data as? String == "accepted")

            let gz = try #require((try await raw.call(["caseName": "gzip-result"])).data as? [String: Any])
            expectStrictBool(gz["compressed"], equals: true, "gzip.compressed")
            expectStrictInt(gz["big"], equals: Int.max, "gzip.big")

            do {
                _ = try await raw.call(["caseName": "error-with-result-200"])
                Issue.record("Expected invalidArgument for error-with-result-200")
            } catch {
                let fnErr = assertFunctionsError(error, code: .invalidArgument, "error-with-result-200")
                #expect(fnErr?.message == "rejected")
            }

            for badCase in [
                "missing-envelope",
                "other-key",
                "json-array",
                "json-string",
                "json-null",
                "malformed-json",
                "trailing-json",
                "empty-200",
                "no-content-204",
                "error-ok-no-result-200",
            ] {
                do {
                    _ = try await raw.call(["caseName": badCase])
                    Issue.record("Expected internal error for \(badCase)")
                } catch {
                    assertFunctionsError(error, code: .internal, badCase)
                }
            }

            do {
                _ = try await functions.httpsCallable("doesNotExist").call()
                Issue.record("Expected notFound for doesNotExist")
            } catch {
                assertFunctionsError(error, code: .notFound, "doesNotExist")
            }

            // HTTPSCallableOptions(requireLimitedUseAppCheckTokens: true) against real consumeAppCheckToken onCall.
            _ = try installDebugAppCheck(on: app)
            let limitedOpts = HTTPSCallableOptions(requireLimitedUseAppCheckTokens: true)
            let consumeRes = try await functions
                .httpsCallable("itemsConsumeV2", options: limitedOpts)
                .call(["item": "items/consume-untyped"])
            let consumeMap = try #require(consumeRes.data as? [String: Any])
            #expect((consumeMap["version"] as? String) == "v2-consume")
            expectStrictBool(consumeMap["appPresent"], equals: true, "consume.appPresent")
            expectStrictBool(consumeMap["appAlreadyConsumed"], equals: false, "consume.alreadyConsumed")

            await app.delete()
            emitFunctionsMarker("PYRIC_SWIFT_FUNCTIONS_UNTYPED_CALLABLE_VERIFIED=1")
        }
    }

    @Test("Rejects empty, dot-segment, query, fragment, backslash, and control-char names before token lookup or HTTP")
    func namedCallableGuardsOverLiveHost() async throws {
        guard let env = try FunctionsSerializationLiveEnv.load() else { return }

        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            let app = try env.configureApp(prefix: "swift-fn-ser-names")
            defer { Functions.reset() }
            let counter = try installCountingAppCheck(on: app)
            let functions = Functions.functions(app: app)
            functions.useEmulator(withHost: env.gatewayHost, port: env.gatewayPort)
            let limitedOpts = HTTPSCallableOptions(requireLimitedUseAppCheckTokens: true)

            for badName in FunctionsSerializationConstants.invalidCallableNames {
                let ref = functions.httpsCallable(badName, options: limitedOpts)
                do {
                    _ = try await ref.call(["id": "items/item-1"])
                    Issue.record("Expected invalidArgument for async call name \(String(reflecting: badName))")
                } catch {
                    assertFunctionsError(error, code: .invalidArgument, "async:\(String(reflecting: badName))")
                }

                let (outcome, box) = await invokeUntypedCompletion(ref, data: ["id": "items/item-1"])
                #expect(box.callCount == 1)
                #expect(outcome.wasReentrant == false, "reentrant:\(String(reflecting: badName))")
                #expect(outcome.result == nil)
                if let err = outcome.error {
                    assertFunctionsError(err, code: .invalidArgument, "cb:\(String(reflecting: badName))")
                } else {
                    Issue.record("Expected error for completion call name \(String(reflecting: badName))")
                }

                do {
                    for try await _ in ref.stream(["id": "items/item-1"]) {
                        Issue.record("Unexpected stream event for \(String(reflecting: badName))")
                    }
                    Issue.record("Expected invalidArgument for stream name \(String(reflecting: badName))")
                } catch {
                    assertFunctionsError(error, code: .invalidArgument, "stream:\(String(reflecting: badName))")
                }
            }

            #expect(counter.standardCalls == 0)
            #expect(counter.limitedCalls == 0)
            await app.delete()
            emitFunctionsMarker("PYRIC_SWIFT_FUNCTIONS_NAME_GUARD_VERIFIED=1")
        }
    }

    @Test("Round-trips Int64Value, UInt64Value, Bool vs NSNumber, NSNull, and Foundation containers over live host")
    func int64AndUInt64SerializationOverLiveHost() async throws {
        guard let env = try FunctionsSerializationLiveEnv.load() else { return }

        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            let app = try env.configureApp(prefix: "swift-fn-ser-int64")
            defer { Functions.reset() }
            let functions = Functions.functions(app: app)
            let regional = Functions.functions(app: app, region: "europe-west1")

            let sharedLeaf = NSMutableArray()
            sharedLeaf.add(NSString(string: "items/shared"))
            sharedLeaf.add(NSNumber(value: Int64(9_007_199_254_740_993)))
            let boxedNil: String? = nil
            let nestedNil: Int?? = .some(nil)
            let nsDict = NSDictionary(dictionary: [
                NSString(string: "doc"): NSString(string: "docs/doc-1"),
                NSString(string: "flag"): NSNumber(value: true),
                NSString(string: "zero"): NSNumber(value: Int32(0)),
            ])
            let nsArray = NSArray(array: [
                NSNumber(value: false),
                NSNumber(value: Int32(1)),
                NSNull(),
                NSNumber(value: UInt64.max),
            ])
            let anyHashableDict: [AnyHashable: Any] = [
                "k1": "users/user-1",
                NSString(string: "k2"): Int64(1),
            ]

            let payload: [String: Any] = [
                "intZero": Int(0),
                "intOne": Int(1),
                "intNegOne": Int(-1),
                "int64Zero": Int64(0),
                "int64Twelve": Int64(12),
                "int64SafeMax": Int64(9_007_199_254_740_991),
                "int64AboveSafe": Int64(9_007_199_254_740_992),
                "int64Odd": Int64(9_007_199_254_740_993),
                "int64NegOdd": Int64(-9_007_199_254_740_993),
                "int64Max": Int64.max,
                "int64Min": Int64.min,
                "uintZero": UInt(0),
                "uintOne": UInt(1),
                "uint64Zero": UInt64(0),
                "uint64Small": UInt64(42),
                "uint64SignedMax": UInt64(Int64.max),
                "uint64AboveSignedMax": UInt64(9_223_372_036_854_775_808),
                "uint64Max": UInt64.max,
                "int8Min": Int8.min,
                "int16Min": Int16.min,
                "int32Min": Int32.min,
                "int32Max": Int32.max,
                "uint8Max": UInt8.max,
                "uint16Max": UInt16.max,
                "uint32Max": UInt32.max,
                "boolTrue": true,
                "boolFalse": false,
                "nsBoolTrue": NSNumber(value: true),
                "nsBoolFalse": NSNumber(value: false),
                "nsInt32Zero": NSNumber(value: Int32(0)),
                "nsInt32One": NSNumber(value: Int32(1)),
                "nsInt8Zero": NSNumber(value: Int8(0)),
                "nsInt8One": NSNumber(value: Int8(1)),
                "nsInt64Hundred": NSNumber(value: Int64(100)),
                "nsInt64Min": NSNumber(value: Int64.min),
                "nsUInt64Above": NSNumber(value: UInt64(9_223_372_036_854_775_808)),
                "nsUInt64Max": NSNumber(value: UInt64.max),
                "doubleWhole": Double(100.0),
                "doubleFrac": Double(3.25),
                "floatWhole": Float(100.0),
                "floatFrac": Float(-2.5),
                "cgFloat": CGFloat(2.5),
                "nsDecimal": NSDecimalNumber(string: "12.5"),
                "decimal": Decimal(string: "6.25")!,
                "two63Double": Double(9_223_372_036_854_775_808.0),
                "e20": Double(1e20),
                "e25": Double(1e25),
                "nullVal": NSNull(),
                "boxedNil": boxedNil as Any,
                "nestedNil": nestedNil as Any,
                "nsString": NSString(string: "items/ns"),
                "nsDict": nsDict,
                "nsArray": nsArray,
                "anyHashable": anyHashableDict,
                "dag": [sharedLeaf, sharedLeaf] as [Any],
            ]

            let routes: [(Functions, String, String)] = [
                (functions, "itemsEchoV2", "int64-boundary-v2"),
                (functions, "itemsEchoV1", "int64-boundary-v1"),
                (regional, "regionalItemsV2", "int64-boundary-eu"),
            ]
            for (client, fnName, tag) in routes {
                let res = try await client.httpsCallable(fnName).call([
                    "mode": "echo-raw-wire",
                    "tag": tag,
                    "payload": payload,
                ] as [String: Any])
                let outer = try #require(res.data as? [String: Any], "\(tag)")
                let echoed = try #require(outer["echoedFromRaw"] as? [String: Any], "\(tag)")
                try Self.assertEchoedBoundaryPayload(echoed, tag: tag)
            }

            // Server-authored Int64Value / UInt64Value matrix on v2 and v1.
            for fnName in ["itemsEchoV2", "itemsEchoV1"] {
                let res = try await functions.httpsCallable(fnName).call(["mode": "return-int64-matrix"])
                let m = try #require(res.data as? [String: Any], "\(fnName)")
                expectStrictInt(m["int64Zero"], equals: 0, "\(fnName).int64Zero")
                expectStrictInt(m["int64NegZero"], equals: 0, "\(fnName).int64NegZero")
                expectStrictInt(m["int64Small"], equals: 42, "\(fnName).int64Small")
                expectStrictInt(m["int64SafeMax"], equals: 9_007_199_254_740_991, "\(fnName).int64SafeMax")
                expectStrictInt(m["int64SafeMin"], equals: -9_007_199_254_740_991, "\(fnName).int64SafeMin")
                expectStrictInt(m["int64AboveSafe"], equals: 9_007_199_254_740_992, "\(fnName).int64AboveSafe")
                expectStrictInt(m["int64BelowSafe"], equals: -9_007_199_254_740_992, "\(fnName).int64BelowSafe")
                expectStrictInt(m["int64Odd"], equals: 9_007_199_254_740_993, "\(fnName).int64Odd")
                expectStrictInt(m["int64NegOdd"], equals: -9_007_199_254_740_993, "\(fnName).int64NegOdd")
                expectStrictInt(m["int64Max"], equals: Int.max, "\(fnName).int64Max")
                expectStrictInt(m["int64Min"], equals: Int.min, "\(fnName).int64Min")
                expectStrictInt(m["int64WithExtra"], equals: 9_007_199_254_740_995, "\(fnName).int64WithExtra")
                expectStrictUInt(m["uint64Zero"], equals: 0, "\(fnName).uint64Zero")
                expectStrictUInt(m["uint64Small"], equals: 77, "\(fnName).uint64Small")
                expectStrictUInt(m["uint64Odd"], equals: 9_007_199_254_740_993, "\(fnName).uint64Odd")
                expectStrictUInt(m["uint64SignedMax"], equals: UInt(Int64.max), "\(fnName).uint64SignedMax")
                expectStrictUInt(m["uint64AboveSignedMax"], equals: 9_223_372_036_854_775_808, "\(fnName).uint64Above")
                expectStrictUInt(m["uint64Max"], equals: UInt.max, "\(fnName).uint64Max")
                let nested = try #require(m["nestedList"] as? [Any])
                expectStrictInt(nested[1], equals: Int.min, "\(fnName).nested[1]")
                expectStrictUInt(nested[2], equals: UInt.max, "\(fnName).nested[2]")
                let nullType = try #require(m["nullTypeMap"] as? [String: Any])
                #expect(nullType["@type"] is NSNull)
                #expect((nullType["value"] as? String) == "plain")
            }

            // Plain JSON numeric boundaries including raw Int64.min and UInt64.max.
            let raw = functions.httpsCallable("itemsRawEnvelope")
            let plain = try #require((try await raw.call(["caseName": "plain-int-boundaries"])).data as? [String: Any])
            expectStrictInt(plain["intMax"], equals: 2_147_483_647, "plain.intMax")
            expectStrictInt(plain["intMin"], equals: -2_147_483_648, "plain.intMin")
            expectStrictInt(plain["aboveIntMax"], equals: 2_147_483_648, "plain.aboveIntMax")
            expectStrictInt(plain["belowIntMin"], equals: -2_147_483_649, "plain.belowIntMin")
            expectStrictDouble(plain["e20"], equals: 1e20, "plain.e20")
            expectStrictDouble(plain["negE20"], equals: -1e20, "plain.negE20")

            let plainU64 = try #require((try await raw.call(["caseName": "plain-uint64-boundaries"])).data as? [String: Any])
            expectStrictInt(plainU64["int64Min"], equals: Int.min, "plainU64.int64Min")
            expectStrictInt(plainU64["int64Max"], equals: Int.max, "plainU64.int64Max")
            expectStrictUInt(plainU64["uint64AboveSignedMax"], equals: 9_223_372_036_854_775_808, "plainU64.above")
            expectStrictUInt(plainU64["uint64Max"], equals: UInt.max, "plainU64.max")

            // HttpsError.details: valid 64-bit wrappers decode; malformed wrapper stays raw (upstream iOS parity).
            do {
                _ = try await functions.httpsCallable("itemsEchoV2").call([
                    "mode": "throw-wrapper-details",
                    "caseName": "valid",
                ])
                Issue.record("Expected failedPrecondition with valid wrapper details")
            } catch {
                let fnErr = assertFunctionsError(error, code: .failedPrecondition, "details.valid")
                #expect(fnErr?.message == "limit reached")
                let details = try #require((error as NSError).userInfo[FunctionsErrorDetailsKey] as? [String: Any])
                expectStrictInt(details["min"], equals: Int.min, "details.min")
                expectStrictInt(details["max"], equals: Int.max, "details.max")
                expectStrictUInt(details["umax"], equals: UInt.max, "details.umax")
            }

            do {
                _ = try await functions.httpsCallable("itemsEchoV2").call([
                    "mode": "throw-wrapper-details",
                    "caseName": "int64-abc",
                ])
                Issue.record("Expected failedPrecondition with raw malformed details")
            } catch {
                let fnErr = assertFunctionsError(error, code: .failedPrecondition, "details.int64-abc")
                #expect(fnErr?.message == "bad details")
                let details = try #require((error as NSError).userInfo[FunctionsErrorDetailsKey] as? [String: Any])
                #expect((details["@type"] as? String) == FunctionsSerializationConstants.int64Type)
                #expect((details["value"] as? String) == "abc")
            }

            // SSE message and result frames with Int64Value and UInt64Value.
            var chunks: [Any] = []
            var finalResult: [String: Any]?
            for try await event in functions.httpsCallable("itemsStreamV2").stream(["kind": "int64"]) {
                switch event {
                case .message(let chunk):
                    chunks.append(chunk)
                case .result(let res):
                    finalResult = res.data as? [String: Any]
                }
            }
            #expect(chunks.count == 2)
            let firstChunk = try #require(chunks.first as? [String: Any])
            expectStrictInt(firstChunk["id"], equals: 9_007_199_254_740_993, "sse.chunk0.id")
            expectStrictInt(firstChunk["min"], equals: Int.min, "sse.chunk0.min")
            expectStrictUInt(chunks.last, equals: UInt.max, "sse.chunk1")
            expectStrictInt(finalResult?["max"], equals: Int.max, "sse.result.max")
            expectStrictUInt(finalResult?["above"], equals: 9_223_372_036_854_775_808, "sse.result.above")

            await app.delete()
            emitFunctionsMarker("PYRIC_SWIFT_FUNCTIONS_INT64_UINT64_VERIFIED=1")
        }
    }

    private static func assertEchoedBoundaryPayload(_ echoed: [String: Any], tag: String) throws {
        expectStrictInt(echoed["intZero"], equals: 0, "\(tag).intZero")
        expectStrictInt(echoed["intOne"], equals: 1, "\(tag).intOne")
        expectStrictInt(echoed["intNegOne"], equals: -1, "\(tag).intNegOne")
        expectStrictInt(echoed["int64Zero"], equals: 0, "\(tag).int64Zero")
        expectStrictInt(echoed["int64Twelve"], equals: 12, "\(tag).int64Twelve")
        expectStrictInt(echoed["int64SafeMax"], equals: 9_007_199_254_740_991, "\(tag).int64SafeMax")
        expectStrictInt(echoed["int64AboveSafe"], equals: 9_007_199_254_740_992, "\(tag).int64AboveSafe")
        expectStrictInt(echoed["int64Odd"], equals: 9_007_199_254_740_993, "\(tag).int64Odd")
        expectStrictInt(echoed["int64NegOdd"], equals: -9_007_199_254_740_993, "\(tag).int64NegOdd")
        expectStrictInt(echoed["int64Max"], equals: Int.max, "\(tag).int64Max")
        expectStrictInt(echoed["int64Min"], equals: Int.min, "\(tag).int64Min")
        expectStrictUInt(echoed["uintZero"], equals: 0, "\(tag).uintZero")
        expectStrictUInt(echoed["uintOne"], equals: 1, "\(tag).uintOne")
        expectStrictUInt(echoed["uint64Zero"], equals: 0, "\(tag).uint64Zero")
        expectStrictUInt(echoed["uint64Small"], equals: 42, "\(tag).uint64Small")
        expectStrictUInt(echoed["uint64SignedMax"], equals: UInt(Int64.max), "\(tag).uint64SignedMax")
        expectStrictUInt(echoed["uint64AboveSignedMax"], equals: 9_223_372_036_854_775_808, "\(tag).uint64Above")
        expectStrictUInt(echoed["uint64Max"], equals: UInt.max, "\(tag).uint64Max")
        expectStrictInt(echoed["int8Min"], equals: Int(Int8.min), "\(tag).int8Min")
        expectStrictInt(echoed["int16Min"], equals: Int(Int16.min), "\(tag).int16Min")
        expectStrictInt(echoed["int32Min"], equals: Int(Int32.min), "\(tag).int32Min")
        expectStrictInt(echoed["int32Max"], equals: Int(Int32.max), "\(tag).int32Max")
        expectStrictInt(echoed["uint8Max"], equals: Int(UInt8.max), "\(tag).uint8Max")
        expectStrictInt(echoed["uint16Max"], equals: Int(UInt16.max), "\(tag).uint16Max")
        expectStrictInt(echoed["uint32Max"], equals: Int(UInt32.max), "\(tag).uint32Max")
        expectStrictBool(echoed["boolTrue"], equals: true, "\(tag).boolTrue")
        expectStrictBool(echoed["boolFalse"], equals: false, "\(tag).boolFalse")
        expectStrictBool(echoed["nsBoolTrue"], equals: true, "\(tag).nsBoolTrue")
        expectStrictBool(echoed["nsBoolFalse"], equals: false, "\(tag).nsBoolFalse")
        expectStrictInt(echoed["nsInt32Zero"], equals: 0, "\(tag).nsInt32Zero")
        expectStrictInt(echoed["nsInt32One"], equals: 1, "\(tag).nsInt32One")
        expectStrictInt(echoed["nsInt8Zero"], equals: 0, "\(tag).nsInt8Zero")
        expectStrictInt(echoed["nsInt8One"], equals: 1, "\(tag).nsInt8One")
        expectStrictInt(echoed["nsInt64Hundred"], equals: 100, "\(tag).nsInt64Hundred")
        expectStrictInt(echoed["nsInt64Min"], equals: Int.min, "\(tag).nsInt64Min")
        expectStrictUInt(echoed["nsUInt64Above"], equals: 9_223_372_036_854_775_808, "\(tag).nsUInt64Above")
        expectStrictUInt(echoed["nsUInt64Max"], equals: UInt.max, "\(tag).nsUInt64Max")
        expectStrictInt(echoed["doubleWhole"], equals: 100, "\(tag).doubleWhole")
        expectStrictDouble(echoed["doubleFrac"], equals: 3.25, "\(tag).doubleFrac")
        expectStrictInt(echoed["floatWhole"], equals: 100, "\(tag).floatWhole")
        expectStrictDouble(echoed["floatFrac"], equals: -2.5, "\(tag).floatFrac")
        expectStrictDouble(echoed["cgFloat"], equals: 2.5, "\(tag).cgFloat")
        expectStrictDouble(echoed["nsDecimal"], equals: 12.5, "\(tag).nsDecimal")
        expectStrictDouble(echoed["decimal"], equals: 6.25, "\(tag).decimal")
        let two63Num = try #require(echoed["two63Double"] as? NSNumber, "\(tag).two63Double")
        #expect(two63Num.doubleValue == 9_223_372_036_854_775_808.0, "\(tag).two63Double")
        expectStrictDouble(echoed["e20"], equals: 1e20, "\(tag).e20")
        expectStrictDouble(echoed["e25"], equals: 1e25, "\(tag).e25")
        #expect(echoed["nullVal"] is NSNull)
        #expect(echoed["boxedNil"] is NSNull)
        #expect(echoed["nestedNil"] is NSNull)
        #expect((echoed["nsString"] as? String) == "items/ns")
        let outDict = try #require(echoed["nsDict"] as? [String: Any])
        #expect((outDict["doc"] as? String) == "docs/doc-1")
        expectStrictBool(outDict["flag"], equals: true, "\(tag).nsDict.flag")
        expectStrictInt(outDict["zero"], equals: 0, "\(tag).nsDict.zero")
        let outArr = try #require(echoed["nsArray"] as? [Any])
        expectStrictBool(outArr[0], equals: false, "\(tag).nsArray[0]")
        expectStrictInt(outArr[1], equals: 1, "\(tag).nsArray[1]")
        #expect(outArr[2] is NSNull)
        expectStrictUInt(outArr[3], equals: UInt.max, "\(tag).nsArray[3]")
        let outAny = try #require(echoed["anyHashable"] as? [String: Any])
        #expect((outAny["k1"] as? String) == "users/user-1")
        expectStrictInt(outAny["k2"], equals: 1, "\(tag).anyHashable.k2")
        let dag = try #require(echoed["dag"] as? [[Any]])
        #expect(dag.count == 2)
        expectStrictInt(dag[0][1], equals: 9_007_199_254_740_993, "\(tag).dag[0][1]")
        expectStrictInt(dag[1][1], equals: 9_007_199_254_740_993, "\(tag).dag[1][1]")
    }
}
