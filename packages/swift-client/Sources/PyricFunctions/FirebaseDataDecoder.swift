import Foundation
import PyricFirestore

/// Decodes Swift `Decodable` values from decoded callable response payloads,
/// mirroring `FirebaseSharedSwift.FirebaseDataDecoder`.
///
/// Serializes validated value trees directly to RFC 8259 UTF-8 JSON bytes instead of calling
/// `JSONSerialization.data(withJSONObject:)`, preserving full 64-bit `Int64`/`UInt64` precision
/// and throwing `DecodingError.dataCorrupted` instead of raising an uncatchable Objective-C
/// exception on Darwin for non-finite numbers, non-String keys, cycles, or unsupported values.
public final class FirebaseDataDecoder: @unchecked Sendable {
    private struct Options {
        var dateDecodingStrategy: JSONDecoder.DateDecodingStrategy
        var dataDecodingStrategy: JSONDecoder.DataDecodingStrategy
        var keyDecodingStrategy: JSONDecoder.KeyDecodingStrategy
        var nonConformingFloatDecodingStrategy: JSONDecoder.NonConformingFloatDecodingStrategy
        var userInfo: [CodingUserInfoKey: any Sendable]
    }

    private static let hexDigits: [UInt8] = Array("0123456789abcdef".utf8)

    private let lock = NSLock()
    private var options: Options

    public var dateDecodingStrategy: JSONDecoder.DateDecodingStrategy {
        get { lock.withLock { options.dateDecodingStrategy } }
        set { lock.withLock { options.dateDecodingStrategy = newValue } }
    }

    public var dataDecodingStrategy: JSONDecoder.DataDecodingStrategy {
        get { lock.withLock { options.dataDecodingStrategy } }
        set { lock.withLock { options.dataDecodingStrategy = newValue } }
    }

    public var keyDecodingStrategy: JSONDecoder.KeyDecodingStrategy {
        get { lock.withLock { options.keyDecodingStrategy } }
        set { lock.withLock { options.keyDecodingStrategy = newValue } }
    }

    public var nonConformingFloatDecodingStrategy: JSONDecoder.NonConformingFloatDecodingStrategy {
        get { lock.withLock { options.nonConformingFloatDecodingStrategy } }
        set { lock.withLock { options.nonConformingFloatDecodingStrategy = newValue } }
    }

    public var userInfo: [CodingUserInfoKey: any Sendable] {
        get { lock.withLock { options.userInfo } }
        set { lock.withLock { options.userInfo = newValue } }
    }

    public init(
        dateDecodingStrategy: JSONDecoder.DateDecodingStrategy = .deferredToDate,
        dataDecodingStrategy: JSONDecoder.DataDecodingStrategy = .base64,
        keyDecodingStrategy: JSONDecoder.KeyDecodingStrategy = .useDefaultKeys,
        nonConformingFloatDecodingStrategy: JSONDecoder.NonConformingFloatDecodingStrategy = .throw,
        userInfo: [CodingUserInfoKey: any Sendable] = [:]
    ) {
        self.options = Options(
            dateDecodingStrategy: dateDecodingStrategy,
            dataDecodingStrategy: dataDecodingStrategy,
            keyDecodingStrategy: keyDecodingStrategy,
            nonConformingFloatDecodingStrategy: nonConformingFloatDecodingStrategy,
            userInfo: userInfo
        )
    }

    package func snapshot() -> FirebaseDataDecoder {
        let current = lock.withLock { options }
        return FirebaseDataDecoder(
            dateDecodingStrategy: current.dateDecodingStrategy,
            dataDecodingStrategy: current.dataDecodingStrategy,
            keyDecodingStrategy: current.keyDecodingStrategy,
            nonConformingFloatDecodingStrategy: current.nonConformingFloatDecodingStrategy,
            userInfo: current.userInfo
        )
    }

    public func decode<T: Decodable>(_ type: T.Type, from value: Any) throws -> T {
        let current = lock.withLock { options }
        var bytes: [UInt8] = []
        var activeContainers = Set<ObjectIdentifier>()
        try Self.writeJSONValue(value, into: &bytes, activeContainers: &activeContainers)

        let jsonDecoder = JSONDecoder()
        jsonDecoder.dateDecodingStrategy = current.dateDecodingStrategy
        jsonDecoder.dataDecodingStrategy = current.dataDecodingStrategy
        jsonDecoder.keyDecodingStrategy = current.keyDecodingStrategy
        jsonDecoder.nonConformingFloatDecodingStrategy = current.nonConformingFloatDecodingStrategy
        jsonDecoder.userInfo = current.userInfo
        return try jsonDecoder.decode(type, from: Data(bytes))
    }

