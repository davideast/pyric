import Foundation
import PyricFirestore

/// Strictly FIFO serial task queue preserving call ordering across synchronous Crashlytics
/// mutations (`log`, `setUserID`, `setCustomValue`, `record`) and async sync barriers (`flush`, `getState`).
package final class CrashlyticsSerialQueue: @unchecked Sendable {
    private let lock = NSLock()
    private var tail: Task<Void, Never>?
    private var closed = false

    package init() {}

    @discardableResult
    package func enqueueFireAndForget(_ work: @escaping @Sendable () async -> Void) -> Bool {
        lock.withLock {
            guard !closed else { return false }
            let previous = tail
            tail = Task {
                await previous?.value
                await work()
            }
            return true
        }
    }

    package func enqueueTask<T: Sendable>(
        _ work: @escaping @Sendable () async throws -> T
    ) throws -> Task<T, any Error> {
        try lock.withLock {
            if closed {
                throw CrashlyticsError(
                    code: .cancelled,
                    message: "Crashlytics instance has been disconnected."
                )
            }
            let previous = tail
            let created = Task<T, any Error> {
                await previous?.value
                return try await work()
            }
            tail = Task {
                _ = try? await created.value
            }
            return created
        }
    }

    package func enqueue<T: Sendable>(
        _ work: @escaping @Sendable () async throws -> T
    ) async throws -> T {
        let job = try enqueueTask(work)
        return try await job.value
    }

    package func close() -> Task<Void, Never>? {
        lock.withLock {
            closed = true
            return tail
        }
    }

    package func clearTailAfterDrain() {
        lock.withLock {
            tail = nil
        }
    }

    package func closeAndDrain() async {
        let pending = close()
        await pending?.value
        clearTailAfterDrain()
    }
}

private protocol _CrashlyticsOptionalBox {
    var crashlyticsBoxedValue: Any? { get }
}

extension Optional: _CrashlyticsOptionalBox {
    var crashlyticsBoxedValue: Any? { self }
}

