import Foundation
#if !canImport(Darwin) && canImport(CoreFoundation)
import CoreFoundation
#endif
import PyricFirestore

private protocol _FunctionsOptionalBox {
    var functionsBoxedValue: Any? { get }
}

extension Optional: _FunctionsOptionalBox {
    var functionsBoxedValue: Any? { self }
}

/// Wire serializer and deserializer for Cloud Functions callable payloads,
/// matching `FirebaseFunctions` (`13.2.0`) across Apple Darwin and Linux.
public final class FunctionsSerializer: Sendable {
    public static let int64TypeURL = "type.googleapis.com/google.protobuf.Int64Value"
    public static let uint64TypeURL = "type.googleapis.com/google.protobuf.UInt64Value"

    public enum SerializerError: Error, LocalizedError, Sendable, Equatable {
        case unsupportedType(typeName: String)
        case nonFiniteNumber(String)
        case nonStringDictionaryKey(typeName: String)
        case failedToParseWrappedNumber(value: String, type: String)
        case cyclicContainer(typeName: String)

        public var errorDescription: String? {
            switch self {
            case .unsupportedType(let typeName):
                return "Unsupported callable payload type: \(typeName)"
            case .nonFiniteNumber(let raw):
                return "Callable payload cannot encode non-finite floating-point number: \(raw)"
            case .nonStringDictionaryKey(let typeName):
                return "Callable dictionary keys must be String, got \(typeName)"
            case .failedToParseWrappedNumber(let value, let type):
                return "Failed to parse wrapped integer '\(value)' for @type '\(type)'"
            case .cyclicContainer(let typeName):
                return "Callable payload cannot contain cyclic container: \(typeName)"
            }
        }
    }

    public init() {}

    /// Encodes a Swift or Foundation value into a JSON-serializable object tree,
    /// wrapping 64-bit signed (`Int`/`Int64`) and unsigned (`UInt`/`UInt64`) integers
    /// in protobuf `Int64Value` / `UInt64Value` envelopes and rejecting non-finite floats,
    /// non-String dictionary keys, unsupported types, and cyclic Foundation containers.
    public func encode(_ rawValue: Any?) throws -> Any {
        var activeContainers = Set<ObjectIdentifier>()
        return try encodeValue(rawValue, activeContainers: &activeContainers)
    }

    /// Decodes a JSON object tree returned by a callable response into native Swift values,
    /// unwrapping protobuf `Int64Value` -> `Int` and `UInt64Value` -> `UInt` when `value`
    /// is a `String`, and preserving other `@type` dictionaries with recursively decoded values
    /// to match `FirebaseFunctions` (`13.2.0`).
    public func decode(_ rawObject: Any?) throws -> Any {
        var activeContainers = Set<ObjectIdentifier>()
        return try decodeValue(rawObject, activeContainers: &activeContainers)
    }

    private func encodeValue(
        _ rawValue: Any?,
        activeContainers: inout Set<ObjectIdentifier>
    ) throws -> Any {
        guard let unwrapped = Self.unwrapOptional(rawValue), !(unwrapped is NSNull) else {
            return NSNull()
        }

        // Inspect concrete NSNumber instances before Swift scalars so NSNumber(0)/NSNumber(1)
        // never coerce to Bool, without bridging native Swift Int/Int64/UInt/UInt64/UInt32 first.
        if type(of: unwrapped) is NSNumber.Type, let number = unwrapped as? NSNumber {
            return try Self.encodeNSNumber(number)
        }
        if let scalar = try Self.encodeNativeScalar(unwrapped) {
            return scalar
        }

        // Inspect concrete Foundation containers before bridged Swift collections so
        // NSMutableArray and NSMutableDictionary retain identity for cycle detection.
        if type(of: unwrapped) is NSDictionary.Type, let nsDict = unwrapped as? NSDictionary {
            return try withActiveContainer(nsDict, in: &activeContainers) { active in
                var result: [String: Any] = [:]
                result.reserveCapacity(nsDict.count)
                for (rawKey, item) in Self.rawEntries(of: nsDict) {
                    let key = try Self.requireStringKey(rawKey)
                    result[key] = try encodeValue(item, activeContainers: &active)
                }
                return result
            }
        }
        if type(of: unwrapped) is NSArray.Type, let nsArray = unwrapped as? NSArray {
            return try withActiveContainer(nsArray, in: &activeContainers) { active in
                var result: [Any] = []
                result.reserveCapacity(nsArray.count)
                for item in Self.rawElements(of: nsArray) {
                    result.append(try encodeValue(item, activeContainers: &active))
                }
                return result
            }
        }
        if let swiftDict = unwrapped as? [String: Any] {
            var result: [String: Any] = [:]
            result.reserveCapacity(swiftDict.count)
            for (key, item) in swiftDict {
                result[key] = try encodeValue(item, activeContainers: &activeContainers)
            }
            return result
        }
        if let anyDict = unwrapped as? [AnyHashable: Any] {
            var result: [String: Any] = [:]
            result.reserveCapacity(anyDict.count)
            for (rawKey, item) in anyDict {
                let key = try Self.requireStringKey(rawKey.base)
                result[key] = try encodeValue(item, activeContainers: &activeContainers)
            }
            return result
        }
        if let swiftArray = unwrapped as? [Any] {
            return try swiftArray.map { try encodeValue($0, activeContainers: &activeContainers) }
        }
        // Bridgeable Foundation numeric values such as Decimal (bridges to NSDecimalNumber).
        if let number = unwrapped as? NSNumber {
            return try Self.encodeNSNumber(number)
        }

        throw SerializerError.unsupportedType(typeName: String(describing: type(of: unwrapped)))
    }