    private static func writeJSONValue(
        _ rawValue: Any?,
        into out: inout [UInt8],
        activeContainers: inout Set<ObjectIdentifier>
    ) throws {
        guard let unwrapped = FunctionsSerializer.unwrapOptional(rawValue), !(unwrapped is NSNull) else {
            out.append(contentsOf: "null".utf8)
            return
        }

        if type(of: unwrapped) is NSNumber.Type, let number = unwrapped as? NSNumber {
            try writeNSNumber(number, into: &out)
            return
        }
        if try writeNativeScalar(unwrapped, into: &out) {
            return
        }
        if type(of: unwrapped) is NSDictionary.Type, let nsDict = unwrapped as? NSDictionary {
            try withActiveContainer(nsDict, in: &activeContainers) { active in
                out.append(0x7B)
                var first = true
                for (rawKey, item) in FunctionsSerializer.rawEntries(of: nsDict) {
                    let key = try requireStringKey(rawKey)
                    if !first { out.append(0x2C) }
                    first = false
                    writeJSONString(key, into: &out)
                    out.append(0x3A)
                    try writeJSONValue(item, into: &out, activeContainers: &active)
                }
                out.append(0x7D)
            }
            return
        }
        if type(of: unwrapped) is NSArray.Type, let nsArray = unwrapped as? NSArray {
            try withActiveContainer(nsArray, in: &activeContainers) { active in
                out.append(0x5B)
                for (idx, item) in FunctionsSerializer.rawElements(of: nsArray).enumerated() {
                    if idx > 0 { out.append(0x2C) }
                    try writeJSONValue(item, into: &out, activeContainers: &active)
                }
                out.append(0x5D)
            }
            return
        }
        if let dict = unwrapped as? [String: Any] {
            out.append(0x7B)
            var first = true
            for (key, item) in dict {
                if !first { out.append(0x2C) }
                first = false
                writeJSONString(key, into: &out)
                out.append(0x3A)
                try writeJSONValue(item, into: &out, activeContainers: &activeContainers)
            }
            out.append(0x7D)
            return
        }
        if let anyDict = unwrapped as? [AnyHashable: Any] {
            out.append(0x7B)
            var first = true
            for (rawKey, item) in anyDict {
                let key = try requireStringKey(rawKey.base)
                if !first { out.append(0x2C) }
                first = false
                writeJSONString(key, into: &out)
                out.append(0x3A)
                try writeJSONValue(item, into: &out, activeContainers: &activeContainers)
            }
            out.append(0x7D)
            return
        }
        if let array = unwrapped as? [Any] {
            out.append(0x5B)
            for (idx, item) in array.enumerated() {
                if idx > 0 { out.append(0x2C) }
                try writeJSONValue(item, into: &out, activeContainers: &activeContainers)
            }
            out.append(0x5D)
            return
        }
        if let number = unwrapped as? NSNumber {
            try writeNSNumber(number, into: &out)
            return
        }

        throw corrupted("Unsupported callable value type: \(type(of: unwrapped)).")
    }

    private static func writeNSNumber(_ number: NSNumber, into out: inout [UInt8]) throws {
        if NSNumberInspector.isBoolean(number) {
            out.append(contentsOf: (number.boolValue ? "true" : "false").utf8)
            return
        }
        if let decimal = number as? NSDecimalNumber {
            let dbl = decimal.doubleValue
            guard !decimal.decimalValue.isNaN, dbl.isFinite else {
                throw corrupted("Non-finite decimal in decoded callable value.")
            }
            let exact = decimal.description(withLocale: nil)
            if isValidJSONNumberLiteral(exact) {
                out.append(contentsOf: exact.utf8)
            } else {
                out.append(contentsOf: String(dbl).utf8)
            }
            return
        }
        if NSNumberInspector.isFloatingPoint(number) {
            if String(cString: number.objCType) == "f" {
                let flt = number.floatValue
                guard flt.isFinite else {
                    throw corrupted("Non-finite Float in decoded callable value.")
                }
                out.append(contentsOf: String(flt).utf8)
                return
            }
            let dbl = number.doubleValue
            guard dbl.isFinite else {
                throw corrupted("Non-finite Double in decoded callable value.")
            }
            out.append(contentsOf: String(dbl).utf8)
            return
        }
        if String(cString: number.objCType) == "Q" {
            out.append(contentsOf: String(number.uint64Value).utf8)
            return
        }
        out.append(contentsOf: String(number.int64Value).utf8)
    }

