import Foundation

/// Encodes Swift `Encodable` values directly into native Swift value trees compatible with
/// `FunctionsSerializer`, mirroring `FirebaseSharedSwift.FirebaseDataEncoder` without losing
/// integer width, signedness, or floating-point identity through `JSONSerialization`.
public final class FirebaseDataEncoder: @unchecked Sendable {
    fileprivate struct Options {
        var dateEncodingStrategy: JSONEncoder.DateEncodingStrategy
        var dataEncodingStrategy: JSONEncoder.DataEncodingStrategy
        var keyEncodingStrategy: JSONEncoder.KeyEncodingStrategy
        var nonConformingFloatEncodingStrategy: JSONEncoder.NonConformingFloatEncodingStrategy
        var userInfo: [CodingUserInfoKey: any Sendable]
    }

    private let lock = NSLock()
    private var options: Options

    public var dateEncodingStrategy: JSONEncoder.DateEncodingStrategy {
        get { lock.withLock { options.dateEncodingStrategy } }
        set { lock.withLock { options.dateEncodingStrategy = newValue } }
    }

    public var dataEncodingStrategy: JSONEncoder.DataEncodingStrategy {
        get { lock.withLock { options.dataEncodingStrategy } }
        set { lock.withLock { options.dataEncodingStrategy = newValue } }
    }

    public var keyEncodingStrategy: JSONEncoder.KeyEncodingStrategy {
        get { lock.withLock { options.keyEncodingStrategy } }
        set { lock.withLock { options.keyEncodingStrategy = newValue } }
    }

    public var nonConformingFloatEncodingStrategy: JSONEncoder.NonConformingFloatEncodingStrategy {
        get { lock.withLock { options.nonConformingFloatEncodingStrategy } }
        set { lock.withLock { options.nonConformingFloatEncodingStrategy = newValue } }
    }

    public var userInfo: [CodingUserInfoKey: any Sendable] {
        get { lock.withLock { options.userInfo } }
        set { lock.withLock { options.userInfo = newValue } }
    }

    public init(
        dateEncodingStrategy: JSONEncoder.DateEncodingStrategy = .deferredToDate,
        dataEncodingStrategy: JSONEncoder.DataEncodingStrategy = .base64,
        keyEncodingStrategy: JSONEncoder.KeyEncodingStrategy = .useDefaultKeys,
        nonConformingFloatEncodingStrategy: JSONEncoder.NonConformingFloatEncodingStrategy = .throw,
        userInfo: [CodingUserInfoKey: any Sendable] = [:]
    ) {
        self.options = Options(
            dateEncodingStrategy: dateEncodingStrategy,
            dataEncodingStrategy: dataEncodingStrategy,
            keyEncodingStrategy: keyEncodingStrategy,
            nonConformingFloatEncodingStrategy: nonConformingFloatEncodingStrategy,
            userInfo: userInfo
        )
    }

    public func encode<T: Encodable>(_ value: T) throws -> Any {
        let snapshot = lock.withLock { options }
        let root = _ValueSlot()
        let encoder = _FirebaseValueEncoder(
            slot: root,
            codingPath: [],
            options: snapshot,
            tracker: _ActiveObjectTracker()
        )
        try encoder.encodeValue(value, into: root, at: [])
        if case .unset = root.storage {
            throw EncodingError.invalidValue(
                value,
                EncodingError.Context(
                    codingPath: [],
                    debugDescription: "Top-level \(T.self) did not encode any values."
                )
            )
        }
        return root.materialize()
    }
}

private final class _ActiveObjectTracker {
    var ids = Set<ObjectIdentifier>()
}

private final class _ArrayBox {
    var items: [_ValueSlot] = []
}

private final class _ObjectBox {
    var entries: [String: _ValueSlot] = [:]
}

private final class _ValueSlot {
    enum Storage {
        case unset
        case scalar(Any)
        case array(_ArrayBox)
        case object(_ObjectBox)
    }

    var storage: Storage

    init(_ storage: Storage = .unset) {
        self.storage = storage
    }

    func objectBox() -> _ObjectBox {
        if case .object(let existing) = storage {
            return existing
        }
        let created = _ObjectBox()
        storage = .object(created)
        return created
    }

    func arrayBox() -> _ArrayBox {
        if case .array(let existing) = storage {
            return existing
        }
        let created = _ArrayBox()
        storage = .array(created)
        return created
    }

