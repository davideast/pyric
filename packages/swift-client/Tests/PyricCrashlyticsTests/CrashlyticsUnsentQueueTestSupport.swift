import Foundation
import Testing

/// Thread-safe capture box for completion-handler tests that enqueue follow-up
/// synchronous operations before awaiting callback delivery.
final class AsyncCallbackBox<Value: Sendable>: @unchecked Sendable {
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

    var hasFired: Bool {
        lock.withLock { !values.isEmpty }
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

/// Detects whether a callback executed synchronously inside the caller's frame
/// without blocking or referencing `Thread.current` from an async context.
struct SyncReentrancyProbe: Sendable {
    let key = "dev.pyric.crashlytics.reentrancy.\(UUID().uuidString)"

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

/// Builds a temporary `.bundle` with a real XML `Info.plist` under
/// `~/.cache/pyric-tmp/` stamped with `.pyric-job-tmp` and removes it only after
/// verifying both the allowlisted non-symlink location and the ownership marker.
enum CrashlyticsInfoPlistBundleFixture {
    private static let markerName = ".pyric-job-tmp"

    static func withBundle<T>(
        entryXml: String?,
        _ body: (Bundle) async throws -> T
    ) async throws -> T {
        let fm = FileManager.default
        let home = fm.homeDirectoryForCurrentUser.resolvingSymlinksInPath().standardizedFileURL
        let cacheRoot = home
            .appendingPathComponent(".cache", isDirectory: true)
            .appendingPathComponent("pyric-tmp", isDirectory: true)
        let runDir = cacheRoot.appendingPathComponent(
            "swift-crashlytics-bundle-\(UUID().uuidString)",
            isDirectory: true
        )
        try fm.createDirectory(at: runDir, withIntermediateDirectories: true)
        let marker = runDir.appendingPathComponent(markerName, isDirectory: false)
        try Data("pyric-job-tmp\n".utf8).write(to: marker)
        defer {
            cleanupOwnedDirectory(runDir, expectedParent: cacheRoot, home: home)
        }

        let bundleDir = runDir.appendingPathComponent("fixture.bundle", isDirectory: true)
        let contentsDir = bundleDir.appendingPathComponent("Contents", isDirectory: true)
        try fm.createDirectory(at: contentsDir, withIntermediateDirectories: true)
        let entryBlock = entryXml ?? ""
        let plist = """
        <?xml version="1.0" encoding="UTF-8"?>
        <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
        <plist version="1.0">
        <dict>
          <key>CFBundleIdentifier</key><string>dev.pyric.crashlytics.fixture.\(UUID().uuidString)</string>
          <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
          <key>CFBundlePackageType</key><string>BNDL</string>
          \(entryBlock)
        </dict>
        </plist>
        """
        let plistUrl = contentsDir.appendingPathComponent("Info.plist", isDirectory: false)
        try Data(plist.utf8).write(to: plistUrl)
        let bundle = try #require(Bundle(url: bundleDir))
        return try await body(bundle)
    }

    private static func isRefusedPath(_ path: String, home: URL) -> Bool {
        var refused: Set<String> = [
            "/",
            "/tmp",
            "/private/tmp",
            "/var/tmp",
            "/private/var/tmp",
            "/run",
            "/dev/shm",
            home.path,
            URL(fileURLWithPath: NSTemporaryDirectory()).resolvingSymlinksInPath().standardizedFileURL.path,
        ]
        if let xdg = ProcessInfo.processInfo.environment["XDG_RUNTIME_DIR"], !xdg.isEmpty {
            refused.insert(URL(fileURLWithPath: xdg).resolvingSymlinksInPath().standardizedFileURL.path)
        }
        return refused.contains(path)
    }

    private static func cleanupOwnedDirectory(_ dir: URL, expectedParent: URL, home: URL) {
        let fm = FileManager.default
        guard let dirAttrs = try? fm.attributesOfItem(atPath: dir.path),
              (dirAttrs[.type] as? FileAttributeType) == .typeDirectory else {
            return
        }
        let resolvedParent = expectedParent.resolvingSymlinksInPath().standardizedFileURL.path
        let resolvedDir = dir.resolvingSymlinksInPath().standardizedFileURL.path
        guard !isRefusedPath(resolvedParent, home: home),
              !isRefusedPath(resolvedDir, home: home),
              resolvedParent.hasPrefix(home.path + "/.cache/pyric-"),
              resolvedDir.hasPrefix(resolvedParent + "/") else {
            return
        }
        let markerPath = URL(fileURLWithPath: resolvedDir)
            .appendingPathComponent(markerName, isDirectory: false)
            .path
        guard let markerAttrs = try? fm.attributesOfItem(atPath: markerPath),
              (markerAttrs[.type] as? FileAttributeType) == .typeRegular else {
            return
        }
        try? fm.removeItem(atPath: resolvedDir)
    }
}

enum CrashlyticsUnsentQueueEnv {
    static let urlKey = "PYRIC_LIVE_CRASHLYTICS_UNSENT_QUEUE_URL"
    static let refusalURLKey = "PYRIC_LIVE_CRASHLYTICS_UNSENT_REFUSAL_URL"
    static let requireKey = "PYRIC_REQUIRE_CRASHLYTICS_UNSENT_QUEUE_LIVE"
    static let defaultProjectID = "demo-swift-crashlytics-unsent"
    static let defaultIOSAppID = "1:888888888888:ios:swiftcrashunsent01"

    static func primaryControl() throws -> CrashlyticsHostControl? {
        try CrashlyticsHostControl.fromEnvironment(
            urlKey: urlKey,
            requireKey: requireKey,
            defaultProjectID: defaultProjectID,
            defaultIOSAppID: defaultIOSAppID
        )
    }

    static func refusalControl() throws -> CrashlyticsHostControl? {
        try CrashlyticsHostControl.fromEnvironment(
            urlKey: refusalURLKey,
            requireKey: requireKey,
            defaultProjectID: defaultProjectID,
            defaultIOSAppID: defaultIOSAppID
        )
    }
}