    private static func writeNativeScalar(_ value: Any, into out: inout [UInt8]) throws -> Bool {
        if let b = value as? Bool {
            out.append(contentsOf: (b ? "true" : "false").utf8)
            return true
        }
        if let v = value as? Int { out.append(contentsOf: String(v).utf8); return true }
        if let v = value as? Int64 { out.append(contentsOf: String(v).utf8); return true }
        if let v = value as? Int32 { out.append(contentsOf: String(v).utf8); return true }
        if let v = value as? Int16 { out.append(contentsOf: String(v).utf8); return true }
        if let v = value as? Int8 { out.append(contentsOf: String(v).utf8); return true }
        if let v = value as? UInt { out.append(contentsOf: String(v).utf8); return true }
        if let v = value as? UInt64 { out.append(contentsOf: String(v).utf8); return true }
        if let v = value as? UInt32 { out.append(contentsOf: String(v).utf8); return true }
        if let v = value as? UInt16 { out.append(contentsOf: String(v).utf8); return true }
        if let v = value as? UInt8 { out.append(contentsOf: String(v).utf8); return true }
        if let v = value as? Double {
            guard v.isFinite else { throw corrupted("Non-finite Double in decoded callable value.") }
            out.append(contentsOf: String(v).utf8)
            return true
        }
        if let v = value as? Float {
            guard v.isFinite else { throw corrupted("Non-finite Float in decoded callable value.") }
            out.append(contentsOf: String(v).utf8)
            return true
        }
        if let v = value as? CGFloat {
            let dbl = Double(v)
            guard dbl.isFinite else { throw corrupted("Non-finite CGFloat in decoded callable value.") }
            out.append(contentsOf: String(dbl).utf8)
            return true
        }
        if let str = FunctionsSerializer.extractString(value) {
            writeJSONString(str, into: &out)
            return true
        }
        return false
    }

    private static func writeJSONString(_ string: String, into out: inout [UInt8]) {
        out.append(0x22)
        for byte in string.utf8 {
            switch byte {
            case 0x22: out.append(contentsOf: [0x5C, 0x22])
            case 0x5C: out.append(contentsOf: [0x5C, 0x5C])
            case 0x08: out.append(contentsOf: [0x5C, 0x62])
            case 0x0C: out.append(contentsOf: [0x5C, 0x66])
            case 0x0A: out.append(contentsOf: [0x5C, 0x6E])
            case 0x0D: out.append(contentsOf: [0x5C, 0x72])
            case 0x09: out.append(contentsOf: [0x5C, 0x74])
            case 0x00..<0x20:
                out.append(contentsOf: [
                    0x5C, 0x75, 0x30, 0x30,
                    hexDigits[Int(byte >> 4)],
                    hexDigits[Int(byte & 0x0F)],
                ])
            default:
                out.append(byte)
            }
        }
        out.append(0x22)
    }

    private static func isValidJSONNumberLiteral(_ text: String) -> Bool {
        let bytes = Array(text.utf8)
        var idx = 0
        if idx < bytes.count && bytes[idx] == 0x2D { idx += 1 }
        guard idx < bytes.count else { return false }
        if bytes[idx] == 0x30 {
            idx += 1
        } else if bytes[idx] >= 0x31 && bytes[idx] <= 0x39 {
            while idx < bytes.count && isASCIIDigit(bytes[idx]) { idx += 1 }
        } else {
            return false
        }
        if idx < bytes.count && bytes[idx] == 0x2E {
            idx += 1
            guard idx < bytes.count && isASCIIDigit(bytes[idx]) else { return false }
            while idx < bytes.count && isASCIIDigit(bytes[idx]) { idx += 1 }
        }
        if idx < bytes.count && (bytes[idx] == 0x65 || bytes[idx] == 0x45) {
            idx += 1
            if idx < bytes.count && (bytes[idx] == 0x2B || bytes[idx] == 0x2D) { idx += 1 }
            guard idx < bytes.count && isASCIIDigit(bytes[idx]) else { return false }
            while idx < bytes.count && isASCIIDigit(bytes[idx]) { idx += 1 }
        }
        return idx == bytes.count
    }

    private static func isASCIIDigit(_ byte: UInt8) -> Bool {
        byte >= 0x30 && byte <= 0x39
    }

    private static func withActiveContainer(
        _ container: AnyObject,
        in activeContainers: inout Set<ObjectIdentifier>,
        _ body: (inout Set<ObjectIdentifier>) throws -> Void
    ) throws {
        let id = ObjectIdentifier(container)
        guard activeContainers.insert(id).inserted else {
            throw corrupted("Cyclic container \(type(of: container)) in decoded callable value.")
        }
        defer { activeContainers.remove(id) }
        try body(&activeContainers)
    }

    private static func requireStringKey(_ rawKey: Any) throws -> String {
        guard let key = FunctionsSerializer.extractString(rawKey) else {
            throw corrupted("Callable dictionary keys must be String, got \(type(of: rawKey)).")
        }
        return key
    }

    private static func corrupted(_ message: String) -> DecodingError {
        DecodingError.dataCorrupted(DecodingError.Context(codingPath: [], debugDescription: message))
    }
}