    private func decodeValue(
        _ rawObject: Any?,
        activeContainers: inout Set<ObjectIdentifier>
    ) throws -> Any {
        guard let unwrapped = Self.unwrapOptional(rawObject), !(unwrapped is NSNull) else {
            return NSNull()
        }

        if type(of: unwrapped) is NSDictionary.Type, let nsDict = unwrapped as? NSDictionary {
            return try withActiveContainer(nsDict, in: &activeContainers) { active in
                var swiftDict: [String: Any] = [:]
                swiftDict.reserveCapacity(nsDict.count)
                for (rawKey, item) in Self.rawEntries(of: nsDict) {
                    let key = try Self.requireStringKey(rawKey)
                    swiftDict[key] = item
                }
                return try decodeDictionary(swiftDict, activeContainers: &active)
            }
        }
        if type(of: unwrapped) is NSArray.Type, let nsArray = unwrapped as? NSArray {
            return try withActiveContainer(nsArray, in: &activeContainers) { active in
                var result: [Any] = []
                result.reserveCapacity(nsArray.count)
                for item in Self.rawElements(of: nsArray) {
                    result.append(try decodeValue(item, activeContainers: &active))
                }
                return result
            }
        }
        if let dict = unwrapped as? [String: Any] {
            return try decodeDictionary(dict, activeContainers: &activeContainers)
        }
        if let anyDict = unwrapped as? [AnyHashable: Any] {
            var swiftDict: [String: Any] = [:]
            swiftDict.reserveCapacity(anyDict.count)
            for (rawKey, item) in anyDict {
                let key = try Self.requireStringKey(rawKey.base)
                swiftDict[key] = item
            }
            return try decodeDictionary(swiftDict, activeContainers: &activeContainers)
        }
        if let array = unwrapped as? [Any] {
            return try array.map { try decodeValue($0, activeContainers: &activeContainers) }
        }
        if type(of: unwrapped) is NSNumber.Type, let number = unwrapped as? NSNumber {
            return try Self.decodeNSNumber(number)
        }
        if let scalar = try Self.decodeNativeScalar(unwrapped) {
            return scalar
        }
        if let number = unwrapped as? NSNumber {
            return try Self.decodeNSNumber(number)
        }

        throw SerializerError.unsupportedType(typeName: String(describing: type(of: unwrapped)))
    }

    private func decodeDictionary(
        _ dict: [String: Any],
        activeContainers: inout Set<ObjectIdentifier>
    ) throws -> Any {
        if let typeURL = Self.extractOptionalString(dict["@type"]),
           typeURL == Self.int64TypeURL || typeURL == Self.uint64TypeURL,
           let valueString = Self.extractOptionalString(dict["value"]) {
            if typeURL == Self.int64TypeURL {
                guard let parsed = Int64(valueString) else {
                    throw SerializerError.failedToParseWrappedNumber(value: valueString, type: typeURL)
                }
                return Int(parsed)
            }
            guard let parsed = UInt64(valueString) else {
                throw SerializerError.failedToParseWrappedNumber(value: valueString, type: typeURL)
            }
            return UInt(parsed)
        }

        var decoded: [String: Any] = [:]
        decoded.reserveCapacity(dict.count)
        for (key, value) in dict {
            decoded[key] = try decodeValue(value, activeContainers: &activeContainers)
        }
        return decoded
    }

    private func withActiveContainer<T>(
        _ container: AnyObject,
        in activeContainers: inout Set<ObjectIdentifier>,
        _ body: (inout Set<ObjectIdentifier>) throws -> T
    ) throws -> T {
        let id = ObjectIdentifier(container)
        guard activeContainers.insert(id).inserted else {
            throw SerializerError.cyclicContainer(typeName: String(describing: type(of: container)))
        }
        defer { activeContainers.remove(id) }
        return try body(&activeContainers)
    }

