import Foundation
import Testing
import PyricAppCheck
import PyricFirestore
import PyricFunctions

enum FunctionsSerializationConstants {
    static let int64Type = FunctionsSerializer.int64TypeURL
    static let uint64Type = FunctionsSerializer.uint64TypeURL
    static let fakeAPIKey = "FakeApiKeyForLocalTests0000000000000000"

    static let invalidCallableNames: [String] = [
        "",
        "   ",
        "/",
        "///",
        " / ",
        ".",
        "..",
        "%2e",
        "%2E",
        "%2e.",
        ".%2e",
        "%2e%2e",
        "%2E%2E",
        "../europe-west1/regionalItemsV2",
        "%2e%2e/europe-west1/regionalItemsV2",
        "../../__pyric/health",
        "items/../neverCalledSentinel",
        "items/./neverCalledSentinel",
        "neverCalledSentinel?__pyric_run_service=1",
        "neverCalledSentinel#frag",
        "neverCalledSentinel\\sub",
        "neverCalled\0Sentinel",
        "neverCalled\tSentinel",
        "neverCalled\nSentinel",
        "neverCalled\rSentinel",
        "neverCalled\u{007F}Sentinel",
        "..\t/europe-west1/regionalItemsV2",
    ]
}

struct FunctionsSerializationLiveEnv: Sendable {
    let functionsURL: URL
    let bridgeURL: URL
    let gatewayHost: String
    let gatewayPort: Int
    let bridgeHost: String
    let bridgePort: Int
    let projectID: String
    let iosAppID: String

    private static func trimmed(_ key: String) -> String? {
        guard let raw = ProcessInfo.processInfo.environment[key]?
            .trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else {
            return nil
        }
        return raw
    }

    static func load() throws -> FunctionsSerializationLiveEnv? {
        let required = trimmed("PYRIC_REQUIRE_FUNCTIONS_SERIALIZATION_LIVE") == "1"
        guard let rawFunctions = trimmed("PYRIC_TEST_FUNCTIONS_SERIALIZATION_URL"),
              let rawBridge = trimmed("PYRIC_LIVE_BRIDGE_URL") else {
            if required {
                Issue.record(
                    "PYRIC_REQUIRE_FUNCTIONS_SERIALIZATION_LIVE=1 requires PYRIC_TEST_FUNCTIONS_SERIALIZATION_URL and PYRIC_LIVE_BRIDGE_URL."
                )
                throw FunctionsError(
                    .failedPrecondition,
                    message: "Missing required functions serialization live-host environment variables."
                )
            }
            return nil
        }
        let functionsURL = try #require(URL(string: rawFunctions))
        let bridgeURL = try #require(URL(string: rawBridge))
        let gatewayHost = try #require(functionsURL.host)
        let gatewayPort = try #require(functionsURL.port)
        let bridgeHost = try #require(bridgeURL.host)
        let bridgePort = try #require(bridgeURL.port)
        let projectID = trimmed("PYRIC_LIVE_PROJECT_ID") ?? "demo-swift-functions-ser"
        let iosAppID = trimmed("PYRIC_LIVE_IOS_APP_ID") ?? "1:424242424242:ios:swiftfunctionsser"
        return FunctionsSerializationLiveEnv(
            functionsURL: functionsURL,
            bridgeURL: bridgeURL,
            gatewayHost: gatewayHost,
            gatewayPort: gatewayPort,
            bridgeHost: bridgeHost,
            bridgePort: bridgePort,
            projectID: projectID,
            iosAppID: iosAppID
        )
    }

    func configureApp(prefix: String) throws -> FirebaseApp {
        let name = "\(prefix)-\(UUID().uuidString)"
        let options = FirebaseOptions(
            projectID: projectID,
            apiKey: FunctionsSerializationConstants.fakeAPIKey,
            googleAppID: iosAppID
        )
        FirebaseApp.configure(name: name, options: options)
        let app = try #require(FirebaseApp.app(name: name))
        app.useEmulator(withHost: bridgeHost, port: bridgePort)
        return app
    }

    func endpointURL(name: String, region: String = "us-central1") throws -> URL {
        try #require(URL(string: "\(functionsURL.absoluteString)/\(projectID)/\(region)/\(name)"))
    }
}