    func materialize() -> Any {
        switch storage {
        case .unset:
            return [String: Any]()
        case .scalar(let value):
            return value
        case .array(let box):
            return box.items.map { $0.materialize() }
        case .object(let box):
            var result: [String: Any] = [:]
            result.reserveCapacity(box.entries.count)
            for (key, slot) in box.entries {
                result[key] = slot.materialize()
            }
            return result
        }
    }
}

private struct _FirebaseCodingKey: CodingKey {
    let stringValue: String
    let intValue: Int?

    init(stringValue: String) {
        self.stringValue = stringValue
        self.intValue = nil
    }

    init(intValue: Int) {
        self.stringValue = "Index \(intValue)"
        self.intValue = intValue
    }

    init(stringValue: String, intValue: Int?) {
        self.stringValue = stringValue
        self.intValue = intValue
    }

    static let `super` = _FirebaseCodingKey(stringValue: "super", intValue: 0)
}

private protocol _StringDictionaryEncodable {
    func encodeStringDictionary(
        into box: _ObjectBox,
        using encoder: _FirebaseValueEncoder,
        at path: [any CodingKey]
    ) throws
}

extension Dictionary: _StringDictionaryEncodable where Key == String, Value: Encodable {
    fileprivate func encodeStringDictionary(
        into box: _ObjectBox,
        using encoder: _FirebaseValueEncoder,
        at path: [any CodingKey]
    ) throws {
        for (key, value) in self {
            let childSlot = _ValueSlot()
            let keyPath = path + [_FirebaseCodingKey(stringValue: key)]
            try encoder.encodeValue(value, into: childSlot, at: keyPath)
            box.entries[key] = childSlot
        }
    }
}

private final class _FirebaseValueEncoder: Encoder {
    let slot: _ValueSlot
    let codingPath: [any CodingKey]
    let options: FirebaseDataEncoder.Options
    let tracker: _ActiveObjectTracker

    var userInfo: [CodingUserInfoKey: Any] { options.userInfo.mapValues { $0 as Any } }

    init(
        slot: _ValueSlot,
        codingPath: [any CodingKey],
        options: FirebaseDataEncoder.Options,
        tracker: _ActiveObjectTracker
    ) {
        self.slot = slot
        self.codingPath = codingPath
        self.options = options
        self.tracker = tracker
    }

    func container<Key: CodingKey>(keyedBy type: Key.Type) -> KeyedEncodingContainer<Key> {
        _ = type
        return KeyedEncodingContainer(
            _KeyedContainer<Key>(encoder: self, codingPath: codingPath, box: slot.objectBox())
        )
    }

    func unkeyedContainer() -> any UnkeyedEncodingContainer {
        _UnkeyedContainer(encoder: self, codingPath: codingPath, box: slot.arrayBox())
    }

    func singleValueContainer() -> any SingleValueEncodingContainer {
        _SingleValueContainer(encoder: self)
    }

    func childEncoder(slot target: _ValueSlot, at path: [any CodingKey]) -> _FirebaseValueEncoder {
        _FirebaseValueEncoder(slot: target, codingPath: path, options: options, tracker: tracker)
    }

    func boxDouble(_ value: Double, at path: [any CodingKey]) throws -> Any {
        if value.isFinite {
            return value
        }
        return try boxNonFinite(raw: value, isPosInf: value == .infinity, isNegInf: value == -.infinity, at: path)
    }

    func boxFloat(_ value: Float, at path: [any CodingKey]) throws -> Any {
        if value.isFinite {
            return value
        }
        return try boxNonFinite(raw: value, isPosInf: value == .infinity, isNegInf: value == -.infinity, at: path)
    }

    private func boxNonFinite(
        raw: Any,
        isPosInf: Bool,
        isNegInf: Bool,
        at path: [any CodingKey]
    ) throws -> Any {
        switch options.nonConformingFloatEncodingStrategy {
        case .throw:
            throw EncodingError.invalidValue(
                raw,
                EncodingError.Context(
                    codingPath: path,
                    debugDescription: "Unable to encode non-finite floating-point value \(raw)."
                )
            )
        case .convertToString(let positiveInfinity, let negativeInfinity, let nan):
            if isPosInf { return positiveInfinity }
            if isNegInf { return negativeInfinity }
            return nan
        @unknown default:
            throw EncodingError.invalidValue(
                raw,
                EncodingError.Context(
                    codingPath: path,
                    debugDescription: "Unsupported non-conforming float encoding strategy."
                )
            )
        }
    }