    private static func encodeNSNumber(_ number: NSNumber) throws -> Any {
        if NSNumberInspector.isBoolean(number) {
            return number.boolValue
        }
        if let decimal = number as? NSDecimalNumber {
            let dbl = decimal.doubleValue
            guard !decimal.decimalValue.isNaN, dbl.isFinite else {
                throw SerializerError.nonFiniteNumber(String(describing: dbl))
            }
            return dbl
        }
        if NSNumberInspector.isFloatingPoint(number) {
            return try requireFiniteDouble(number.doubleValue, label: String(describing: number.doubleValue))
        }
        switch String(cString: number.objCType) {
        case "q":
            return ["@type": int64TypeURL, "value": "\(number.int64Value)"]
        case "Q":
            return ["@type": uint64TypeURL, "value": "\(number.uint64Value)"]
        default:
            return Int(number.int64Value)
        }
    }

    private static func decodeNSNumber(_ number: NSNumber) throws -> Any {
        if NSNumberInspector.isBoolean(number) {
            return number.boolValue
        }
        if let decimal = number as? NSDecimalNumber {
            let dbl = decimal.doubleValue
            guard !decimal.decimalValue.isNaN, dbl.isFinite else {
                throw SerializerError.nonFiniteNumber(String(describing: dbl))
            }
            // JSONSerialization can produce NSDecimalNumber for Int64.min (Linux) or
            // unsigned 64-bit integers above Int64.max (Darwin); keep exact 64-bit width.
            let exactText = decimal.description(withLocale: nil)
            if let signed = Int64(exactText), signed == Int64.min {
                return Int(signed)
            }
            if let unsigned = UInt64(exactText), unsigned > UInt64(Int64.max) {
                return UInt(unsigned)
            }
            return dbl
        }
        if NSNumberInspector.isFloatingPoint(number) {
            return try requireFiniteDouble(number.doubleValue, label: String(describing: number.doubleValue))
        }
        if String(cString: number.objCType) == "Q" {
            return UInt(number.uint64Value)
        }
        return Int(number.int64Value)
    }

    private static func encodeNativeScalar(_ value: Any) throws -> Any? {
        if let boolValue = value as? Bool { return boolValue }
        if let intValue = value as? Int { return ["@type": int64TypeURL, "value": "\(intValue)"] }
        if let int64Value = value as? Int64 { return ["@type": int64TypeURL, "value": "\(int64Value)"] }
        if let uintValue = value as? UInt { return ["@type": uint64TypeURL, "value": "\(uintValue)"] }
        if let uint64Value = value as? UInt64 { return ["@type": uint64TypeURL, "value": "\(uint64Value)"] }
        if let int32Value = value as? Int32 { return Int(int32Value) }
        if let int16Value = value as? Int16 { return Int(int16Value) }
        if let int8Value = value as? Int8 { return Int(int8Value) }
        if let uint32Value = value as? UInt32 { return Int(uint32Value) }
        if let uint16Value = value as? UInt16 { return Int(uint16Value) }
        if let uint8Value = value as? UInt8 { return Int(uint8Value) }
        if let doubleValue = value as? Double {
            return try requireFiniteDouble(doubleValue, label: String(describing: doubleValue))
        }
        if let floatValue = value as? Float {
            return try requireFiniteDouble(Double(floatValue), label: String(describing: floatValue))
        }
        if let cgFloatValue = value as? CGFloat {
            return try requireFiniteDouble(Double(cgFloatValue), label: String(describing: cgFloatValue))
        }
        if let stringValue = extractString(value) { return stringValue }
        return nil
    }

    private static func decodeNativeScalar(_ value: Any) throws -> Any? {
        if let boolValue = value as? Bool { return boolValue }
        if let intValue = value as? Int { return intValue }
        if let int64Value = value as? Int64 { return Int(int64Value) }
        if let uintValue = value as? UInt { return uintValue }
        if let uint64Value = value as? UInt64 { return UInt(uint64Value) }
        if let int32Value = value as? Int32 { return Int(int32Value) }
        if let int16Value = value as? Int16 { return Int(int16Value) }
        if let int8Value = value as? Int8 { return Int(int8Value) }
        if let uint32Value = value as? UInt32 { return Int(uint32Value) }
        if let uint16Value = value as? UInt16 { return Int(uint16Value) }
        if let uint8Value = value as? UInt8 { return Int(uint8Value) }
        if let doubleValue = value as? Double {
            return try requireFiniteDouble(doubleValue, label: String(describing: doubleValue))
        }
        if let floatValue = value as? Float {
            return try requireFiniteDouble(Double(floatValue), label: String(describing: floatValue))
        }
        if let cgFloatValue = value as? CGFloat {
            return try requireFiniteDouble(Double(cgFloatValue), label: String(describing: cgFloatValue))
        }
        if let stringValue = extractString(value) { return stringValue }
        return nil
    }

