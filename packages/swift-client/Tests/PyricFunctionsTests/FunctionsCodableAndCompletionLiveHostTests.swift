import Foundation
import Testing
import PyricAppCheck
import PyricFirestore
import PyricFunctions

private let liveContextNoteKey = CodingUserInfoKey(rawValue: "dev.pyric.functions.liveNote")!

private struct EmptyItemPayload: Codable, Sendable, Equatable {}

private struct RawWireRequest<Payload: Encodable & Sendable>: Encodable, Sendable {
    let mode: String
    let tag: String
    let payload: Payload
}

private struct RawWireResponse<Payload: Decodable & Sendable>: Decodable, Sendable {
    let version: String
    let region: String
    let echoedFromRaw: Payload
}

private struct CodableBoundaryPayload: Codable, Sendable, Equatable {
    let itemId: String
    let int64Min: Int64
    let int64Zero: Int64
    let int64Odd: Int64
    let int64Max: Int64
    let uint64Zero: UInt64
    let uint64Small: UInt64
    let uint64Above: UInt64
    let uint64Max: UInt64
    let int32Val: Int32
    let uint32Max: UInt32
    let doubleWhole: Double
    let floatWhole: Float
    let active: Bool
    let note: String?
    let amount: Decimal
    let link: URL
    let tags: [String]
    let empty: EmptyItemPayload
}

private struct CodableSnakePayload: Codable, Sendable {
    let itemId: String
    let bigId: Int64
    let createdAt: Date
    let rawBytes: Data
    let myUrlValue: URL
    let posInf: Double
    let negInf: Double
    let nanVal: Double
    let metaMap: [String: Int]
    let contextNote: String

    private enum CodingKeys: String, CodingKey {
        case itemId, bigId, createdAt, rawBytes, myUrlValue, posInf, negInf, nanVal, metaMap, contextNote
    }

    init(
        itemId: String,
        bigId: Int64,
        createdAt: Date,
        rawBytes: Data,
        myUrlValue: URL,
        posInf: Double,
        negInf: Double,
        nanVal: Double,
        metaMap: [String: Int],
        contextNote: String
    ) {
        self.itemId = itemId
        self.bigId = bigId
        self.createdAt = createdAt
        self.rawBytes = rawBytes
        self.myUrlValue = myUrlValue
        self.posInf = posInf
        self.negInf = negInf
        self.nanVal = nanVal
        self.metaMap = metaMap
        self.contextNote = contextNote
    }

    init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        itemId = try c.decode(String.self, forKey: .itemId)
        bigId = try c.decode(Int64.self, forKey: .bigId)
        createdAt = try c.decode(Date.self, forKey: .createdAt)
        rawBytes = try c.decode(Data.self, forKey: .rawBytes)
        myUrlValue = try c.decode(URL.self, forKey: .myUrlValue)
        posInf = try c.decode(Double.self, forKey: .posInf)
        negInf = try c.decode(Double.self, forKey: .negInf)
        nanVal = try c.decode(Double.self, forKey: .nanVal)
        metaMap = try c.decode([String: Int].self, forKey: .metaMap)
        let decoded = try c.decode(String.self, forKey: .contextNote)
        let suffix = (decoder.userInfo[liveContextNoteKey] as? String) ?? ""
        contextNote = decoded + suffix
    }

    func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(itemId, forKey: .itemId)
        try c.encode(bigId, forKey: .bigId)
        try c.encode(createdAt, forKey: .createdAt)
        try c.encode(rawBytes, forKey: .rawBytes)
        try c.encode(myUrlValue, forKey: .myUrlValue)
        try c.encode(posInf, forKey: .posInf)
        try c.encode(negInf, forKey: .negInf)
        try c.encode(nanVal, forKey: .nanVal)
        try c.encode(metaMap, forKey: .metaMap)
        let fromInfo = (encoder.userInfo[liveContextNoteKey] as? String) ?? contextNote
        try c.encode(fromInfo, forKey: .contextNote)
    }
}

private struct DataEnvelopeDTO: Decodable, Sendable, Equatable {
    let envelope: String
    let item: String
    let big: Int64
    let ubig: UInt64
}

private struct ConsumeEchoDTO: Decodable, Sendable, Equatable {
    let version: String
    let appPresent: Bool
    let appAlreadyConsumed: Bool
}

private struct NullEchoDTO: Decodable, Sendable, Equatable {
    let version: String
    let dataType: String
    let data: String?
}