    func encodeValue<T: Encodable>(_ value: T, into target: _ValueSlot, at path: [any CodingKey]) throws {
        let valueType = type(of: value)
        if valueType == Date.self || valueType == NSDate.self, let date = value as? Date {
            try encodeDate(date, into: target, at: path)
            return
        }
        if valueType == Data.self || valueType == NSData.self, let data = value as? Data {
            try encodeData(data, into: target, at: path)
            return
        }
        if valueType == URL.self || valueType == NSURL.self, let url = value as? URL {
            target.storage = .scalar(url.absoluteString)
            return
        }
        if valueType == Decimal.self || valueType == NSDecimalNumber.self, let decimal = value as? Decimal {
            if decimal.isNaN {
                target.storage = .scalar(try boxNonFinite(raw: decimal, isPosInf: false, isNegInf: false, at: path))
            } else {
                target.storage = .scalar(NSDecimalNumber(decimal: decimal))
            }
            return
        }
        if let stringDict = value as? any _StringDictionaryEncodable {
            try stringDict.encodeStringDictionary(into: target.objectBox(), using: self, at: path)
            return
        }
        if valueType is AnyClass {
            let id = ObjectIdentifier(value as AnyObject)
            guard tracker.ids.insert(id).inserted else {
                throw EncodingError.invalidValue(
                    value,
                    EncodingError.Context(
                        codingPath: path,
                        debugDescription: "Cannot encode cyclic reference of type \(valueType)."
                    )
                )
            }
            defer { tracker.ids.remove(id) }
            try value.encode(to: childEncoder(slot: target, at: path))
            return
        }
        try value.encode(to: childEncoder(slot: target, at: path))
    }

    private func encodeDate(_ date: Date, into target: _ValueSlot, at path: [any CodingKey]) throws {
        switch options.dateEncodingStrategy {
        case .deferredToDate:
            try date.encode(to: childEncoder(slot: target, at: path))
        case .secondsSince1970:
            target.storage = .scalar(try boxDouble(date.timeIntervalSince1970, at: path))
        case .millisecondsSince1970:
            target.storage = .scalar(try boxDouble(date.timeIntervalSince1970 * 1_000.0, at: path))
        case .iso8601:
            let formatter = ISO8601DateFormatter()
            formatter.formatOptions = .withInternetDateTime
            formatter.timeZone = TimeZone(secondsFromGMT: 0)
            target.storage = .scalar(formatter.string(from: date))
        #if canImport(Darwin)
        case .formatted(let formatter):
            target.storage = .scalar(formatter.string(from: date))
        #endif
        case .custom(let closure):
            try closure(date, childEncoder(slot: target, at: path))
            if case .unset = target.storage { target.storage = .object(_ObjectBox()) }
        @unknown default:
            try date.encode(to: childEncoder(slot: target, at: path))
        }
    }

    private func encodeData(_ data: Data, into target: _ValueSlot, at path: [any CodingKey]) throws {
        switch options.dataEncodingStrategy {
        case .base64:
            target.storage = .scalar(data.base64EncodedString())
        case .deferredToData:
            try data.encode(to: childEncoder(slot: target, at: path))
        case .custom(let closure):
            try closure(data, childEncoder(slot: target, at: path))
            if case .unset = target.storage { target.storage = .object(_ObjectBox()) }
        @unknown default:
            target.storage = .scalar(data.base64EncodedString())
        }
    }

    func convertKey(_ key: any CodingKey, at path: [any CodingKey]) -> String {
        switch options.keyEncodingStrategy {
        case .useDefaultKeys:
            return key.stringValue
        case .convertToSnakeCase:
            return Self.convertToSnakeCase(key.stringValue)
        case .custom(let transform):
            return transform(path + [key]).stringValue
        @unknown default:
            return key.stringValue
        }
    }