    private static func requireFiniteDouble(_ value: Double, label: String) throws -> Double {
        guard value.isFinite else {
            throw SerializerError.nonFiniteNumber(label)
        }
        return value
    }

    private static func requireStringKey(_ rawKey: Any) throws -> String {
        guard let key = extractString(rawKey) else {
            throw SerializerError.nonStringDictionaryKey(typeName: String(describing: type(of: rawKey)))
        }
        return key
    }

    private static func extractOptionalString(_ raw: Any?) -> String? {
        guard let unwrapped = unwrapOptional(raw) else {
            return nil
        }
        return extractString(unwrapped)
    }

    package static func extractString(_ raw: Any) -> String? {
        if let str = raw as? String {
            return str
        }
        if let nsStr = raw as? NSString {
            return String(nsStr)
        }
        return nil
    }

    package static func unwrapOptional(_ value: Any?) -> Any? {
        guard var current = value else {
            return nil
        }
        while let box = current as? any _FunctionsOptionalBox {
            guard let inner = box.functionsBoxedValue else {
                return nil
            }
            current = inner
        }
        return current
    }

    /// Reads `NSArray` elements without triggering `swift-corelibs-foundation`'s eager recursive
    /// `_bridgeToSwift()` on nested `NSArray`/`NSDictionary`/`NSSet` elements (which overflows the
    /// stack on cyclic containers before `ObjectIdentifier` tracking can inspect them).
    package static func rawElements(of nsArray: NSArray) -> [Any] {
        let count = nsArray.count
        guard count > 0 else { return [] }
        #if !canImport(Darwin) && canImport(CoreFoundation)
        if type(of: nsArray) === NSArray.self || type(of: nsArray) === NSMutableArray.self {
            return withExtendedLifetime(nsArray) {
                let cfArray = unsafeBitCast(nsArray, to: CFArray.self)
                var items: [Any] = []
                items.reserveCapacity(count)
                for idx in 0..<count {
                    if let ptr = CFArrayGetValueAtIndex(cfArray, idx) {
                        let obj = Unmanaged<AnyObject>.fromOpaque(ptr).takeUnretainedValue()
                        if isFoundationCollection(obj) {
                            items.append(obj)
                            continue
                        }
                    }
                    items.append(nsArray.object(at: idx))
                }
                return items
            }
        }
        #endif
        var items: [Any] = []
        items.reserveCapacity(count)
        for idx in 0..<count {
            items.append(nsArray.object(at: idx))
        }
        return items
    }

    /// Reads `NSDictionary` entries without triggering eager recursive bridging of nested
    /// Foundation collections on `swift-corelibs-foundation`.
    package static func rawEntries(of nsDict: NSDictionary) -> [(Any, Any)] {
        let count = nsDict.count
        guard count > 0 else { return [] }
        #if !canImport(Darwin) && canImport(CoreFoundation)
        if type(of: nsDict) === NSDictionary.self || type(of: nsDict) === NSMutableDictionary.self {
            return withExtendedLifetime(nsDict) {
                let cfDict = unsafeBitCast(nsDict, to: CFDictionary.self)
                var keys = [UnsafeRawPointer?](repeating: nil, count: count)
                var values = [UnsafeRawPointer?](repeating: nil, count: count)
                CFDictionaryGetKeysAndValues(cfDict, &keys, &values)
                var entries: [(Any, Any)] = []
                entries.reserveCapacity(count)
                for idx in 0..<count {
                    guard let keyPtr = keys[idx], let valPtr = values[idx] else { continue }
                    let keyObj = Unmanaged<AnyObject>.fromOpaque(keyPtr).takeUnretainedValue()
                    let valObj = Unmanaged<AnyObject>.fromOpaque(valPtr).takeUnretainedValue()
                    if isFoundationCollection(valObj) {
                        entries.append((keyObj, valObj))
                    } else {
                        entries.append((keyObj, nsDict.object(forKey: keyObj) ?? valObj))
                    }
                }
                return entries
            }
        }
        #endif
        var entries: [(Any, Any)] = []
        entries.reserveCapacity(count)
        for (rawKey, item) in nsDict {
            entries.append((rawKey, item))
        }
        return entries
    }

    #if !canImport(Darwin) && canImport(CoreFoundation)
    private static func isFoundationCollection(_ obj: AnyObject) -> Bool {
        let objType: any AnyObject.Type = type(of: obj)
        return objType is NSArray.Type || objType is NSDictionary.Type || objType is NSSet.Type
    }
    #endif
}