private struct CaseRequest: Encodable, Sendable {
    let caseName: String
}

private struct ModeCaseRequest: Encodable, Sendable {
    let mode: String
    let caseName: String
}

private struct FloatBoxRequest: Encodable, Sendable {
    let value: Double
    let small: Float
}

private struct MismatchedDTO: Decodable, Sendable {
    let missingRequiredField: Int
}

private struct SnakeSnapshotDTO: Codable, Sendable, Equatable {
    let itemId: String
}

private struct CustomEncodeFailure: Error, Sendable, Equatable {}

private struct AlwaysThrowingRequest: Encodable, Sendable {
    func encode(to encoder: any Encoder) throws {
        _ = encoder
        throw CustomEncodeFailure()
    }
}

private struct IndexedEchoRequest: Encodable, Sendable {
    let seq: Int
}

private struct IndexedEchoResponse: Decodable, Sendable, Equatable {
    let data: Inner
    struct Inner: Decodable, Sendable, Equatable {
        let seq: Int
    }
}

private func makeBoundaryPayload() -> CodableBoundaryPayload {
    CodableBoundaryPayload(
        itemId: "items/item-1",
        int64Min: .min,
        int64Zero: 0,
        int64Odd: 9_007_199_254_740_993,
        int64Max: .max,
        uint64Zero: 0,
        uint64Small: 42,
        uint64Above: 9_223_372_036_854_775_808,
        uint64Max: .max,
        int32Val: 42,
        uint32Max: .max,
        doubleWhole: 100.0,
        floatWhole: 100.0,
        active: true,
        note: nil,
        amount: Decimal(string: "12.5")!,
        link: URL(string: "https://example.com/items/item-1")!,
        tags: ["docs/doc-1", "users/user-1"],
        empty: EmptyItemPayload()
    )
}

@available(macOS 14.0, iOS 17.0, watchOS 10.0, tvOS 17.0, *)
private func verifyNeverCallableAsync(_ functions: Functions) async throws {
    let noArg: Callable<Never, NullEchoDTO> = functions.httpsCallable("itemsEchoV2")
    let viaCall = try await noArg.call()
    #expect(viaCall == NullEchoDTO(version: "v2", dataType: "null", data: nil))
    let viaInvoke = try await noArg()
    #expect(viaInvoke == viaCall)
}

@available(macOS 14.0, iOS 17.0, watchOS 10.0, tvOS 17.0, *)
private func verifyNeverCallableCompletion(_ functions: Functions) async throws {
    let noArg: Callable<Never, NullEchoDTO> = functions.httpsCallable("itemsEchoV2")
    for useCallAsFunction in [false, true] {
        let box = FunctionsCallbackBox<TypedCallbackOutcome<NullEchoDTO>>()
        let probe = FunctionsReentrancyProbe()
        probe.withActiveFrame {
            let handler: @Sendable (Result<NullEchoDTO, Error>) -> Void = { result in
                box.record(TypedCallbackOutcome(result: result, wasReentrant: probe.isInsideActiveFrame()))
            }
            if useCallAsFunction {
                noArg(completion: handler)
            } else {
                noArg.call(completion: handler)
            }
        }
        let outcome = await box.wait()
        #expect(box.callCount == 1)
        #expect(outcome.wasReentrant == false)
        #expect(try outcome.result.get() == NullEchoDTO(version: "v2", dataType: "null", data: nil))
    }
}