    private static func convertToSnakeCase(_ stringKey: String) -> String {
        guard !stringKey.isEmpty else { return stringKey }
        var words: [Range<String.Index>] = []
        var wordStart = stringKey.startIndex
        var searchRange = stringKey.index(after: wordStart)..<stringKey.endIndex
        while let upperRange = stringKey.rangeOfCharacter(from: .uppercaseLetters, options: [], range: searchRange) {
            words.append(wordStart..<upperRange.lowerBound)
            searchRange = upperRange.lowerBound..<searchRange.upperBound
            guard let lowerRange = stringKey.rangeOfCharacter(from: .lowercaseLetters, options: [], range: searchRange) else {
                wordStart = searchRange.lowerBound
                break
            }
            let nextAfterCapital = stringKey.index(after: upperRange.lowerBound)
            if lowerRange.lowerBound == nextAfterCapital {
                wordStart = upperRange.lowerBound
            } else {
                let beforeLower = stringKey.index(before: lowerRange.lowerBound)
                words.append(upperRange.lowerBound..<beforeLower)
                wordStart = beforeLower
            }
            searchRange = lowerRange.upperBound..<searchRange.upperBound
        }
        words.append(wordStart..<searchRange.upperBound)
        return words.map { stringKey[$0].lowercased() }.joined(separator: "_")
    }
}

private struct _KeyedContainer<Key: CodingKey>: KeyedEncodingContainerProtocol {
    let encoder: _FirebaseValueEncoder
    let codingPath: [any CodingKey]
    let box: _ObjectBox

    private func converted(_ key: any CodingKey) -> String {
        encoder.convertKey(key, at: codingPath)
    }

    private func put(_ value: Any, forKey key: Key) {
        box.entries[converted(key)] = _ValueSlot(.scalar(value))
    }

    mutating func encodeNil(forKey key: Key) throws { put(NSNull(), forKey: key) }
    mutating func encode(_ value: Bool, forKey key: Key) throws { put(value, forKey: key) }
    mutating func encode(_ value: String, forKey key: Key) throws { put(value, forKey: key) }
    mutating func encode(_ value: Double, forKey key: Key) throws {
        put(try encoder.boxDouble(value, at: codingPath + [key]), forKey: key)
    }
    mutating func encode(_ value: Float, forKey key: Key) throws {
        put(try encoder.boxFloat(value, at: codingPath + [key]), forKey: key)
    }
    mutating func encode(_ value: Int, forKey key: Key) throws { put(value, forKey: key) }
    mutating func encode(_ value: Int8, forKey key: Key) throws { put(value, forKey: key) }
    mutating func encode(_ value: Int16, forKey key: Key) throws { put(value, forKey: key) }
    mutating func encode(_ value: Int32, forKey key: Key) throws { put(value, forKey: key) }
    mutating func encode(_ value: Int64, forKey key: Key) throws { put(value, forKey: key) }
    mutating func encode(_ value: UInt, forKey key: Key) throws { put(value, forKey: key) }
    mutating func encode(_ value: UInt8, forKey key: Key) throws { put(value, forKey: key) }
    mutating func encode(_ value: UInt16, forKey key: Key) throws { put(value, forKey: key) }
    mutating func encode(_ value: UInt32, forKey key: Key) throws { put(value, forKey: key) }
    mutating func encode(_ value: UInt64, forKey key: Key) throws { put(value, forKey: key) }

    mutating func encode<T: Encodable>(_ value: T, forKey key: Key) throws {
        let childSlot = _ValueSlot()
        try encoder.encodeValue(value, into: childSlot, at: codingPath + [key])
        box.entries[converted(key)] = childSlot
    }

    mutating func nestedContainer<NestedKey: CodingKey>(
        keyedBy keyType: NestedKey.Type,
        forKey key: Key
    ) -> KeyedEncodingContainer<NestedKey> {
        _ = keyType
        let nested = _ObjectBox()
        box.entries[converted(key)] = _ValueSlot(.object(nested))
        return KeyedEncodingContainer(
            _KeyedContainer<NestedKey>(encoder: encoder, codingPath: codingPath + [key], box: nested)
        )
    }

    mutating func nestedUnkeyedContainer(forKey key: Key) -> any UnkeyedEncodingContainer {
        let nested = _ArrayBox()
        box.entries[converted(key)] = _ValueSlot(.array(nested))
        return _UnkeyedContainer(encoder: encoder, codingPath: codingPath + [key], box: nested)
    }

    mutating func superEncoder() -> any Encoder {
        makeSuperEncoder(forKey: _FirebaseCodingKey.super)
    }

    mutating func superEncoder(forKey key: Key) -> any Encoder {
        makeSuperEncoder(forKey: key)
    }

    private func makeSuperEncoder(forKey key: any CodingKey) -> any Encoder {
        let childSlot = _ValueSlot()
        box.entries[converted(key)] = childSlot
        return encoder.childEncoder(slot: childSlot, at: codingPath + [key])
    }
}

