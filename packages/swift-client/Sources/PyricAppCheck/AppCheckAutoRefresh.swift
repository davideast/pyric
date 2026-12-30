import Foundation

/// Delay calculation, exponential retry backoff, and `Info.plist` default lookup for `AppCheck`.
enum AppCheckAutoRefreshPolicy {
    static let infoPlistKey = "FirebaseAppCheckTokenAutoRefreshEnabled"
    static let bufferSeconds: TimeInterval = 300.0
    static let minDelaySeconds: TimeInterval = 0.05
    static let maxDelaySeconds: TimeInterval = 86_400.0 * 365.0
    static let minRetryDelaySeconds: TimeInterval = 30.0
    static let maxRetryDelaySeconds: TimeInterval = 16.0 * 60.0

    struct ScheduledDelay: Equatable, Sendable {
        let seconds: TimeInterval
        let nanoseconds: UInt64
        let wasClamped: Bool
    }

    /// Reads `FirebaseAppCheckTokenAutoRefreshEnabled` from `bundle`, defaulting to `true`.
    static func defaultEnabled(in bundle: Bundle = .main) -> Bool {
        let raw = bundle.object(forInfoDictionaryKey: infoPlistKey)
        if let boolValue = raw as? Bool {
            return boolValue
        }
        if let numberValue = raw as? NSNumber {
            return numberValue.boolValue
        }
        return true
    }

    /// Computes the next proactive refresh delay for a cached token, or `nil` when the token
    /// was already expired at receipt (or has a non-finite `now` / `NaN` expiration).
    ///
    /// The lead time (`min(ttlAtReceipt / 2, 300s)`) is anchored at `min(receivedAt, now)` so
    /// re-enabling auto-refresh near, at, or past the target deadline does not drift forward or
    /// silently drop an expired token, while tokens already expired at receipt never spin.
    static func computeDelay(
        expirationDate: Date,
        receivedAt: Date,
        now: Date
    ) -> ScheduledDelay? {
        guard now.timeIntervalSince1970.isFinite else {
            return nil
        }
        var anchor = now
        if receivedAt.timeIntervalSince1970.isFinite && receivedAt < now {
            anchor = receivedAt
        }
        let ttlAtReceipt = expirationDate.timeIntervalSince(anchor)
        guard ttlAtReceipt > 0 else {
            return nil
        }
        if !ttlAtReceipt.isFinite {
            return clampDelay(.infinity)
        }
        let lead = min(ttlAtReceipt / 2.0, bufferSeconds)
        let offsetFromAnchor = max(ttlAtReceipt - lead, minDelaySeconds)
        let elapsed = now.timeIntervalSince(anchor)
        return clampDelay(offsetFromAnchor - elapsed)
    }

    /// Clamps a target wait interval into `[0, maxDelaySeconds]`, flagging waits that exceed the
    /// single-sleep cap so the scheduler re-checks instead of minting prematurely.
    static func clampDelay(_ seconds: TimeInterval) -> ScheduledDelay {
        if seconds.isNaN || seconds <= 0 {
            return ScheduledDelay(seconds: 0, nanoseconds: 0, wasClamped: false)
        }
        if !seconds.isFinite || seconds > maxDelaySeconds {
            return ScheduledDelay(
                seconds: maxDelaySeconds,
                nanoseconds: toNanoseconds(maxDelaySeconds),
                wasClamped: true
            )
        }
        return ScheduledDelay(
            seconds: seconds,
            nanoseconds: toNanoseconds(seconds),
            wasClamped: false
        )
    }

    /// Doubles the retry delay, bounded by `[minRetryDelaySeconds, maxRetryDelaySeconds]`.
    static func nextRetryDelay(after current: TimeInterval) -> TimeInterval {
        let floored = max(current, minRetryDelaySeconds)
        return min(floored * 2.0, maxRetryDelaySeconds)
    }

    private static func toNanoseconds(_ seconds: TimeInterval) -> UInt64 {
        UInt64((seconds * 1_000_000_000.0).rounded())
    }
}

/// Mutable auto-refresh scheduler state guarded by `AppCheck.stateLock`.
struct AppCheckAutoRefreshState {
    var generation: UInt64 = 0
    var task: Task<Void, Never>?
    var isAttemptActive: Bool = false
    var nextRetryDelaySeconds: TimeInterval = AppCheckAutoRefreshPolicy.minRetryDelaySeconds

    var isBusy: Bool {
        task != nil || isAttemptActive
    }