extension FunctionsSerializationLiveHostTests {
    @Test("Exercises Codable Callable.call, callAsFunction, and FirebaseDataEncoder/Decoder strategies over live host")
    func codableCallableAndCallAsFunctionOverLiveHost() async throws {
        guard let env = try FunctionsSerializationLiveEnv.load() else { return }

        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            let app = try env.configureApp(prefix: "swift-fn-ser-codable")
            defer { Functions.reset() }
            let functions = Functions.functions(app: app)
            let sample = makeBoundaryPayload()

            let explicitCallable = functions.httpsCallable(
                "itemsEchoV2",
                requestAs: RawWireRequest<CodableBoundaryPayload>.self,
                responseAs: RawWireResponse<CodableBoundaryPayload>.self
            )
            let viaCall = try await explicitCallable.call(
                RawWireRequest(mode: "echo-raw-wire", tag: "codable-boundary-v2", payload: sample)
            )
            #expect(viaCall.version == "v2")
            #expect(viaCall.echoedFromRaw == sample)

            let inferredV1: Callable<RawWireRequest<CodableBoundaryPayload>, RawWireResponse<CodableBoundaryPayload>> =
                functions.httpsCallable("itemsEchoV1")
            let viaInvoke = try await inferredV1(
                RawWireRequest(mode: "echo-raw-wire", tag: "codable-boundary-v1", payload: sample)
            )
            #expect(viaInvoke.version == "v1")
            #expect(viaInvoke.echoedFromRaw == sample)

            let v2URL = try env.endpointURL(name: "itemsEchoV2")
            let viaURL = functions.httpsCallable(
                v2URL,
                requestAs: RawWireRequest<CodableBoundaryPayload>.self,
                responseAs: RawWireResponse<CodableBoundaryPayload>.self
            )
            let urlOut = try await viaURL(
                RawWireRequest(mode: "echo-raw-wire", tag: "codable-boundary-url", payload: sample)
            )
            #expect(urlOut.echoedFromRaw == sample)

            if #available(macOS 14.0, iOS 17.0, watchOS 10.0, tvOS 17.0, *) {
                try await verifyNeverCallableAsync(functions)
            }

