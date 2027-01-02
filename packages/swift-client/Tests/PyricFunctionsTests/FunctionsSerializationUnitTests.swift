import Foundation
import Testing
import PyricAppCheck
import PyricFirestore
@testable import PyricFunctions

private let unitUserInfoKey = CodingUserInfoKey(rawValue: "dev.pyric.functions.unitKey")!

private struct UnitEmpty: Codable, Equatable {}

private struct UnitNoop: Encodable {
    func encode(to encoder: any Encoder) throws {
        _ = encoder
    }
}

private struct UnitNoopWrapper: Encodable {
    let inner = UnitNoop()
}

private struct UnitNumericStruct: Codable, Equatable {
    let i: Int
    let i64Min: Int64
    let i64Zero: Int64
    let i64Max: Int64
    let u: UInt
    let u64Zero: UInt64
    let u64Small: UInt64
    let u64Max: UInt64
    let i8: Int8
    let i16: Int16
    let i32: Int32
    let u8: UInt8
    let u16: UInt16
    let u32: UInt32
    let dWhole: Double
    let fWhole: Float
    let fFrac: Float
    let flag: Bool
    let opt: String?
    let url: URL
    let dec: Decimal
}

private class UnitBaseItem: Codable {
    let baseId: String
    init(baseId: String) { self.baseId = baseId }
}

private final class UnitChildItem: UnitBaseItem {
    let childCount: Int32
    private enum CodingKeys: String, CodingKey { case childCount }

    init(baseId: String, childCount: Int32) {
        self.childCount = childCount
        super.init(baseId: baseId)
    }

    required init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        childCount = try c.decode(Int32.self, forKey: .childCount)
        try super.init(from: c.superDecoder())
    }

    override func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(childCount, forKey: .childCount)
        try super.encode(to: c.superEncoder())
    }
}

private final class UnitFlatChildItem: UnitBaseItem {
    let extra: String
    private enum CodingKeys: String, CodingKey { case extra }

    init(baseId: String, extra: String) {
        self.extra = extra
        super.init(baseId: baseId)
    }

    required init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        extra = try c.decode(String.self, forKey: .extra)
        try super.init(from: decoder)
    }

    override func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(extra, forKey: .extra)
        try super.encode(to: encoder)
    }
}

private final class UnitCyclicNode: Encodable {
    let label: String
    var next: UnitCyclicNode?
    init(label: String) { self.label = label }
}

private struct UnitPrefixKey: CodingKey {
    let stringValue: String
    let intValue: Int? = nil
    init(stringValue: String) { self.stringValue = stringValue }
    init?(intValue: Int) { return nil }
}

private struct UnitSnakeKeys: Encodable {
    let oneTwoThree: Int32
    let myURLProperty: String
    let _wrappedKey_: Bool
    let meta: [String: Int32]
}

private struct UnitUserInfoBox: Codable, Equatable {
    let value: String
    init(value: String) { self.value = value }
    init(from decoder: any Decoder) throws {
        let c = try decoder.singleValueContainer()
        let raw = try c.decode(String.self)
        let tag = (decoder.userInfo[unitUserInfoKey] as? String) ?? ""
        value = "\(raw):\(tag)"
    }
    func encode(to encoder: any Encoder) throws {
        var c = encoder.singleValueContainer()
        let tag = (encoder.userInfo[unitUserInfoKey] as? String) ?? ""
        try c.encode("\(value):\(tag)")
    }
}

private final class NonSendableResponse: Decodable {
    var item: String
    init(item: String) { self.item = item }
}

private struct UnitDoubleBox: Encodable, Sendable {
    let value: Double
}

private struct UnitSnakeItem: Decodable, Sendable, Equatable {
    let itemId: String
}

@Suite("PyricFunctions Serialization & Codable Unit Suite", .serialized)
struct FunctionsSerializationUnitTests {
    private func makeApp(projectID: String = "demo-swift-fn-ser-unit") -> FirebaseApp {
        FirebaseApp(
            name: "swift-fn-ser-unit-\(UUID().uuidString)",
            options: FirebaseOptions(
                projectID: projectID,
                apiKey: FunctionsSerializationConstants.fakeAPIKey,
                googleAppID: "1:000000000000:ios:0000000000000001"
            ),
            environment: [:]
        )
    }