    mutating func cancel(resetBackoff: Bool) {
        generation &+= 1
        task?.cancel()
        task = nil
        isAttemptActive = false
        if resetBackoff {
            nextRetryDelaySeconds = AppCheckAutoRefreshPolicy.minRetryDelaySeconds
        }
    }
}

extension AppCheck {
    func cancelAutoRefreshLocked(resetBackoff: Bool) {
        autoRefresh.cancel(resetBackoff: resetBackoff)
    }

    func scheduleAutoRefreshLocked() {
        autoRefresh.cancel(resetBackoff: false)
        guard _isTokenAutoRefreshEnabled,
              installedProvider != nil,
              let current = cachedToken else {
            return
        }
        let now = clockNow()
        let receivedAt = cachedTokenReceivedAt ?? now
        guard let delay = AppCheckAutoRefreshPolicy.computeDelay(
            expirationDate: current.expirationDate,
            receivedAt: receivedAt,
            now: now
        ) else {
            return
        }
        armAutoRefreshLocked(delay: delay)
    }

    private func armAutoRefreshLocked(delay: AppCheckAutoRefreshPolicy.ScheduledDelay) {
        autoRefresh.cancel(resetBackoff: false)
        let generation = autoRefresh.generation
        let sleep = self.sleepNanoseconds

        // Sleep before upgrading `self` so a pending timer never retains `AppCheck`.
        autoRefresh.task = Task { [weak self] in
            if delay.nanoseconds > 0 {
                do {
                    try await sleep(delay.nanoseconds)
                } catch {
                    return
                }
            } else {
                await Task.yield()
            }
            guard !Task.isCancelled, let self else {
                return
            }
            await self.handleAutoRefreshTimerFired(
                generation: generation,
                wasClamped: delay.wasClamped
            )
        }
    }

    private func handleAutoRefreshTimerFired(generation: UInt64, wasClamped: Bool) async {
        var taskToAwait = beginAutoRefreshAttempt(generation: generation, wasClamped: wasClamped)
        while let task = taskToAwait {
            do {
                _ = try await task.value
                finishAutoRefreshAttemptIfCurrent(generation: generation)
                return
            } catch {
                taskToAwait = handleAutoRefreshFailure(generation: generation)
            }
        }
    }

    private func beginAutoRefreshAttempt(
        generation: UInt64,
        wasClamped: Bool
    ) -> Task<AppCheckToken, Error>? {
        stateLock.lock()
        defer { stateLock.unlock() }
        guard !Task.isCancelled,
              autoRefresh.generation == generation,
              _isTokenAutoRefreshEnabled,
              installedProvider != nil,
              let current = cachedToken else {
            return nil
        }
        autoRefresh.task = nil
        if wasClamped {
            scheduleAutoRefreshLocked()
            return nil
        }
        autoRefresh.isAttemptActive = true
        if let existing = activeStandardMints.last?.task {
            return existing
        }
        let needsForce = isValidLocked(current)
        guard let action = try? beginStandardMintLocked(forcingRefresh: needsForce) else {
            autoRefresh.isAttemptActive = false
            return nil
        }
        switch action {
        case .awaitTask(let task):
            return task
        case .cached:
            autoRefresh.isAttemptActive = false
            scheduleAutoRefreshLocked()
            return nil
        }
    }

    private func finishAutoRefreshAttemptIfCurrent(generation: UInt64) {
        stateLock.lock()
        defer { stateLock.unlock() }
        guard autoRefresh.generation == generation else {
            return
        }
        autoRefresh.isAttemptActive = false
        if _isTokenAutoRefreshEnabled && autoRefresh.task == nil {
            scheduleAutoRefreshLocked()
        }
    }

    private func handleAutoRefreshFailure(generation: UInt64) -> Task<AppCheckToken, Error>? {
        stateLock.lock()
        defer { stateLock.unlock() }
        guard !Task.isCancelled,
              autoRefresh.generation == generation,
              _isTokenAutoRefreshEnabled,
              installedProvider != nil,
              cachedToken != nil else {
            return nil
        }
        if let next = activeStandardMints.last?.task {
            return next
        }
        let retrySeconds = autoRefresh.nextRetryDelaySeconds
        autoRefresh.nextRetryDelaySeconds = AppCheckAutoRefreshPolicy.nextRetryDelay(
            after: retrySeconds
        )
        armAutoRefreshLocked(delay: AppCheckAutoRefreshPolicy.clampDelay(retrySeconds))
        return nil
    }
}
