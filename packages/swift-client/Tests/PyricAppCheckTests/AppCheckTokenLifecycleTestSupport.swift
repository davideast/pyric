import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import Testing
import PyricAppCheck
import PyricFirestore

final class LifecycleClock: @unchecked Sendable {
    private let lock = NSLock()
    private var current: Date

    init(_ initial: Date) { self.current = initial }

    func now() -> Date { lock.withLock { current } }
    func set(_ next: Date) { lock.withLock { current = next } }
}

final class LifecycleCounter: @unchecked Sendable {
    private let lock = NSLock()
    private var value = 0

    @discardableResult
    func increment() -> Int {
        lock.withLock {
            value += 1
            return value
        }
    }

    func get() -> Int { lock.withLock { value } }
}

struct LifecycleNotificationEvent: Equatable, Sendable {
    let token: String
    let appName: String
}

final class LifecycleNotificationRecorder: @unchecked Sendable {
    private let lock = NSLock()
    private var events: [LifecycleNotificationEvent] = []

    func record(token: String, appName: String) {
        lock.withLock {
            events.append(LifecycleNotificationEvent(token: token, appName: appName))
        }
    }

    func snapshot() -> [LifecycleNotificationEvent] { lock.withLock { events } }
    func tokens() -> [String] { lock.withLock { events.map(\.token) } }
    func count() -> Int { lock.withLock { events.count } }
}

func observeAppCheckNotifications(
    on appCheck: AppCheck,
    center: NotificationCenter = .default,
    into recorder: LifecycleNotificationRecorder
) -> NSObjectProtocol {
    center.addObserver(
        forName: .AppCheckTokenDidChange,
        object: appCheck,
        queue: nil
    ) { notification in
        let token = notification.userInfo?[AppCheckTokenNotificationKey] as? String ?? ""
        let appName = notification.userInfo?[AppCheckAppNameNotificationKey] as? String ?? ""
        recorder.record(token: token, appName: appName)
    }
}

func tokenViaCompletion(
    _ appCheck: AppCheck,
    forcingRefresh: Bool
) async throws -> AppCheckToken {
    try await withCheckedThrowingContinuation { continuation in
        appCheck.token(forcingRefresh: forcingRefresh) { token, error in
            if let error {
                continuation.resume(throwing: error)
            } else if let token {
                continuation.resume(returning: token)
            } else {
                continuation.resume(
                    throwing: NSError(domain: "LifecycleTest", code: 1, userInfo: nil)
                )
            }
        }
    }
}

func limitedUseViaCompletion(_ appCheck: AppCheck) async throws -> AppCheckToken {
    try await withCheckedThrowingContinuation { continuation in
        appCheck.limitedUseToken { token, error in
            if let error {
                continuation.resume(throwing: error)
            } else if let token {
                continuation.resume(returning: token)
            } else {
                continuation.resume(
                    throwing: NSError(domain: "LifecycleTest", code: 2, userInfo: nil)
                )
            }
        }
    }
}

struct DecodedAppCheckJwt {
    let iat: Int64
    let exp: Int64
    let jti: String
}

private func decodeLifecycleBase64Url(_ segment: String) throws -> [String: Any] {
    var padded = segment
        .replacingOccurrences(of: "-", with: "+")
        .replacingOccurrences(of: "_", with: "/")
    let remainder = padded.count % 4
    if remainder != 0 {
        padded += String(repeating: "=", count: 4 - remainder)
    }
    let data = try #require(Data(base64Encoded: padded))
    let json = try JSONSerialization.jsonObject(with: data)
    return try #require(json as? [String: Any])
}

