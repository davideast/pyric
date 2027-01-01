import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import Testing
import PyricAppCheck
import PyricFirestore

final class CyclicNSError: NSError, @unchecked Sendable {
    var nextError: (any Error)?
    private let label: String

    init(domain: String, code: Int, label: String) {
        self.label = label
        super.init(domain: domain, code: code, userInfo: [NSLocalizedDescriptionKey: label])
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) is not used in tests")
    }

    override var userInfo: [String: Any] {
        var info: [String: Any] = [NSLocalizedDescriptionKey: label]
        if let nextError {
            info[NSUnderlyingErrorKey] = nextError
        }
        return info
    }
}

final class CyclicClassError: Error, CustomNSError, @unchecked Sendable {
    static var errorDomain: String { "dev.pyric.docs" }

    let errorCode: Int
    let label: String
    var nextError: (any Error)?

    init(code: Int, label: String) {
        self.errorCode = code
        self.label = label
    }

    var errorUserInfo: [String: Any] {
        var info: [String: Any] = [NSLocalizedDescriptionKey: label]
        if let nextError {
            info[NSUnderlyingErrorKey] = nextError
        }
        return info
    }
}

struct ItemLocalizedError: LocalizedError {
    let detail: String
    var errorDescription: String? { detail }
}

struct ItemStructError: Error, CustomNSError {
    static var errorDomain: String { "dev.pyric.struct" }

    let errorCode: Int
    let label: String
    let underlying: (any Error)?

    var errorUserInfo: [String: Any] {
        var info: [String: Any] = [NSLocalizedDescriptionKey: label]
        if let underlying {
            info[NSUnderlyingErrorKey] = underlying
        }
        return info
    }
}

func makeCyclicNSErrorChain(domain: String, causeCount: Int) -> [CyclicNSError] {
    var nodes: [CyclicNSError] = []
    for idx in 0...causeCount {
        nodes.append(CyclicNSError(domain: domain, code: idx, label: "node-\(idx)"))
    }
    for idx in 0..<causeCount {
        nodes[idx].nextError = nodes[idx + 1]
    }
    nodes[causeCount].nextError = nodes[0]
    return nodes
}

func breakCyclicNSErrorChain(_ nodes: [CyclicNSError]) {
    for node in nodes {
        node.nextError = nil
    }
}

func makeAcyclicNSErrorChain(domain: String, causeCount: Int) -> NSError {
    var current = NSError(
        domain: domain,
        code: causeCount,
        userInfo: [NSLocalizedDescriptionKey: "node-\(causeCount)"]
    )
    for idx in stride(from: causeCount - 1, through: 0, by: -1) {
        current = NSError(
            domain: domain,
            code: idx,
            userInfo: [
                NSLocalizedDescriptionKey: "node-\(idx)",
                NSUnderlyingErrorKey: current,
            ]
        )
    }
    return current
}

final class FirstCallGate: @unchecked Sendable {
    private let lock = NSLock()
    private var started = false
    private var released = false
    private var startWaiters: [CheckedContinuation<Void, Never>] = []
    private var releaseWaiters: [CheckedContinuation<Void, Never>] = []

    func enterFirst() async {
        let shouldWait: Bool = lock.withLock {
            if !started {
                started = true
                let waiters = startWaiters
                startWaiters.removeAll()
                for waiter in waiters {
                    waiter.resume()
                }
            }
            return !released
        }
        guard shouldWait else { return }
        await withCheckedContinuation { continuation in
            let alreadyReleased: Bool = lock.withLock {
                if released {
                    return true
                }
                releaseWaiters.append(continuation)
                return false
            }
            if alreadyReleased {
                continuation.resume()
            }
        }
    }

    func waitUntilStarted() async {
        await withCheckedContinuation { continuation in
            let alreadyStarted: Bool = lock.withLock {
                if started {
                    return true
                }
                startWaiters.append(continuation)
                return false
            }
            if alreadyStarted {
                continuation.resume()
            }
        }
    }

    func release() {
        let waiters: [CheckedContinuation<Void, Never>] = lock.withLock {
            released = true
            let pending = releaseWaiters
            releaseWaiters.removeAll()
            return pending
        }
        for waiter in waiters {
            waiter.resume()
        }
    }
}

final class GatedAppCheckProvider: AppCheckProvider, @unchecked Sendable {
    private let inner: any AppCheckProvider
    private let gate: FirstCallGate

    init(inner: any AppCheckProvider, gate: FirstCallGate) {
        self.inner = inner
        self.gate = gate
    }

    func getToken(completion handler: @escaping @Sendable (AppCheckToken?, Error?) -> Void) {
        Task {
            await self.gate.enterFirst()
            self.inner.getToken(completion: handler)
        }
    }
}