            // data-envelope, nullable scalar, and top-level Int64Value / UInt64Value decoding.
            let dataEnvCallable: Callable<CaseRequest, DataEnvelopeDTO> = functions.httpsCallable("itemsRawEnvelope")
            let dataEnv = try await dataEnvCallable(CaseRequest(caseName: "data-envelope"))
            #expect(dataEnv == DataEnvelopeDTO(
                envelope: "data",
                item: "items/item-1",
                big: 9_007_199_254_740_993,
                ubig: .max
            ))
            let nullCallable: Callable<CaseRequest, String?> = functions.httpsCallable("itemsRawEnvelope")
            #expect(try await nullCallable(CaseRequest(caseName: "data-null")) == nil)

            let scalarI64: Callable<ModeCaseRequest, Int64> = functions.httpsCallable("itemsEchoV2")
            #expect(try await scalarI64(ModeCaseRequest(mode: "return-single-wrapper", caseName: "int64-min")) == .min)
            let scalarU64: Callable<ModeCaseRequest, UInt64> = functions.httpsCallable("itemsEchoV2")
            #expect(try await scalarU64(ModeCaseRequest(mode: "return-single-wrapper", caseName: "uint64-max")) == .max)

            // Custom FirebaseDataEncoder / FirebaseDataDecoder strategies and userInfo.
            let encoder = FirebaseDataEncoder(
                dateEncodingStrategy: .iso8601,
                dataEncodingStrategy: .base64,
                keyEncodingStrategy: .convertToSnakeCase,
                nonConformingFloatEncodingStrategy: .convertToString(
                    positiveInfinity: "INF",
                    negativeInfinity: "-INF",
                    nan: "NAN"
                ),
                userInfo: [liveContextNoteKey: "ctx-1"]
            )
            let decoder = FirebaseDataDecoder(
                dateDecodingStrategy: .iso8601,
                dataDecodingStrategy: .base64,
                keyDecodingStrategy: .convertFromSnakeCase,
                nonConformingFloatDecodingStrategy: .convertFromString(
                    positiveInfinity: "INF",
                    negativeInfinity: "-INF",
                    nan: "NAN"
                ),
                userInfo: [liveContextNoteKey: ":decoded"]
            )
            let snakeCallable = functions.httpsCallable(
                "itemsEchoV2",
                requestAs: RawWireRequest<CodableSnakePayload>.self,
                responseAs: RawWireResponse<CodableSnakePayload>.self,
                encoder: encoder,
                decoder: decoder
            )
            let fixedDate = Date(timeIntervalSince1970: 1_767_323_045)
            let snakeOut = try await snakeCallable(RawWireRequest(
                mode: "echo-raw-wire",
                tag: "codable-snake-v2",
                payload: CodableSnakePayload(
                    itemId: "items/snake-1",
                    bigId: .min,
                    createdAt: fixedDate,
                    rawBytes: Data([1, 2, 3]),
                    myUrlValue: URL(string: "https://example.com/docs/doc-1")!,
                    posInf: .infinity,
                    negInf: -.infinity,
                    nanVal: .nan,
                    metaMap: ["camelKey": 7],
                    contextNote: "ignored"
                )
            ))
            #expect(snakeOut.echoedFromRaw.itemId == "items/snake-1")
            #expect(snakeOut.echoedFromRaw.bigId == .min)
            #expect(snakeOut.echoedFromRaw.createdAt == fixedDate)
            #expect(snakeOut.echoedFromRaw.rawBytes == Data([1, 2, 3]))
            #expect(snakeOut.echoedFromRaw.myUrlValue.absoluteString == "https://example.com/docs/doc-1")
            #expect(snakeOut.echoedFromRaw.posInf == .infinity)
            #expect(snakeOut.echoedFromRaw.negInf == -.infinity)
            #expect(snakeOut.echoedFromRaw.nanVal.isNaN)
            #expect(snakeOut.echoedFromRaw.metaMap == ["camelKey": 7])
            #expect(snakeOut.echoedFromRaw.contextNote == "ctx-1:decoded")

            // DecodingError on mismatched response schema.
            let mismatched: Callable<CaseRequest, MismatchedDTO> = functions.httpsCallable("itemsRawEnvelope")
            await #expect(throws: DecodingError.self) {
                _ = try await mismatched(CaseRequest(caseName: "data-envelope"))
            }

            // Pre-flight EncodingError (call) and invalidArgument (stream) with zero token lookups or HTTP.
            let guardApp = try env.configureApp(prefix: "swift-fn-ser-codable-guard")
            let counter = try installCountingAppCheck(on: guardApp)
            let guardFn = Functions.functions(app: guardApp)
            let limitedOpts = HTTPSCallableOptions(requireLimitedUseAppCheckTokens: true)
            let sentinel: Callable<FloatBoxRequest, String> = guardFn.httpsCallable(
                "neverCalledSentinel",
                options: limitedOpts
            )
            for bad in [
                FloatBoxRequest(value: .nan, small: 1),
                FloatBoxRequest(value: .infinity, small: 1),
                FloatBoxRequest(value: 1, small: -.infinity),
            ] {
                await #expect(throws: EncodingError.self) {
                    _ = try await sentinel(bad)
                }
                do {
                    _ = try sentinel.stream(bad)
                    Issue.record("Expected invalidArgument from Callable.stream on non-finite payload")
                } catch {
                    let fnErr = assertFunctionsError(error, code: .invalidArgument, "codable.stream.nonfinite")
                    #expect(fnErr?.underlyingError is EncodingError)
                }
            }
            #expect(counter.standardCalls == 0)
            #expect(counter.limitedCalls == 0)
            await guardApp.delete()

            // Typed Callable with HTTPSCallableOptions(requireLimitedUseAppCheckTokens: true).
            _ = try installDebugAppCheck(on: app)
            let consumeCallable: Callable<[String: String], ConsumeEchoDTO> = functions.httpsCallable(
                "itemsConsumeV2",
                options: limitedOpts
            )
            let consumed = try await consumeCallable(["item": "items/consume-codable"])
            #expect(consumed == ConsumeEchoDTO(version: "v2-consume", appPresent: true, appAlreadyConsumed: false))

            await app.delete()
            emitFunctionsMarker("PYRIC_SWIFT_FUNCTIONS_CODABLE_VERIFIED=1")
        }
    }

    @Test("Executes untyped and Codable @Sendable completion overloads asynchronously with call-time snapshots")
    func completionHandlerOverloadsOverLiveHost() async throws {
        guard let env = try FunctionsSerializationLiveEnv.load() else { return }

        try await FirebaseGlobalTestGate.shared.withExclusiveAccess {
            let app = try env.configureApp(prefix: "swift-fn-ser-completion")
            defer { Functions.reset() }
            let functions = Functions.functions(app: app)

            // HTTPSCallable.call(completion:) with implicit nil payload.
            let noArgBox = FunctionsCallbackBox<UntypedCallbackOutcome>()
            let noArgProbe = FunctionsReentrancyProbe()
            let echoV2 = functions.httpsCallable("itemsEchoV2")
            noArgProbe.withActiveFrame {
                echoV2.call { result, error in
                    noArgBox.record(UntypedCallbackOutcome(
                        result: result,
                        error: error,
                        wasReentrant: noArgProbe.isInsideActiveFrame()
                    ))
                }
            }
            let noArgOut = await noArgBox.wait()
            #expect(noArgBox.callCount == 1)
            #expect(noArgOut.wasReentrant == false)
            #expect(noArgOut.error == nil)
            #expect((noArgOut.result?.data as? [String: Any])?["data"] is NSNull)

            // HTTPSCallable.call(nil, completion:) and call(data, completion:) on v2, v1, and data envelope.
            let (nilOut, nilBox) = await invokeUntypedCompletion(echoV2, data: nil)
            #expect(nilBox.callCount == 1 && nilOut.error == nil && !nilOut.wasReentrant)
            #expect((nilOut.result?.data as? [String: Any])?["dataType"] as? String == "null")

            let (v1Out, v1Box) = await invokeUntypedCompletion(
                functions.httpsCallable("itemsEchoV1"),
                data: ["item": "items/v1-cb"]
            )
            #expect(v1Box.callCount == 1 && v1Out.error == nil && !v1Out.wasReentrant)
            #expect(((v1Out.result?.data as? [String: Any])?["data"] as? [String: Any])?["item"] as? String == "items/v1-cb")

            let (dataOut, dataBox) = await invokeUntypedCompletion(
                functions.httpsCallable("itemsRawEnvelope"),
                data: ["caseName": "data-envelope"]
            )
            #expect(dataBox.callCount == 1 && dataOut.error == nil)
            expectStrictUInt((dataOut.result?.data as? [String: Any])?["ubig"], equals: UInt.max, "cb.dataEnv.ubig")

            // Untyped HttpsError delivers (nil, error) with decoded 64-bit details in NSError.userInfo.
            let (errOut, errBox) = await invokeUntypedCompletion(
                echoV2,
                data: ["mode": "throw-wrapper-details", "caseName": "valid"]
            )
            #expect(errBox.callCount == 1 && errOut.result == nil && !errOut.wasReentrant)
            let err = try #require(errOut.error)
            assertFunctionsError(err, code: .failedPrecondition, "cb.untyped.error")
            let errDetails = try #require((err as NSError).userInfo[FunctionsErrorDetailsKey] as? [String: Any])
            expectStrictInt(errDetails["min"], equals: Int.min, "cb.details.min")
            expectStrictUInt(errDetails["umax"], equals: UInt.max, "cb.details.umax")

            // Call-time snapshot of mutable NSMutableDictionary and timeoutInterval.
            let mutable = NSMutableDictionary()
            mutable["item"] = "items/before-mutation"
            let (snapOut, snapBox) = await invokeUntypedCompletion(echoV2, data: mutable) {
                mutable["item"] = "items/after-mutation"
            }
            #expect(snapBox.callCount == 1 && snapOut.error == nil)
            #expect(((snapOut.result?.data as? [String: Any])?["data"] as? [String: Any])?["item"] as? String == "items/before-mutation")

            let timeoutRef = functions.httpsCallable("itemsEchoV2")
            timeoutRef.timeoutInterval = 0.25
            let (timeoutOut, timeoutBox) = await invokeUntypedCompletion(
                timeoutRef,
                data: ["mode": "delay", "ms": 1_500]
            ) {
                timeoutRef.timeoutInterval = 70.0
            }
            #expect(timeoutBox.callCount == 1 && timeoutOut.result == nil)
            assertFunctionsError(try #require(timeoutOut.error), code: .deadlineExceeded, "cb.timeoutSnapshot")

            // Codable Callable.call(_:completion:) and callAsFunction(_:completion:) on v2 and v1.
            let sample = makeBoundaryPayload()
            for (fnName, useInvoke) in [("itemsEchoV2", false), ("itemsEchoV1", true)] {
                let typed: Callable<RawWireRequest<CodableBoundaryPayload>, RawWireResponse<CodableBoundaryPayload>> =
                    functions.httpsCallable(fnName)
                let (out, box) = await invokeTypedCompletion(
                    typed,
                    data: RawWireRequest(mode: "echo-raw-wire", tag: "cb-\(fnName)", payload: sample),
                    useCallAsFunction: useInvoke
                )
                #expect(box.callCount == 1 && !out.wasReentrant)
                #expect(try out.result.get().echoedFromRaw == sample)
            }

            if #available(macOS 14.0, iOS 17.0, watchOS 10.0, tvOS 17.0, *) {
                try await verifyNeverCallableCompletion(functions)
            }

            // Typed server HttpsError and DecodingError.
            let typedErr: Callable<ModeCaseRequest, String> = functions.httpsCallable("itemsEchoV2")
            let (tErrOut, tErrBox) = await invokeTypedCompletion(
                typedErr,
                data: ModeCaseRequest(mode: "throw-wrapper-details", caseName: "valid")
            )
            #expect(tErrBox.callCount == 1 && !tErrOut.wasReentrant)
            if case .failure(let failure) = tErrOut.result {
                assertFunctionsError(failure, code: .failedPrecondition, "cb.typed.error")
            } else {
                Issue.record("Expected failure from typed HttpsError completion")
            }

            let typedMismatch: Callable<CaseRequest, MismatchedDTO> = functions.httpsCallable("itemsRawEnvelope")
            let (decOut, decBox) = await invokeTypedCompletion(typedMismatch, data: CaseRequest(caseName: "data-envelope"))
            #expect(decBox.callCount == 1 && !decOut.wasReentrant)
            if case .failure(let failure) = decOut.result {
                #expect(failure is DecodingError)
            } else {
                Issue.record("Expected DecodingError from typed completion")
            }

            // Decoder strategy snapshot taken before dispatch.
            let snakeEnc = FirebaseDataEncoder(keyEncodingStrategy: .convertToSnakeCase)
            let mutableDec = FirebaseDataDecoder(keyDecodingStrategy: .convertFromSnakeCase)
            let snapTyped = functions.httpsCallable(
                "itemsEchoV2",
                requestAs: RawWireRequest<SnakeSnapshotDTO>.self,
                responseAs: RawWireResponse<SnakeSnapshotDTO>.self,
                encoder: snakeEnc,
                decoder: mutableDec
            )
            let (decSnapOut, decSnapBox) = await invokeTypedCompletion(
                snapTyped,
                data: RawWireRequest(mode: "echo-raw-wire", tag: "cb-dec-snap", payload: SnakeSnapshotDTO(itemId: "items/snap"))
            ) {
                mutableDec.keyDecodingStrategy = .useDefaultKeys
            }
            #expect(decSnapBox.callCount == 1)
            #expect(try decSnapOut.result.get().echoedFromRaw == SnakeSnapshotDTO(itemId: "items/snap"))

            // Non-reentrant pre-flight encode failures with zero token lookups and zero HTTP requests.
            let counter = try installCountingAppCheck(on: app)
            let badFloatCallable: Callable<FloatBoxRequest, String> = functions.httpsCallable("neverCalledSentinel")
            let (encOut, encBox) = await invokeTypedCompletion(
                badFloatCallable,
                data: FloatBoxRequest(value: .nan, small: 0)
            )
            #expect(encBox.callCount == 1 && !encOut.wasReentrant)
            if case .failure(let failure) = encOut.result {
                #expect(failure is EncodingError)
            } else {
                Issue.record("Expected EncodingError from typed completion")
            }

            let throwingCallable: Callable<AlwaysThrowingRequest, String> = functions.httpsCallable("neverCalledSentinel")
            let (throwOut, throwBox) = await invokeTypedCompletion(
                throwingCallable,
                data: AlwaysThrowingRequest(),
                useCallAsFunction: true
            )
            #expect(throwBox.callCount == 1 && !throwOut.wasReentrant)
            if case .failure(let failure) = throwOut.result {
                #expect(failure is CustomEncodeFailure)
            } else {
                Issue.record("Expected CustomEncodeFailure from typed completion")
            }
            #expect(counter.standardCalls == 0 && counter.limitedCalls == 0)

            // Concurrent completion callbacks settle once each with matching payloads (fresh app without counter).
            let concurrentApp = try env.configureApp(prefix: "swift-fn-ser-concurrent")
            let indexed: Callable<IndexedEchoRequest, IndexedEchoResponse> =
                Functions.functions(app: concurrentApp).httpsCallable("itemsEchoV2")
            let observed = try await withThrowingTaskGroup(of: Int.self) { group in
                for seq in 1...6 {
                    group.addTask {
                        let (out, box) = await invokeTypedCompletion(indexed, data: IndexedEchoRequest(seq: seq))
                        #expect(box.callCount == 1)
                        return try out.result.get().data.seq
                    }
                }
                var values: [Int] = []
                for try await v in group { values.append(v) }
                return values.sorted()
            }
            #expect(observed == [1, 2, 3, 4, 5, 6])

            await concurrentApp.delete()
            await app.delete()
            emitFunctionsMarker("PYRIC_SWIFT_FUNCTIONS_COMPLETION_VERIFIED=1")
        }
    }
}
