import Foundation
import Testing
import PyricAppCheck

struct DetailedAppCheckNotification: Equatable, Sendable {
    let name: String
    let senderId: ObjectIdentifier?
    let token: String?
    let appName: String?
    let userInfoKeys: [String]
    let userInfoCount: Int
    let receivedAt: Date
}

final class DetailedNotificationRecorder: @unchecked Sendable {
    private let lock = NSLock()
    private var events: [DetailedAppCheckNotification] = []

    func record(_ event: DetailedAppCheckNotification) {
        lock.withLock { events.append(event) }
    }

    func snapshot() -> [DetailedAppCheckNotification] {
        lock.withLock { events }
    }

    func tokens() -> [String] {
        lock.withLock { events.compactMap(\.token) }
    }

    func count() -> Int {
        lock.withLock { events.count }
    }
}

func observeDetailedAppCheckNotifications(
    name: Notification.Name = .AppCheckTokenDidChange,
    object: Any? = nil,
    center: NotificationCenter = .default,
    into recorder: DetailedNotificationRecorder
) -> NSObjectProtocol {
    center.addObserver(forName: name, object: object, queue: nil) { notification in
        let userInfo = notification.userInfo
        let keys = (userInfo?.keys.compactMap { $0 as? String } ?? []).sorted()
        let senderId = (notification.object as? AppCheck).map(ObjectIdentifier.init)
        recorder.record(
            DetailedAppCheckNotification(
                name: notification.name.rawValue,
                senderId: senderId,
                token: userInfo?[AppCheckTokenNotificationKey] as? String,
                appName: userInfo?[AppCheckAppNameNotificationKey] as? String,
                userInfoKeys: keys,
                userInfoCount: userInfo?.count ?? 0,
                receivedAt: Date()
            )
        )
    }
}

final class CapturedAppCheckSleep: @unchecked Sendable {
    enum State: Equatable, Sendable {
        case pending
        case fired
        case cancelled
    }

    let id = UUID()
    let nanoseconds: UInt64
    private let lock = NSLock()
    private var _state: State = .pending
    private var continuation: CheckedContinuation<Void, Error>?

    init(nanoseconds: UInt64) {
        self.nanoseconds = nanoseconds
    }

    var state: State {
        lock.withLock { _state }
    }

    var isPending: Bool {
        state == .pending
    }

    var isCancelled: Bool {
        state == .cancelled
    }

    func wait() async throws {
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
                let immediate: State? = lock.withLock {
                    if _state == .pending {
                        continuation = cont
                        return nil
                    }
                    return _state
                }
                if immediate == .fired {
                    cont.resume()
                } else if immediate == .cancelled {
                    cont.resume(throwing: CancellationError())
                }
            }
        } onCancel: {
            self.cancel()
        }
    }

    func fire() {
        let pending: CheckedContinuation<Void, Error>? = lock.withLock {
            guard _state == .pending else { return nil }
            _state = .fired
            let current = continuation
            continuation = nil
            return current
        }
        pending?.resume()
    }

    func cancel() {
        let pending: CheckedContinuation<Void, Error>? = lock.withLock {
            guard _state == .pending else { return nil }
            _state = .cancelled
            let current = continuation
            continuation = nil
            return current
        }
        pending?.resume(throwing: CancellationError())
    }
}

/// Captures `AppCheck` auto-refresh sleeps matching `shouldCapture`, forwarding shorter sleeps to
/// real `Task.sleep(nanoseconds:)` so tests avoid waiting for 30-second or 55-minute timers.
final class AppCheckSleepRecorder: @unchecked Sendable {
    private let lock = NSLock()
    private let shouldCapture: @Sendable (UInt64) -> Bool
    private var entries: [CapturedAppCheckSleep] = []

    init(shouldCapture: @escaping @Sendable (UInt64) -> Bool = { _ in true }) {
        self.shouldCapture = shouldCapture
    }

    func sleep(_ nanoseconds: UInt64) async throws {
        if Task.isCancelled {
            throw CancellationError()
        }
        if !shouldCapture(nanoseconds) {
            try await Task.sleep(nanoseconds: nanoseconds)
            return
        }
        let entry = CapturedAppCheckSleep(nanoseconds: nanoseconds)
        lock.withLock { entries.append(entry) }
        try await entry.wait()
    }

    func all() -> [CapturedAppCheckSleep] {
        lock.withLock { entries }
    }

    func pending() -> [CapturedAppCheckSleep] {
        lock.withLock { entries.filter(\.isPending) }
    }

    func cancelAll() {
        let snapshot = lock.withLock { entries }
        for entry in snapshot {
            entry.cancel()
        }
    }

    func waitForPending(
        nanoseconds expected: UInt64,
        excluding excludedIds: Set<UUID> = [],
        timeout: TimeInterval = 5.0,
        reason: String
    ) async throws -> CapturedAppCheckSleep {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if let match = pending().last(where: {
                $0.nanoseconds == expected && !excludedIds.contains($0.id)
            }) {
                return match
            }
            try await Task.sleep(nanoseconds: 5_000_000)
        }
        let observed = all().map { "\($0.nanoseconds):\($0.state)" }.joined(separator: ", ")
        throw NSError(
            domain: "AppCheckSleepRecorder",
            code: 1,
            userInfo: [
                NSLocalizedDescriptionKey: "Timed out waiting for \(reason) (\(expected) ns); saw [\(observed)]"
            ]
        )
    }
}

func waitUntilAppCheckCondition(
    timeout: TimeInterval = 5.0,
    reason: String,
    _ predicate: @Sendable () -> Bool
) async throws {
    let deadline = Date().addingTimeInterval(timeout)
    while !predicate() {
        if Date() >= deadline {
            throw NSError(
                domain: "AppCheckAutoRefreshTest",
                code: 1,
                userInfo: [NSLocalizedDescriptionKey: "Timed out waiting for \(reason)"]
            )
        }
        try await Task.sleep(nanoseconds: 5_000_000)
    }
}

/// Creates a real `.bundle` directory with `Contents/Info.plist` inside an ownership-marked
/// directory under `~/.cache/pyric-tmp/` and verifies both parent containment and `.pyric-job-tmp`
/// before removing it.
enum AppCheckInfoPlistBundleFixture {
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
            "swift-appcheck-bundle-\(UUID().uuidString)",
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
          <key>CFBundleIdentifier</key><string>dev.pyric.appcheck.fixture.\(UUID().uuidString)</string>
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