final class GatedAppCheckProviderFactory: AppCheckProviderFactory, @unchecked Sendable {
    private let gate: FirstCallGate
    private let innerFactory = AppCheckDebugProviderFactory()

    init(gate: FirstCallGate) {
        self.gate = gate
    }

    func createProvider(with app: FirebaseApp) -> (any AppCheckProvider)? {
        guard let inner = innerFactory.createProvider(with: app) else {
            return nil
        }
        return GatedAppCheckProvider(inner: inner, gate: gate)
    }
}

struct CrashlyticsHostControl: Sendable {
    let host: String
    let port: Int
    let projectID: String
    let iosAppID: String

    private static func trimmedEnv(_ key: String) -> String? {
        guard let raw = ProcessInfo.processInfo.environment[key]?
            .trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else {
            return nil
        }
        return raw
    }

    static func fromEnvironment(
        urlKey: String = "PYRIC_LIVE_CRASHLYTICS_ERROR_RECORDING_URL",
        requireKey: String = "PYRIC_REQUIRE_CRASHLYTICS_ERROR_RECORDING_LIVE",
        defaultProjectID: String = "demo-swift-crashlytics-err",
        defaultIOSAppID: String = "1:888888888888:ios:swiftcrasherr01"
    ) throws -> CrashlyticsHostControl? {
        let requireLive = trimmedEnv(requireKey) == "1"
        guard let rawURL = trimmedEnv(urlKey) else {
            if requireLive {
                Issue.record("\(requireKey)=1 requires \(urlKey)")
            }
            return nil
        }
        let url = try #require(URL(string: rawURL))
        let host = try #require(url.host)
        let port = try #require(url.port)
        let projectID = trimmedEnv("PYRIC_LIVE_PROJECT_ID") ?? defaultProjectID
        let iosAppID = trimmedEnv("PYRIC_LIVE_IOS_APP_ID") ?? defaultIOSAppID
        return CrashlyticsHostControl(host: host, port: port, projectID: projectID, iosAppID: iosAppID)
    }

    func configureApp(name: String) throws -> FirebaseApp {
        let options = FirebaseOptions(
            projectID: projectID,
            apiKey: "DemoCrashlyticsKey0000",
            googleAppID: iosAppID
        )
        FirebaseApp.configure(name: name, options: options)
        let app = try #require(FirebaseApp.app(name: name))
        app.useEmulator(withHost: host, port: port)
        return app
    }

    func holdNextGetState(appID: String) async throws {
        _ = try await post("/__test/hold-get-state", body: ["appId": appID])
    }

    func holdNextOp(appID: String, method: String) async throws {
        _ = try await post("/__test/hold-op", body: ["appId": appID, "method": method])
    }

    func waitForHeldGetState(appID: String, count: Int = 1) async throws {
        _ = try await post("/__test/wait-held", body: ["appId": appID, "count": count])
    }

    func releaseHeldGetState(appID: String) async throws {
        _ = try await post("/__test/release-held", body: ["appId": appID])
    }

    @discardableResult
    func runMethod(_ key: String, args: [String: Any]) async throws -> [String: Any] {
        let json = try await post("/__test/method", body: ["key": key, "args": args])
        return try #require(json["data"] as? [String: Any])
    }

    func clearApp(appID: String, scope: String) async throws -> [String] {
        let json = try await post("/__test/clear", body: ["appId": appID, "scope": scope])
        let data = try #require(json["data"] as? [String: Any])
        return (data["appIds"] as? [String]) ?? []
    }

    @discardableResult
    private func post(_ path: String, body: [String: Any]) async throws -> [String: Any] {
        let url = try #require(URL(string: "http://\(host):\(port)\(path)"))
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = 15
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("close", forHTTPHeaderField: "Connection")
        request.httpBody = try JSONSerialization.data(withJSONObject: body)

        let session = URLSession(configuration: .ephemeral)
        defer { session.finishTasksAndInvalidate() }

        let (data, response): (Data, URLResponse) = try await withCheckedThrowingContinuation { cont in
            let task = session.dataTask(with: request) { data, response, error in
                if let error {
                    cont.resume(throwing: error)
                } else if let data, let response {
                    cont.resume(returning: (data, response))
                } else {
                    cont.resume(throwing: NSError(domain: "CrashlyticsHostControl", code: 1))
                }
            }
            task.resume()
        }
        let http = try #require(response as? HTTPURLResponse)
        guard http.statusCode == 200 else {
            let text = String(data: data, encoding: .utf8) ?? ""
            throw NSError(
                domain: "CrashlyticsHostControl",
                code: http.statusCode,
                userInfo: [NSLocalizedDescriptionKey: "POST \(path) failed (\(http.statusCode)): \(text)"]
            )
        }
        let parsed = try JSONSerialization.jsonObject(with: data)
        return try #require(parsed as? [String: Any])
    }
}
