import Foundation
import Testing
import FirebaseAuth
@testable import PyricDatabase
@testable import PyricFirestore

private final class DCSignalGate: @unchecked Sendable {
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

private final class DCBlockingGate: @unchecked Sendable {
    private let condition = NSCondition()
    private var signaled = false

    func signal() {
        condition.lock()
        signaled = true
        condition.broadcast()
        condition.unlock()
    }

    func wait() {
        condition.lock()
        while !signaled {
            condition.wait()
        }
        condition.unlock()
    }
}

private final class DCBox<T: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var items: [T] = []
    private var targetWaiters: [(target: Int, continuation: CheckedContinuation<Void, Never>)] = []

    func append(_ item: T) {
        lock.lock()
        items.append(item)
        let current = items.count
        var ready: [CheckedContinuation<Void, Never>] = []
        targetWaiters.removeAll { entry in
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

    var count: Int {
        lock.lock()
        defer { lock.unlock() }
        return items.count
    }

    func wait(atLeast target: Int) async {
        await withCheckedContinuation { continuation in
            lock.lock()
            if items.count >= target {
                lock.unlock()
                continuation.resume()
                return
            }
            targetWaiters.append((target: target, continuation: continuation))
            lock.unlock()
        }
    }
}

private final class GatedLensProvider: AuthCredentialProvider, @unchecked Sendable {
    private let lock = NSLock()
    private var _lens: AuthLens
    private var continuations: [UUID: AsyncStream<AuthLens>.Continuation] = [:]
    private var blockNextRead: (entered: DCSignalGate, release: DCBlockingGate)?

    init(initial: AuthLens = .anon) {
        self._lens = initial
    }

    func armReadGate() -> (entered: DCSignalGate, release: DCBlockingGate) {
        let entered = DCSignalGate()
        let release = DCBlockingGate()
        lock.lock()
        blockNextRead = (entered, release)
        lock.unlock()
        return (entered, release)
    }

    func setLens(_ next: AuthLens) {
        lock.lock()
        _lens = next
        let snapshot = Array(continuations.values)
        lock.unlock()
        for cont in snapshot {
            cont.yield(next)
        }
    }

    func currentAuthLens() -> AuthLens {
        let gate: (entered: DCSignalGate, release: DCBlockingGate)? = {
            lock.lock()
            defer { lock.unlock() }
            let g = blockNextRead
            blockNextRead = nil
            return g
        }()
        if let gate {
            gate.entered.signal()
            gate.release.wait()
        }
        lock.lock()
        defer { lock.unlock() }
        return _lens
    }

    var authLensStream: AsyncStream<AuthLens> {
        AsyncStream { continuation in
            let id = UUID()
            lock.lock()
            continuations[id] = continuation
            continuation.yield(_lens)
            lock.unlock()
            continuation.onTermination = { [weak self] _ in
                self?.lock.lock()
                self?.continuations.removeValue(forKey: id)
                self?.lock.unlock()
            }
        }
    }

    func getIDToken(forcingRefresh: Bool) async throws -> String? { nil }
}

private func makeConnectedBridge(
    onOp: (@Sendable ([String: AnySendable], MockStorageBridgeChannel) -> Void)? = nil
) async throws -> (PyricBridgeClient, MockStorageBridgeChannel) {
    let channel = MockStorageBridgeChannel { frame, ch in
        if frame["type"]?.stringValue == "attach" {
            ch.sendFromServer([
                "type": "attach-ack",
                "protocol": 1,
                "peerConnected": true,
                "sandboxConnected": true,
                "clientSessionId": "sess-\(UUID().uuidString)",
            ])
            return
        }
        onOp?(frame, ch)
    }
    let client = PyricBridgeClient(
        endpoint: URL(string: "ws://127.0.0.1:5174/__pyric/sandbox")!,
        transportFactory: { _ in channel }
    )
    try await client.connect()
    return (client, channel)
}

@Suite("ADR-0019 delivery contract: S25 & S27 remaining gaps", .serialized)
struct DeliveryContractS25S27Tests {

    @Test("S25: Database.switchLens(nil) racing switchLens(.admin) never leaves authLensStream behind currentAuthLens()")
    func s25DatabaseSwitchLensNilNeverInvertsStream() async throws {
        let (client, _) = try await makeConnectedBridge()
        let app = FirebaseApp(name: "dc-s25-nil-\(UUID().uuidString)")
        let db = Database(app: app, url: "https://default.firebaseio.com", bridgeClient: client)
        let provider = GatedLensProvider(initial: .anon)
        db.credentialProvider = provider

        var mismatches = 0
        for r in 0..<200 {
            let prep = AuthLens.asUser(uid: "prep-\(r)", tenant: nil, token: nil)
            db.switchLens(prep)
            let stream = db.authLensStream
            let sentinel = AuthLens.asUser(uid: "sentinel-\(r)", tenant: nil, token: nil)
            let collected = DCBox<AuthLens>()
            let done = DCSignalGate()
            let consumer = Task {
                for await lens in stream {
                    collected.append(lens)
                    if lens == sentinel {
                        done.signal()
                        break
                    }
                }
            }
            await collected.wait(atLeast: 1)

            DispatchQueue.concurrentPerform(iterations: 2) { idx in
                if idx == 0 {
                    db.switchLens(nil)
                } else {
                    db.switchLens(.admin)
                }
            }
            let expected = db.currentAuthLens()
            db.switchLens(sentinel)
            await done.wait()
            await consumer.value
            if collected.all.dropLast().last != expected {
                mismatches += 1
            }
        }
        #expect(mismatches == 0)
        await client.disconnect()
    }

    @Test("S25: Database.authLensStream never yields stale initial lens when provider updates concurrently")
    func s25DatabaseAuthLensStreamAtomicInitialRegistration() async throws {
        let (client, _) = try await makeConnectedBridge()
        let app = FirebaseApp(name: "dc-s25-init-\(UUID().uuidString)")
        let db = Database(app: app, url: "https://default.firebaseio.com", bridgeClient: client)
        let provider = GatedLensProvider(initial: .anon)
        db.credentialProvider = provider

        // Ensure authLensSync task is already started before racing stream opens.
        _ = db.authLensStream

        let gate = provider.armReadGate()
        let streamBox = DCBox<AsyncStream<AuthLens>>()
        let openQueue = DispatchQueue(label: "dc.s25.open")
        openQueue.async {
            streamBox.append(db.authLensStream)
        }
        await gate.entered.wait()

        // While openQueue is paused inside provider.currentAuthLens(), transition provider to alice.
        // Because Database holds stateLock around registration + initial read, authSyncTask's
        // notifyLensChanged() waits until after registration and yields alice cleanly.
        let alice = AuthLens.asUser(uid: "alice", tenant: nil, token: nil)
        provider.setLens(alice)
        gate.release.signal()

        await streamBox.wait(atLeast: 1)
        let stream = streamBox.all[0]
        let collected = DCBox<AuthLens>()
        let sentinel = AuthLens.asUser(uid: "sentinel-end", tenant: nil, token: nil)
        let done = DCSignalGate()
        let consumer = Task {
            for await lens in stream {
                collected.append(lens)
                if lens == sentinel {
                    done.signal()
                    break
                }
            }
        }
        await collected.wait(atLeast: 1)
        db.switchLens(sentinel)
        await done.wait()
        await consumer.value
        let beforeSentinel = collected.all.dropLast()
        #expect(beforeSentinel.last == alice)
        await client.disconnect()
    }

    @Test("S25: Firestore.authLensStream binds registered provider synchronously before emitting transitions")
    func s25FirestoreAuthLensStreamSynchronousProviderBind() async throws {
        let (client, _) = try await makeConnectedBridge()
        let app = FirebaseApp(name: "dc-s25-fs-\(UUID().uuidString)")
        let fs = Firestore(bridgeClient: client, app: app)
        let provider = GatedLensProvider(initial: .anon)
        fs.credentialProvider = provider

        let collected = DCBox<AuthLens>()
        let alice = AuthLens.asUser(uid: "alice-fs", tenant: nil, token: nil)
        let done = DCSignalGate()
        let stream = fs.authLensStream
        let consumer = Task {
            for await lens in stream {
                collected.append(lens)
                if lens == alice {
                    done.signal()
                    break
                }
            }
        }
        provider.setLens(alice)
        await done.wait()
        await consumer.value
        #expect(collected.all.last == alice)
        await client.disconnect()
    }

    @Test("S27: Firestore.addRulesDenialListener remove() blocks until in-flight callback exits and stops queued callbacks")
    func s27RulesDenialListenerRemoveWaitsForInFlightAndSuppressesQueued() async throws {
        let (client, _) = try await makeConnectedBridge { frame, ch in
            if frame["type"]?.stringValue == "worker-op",
               let id = frame["id"]?.stringValue {
                ch.sendFromServer([
                    "type": "worker-res",
                    "id": id,
                    "ok": false,
                    "error": ["code": "permission-denied", "message": "denied by rules"],
                ])
            }
        }
        let app = FirebaseApp(name: "dc-s27-denial-\(UUID().uuidString)")
        let fs = Firestore(bridgeClient: client, app: app)
        let callbackQueue = DispatchQueue(label: "dc.s27.denial.callbacks")
        fs.settings.dispatchQueue = callbackQueue

        let entered = DCSignalGate()
        let release = DCBlockingGate()
        let exited = DCBox<Bool>()
        let afterRemove = DCBox<Bool>()
        let invocations = DCBox<String>()

        let reg = fs.addRulesDenialListener { err in
            if afterRemove.count > 0 {
                afterRemove.append(true)
            }
            invocations.append(err.message)
            if invocations.count == 1 {
                entered.signal()
                release.wait()
                exited.append(true)
            }
        }

        // Trigger two denials so the second queues behind the blocked first callback.
        _ = try? await client.op(method: "getDoc", params: ["path": .string("secret/1")])
        await entered.wait()
        _ = try? await client.op(method: "getDoc", params: ["path": .string("secret/2")])

        let removeStarted = DCSignalGate()
        let removeFinished = DCSignalGate()
        let exitedBeforeRemoveReturned = DCBox<Bool>()
        let removeQueue = DispatchQueue(label: "dc.s27.denial.remove")
        removeQueue.async {
            removeStarted.signal()
            reg.remove()
            exitedBeforeRemoveReturned.append(exited.count == 1)
            afterRemove.append(true)
            removeFinished.signal()
        }
        await removeStarted.wait()
        release.signal()
        await removeFinished.wait()

        let drained = DCSignalGate()
        callbackQueue.async { drained.signal() }
        await drained.wait()

        #expect(exitedBeforeRemoveReturned.all == [true])
        #expect(afterRemove.all == [true])
        #expect(invocations.count == 1)
        await client.disconnect()
    }

    @Test("S27: Firestore.addSnapshotsInSyncListener remove() blocks until in-flight callback exits")
    func s27SnapshotsInSyncListenerRemoveWaitsForInFlight() async throws {
        let (client, _) = try await makeConnectedBridge()
        let app = FirebaseApp(name: "dc-s27-sync-\(UUID().uuidString)")
        let fs = Firestore(bridgeClient: client, app: app)
        let callbackQueue = DispatchQueue(label: "dc.s27.sync.callbacks")
        fs.settings.dispatchQueue = callbackQueue

        let entered = DCSignalGate()
        let release = DCBlockingGate()
        let exited = DCBox<Bool>()
        let afterRemove = DCBox<Bool>()

        let reg = fs.addSnapshotsInSyncListener {
            if afterRemove.count > 0 {
                afterRemove.append(true)
            }
            entered.signal()
            release.wait()
            exited.append(true)
        }
        await entered.wait()

        let removeStarted = DCSignalGate()
        let removeFinished = DCSignalGate()
        let exitedBeforeRemoveReturned = DCBox<Bool>()
        let removeQueue = DispatchQueue(label: "dc.s27.sync.remove")
        removeQueue.async {
            removeStarted.signal()
            reg.remove()
            exitedBeforeRemoveReturned.append(exited.count == 1)
            afterRemove.append(true)
            removeFinished.signal()
        }
        await removeStarted.wait()
        release.signal()
        await removeFinished.wait()

        #expect(exitedBeforeRemoveReturned.all == [true])
        #expect(afterRemove.all == [true])
        await client.disconnect()
    }

    @Test("S27: Re-entrant remove() inside Firestore.addRulesDenialListener does not deadlock and stops later denials")
    func s27RulesDenialListenerReentrantRemove() async throws {
        let (client, _) = try await makeConnectedBridge { frame, ch in
            if frame["type"]?.stringValue == "worker-op",
               let id = frame["id"]?.stringValue {
                ch.sendFromServer([
                    "type": "worker-res",
                    "id": id,
                    "ok": false,
                    "error": ["code": "permission-denied", "message": "denied"],
                ])
            }
        }
        let app = FirebaseApp(name: "dc-s27-reentrant-\(UUID().uuidString)")
        let fs = Firestore(bridgeClient: client, app: app)
        let callbackQueue = DispatchQueue(label: "dc.s27.denial.reentrant")
        fs.settings.dispatchQueue = callbackQueue

        final class RegBox: @unchecked Sendable {
            private let lock = NSLock()
            var reg: ListenerRegistration?
            func set(_ r: ListenerRegistration) { lock.lock(); reg = r; lock.unlock() }
            func get() -> ListenerRegistration? { lock.lock(); defer { lock.unlock() }; return reg }
        }
        let regBox = RegBox()
        let seen = DCBox<String>()
        let removedGate = DCSignalGate()

        let reg = fs.addRulesDenialListener { err in
            seen.append(err.message)
            regBox.get()?.remove()
            removedGate.signal()
        }
        regBox.set(reg)

        _ = try? await client.op(method: "getDoc", params: ["path": .string("secret/1")])
        await removedGate.wait()

        // Second denial must not invoke the removed listener.
        _ = try? await client.op(method: "getDoc", params: ["path": .string("secret/2")])
        let drained = DCSignalGate()
        callbackQueue.async { drained.signal() }
        await drained.wait()

        #expect(seen.count == 1)
        await client.disconnect()
    }
}
