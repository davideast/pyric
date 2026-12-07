import Foundation

/// Custom exception model reported via `Crashlytics.record(exceptionModel:)`,
/// mirroring `FirebaseCrashlytics.ExceptionModel` (`FIRExceptionModel` in `firebase-ios-sdk:13.2.0`).
public final class ExceptionModel: NSObject, @unchecked Sendable {
    private let lock = NSLock()
    private var _stackTrace: [StackFrame] = []
    private var _isFatal: Bool = false
    private var _onDemand: Bool = false

    /// Typically the type or class name of the exception.
    public let name: String

    /// Human-readable reason explaining why the exception occurred.
    public let reason: String

    /// Ordered stack frames (top-most frame first).
    public var stackTrace: [StackFrame] {
        get {
            lock.withLock { _stackTrace }
        }
        set {
            lock.withLock { _stackTrace = newValue }
        }
    }

    /// Sandbox-testing helper flag marking this `ExceptionModel` as a fatal crash report.
    ///
    /// Defaults to `false` (non-fatal, matching upstream `FirebaseCrashlytics.ExceptionModel`).
    /// Set to `true` before calling `Crashlytics.record(exceptionModel:)` to exercise fatal
    /// crash reporting and `didCrashDuringPreviousExecution()` flows against a local Pyric sandbox
    /// without terminating the host process.
    public var isFatal: Bool {
        get {
            lock.withLock { _isFatal }
        }
        set {
            lock.withLock { _isFatal = newValue }
        }
    }

    package var onDemand: Bool {
        get {
            lock.withLock { _onDemand }
        }
        set {
            lock.withLock { _onDemand = newValue }
        }
    }

    @available(*, unavailable, message: "Use init(name:reason:).")
    override public init() {
        fatalError("ExceptionModel cannot be initialized directly with init().")
    }

    /// Initializes an `ExceptionModel` with the required exception `name` and `reason`.
    public init(name: String, reason: String) {
        self.name = name
        self.reason = reason
        super.init()
    }

    /// Sandbox-testing convenience initializer that configures `isFatal` on creation so apps
    /// can exercise fatal crash reporting against a local Pyric sandbox without crashing.
    public convenience init(name: String, reason: String, isFatal: Bool) {
        self.init(name: name, reason: reason)
        self.isFatal = isFatal
    }

    package func snapshot() -> (name: String, reason: String, stackTrace: [StackFrame], isFatal: Bool, onDemand: Bool) {
        lock.withLock {
            (
                name: name,
                reason: reason,
                stackTrace: _stackTrace,
                isFatal: _isFatal,
                onDemand: _onDemand
            )
        }
    }
}
