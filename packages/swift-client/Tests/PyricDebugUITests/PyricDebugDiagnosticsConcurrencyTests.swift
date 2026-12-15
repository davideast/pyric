import Foundation
import Testing
@testable import PyricFirestore
@testable import PyricDebugUI

private final class DiagSignalGate: @unchecked Sendable {
    private let lock = NSLock()
    private var signaled = false
    private var waiters: [CheckedContinuation<Void, Never>] = []

    func signal() {
        lock.lock()
        guard !signaled else {
            lock.unlock()
            return
        }
        signaled = true
        let pending = waiters
        waiters.removeAll()
        lock.unlock()
        for waiter in pending {
            waiter.resume()
        }
    }

    func wait() async {
        await withCheckedContinuation { continuation in
            lock.lock()
            if signaled {
                lock.unlock()
                continuation.resume()
                return
            }
            waiters.append(continuation)
            lock.unlock()
        }
    }
}

private final class DiagBox<T: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var items: [T] = []
    private var waiters: [(target: Int, continuation: CheckedContinuation<Void, Never>)] = []

    func append(_ item: T) {
        lock.lock()
        items.append(item)
        let current = items.count
        var ready: [CheckedContinuation<Void, Never>] = []
        waiters.removeAll { entry in
            if current >= entry.target {
                ready.append(entry.continuation)
                return true
            }
            return false
        }
        lock.unlock()
        for continuation in ready {
            continuation.resume()
        }
    }

    var all: [T] {
        lock.lock()
        defer { lock.unlock() }
        return items
    }

    func wait(atLeast target: Int) async {
        await withCheckedContinuation { continuation in
            lock.lock()
            if items.count >= target {
                lock.unlock()
                continuation.resume()
                return
            }
            waiters.append((target: target, continuation: continuation))
            lock.unlock()
        }
    }
}

@Suite("PyricDebugDiagnostics ADR-0019 S23 Concurrency Tests")
struct PyricDebugDiagnosticsConcurrencyTests {

    @Test("S23: Concurrent record(denial:) delivers every denial to stream subscribers without dropping or corrupting history")
    func s23ConcurrentRecordKeepsStreamAndHistoryAligned() async throws {
        let diagnostics = PyricDebugDiagnostics()
        let stream = diagnostics.denialStream
        let received = DiagBox<String>()
        let total = 40
        let allReceived = DiagSignalGate()

        let consumer = Task {
            for await report in stream {
                received.append(report.errorMessage)
                if received.all.count == total {
                    allReceived.signal()
                    break
                }
            }
        }

        DispatchQueue.concurrentPerform(iterations: total) { idx in
            let report = RulesDenialReport(
                citation: "firestore.rules:\(idx + 1):1",
                expression: "allow read: if false;",
                reasons: ["denied-\(idx)"],
                errorMessage: "err-\(idx)"
            )
            diagnostics.record(denial: report)
        }

        await allReceived.wait()
        await consumer.value

        #expect(Set(received.all).count == total)
        #expect(diagnostics.history.count == 20)
        // Most recent denial in history must be one of the recorded events and match stream delivery order.
        let latest = try #require(diagnostics.history.first)
        #expect(received.all.contains(latest.errorMessage))
        diagnostics.reset()
    }
}
