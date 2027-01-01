import Foundation
import PyricFirestore

/// Error domain emitted by `PyricCrashlytics` synchronization helpers (`flush()`, `getState()`).
public let CrashlyticsErrorDomain = "com.google.firebase.crashlytics"

/// Error codes thrown by `PyricCrashlytics` wire synchronization operations.
public enum CrashlyticsErrorCode: Int, Sendable, Equatable {
    case unknown = -1
    case invalidArgument = -2
    case network = -3
    case cancelled = -4
}

/// Structured error surfaced by `PyricCrashlytics` when a wire synchronization operation fails.
public struct CrashlyticsError: Error, LocalizedError, CustomNSError, Equatable, Sendable {
    public static var errorDomain: String { CrashlyticsErrorDomain }

    public let code: CrashlyticsErrorCode
    public let message: String
    public let wireCode: String?

    public var errorCode: Int { code.rawValue }

    public var errorDescription: String? { message }

    public var errorUserInfo: [String: Any] {
        var info: [String: Any] = [NSLocalizedDescriptionKey: message]
        if let wireCode {
            info["FIRCrashlyticsWireErrorCode"] = wireCode
        }
        return info
    }

    public init(
        code: CrashlyticsErrorCode,
        message: String,
        wireCode: String? = nil
    ) {
        self.code = code
        self.message = message
        self.wireCode = wireCode
    }

    package static func from(_ error: any Error) -> CrashlyticsError {
        if let existing = error as? CrashlyticsError {
            return existing
        }
        if error is CancellationError {
            return CrashlyticsError(
                code: .cancelled,
                message: "Crashlytics operation was cancelled."
            )
        }
        if let bridgeError = error as? PyricBridgeError {
            let trimmedRaw = bridgeError.rawCode.trimmingCharacters(in: .whitespacesAndNewlines)
            let wireCode = trimmedRaw.isEmpty ? bridgeError.code.rawValue : trimmedRaw
            let mappedCode = mapWireCode(wireCode) ?? mapBridgeCode(bridgeError.code)
            return CrashlyticsError(
                code: mappedCode,
                message: bridgeError.message,
                wireCode: wireCode
            )
        }
        return CrashlyticsError(
            code: .unknown,
            message: String(describing: error)
        )
    }

    private static func mapWireCode(_ rawCode: String) -> CrashlyticsErrorCode? {
        let lower = rawCode.lowercased()
        let unprefixed: String
        if lower.hasPrefix("crashlytics/") {
            unprefixed = String(lower.dropFirst("crashlytics/".count))
        } else {
            unprefixed = lower
        }
        let normalized = unprefixed.replacingOccurrences(of: "_", with: "-")
        if normalized.contains("invalid-argument") {
            return .invalidArgument
        }
        if normalized.contains("cancelled") || normalized.contains("canceled") {
            return .cancelled
        }
        if normalized.contains("unavailable") || normalized.contains("deadline") {
            return .network
        }
        return nil
    }

    private static func mapBridgeCode(_ code: FirestoreErrorCode) -> CrashlyticsErrorCode {
        switch code {
        case .invalidArgument:
            return .invalidArgument
        case .cancelled:
            return .cancelled
        case .unavailable, .deadlineExceeded:
            return .network
        default:
            return .unknown
        }
    }
}