private struct _UnkeyedContainer: UnkeyedEncodingContainer {
    let encoder: _FirebaseValueEncoder
    let codingPath: [any CodingKey]
    let box: _ArrayBox

    var count: Int { box.items.count }

    private var nextPath: [any CodingKey] {
        codingPath + [_FirebaseCodingKey(intValue: box.items.count)]
    }

    private func append(_ value: Any) {
        box.items.append(_ValueSlot(.scalar(value)))
    }

    mutating func encodeNil() throws { append(NSNull()) }
    mutating func encode(_ value: Bool) throws { append(value) }
    mutating func encode(_ value: String) throws { append(value) }
    mutating func encode(_ value: Double) throws { append(try encoder.boxDouble(value, at: nextPath)) }
    mutating func encode(_ value: Float) throws { append(try encoder.boxFloat(value, at: nextPath)) }
    mutating func encode(_ value: Int) throws { append(value) }
    mutating func encode(_ value: Int8) throws { append(value) }
    mutating func encode(_ value: Int16) throws { append(value) }
    mutating func encode(_ value: Int32) throws { append(value) }
    mutating func encode(_ value: Int64) throws { append(value) }
    mutating func encode(_ value: UInt) throws { append(value) }
    mutating func encode(_ value: UInt8) throws { append(value) }
    mutating func encode(_ value: UInt16) throws { append(value) }
    mutating func encode(_ value: UInt32) throws { append(value) }
    mutating func encode(_ value: UInt64) throws { append(value) }

    mutating func encode<T: Encodable>(_ value: T) throws {
        let childSlot = _ValueSlot()
        try encoder.encodeValue(value, into: childSlot, at: nextPath)
        box.items.append(childSlot)
    }

    mutating func nestedContainer<NestedKey: CodingKey>(
        keyedBy keyType: NestedKey.Type
    ) -> KeyedEncodingContainer<NestedKey> {
        _ = keyType
        let path = nextPath
        let nested = _ObjectBox()
        box.items.append(_ValueSlot(.object(nested)))
        return KeyedEncodingContainer(_KeyedContainer<NestedKey>(encoder: encoder, codingPath: path, box: nested))
    }

    mutating func nestedUnkeyedContainer() -> any UnkeyedEncodingContainer {
        let path = nextPath
        let nested = _ArrayBox()
        box.items.append(_ValueSlot(.array(nested)))
        return _UnkeyedContainer(encoder: encoder, codingPath: path, box: nested)
    }

    mutating func superEncoder() -> any Encoder {
        let path = nextPath
        let childSlot = _ValueSlot()
        box.items.append(childSlot)
        return encoder.childEncoder(slot: childSlot, at: path)
    }
}

private struct _SingleValueContainer: SingleValueEncodingContainer {
    let encoder: _FirebaseValueEncoder
    var codingPath: [any CodingKey] { encoder.codingPath }

    private func set(_ value: Any) {
        encoder.slot.storage = .scalar(value)
    }

    mutating func encodeNil() throws { set(NSNull()) }
    mutating func encode(_ value: Bool) throws { set(value) }
    mutating func encode(_ value: String) throws { set(value) }
    mutating func encode(_ value: Double) throws { set(try encoder.boxDouble(value, at: codingPath)) }
    mutating func encode(_ value: Float) throws { set(try encoder.boxFloat(value, at: codingPath)) }
    mutating func encode(_ value: Int) throws { set(value) }
    mutating func encode(_ value: Int8) throws { set(value) }
    mutating func encode(_ value: Int16) throws { set(value) }
    mutating func encode(_ value: Int32) throws { set(value) }
    mutating func encode(_ value: Int64) throws { set(value) }
    mutating func encode(_ value: UInt) throws { set(value) }
    mutating func encode(_ value: UInt8) throws { set(value) }
    mutating func encode(_ value: UInt16) throws { set(value) }
    mutating func encode(_ value: UInt32) throws { set(value) }
    mutating func encode(_ value: UInt64) throws { set(value) }

    mutating func encode<T: Encodable>(_ value: T) throws {
        try encoder.encodeValue(value, into: encoder.slot, at: codingPath)
        if case .unset = encoder.slot.storage {
            encoder.slot.storage = .object(_ObjectBox())
        }
    }
}