/// Thread-safe capture box for completion-handler tests tracking exact invocation count.
final class FunctionsCallbackBox<Value: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var values: [Value] = []
    private var waiters: [CheckedContinuation<Value, Never>] = []

    func record(_ value: Value) {
        let pending: [CheckedContinuation<Value, Never>] = lock.withLock {
            values.append(value)
            let current = waiters
            waiters.removeAll()
            return current
        }
        for waiter in pending {
            waiter.resume(returning: value)
        }
    }

    var callCount: Int {
        lock.withLock { values.count }
    }

    func wait() async -> Value {
        await withCheckedContinuation { continuation in
            let immediate: Value? = lock.withLock {
                if let first = values.first {
                    return first
                }
                waiters.append(continuation)
                return nil
            }
            if let immediate {
                continuation.resume(returning: immediate)
            }
        }
    }
}

/// Detects whether a completion callback executed synchronously inside the caller's frame.
struct FunctionsReentrancyProbe: Sendable {
    let key = "dev.pyric.functions.reentrancy.\(UUID().uuidString)"

    func withActiveFrame(_ body: () -> Void) {
        let dict = Thread.current.threadDictionary
        dict[key] = true
        defer { dict.removeObject(forKey: key) }
        body()
    }

    func isInsideActiveFrame() -> Bool {
        Thread.current.threadDictionary[key] != nil
    }
}

struct UntypedCallbackOutcome: @unchecked Sendable {
    let result: HTTPSCallableResult?
    let error: (any Error)?
    let wasReentrant: Bool
}

struct TypedCallbackOutcome<Response: Sendable>: Sendable {
    let result: Result<Response, any Error>
    let wasReentrant: Bool
}

final class CountingAppCheckProvider: AppCheckProvider, @unchecked Sendable {
    private let lock = NSLock()
    private var _standardCalls = 0
    private var _limitedCalls = 0

    var standardCalls: Int {
        lock.withLock { _standardCalls }
    }

    var limitedCalls: Int {
        lock.withLock { _limitedCalls }
    }

    func getToken(completion handler: @escaping @Sendable (AppCheckToken?, Error?) -> Void) {
        lock.withLock { _standardCalls += 1 }
        handler(nil, NSError(domain: "dev.pyric.test", code: 1, userInfo: [
            NSLocalizedDescriptionKey: "unexpected standard App Check lookup"
        ]))
    }

    func getLimitedUseToken(completion handler: @escaping @Sendable (AppCheckToken?, Error?) -> Void) {
        lock.withLock { _limitedCalls += 1 }
        handler(nil, NSError(domain: "dev.pyric.test", code: 2, userInfo: [
            NSLocalizedDescriptionKey: "unexpected limited-use App Check lookup"
        ]))
    }
}

final class CountingAppCheckProviderFactory: AppCheckProviderFactory, @unchecked Sendable {
    let provider: CountingAppCheckProvider

    init(provider: CountingAppCheckProvider) {
        self.provider = provider
    }

    func createProvider(with app: FirebaseApp) -> (any AppCheckProvider)? {
        _ = app
        return provider
    }
}

final class UnsupportedItemObject: @unchecked Sendable {
    let id = "items/unsupported"
}

struct UnsupportedItemStruct: Sendable {
    let id = "items/unsupported-struct"
}

func emitFunctionsMarker(_ marker: String) {
    print(marker)
    fflush(nil)
}

func installCountingAppCheck(on app: FirebaseApp) throws -> CountingAppCheckProvider {
    let provider = CountingAppCheckProvider()
    let previous = AppCheck.providerFactory
    AppCheck.setAppCheckProviderFactory(CountingAppCheckProviderFactory(provider: provider))
    defer { AppCheck.setAppCheckProviderFactory(previous) }
    let appCheck = try #require(AppCheck.appCheck(app: app))
    appCheck.isTokenAutoRefreshEnabled = false
    return provider
}

func installDebugAppCheck(on app: FirebaseApp) throws -> AppCheck {
    let previous = AppCheck.providerFactory
    AppCheck.setAppCheckProviderFactory(AppCheckDebugProviderFactory())
    defer { AppCheck.setAppCheckProviderFactory(previous) }
    let appCheck = try #require(AppCheck.appCheck(app: app))
    appCheck.isTokenAutoRefreshEnabled = false
    return appCheck
}