@discardableResult
func assertMintedAppCheckJwt(
    _ token: AppCheckToken,
    appId: String,
    projectId: String,
    projectNumber: String,
    expectedTtlSeconds: Int64
) throws -> DecodedAppCheckJwt {
    let parts = token.token.split(separator: ".", omittingEmptySubsequences: false).map(String.init)
    #expect(parts.count == 3)
    let header = try decodeLifecycleBase64Url(parts[0])
    #expect(header["alg"] as? String == "RS256")
    #expect(header["typ"] as? String == "JWT")

    let claims = try decodeLifecycleBase64Url(parts[1])
    #expect(claims["sub"] as? String == appId)
    #expect(claims["iss"] as? String == "https://firebaseappcheck.googleapis.com/\(projectNumber)")
    let aud = try #require(claims["aud"] as? [String])
    #expect(aud.contains("projects/\(projectNumber)"))
    #expect(aud.contains("projects/\(projectId)"))

    let iat = try #require((claims["iat"] as? NSNumber)?.int64Value)
    let exp = try #require((claims["exp"] as? NSNumber)?.int64Value)
    let jti = try #require(claims["jti"] as? String)
    #expect(!jti.isEmpty)
    #expect(exp - iat == expectedTtlSeconds)
    #expect(token.expireTimeMillis == exp * 1000)
    #expect(token.expirationDate == Date(timeIntervalSince1970: TimeInterval(exp)))
    return DecodedAppCheckJwt(iat: iat, exp: exp, jti: jti)
}

struct LifecycleHostControl: Sendable {
    let host: String
    let port: Int
    let bridgeUrl: URL

    static func fromEnvironment(
        envKey: String = "PYRIC_LIVE_APPCHECK_LIFECYCLE_URL"
    ) throws -> LifecycleHostControl? {
        guard let raw = ProcessInfo.processInfo.environment[envKey] else {
            return nil
        }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return nil
        }
        let url = try #require(URL(string: trimmed))
        let host = try #require(url.host)
        let port = try #require(url.port)
        return LifecycleHostControl(host: host, port: port, bridgeUrl: url)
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

        let config = URLSessionConfiguration.ephemeral
        let session = URLSession(configuration: config)
        defer { session.finishTasksAndInvalidate() }

        let (data, response): (Data, URLResponse) = try await withCheckedThrowingContinuation { cont in
            let task = session.dataTask(with: request) { data, response, error in
                if let error {
                    cont.resume(throwing: error)
                } else if let data, let response {
                    cont.resume(returning: (data, response))
                } else {
                    cont.resume(
                        throwing: NSError(domain: "LifecycleControl", code: 1, userInfo: nil)
                    )
                }
            }
            task.resume()
        }
        let http = try #require(response as? HTTPURLResponse)
        guard http.statusCode == 200 else {
            let text = String(data: data, encoding: .utf8) ?? ""
            throw NSError(
                domain: "LifecycleControl",
                code: http.statusCode,
                userInfo: [NSLocalizedDescriptionKey: "\(path) failed (\(http.statusCode)): \(text)"]
            )
        }
        let json = try JSONSerialization.jsonObject(with: data)
        return try #require(json as? [String: Any])
    }

    func setHold(appId: String, enabled: Bool) async throws {
        _ = try await post("/__test/hold", body: ["appId": appId, "enabled": enabled])
    }

    @discardableResult
    func waitHeld(appId: String, count: Int) async throws -> [Int] {
        let reply = try await post("/__test/wait-held", body: ["appId": appId, "count": count])
        let raw = try #require(reply["seqs"] as? [Any])
        return try raw.map { item in
            try #require((item as? NSNumber)?.intValue)
        }
    }

    func release(appId: String, seq: Int) async throws {
        _ = try await post("/__test/release", body: ["appId": appId, "seq": seq])
    }

    func failNext(method: String, appId: String, code: String, message: String) async throws {
        _ = try await post(
            "/__test/fail-next",
            body: ["method": method, "appId": appId, "code": code, "message": message]
        )
    }

    func replayLast(appId: String, expireTimeMillis: Int64? = nil) async throws {
        var body: [String: Any] = ["appId": appId]
        if let expireTimeMillis {
            body["expireTimeMillis"] = expireTimeMillis
        }
        _ = try await post("/__test/replay-last", body: body)
    }

    func setClock(_ date: Date) async throws {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        _ = try await post("/__test/clock/set", body: ["isoTime": formatter.string(from: date)])
    }

    func resetClock() async throws {
        _ = try await post("/__test/clock/reset", body: [:])
    }
}

func waitUntilCount(_ counter: LifecycleCounter, reaches target: Int) async throws {
    let deadline = Date().addingTimeInterval(5.0)
    while counter.get() < target && Date() < deadline {
        try await Task.sleep(nanoseconds: 5_000_000)
    }
    #expect(counter.get() >= target)
}
