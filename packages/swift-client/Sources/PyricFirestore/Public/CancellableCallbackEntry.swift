import Foundation

/// Lock-protected callback registration state shared by Firestore listener
/// surfaces so `remove()` suppresses queued deliveries and waits for any
/// in-flight callback to exit before returning (ADR-0019 D10, S27).
internal final class CancellableCallbackEntry<Callback: Sendable>: @unchecked Sendable {
    private let stateLock = NSLock()
    private let callbackLock = NSRecursiveLock()
    private var cancelled = false
    private let callback: Callback

    init(_ callback: Callback) {
        self.callback = callback
    }

    var isCancelled: Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return cancelled
    }

    func setCancelled() {
        stateLock.lock()
        cancelled = true
        stateLock.unlock()
    }

    func waitForInFlightCallback() {
        callbackLock.lock()
        callbackLock.unlock()
    }

    func runIfActive(_ invoke: (Callback) -> Void) {
        callbackLock.lock()
        defer { callbackLock.unlock() }
        guard !isCancelled else { return }
        invoke(callback)
    }
}