func expectStrictBool(_ value: Any?, equals expected: Bool, _ label: String) {
    guard let value else {
        Issue.record("\(label): expected Bool(\(expected)), got nil")
        return
    }
    #expect(type(of: value) == Bool.self, "\(label): expected Bool, got \(type(of: value))")
    #expect((value as? Bool) == expected, "\(label): value mismatch")
}

func expectStrictInt(_ value: Any?, equals expected: Int, _ label: String) {
    guard let value else {
        Issue.record("\(label): expected Int(\(expected)), got nil")
        return
    }
    #expect(type(of: value) == Int.self, "\(label): expected Int, got \(type(of: value))")
    #expect((value as? Int) == expected, "\(label): value mismatch")
}

func expectStrictUInt(_ value: Any?, equals expected: UInt, _ label: String) {
    guard let value else {
        Issue.record("\(label): expected UInt(\(expected)), got nil")
        return
    }
    #expect(type(of: value) == UInt.self, "\(label): expected UInt, got \(type(of: value))")
    #expect((value as? UInt) == expected, "\(label): value mismatch")
}

func expectStrictDouble(_ value: Any?, equals expected: Double, _ label: String) {
    guard let value else {
        Issue.record("\(label): expected Double(\(expected)), got nil")
        return
    }
    #expect(type(of: value) == Double.self, "\(label): expected Double, got \(type(of: value))")
    #expect((value as? Double) == expected, "\(label): value mismatch")
}

func expectWrapped(_ value: Any?, typeURL: String, raw: String, _ label: String) {
    let dict = value as? [String: String]
    #expect(dict == ["@type": typeURL, "value": raw], "\(label): got \(String(describing: value))")
}

@discardableResult
func assertFunctionsError(_ error: any Error, code: FunctionsErrorCode, _ label: String) -> FunctionsError? {
    guard let fnError = error as? FunctionsError else {
        Issue.record("\(label): expected FunctionsError(\(code)), got \(type(of: error)): \(error)")
        return nil
    }
    #expect(fnError.code == code, "\(label): expected \(code), got \(fnError.code)")
    #expect(code ~= error, "\(label): pattern match failed")
    let nsError = error as NSError
    #expect(nsError.domain == FunctionsErrorDomain, "\(label): wrong NSError domain \(nsError.domain)")
    #expect(nsError.code == code.rawValue, "\(label): wrong NSError code \(nsError.code)")
    return fnError
}

func invokeUntypedCompletion(
    _ callable: HTTPSCallable,
    data: Any?,
    afterDispatch: (() -> Void)? = nil
) async -> (outcome: UntypedCallbackOutcome, box: FunctionsCallbackBox<UntypedCallbackOutcome>) {
    let box = FunctionsCallbackBox<UntypedCallbackOutcome>()
    let probe = FunctionsReentrancyProbe()
    probe.withActiveFrame {
        callable.call(data) { result, error in
            box.record(UntypedCallbackOutcome(
                result: result,
                error: error,
                wasReentrant: probe.isInsideActiveFrame()
            ))
        }
        afterDispatch?()
    }
    let outcome = await box.wait()
    return (outcome, box)
}

func invokeTypedCompletion<Request: Encodable, Response: Decodable & Sendable>(
    _ callable: Callable<Request, Response>,
    data: Request,
    useCallAsFunction: Bool = false,
    afterDispatch: (() -> Void)? = nil
) async -> (outcome: TypedCallbackOutcome<Response>, box: FunctionsCallbackBox<TypedCallbackOutcome<Response>>) {
    let box = FunctionsCallbackBox<TypedCallbackOutcome<Response>>()
    let probe = FunctionsReentrancyProbe()
    probe.withActiveFrame {
        let handler: @Sendable (Result<Response, Error>) -> Void = { result in
            box.record(TypedCallbackOutcome(
                result: result,
                wasReentrant: probe.isInsideActiveFrame()
            ))
        }
        if useCallAsFunction {
            callable(data, completion: handler)
        } else {
            callable.call(data, completion: handler)
        }
        afterDispatch?()
    }
    let outcome = await box.wait()
    return (outcome, box)
}