    @Test("Preserves native Swift integer widths, Bool vs NSNumber, Foundation scalars, and shared DAGs")
    func serializerNumericWidthsAndFoundationTypes() throws {
        let s = FunctionsSerializer()
        let i64 = FunctionsSerializationConstants.int64Type
        let u64 = FunctionsSerializationConstants.uint64Type

        expectWrapped(try s.encode(Int(0)), typeURL: i64, raw: "0", "Int(0)")
        expectWrapped(try s.encode(Int(1)), typeURL: i64, raw: "1", "Int(1)")
        expectWrapped(try s.encode(Int64(-1)), typeURL: i64, raw: "-1", "Int64(-1)")
        expectWrapped(try s.encode(Int64(12)), typeURL: i64, raw: "12", "Int64(12)")
        expectWrapped(try s.encode(Int64.min), typeURL: i64, raw: "-9223372036854775808", "Int64.min")
        expectWrapped(try s.encode(Int64.max), typeURL: i64, raw: "9223372036854775807", "Int64.max")
        expectWrapped(try s.encode(UInt(0)), typeURL: u64, raw: "0", "UInt(0)")
        expectWrapped(try s.encode(UInt64(1)), typeURL: u64, raw: "1", "UInt64(1)")
        expectWrapped(try s.encode(UInt64(42)), typeURL: u64, raw: "42", "UInt64(42)")
        expectWrapped(try s.encode(UInt64(Int64.max)), typeURL: u64, raw: "9223372036854775807", "UInt64(i64max)")
        expectWrapped(try s.encode(UInt64.max), typeURL: u64, raw: "18446744073709551615", "UInt64.max")

        expectStrictInt(try s.encode(Int8.min), equals: -128, "Int8.min")
        expectStrictInt(try s.encode(Int16.min), equals: -32_768, "Int16.min")
        expectStrictInt(try s.encode(Int32(42)), equals: 42, "Int32(42)")
        expectStrictInt(try s.encode(UInt8.max), equals: 255, "UInt8.max")
        expectStrictInt(try s.encode(UInt16.max), equals: 65_535, "UInt16.max")
        expectStrictInt(try s.encode(UInt32.max), equals: 4_294_967_295, "UInt32.max")

        expectStrictBool(try s.encode(true), equals: true, "true")
        expectStrictBool(try s.encode(NSNumber(value: true)), equals: true, "NSNumber(true)")
        expectStrictBool(try s.encode(NSNumber(value: false)), equals: false, "NSNumber(false)")
        expectStrictInt(try s.encode(NSNumber(value: Int32(0))), equals: 0, "NSNumber(Int32(0))")
        expectStrictInt(try s.encode(NSNumber(value: Int32(1))), equals: 1, "NSNumber(Int32(1))")
        expectStrictInt(try s.encode(NSNumber(value: Int8(1))), equals: 1, "NSNumber(Int8(1))")
        expectWrapped(try s.encode(NSNumber(value: Int64(100))), typeURL: i64, raw: "100", "NSNumber(Int64(100))")
        expectWrapped(try s.encode(NSNumber(value: Int64.min)), typeURL: i64, raw: "-9223372036854775808", "NSNumber(Int64.min)")
        expectWrapped(try s.encode(NSNumber(value: UInt64.max)), typeURL: u64, raw: "18446744073709551615", "NSNumber(UInt64.max)")
        #if canImport(Darwin)
        expectWrapped(try s.encode(NSNumber(value: 1)), typeURL: i64, raw: "1", "Darwin NSNumber(1)")
        #endif

        expectStrictDouble(try s.encode(Double(100.0)), equals: 100.0, "Double(100)")
        expectStrictDouble(try s.encode(Float(-2.5)), equals: -2.5, "Float(-2.5)")
        expectStrictDouble(try s.encode(CGFloat(2.5)), equals: 2.5, "CGFloat(2.5)")
        expectStrictDouble(try s.encode(NSDecimalNumber(string: "12.5")), equals: 12.5, "NSDecimalNumber")
        expectStrictDouble(try s.encode(Decimal(string: "6.25")!), equals: 6.25, "Decimal")
        #expect(try s.encode(NSMutableString(string: "items/1")) as? String == "items/1")
        let deepNil: String??? = .some(.some(nil))
        #expect(try s.encode(deepNil as Any) is NSNull)
        #expect(try s.decode(deepNil as Any) is NSNull)

        // Decode preserves UInt64/UInt (never wrapping to -1), Int64.min NSDecimalNumber, and narrow scalars.
        expectStrictUInt(try s.decode(UInt64.max), equals: UInt.max, "decode UInt64.max")
        expectStrictUInt(try s.decode(NSNumber(value: UInt64.max)), equals: UInt.max, "decode NSNumber(UInt64.max)")
        expectStrictUInt(try s.decode(NSNumber(value: UInt64(18_446_744_073_709_551_607))), equals: 18_446_744_073_709_551_607, "decode highULong")
        expectStrictUInt(try s.decode(NSDecimalNumber(string: "18446744073709551615")), equals: UInt.max, "decode dec UInt64.max")
        expectStrictInt(try s.decode(NSDecimalNumber(string: "-9223372036854775808")), equals: Int.min, "decode dec Int64.min")
        expectStrictDouble(try s.decode(NSDecimalNumber(string: "12.5")), equals: 12.5, "decode dec 12.5")
        expectStrictDouble(try s.decode(Float(1.5)), equals: 1.5, "decode Float")
        expectStrictDouble(try s.decode(CGFloat(3.5)), equals: 3.5, "decode CGFloat")
        expectStrictInt(try s.decode(Int32(-7)), equals: -7, "decode Int32")
        expectStrictInt(try s.decode(UInt32.max), equals: 4_294_967_295, "decode UInt32.max")
        expectStrictBool(try s.decode(NSNumber(value: true)), equals: true, "decode NSNumber(true)")
        expectStrictInt(try s.decode(NSNumber(value: Int32(1))), equals: 1, "decode NSNumber(1)")

        let shared = NSMutableDictionary()
        shared["id"] = "docs/shared"
        let encodedDAG = try #require(try s.encode([shared, shared]) as? [[String: Any]])
        #expect(encodedDAG.count == 2 && (encodedDAG[0]["id"] as? String) == "docs/shared")
        let decodedDAG = try #require(try s.decode([shared, shared]) as? [[String: Any]])
        #expect(decodedDAG.count == 2 && (decodedDAG[1]["id"] as? String) == "docs/shared")
    }