/// Normalizes Swift and Foundation values into Crashlytics plain wire scalars and error fields.
package enum CrashlyticsValueNormalizer {
    private static let maxCauseDepth = 16

    private static func unwrapOptional(_ raw: Any?) -> Any? {
        guard var current = raw else {
            return nil
        }
        while let box = current as? any _CrashlyticsOptionalBox {
            guard let inner = box.crashlyticsBoxedValue else {
                return nil
            }
            current = inner
        }
        return current
    }

    private static func normalizeFloat(_ value: Float) -> AnySendable {
        if value.isFinite, let exact = Double(String(value)) {
            return .double(exact)
        }
        return value.isFinite ? .double(Double(value)) : .string(String(value))
    }

    private static func normalizeNSNumber(_ num: NSNumber) -> AnySendable {
        if NSNumberInspector.isBoolean(num) {
            return .bool(num.boolValue)
        }
        if num is NSDecimalNumber {
            let d = num.doubleValue
            return d.isFinite ? .double(d) : .string(String(d))
        }
        if NSNumberInspector.isFloatingPoint(num) {
            if String(cString: num.objCType) == "f" {
                return normalizeFloat(num.floatValue)
            }
            let d = num.doubleValue
            return d.isFinite ? .double(d) : .string(String(d))
        }
        if let exactSigned = Int64(exactly: num) {
            return .int(exactSigned)
        }
        if let exactUnsigned = UInt64(exactly: num) {
            return .string(String(exactUnsigned))
        }
        return .string(num.stringValue)
    }

    package static func normalizeCustomValue(_ raw: Any?) -> AnySendable {
        guard let current = unwrapOptional(raw), !(current is NSNull) else {
            return .null
        }
        // Inspect concrete NSNumber instances before Swift Bool so NSNumber(0)/NSNumber(1)
        // never coerce to Bool, without bridging native Swift UInt64/Float/Int8 values first.
        if type(of: current) is NSNumber.Type, let num = current as? NSNumber {
            return normalizeNSNumber(num)
        }
        if let b = current as? Bool { return .bool(b) }
        if let i = current as? Int { return .int(Int64(i)) }
        if let i64 = current as? Int64 { return .int(i64) }
        if let i32 = current as? Int32 { return .int(Int64(i32)) }
        if let i16 = current as? Int16 { return .int(Int64(i16)) }
        if let i8 = current as? Int8 { return .int(Int64(i8)) }
        if let u = current as? UInt {
            return u <= UInt(Int64.max) ? .int(Int64(u)) : .string(String(u))
        }
        if let u64 = current as? UInt64 {
            return u64 <= UInt64(Int64.max) ? .int(Int64(u64)) : .string(String(u64))
        }
        if let u32 = current as? UInt32 { return .int(Int64(u32)) }
        if let u16 = current as? UInt16 { return .int(Int64(u16)) }
        if let u8 = current as? UInt8 { return .int(Int64(u8)) }
        if let d = current as? Double {
            return d.isFinite ? .double(d) : .string(String(d))
        }
        if let f = current as? Float {
            return normalizeFloat(f)
        }
        if let s = current as? String { return .string(s) }
        if let sub = current as? Substring { return .string(String(sub)) }
        if let num = current as? NSNumber {
            return normalizeNSNumber(num)
        }
        return .string(String(describing: current))
    }

    package static func normalizeError(
        _ error: any Error,
        extraUserInfo: [String: Any]?,
        capturedStackSymbols: [String]
    ) -> (
        name: String,
        message: String,
        code: String,
        cause: String?,
        stack: String?,
        attributes: [String: AnySendable]
    ) {
        let nsError = error as NSError
        let rootUserInfo = nsError.userInfo
        let resolvedName = resolveErrorDomain(rawError: error, nsError: nsError)
        let resolvedCode = String(nsError.code)

        let message: String
        if let explicitDesc = rootUserInfo[NSLocalizedDescriptionKey] as? String, !explicitDesc.isEmpty {
            message = explicitDesc
        } else if let reason = rootUserInfo[NSLocalizedFailureReasonErrorKey] as? String, !reason.isEmpty {
            message = reason
        } else {
            let localized = error.localizedDescription
            message = localized.isEmpty ? String(describing: error) : localized
        }

        let cause = formatUnderlyingCauseChain(from: error, rootUserInfo: rootUserInfo)
        let stack: String?
        if !capturedStackSymbols.isEmpty {
            stack = capturedStackSymbols.joined(separator: "\n")
        } else {
            stack = "\(resolvedName) (\(resolvedCode)): \(message)"
        }

        var attributes: [String: AnySendable] = [:]
        for (key, value) in rootUserInfo {
            if key == NSUnderlyingErrorKey || key == "NSMultipleUnderlyingErrorsKey" {
                continue
            }
            attributes[key] = normalizeCustomValue(value)
        }
        if let extraUserInfo {
            for (key, value) in extraUserInfo {
                attributes[key] = normalizeCustomValue(value)
            }
        }

        return (
            name: resolvedName,
            message: message,
            code: resolvedCode,
            cause: cause,
            stack: stack,
            attributes: attributes
        )
    }

    private static func resolveErrorDomain(rawError: any Error, nsError: NSError) -> String {
        if nsError.domain.isEmpty {
            return String(describing: type(of: rawError))
        }
        return nsError.domain
    }

    private static func extractUnderlyingError(
        from rawError: any Error,
        userInfo: [String: Any]
    ) -> (any Error)? {
        if let custom = rawError as? any CustomNSError,
           let unwrapped = unwrapOptional(custom.errorUserInfo[NSUnderlyingErrorKey]),
           let underlying = unwrapped as? any Error {
            return underlying
        }
        guard let unwrapped = unwrapOptional(userInfo[NSUnderlyingErrorKey]) else {
            return nil
        }
        return unwrapped as? any Error
    }

    private static func formatUnderlyingCauseChain(
        from rootError: any Error,
        rootUserInfo: [String: Any]
    ) -> String? {
        guard let initial = extractUnderlyingError(from: rootError, userInfo: rootUserInfo) else {
            return nil
        }
        // Track and retain only genuine class references so temporary bridged NSError
        // wrappers neither hide Swift class cycles nor trigger false cycles on address reuse.
        var seen = Set<ObjectIdentifier>()
        var retained: [AnyObject] = []
        if type(of: rootError) is AnyClass {
            let rootRef = rootError as AnyObject
            seen.insert(ObjectIdentifier(rootRef))
            retained.append(rootRef)
        }
        var parts: [String] = []
        var current: (any Error)? = initial
        var depth = 0
        while let rawErr = current {
            if type(of: rawErr) is AnyClass {
                let ref = rawErr as AnyObject
                if !seen.insert(ObjectIdentifier(ref)).inserted {
                    let nsErr = rawErr as NSError
                    let domain = resolveErrorDomain(rawError: rawErr, nsError: nsErr)
                    parts.append("[CIRCULAR REFERENCE: \(domain)(\(nsErr.code))]")
                    break
                }
                retained.append(ref)
            }
            if depth >= maxCauseDepth {
                break
            }
            let nsErr = rawErr as NSError
            let domain = resolveErrorDomain(rawError: rawErr, nsError: nsErr)
            let info = nsErr.userInfo
            let desc = (info[NSLocalizedDescriptionKey] as? String) ?? rawErr.localizedDescription
            if desc.isEmpty {
                parts.append("\(domain)(\(nsErr.code))")
            } else {
                parts.append("\(domain)(\(nsErr.code)): \(desc)")
            }
            current = extractUnderlyingError(from: rawErr, userInfo: info)
            depth += 1
        }
        withExtendedLifetime(retained) {}
        return parts.isEmpty ? nil : parts.joined(separator: " <- ")
    }
}