    @Test("Matches upstream iOS @type decoding and rejects non-finite, non-String keys, and cycles in encode and decode")
    func serializerTypeParityAndValidation() throws {
        let s = FunctionsSerializer()
        let i64 = FunctionsSerializationConstants.int64Type
        let u64 = FunctionsSerializationConstants.uint64Type

        let unknown = try #require(try s.decode(["@type": "unknown", "value": "whatever"]) as? [String: String])
        #expect(unknown == ["@type": "unknown", "value": "whatever"])
        let unknownNoVal = try #require(try s.decode(["@type": "unknown"]) as? [String: String])
        #expect(unknownNoVal == ["@type": "unknown"])
        expectStrictInt(
            try s.decode(["@type": i64, "value": "1234567890", "extra": UnsupportedItemObject()] as [String: Any]),
            equals: 1_234_567_890,
            "valid wrapper ignores unsupported extra"
        )
        expectStrictInt(
            try s.decode(["@type": NSString(string: i64), "value": Optional("42") as Any] as [String: Any]),
            equals: 42,
            "NSString and Optional wrapper"
        )
        #expect(throws: FunctionsSerializer.SerializerError.unsupportedType(typeName: "UnsupportedItemObject")) {
            _ = try s.decode(["@type": i64, "value": UnsupportedItemObject()] as [String: Any])
        }
        #expect(throws: FunctionsSerializer.SerializerError.unsupportedType(typeName: "UnsupportedItemObject")) {
            _ = try s.decode(["@type": "CUSTOM_TYPE", "value": "1", "extra": UnsupportedItemObject()] as [String: Any])
        }
        #expect(throws: FunctionsSerializer.SerializerError.failedToParseWrappedNumber(value: "12 junk", type: i64)) {
            _ = try s.decode(["@type": i64, "value": "12 junk"])
        }
        #expect(throws: FunctionsSerializer.SerializerError.failedToParseWrappedNumber(value: "18446744073709551616", type: u64)) {
            _ = try s.decode(["@type": u64, "value": "18446744073709551616"])
        }

        let nonFiniteValues: [Any] = [
            Double.nan, Double.signalingNaN, Double.infinity, -Double.infinity,
            Float.nan, Float.signalingNaN, Float.infinity, -Float.infinity,
            CGFloat.nan, CGFloat.infinity, -CGFloat.infinity,
            NSNumber(value: Double.nan), NSNumber(value: Float.infinity),
            NSDecimalNumber.notANumber, Decimal.nan,
        ]
        for bad in nonFiniteValues {
            for op in [{ try s.encode(bad) }, { try s.decode(bad) }] {
                do {
                    _ = try op()
                    Issue.record("Expected nonFiniteNumber for \(bad)")
                } catch FunctionsSerializer.SerializerError.nonFiniteNumber {
                }
            }
        }

        let badKeyDicts: [Any] = [
            [1: "a"] as [AnyHashable: Any],
            NSDictionary(object: "a", forKey: NSNumber(value: 99)),
            NSDictionary(objects: [i64, "1", "bad"], forKeys: [
                NSString(string: "@type"), NSString(string: "value"), NSNumber(value: 7),
            ]),
        ]
        for bad in badKeyDicts {
            for op in [{ try s.encode(bad) }, { try s.decode(bad) }] {
                do {
                    _ = try op()
                    Issue.record("Expected nonStringDictionaryKey for \(bad)")
                } catch FunctionsSerializer.SerializerError.nonStringDictionaryKey {
                }
            }
        }

        let cycArr = NSMutableArray()
        cycArr.add(cycArr)
        let cycDict = NSMutableDictionary()
        cycDict["self"] = cycDict
        let interleaved = NSMutableArray()
        interleaved.add(["loop": interleaved] as [String: Any])
        defer {
            cycArr.removeAllObjects()
            cycDict.removeAllObjects()
            interleaved.removeAllObjects()
        }
        for cyc: Any in [cycArr, cycDict, interleaved] {
            for op in [{ try s.encode(cyc) }, { try s.decode(cyc) }] {
                do {
                    _ = try op()
                    Issue.record("Expected cyclicContainer")
                } catch FunctionsSerializer.SerializerError.cyclicContainer {
                }
            }
        }
    }

    @Test("FirebaseDataEncoder preserves scalar types and strategies and FirebaseDataDecoder rejects invalid trees safely")
    func firebaseDataEncoderAndDecoderBehavior() throws {
        let enc = FirebaseDataEncoder()
        let dec = FirebaseDataDecoder()
        let s = FunctionsSerializer()
        let i64 = FunctionsSerializationConstants.int64Type
        let u64 = FunctionsSerializationConstants.uint64Type

        let sample = UnitNumericStruct(
            i: 1, i64Min: .min, i64Zero: 0, i64Max: .max,
            u: 0, u64Zero: 0, u64Small: 42, u64Max: .max,
            i8: .min, i16: .min, i32: 42, u8: .max, u16: .max, u32: .max,
            dWhole: 100.0, fWhole: 100.0, fFrac: 0.25, flag: true, opt: nil,
            url: URL(string: "https://example.com/items/1")!,
            dec: Decimal(string: "12.34")!
        )
        let tree = try enc.encode(sample)
        #expect(try dec.decode(UnitNumericStruct.self, from: tree) == sample)

        let wire = try #require(try s.encode(tree) as? [String: Any])
        expectWrapped(wire["i"], typeURL: i64, raw: "1", "wire.i")
        expectWrapped(wire["i64Min"], typeURL: i64, raw: "-9223372036854775808", "wire.i64Min")
        expectWrapped(wire["i64Zero"], typeURL: i64, raw: "0", "wire.i64Zero")
        expectWrapped(wire["u"], typeURL: u64, raw: "0", "wire.u")
        expectWrapped(wire["u64Small"], typeURL: u64, raw: "42", "wire.u64Small")
        expectWrapped(wire["u64Max"], typeURL: u64, raw: "18446744073709551615", "wire.u64Max")
        expectStrictInt(wire["i32"], equals: 42, "wire.i32")
        expectStrictInt(wire["u32"], equals: 4_294_967_295, "wire.u32")
        expectStrictDouble(wire["dWhole"], equals: 100.0, "wire.dWhole")
        expectStrictDouble(wire["fWhole"], equals: 100.0, "wire.fWhole")
        expectStrictInt(try s.encode(try enc.encode(Int32(42))), equals: 42, "top-level Int32")

        // Empty, noop, superEncoder, flat subclass, and cyclic Encodable class.
        #expect((try enc.encode(UnitEmpty()) as? [String: Any])?.isEmpty == true)
        #expect(((try enc.encode(UnitNoopWrapper()) as? [String: Any])?["inner"] as? [String: Any])?.isEmpty == true)
        #expect(throws: EncodingError.self) { _ = try enc.encode(UnitNoop()) }
        #expect(throws: EncodingError.self) { _ = try enc.encode(Decimal.nan) }
        #expect(throws: EncodingError.self) { _ = try enc.encode(Date(timeIntervalSince1970: .nan)) }

        let child = try dec.decode(UnitChildItem.self, from: try enc.encode(UnitChildItem(baseId: "items/b", childCount: 3)))
        #expect(child.baseId == "items/b" && child.childCount == 3)
        let flat = try dec.decode(UnitFlatChildItem.self, from: try enc.encode(UnitFlatChildItem(baseId: "items/f", extra: "ok")))
        #expect(flat.baseId == "items/f" && flat.extra == "ok")

        let node = UnitCyclicNode(label: "root")
        node.next = node
        defer { node.next = nil }
        #expect(throws: EncodingError.self) { _ = try enc.encode(node) }

        let leaf = UnitCyclicNode(label: "leaf")
        let sharedNodes = try #require(try enc.encode([leaf, leaf]) as? [[String: Any]])
        #expect(sharedNodes.count == 2)

        // Date, Data, Key, non-conforming float strategies, and userInfo.
        let fixed = Date(timeIntervalSince1970: 1_767_323_045)
        expectStrictDouble(try FirebaseDataEncoder(dateEncodingStrategy: .secondsSince1970).encode(fixed), equals: 1_767_323_045, "date.sec")
        expectStrictDouble(try FirebaseDataEncoder(dateEncodingStrategy: .millisecondsSince1970).encode(fixed), equals: 1_767_323_045_000, "date.ms")
        #expect(try FirebaseDataEncoder(dateEncodingStrategy: .iso8601).encode(fixed) as? String == "2026-01-02T03:04:05Z")
        let fmt = DateFormatter()
        fmt.locale = Locale(identifier: "en_US_POSIX")
        fmt.timeZone = TimeZone(secondsFromGMT: 0)
        fmt.dateFormat = "yyyy-MM-dd"
        #expect(try FirebaseDataEncoder(dateEncodingStrategy: .formatted(fmt)).encode(fixed) as? String == "2026-01-02")
        let customDateEnc = FirebaseDataEncoder(dateEncodingStrategy: .custom { _, _ in })
        #expect((try customDateEnc.encode(fixed) as? [String: Any])?.isEmpty == true)
        #expect(try dec.decode(Date.self, from: try enc.encode(fixed)) == fixed)

        let bytes = Data([0x01, 0x02, 0x03])
        #expect(try enc.encode(bytes) as? String == "AQID")
        let deferredData = try FirebaseDataEncoder(dataEncodingStrategy: .deferredToData).encode(bytes)
        #expect(try FirebaseDataDecoder(dataDecodingStrategy: .deferredToData).decode(Data.self, from: deferredData) == bytes)
        let customDataEnc = FirebaseDataEncoder(dataEncodingStrategy: .custom { d, e in
            var c = e.singleValueContainer()
            try c.encode(d.count)
        })
        expectStrictInt(try customDataEnc.encode(bytes), equals: 3, "data.custom")

        let snake = try #require(try FirebaseDataEncoder(keyEncodingStrategy: .convertToSnakeCase).encode(
            UnitSnakeKeys(oneTwoThree: 1, myURLProperty: "u", _wrappedKey_: true, meta: ["camelKey": 2])
        ) as? [String: Any])
        #expect(Set(snake.keys) == ["one_two_three", "my_url_property", "_wrapped_key_", "meta"])
        #expect((snake["meta"] as? [String: Any])?["camelKey"] as? Int32 == 2)
        let customKey = try #require(try FirebaseDataEncoder(keyEncodingStrategy: .custom { path in
            UnitPrefixKey(stringValue: "p_" + path.last!.stringValue)
        }).encode(UnitDoubleBox(value: 2.5)) as? [String: Any])
        #expect(customKey["p_value"] as? Double == 2.5)

        let uiEnc = FirebaseDataEncoder(userInfo: [unitUserInfoKey: "enc"])
        let uiDec = FirebaseDataDecoder(userInfo: [unitUserInfoKey: "dec"])
        #expect(try uiDec.decode(UnitUserInfoBox.self, from: try uiEnc.encode(UnitUserInfoBox(value: "v"))) == UnitUserInfoBox(value: "v:enc:dec"))

        // Decoder lossless 64-bit, Bool vs NSNumber(1), control-char/UTF-8 escaping, and dataCorrupted guards.
        #expect(try dec.decode(UInt64.self, from: NSNumber(value: UInt64.max)) == .max)
        #expect(try dec.decode(Int64.self, from: Int64.min) == .min)
        #expect(try dec.decode(Bool.self, from: NSNumber(value: true)) == true)
        #expect(throws: DecodingError.self) { _ = try dec.decode(Bool.self, from: NSNumber(value: 1)) }
        let escaped = "caf\u{00E9} \u{1F680} \" \\ \n\r\t\u{0000}\u{0008}\u{000C}\u{001F}"
        #expect(try dec.decode(String.self, from: escaped) == escaped)
        #expect(try dec.decode(String?.self, from: Optional<String>.none as Any) == nil)

        let cycArr = NSMutableArray()
        cycArr.add(cycArr)
        let cycDict = NSMutableDictionary()
        cycDict["self"] = cycDict
        defer {
            cycArr.removeAllObjects()
            cycDict.removeAllObjects()
        }
        let corruptInputs: [Any] = [
            Double.nan, Double.infinity, -Double.infinity, Float.nan, CGFloat.nan,
            NSNumber(value: Double.nan), NSDecimalNumber.notANumber, Decimal.nan,
            ["bad": Double.nan] as [String: Any],
            [1: "a"] as [AnyHashable: Any],
            NSDictionary(object: "a", forKey: NSNumber(value: 1)),
            Date(), UnsupportedItemObject(), cycArr, cycDict,
        ]
        for bad in corruptInputs {
            do {
                _ = try dec.decode(Double.self, from: bad)
                Issue.record("Expected DecodingError.dataCorrupted")
            } catch DecodingError.dataCorrupted {
            }
        }
    }

    @Test("Guards named callables, snapshots completion inputs, wraps SSE decode errors, and settles pre-cancelled calls")
    func nameGuardsSnapshotsSSEErrorsAndCancellation() async throws {
        for badName in FunctionsSerializationConstants.invalidCallableNames {
            do {
                _ = try FunctionsURLResolver.resolveNamedTarget(
                    name: badName,
                    projectID: "demo-project",
                    region: "us-central1",
                    customDomain: nil,
                    emulatorOrigin: "http://127.0.0.1:5999",
                    gatewayOrigin: nil
                )
                Issue.record("Expected invalidArgument for \(String(reflecting: badName))")
            } catch {
                assertFunctionsError(error, code: .invalidArgument, "resolve:\(String(reflecting: badName))")
            }
        }
        let trimmed = try FunctionsURLResolver.resolveNamedTarget(
            name: " /items-echo ",
            projectID: "demo-project",
            region: "us-central1",
            customDomain: nil,
            emulatorOrigin: nil,
            gatewayOrigin: "http://127.0.0.1:5999///"
        )
        #expect(trimmed.fetchURL.absoluteString == "http://127.0.0.1:5999/demo-project/us-central1/items-echo")
        let multiSeg = try FunctionsURLResolver.resolveNamedTarget(
            name: "v1/items/echo",
            projectID: "demo-project",
            region: "us-central1",
            customDomain: "http://127.0.0.1:5999/api///",
            emulatorOrigin: nil,
            gatewayOrigin: "http://127.0.0.1:5999"
        )
        #expect(multiSeg.fetchURL.absoluteString == "http://127.0.0.1:5999/api/v1/items/echo")

        let mock = MockFunctionsHTTPTransport()
        mock.onUnary { _ in
            FunctionsHTTPResponse(statusCode: 200, body: Data(#"{"result":{"item_id":"items/1","item":"items/ns"}}"#.utf8))
        }
        let app = makeApp()
        let fn = Functions(app: app, httpTransport: mock, environment: ["PYRIC_LIVE_FUNCTIONS_URL": "http://127.0.0.1:5999"])

        // Snapshot timeoutInterval and mutable payload in call(_:completion:).
        let ref = fn.httpsCallable("itemsEcho")
        ref.timeoutInterval = 3.5
        let mutable = NSMutableDictionary()
        mutable["k"] = "before"
        let (out, box) = await invokeUntypedCompletion(ref, data: mutable) {
            ref.timeoutInterval = 99.0
            mutable["k"] = "after"
        }
        #expect(box.callCount == 1 && out.error == nil && !out.wasReentrant)
        #expect(mock.requests.first?.timeout == 3.5)
        #expect((mock.requests.first?.bodyJSON?["data"] as? [String: Any])?["k"] as? String == "before")

        // Snapshot decoder strategy and verify non-Sendable Response decoding via completion.
        let mutableDec = FirebaseDataDecoder(keyDecodingStrategy: .convertFromSnakeCase)
        let typed = fn.httpsCallable("itemsEcho", requestAs: [String: String].self, responseAs: UnitSnakeItem.self, decoder: mutableDec)
        let (tOut, tBox) = await invokeTypedCompletion(typed, data: [:]) {
            mutableDec.keyDecodingStrategy = .useDefaultKeys
        }
        #expect(tBox.callCount == 1 && !tOut.wasReentrant)
        #expect(try tOut.result.get() == UnitSnakeItem(itemId: "items/1"))

        let nonSendable: Callable<[String: String], NonSendableResponse> = fn.httpsCallable("itemsEcho")
        let nsBox = FunctionsCallbackBox<String>()
        nonSendable.call([:]) { result in
            nsBox.record((try? result.get().item) ?? "failed")
        }
        #expect(await nsBox.wait() == "items/ns")

        // Non-reentrant encode failure on Callable.call(_:completion:) does not hit transport.
        let beforeCount = mock.requests.count
        let badTyped: Callable<UnitDoubleBox, String> = fn.httpsCallable("neverCalled")
        let (encOut, encBox) = await invokeTypedCompletion(badTyped, data: UnitDoubleBox(value: .nan))
        #expect(encBox.callCount == 1 && !encOut.wasReentrant)
        if case .failure(let err) = encOut.result {
            #expect(err is EncodingError)
        } else {
            Issue.record("Expected EncodingError")
        }
        #expect(mock.requests.count == beforeCount)

        // SSE malformed Int64Value wraps in FunctionsError(.internal), not raw SerializerError.
        mock.onSSE { _ in
            .init(directives: [
                .rawChunk(Data(Array(#"data: {"message":{"@type":"type.googleapis.com/google.protobuf.Int64Value","value":"abc"}}"#.utf8) + [0x0A]))
            ])
        }
        do {
            for try await _ in fn.httpsCallable("itemsStream").stream(nil) {
                Issue.record("Unexpected SSE event")
            }
            Issue.record("Expected FunctionsError.internal")
        } catch {
            let fnErr = assertFunctionsError(error, code: .internal, "sse.badInt64")
            #expect(fnErr?.underlyingError is FunctionsSerializer.SerializerError)
        }

        // Pre-cancelled Task settles URLSessionFunctionsHTTPTransport.postJSON with .cancelled without hanging.
        let transport = URLSessionFunctionsHTTPTransport()
        let cancelledTask = Task { () -> Result<FunctionsHTTPResponse, any Error> in
            while !Task.isCancelled {
                await Task.yield()
            }
            do {
                let res = try await transport.postJSON(
                    url: URL(string: "http://127.0.0.1:1/never")!,
                    headers: ["Content-Type": "application/json"],
                    body: Data(#"{"data":null}"#.utf8),
                    timeout: 5.0
                )
                return .success(res)
            } catch {
                return .failure(error)
            }
        }
        cancelledTask.cancel()
        if case .failure(let err) = await cancelledTask.value {
            assertFunctionsError(err, code: .cancelled, "preCancelled")
        } else {
            Issue.record("Expected cancelled error from pre-cancelled postJSON")
        }

        await app.delete()
    }
}
