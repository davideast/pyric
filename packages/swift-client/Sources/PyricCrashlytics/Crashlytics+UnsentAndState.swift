import Foundation
import PyricAppCheck
import PyricFirestore

extension Crashlytics {
    // MARK: - Previous Crash & Data Collection Controls

    /// Returns whether the application crashed during the previous execution.
    public func didCrashDuringPreviousExecution() -> Bool {
        stateLock.withLock { _didPreviouslyCrash }
    }

    /// Sandbox-testing helper that toggles the local `didCrashDuringPreviousExecution()` flag
    /// without terminating the process, allowing apps and debug menus to exercise post-crash
    /// recovery flows against a local Pyric sandbox.
    public func simulatePreviousCrashForTesting(_ didCrash: Bool = true) {
        stateLock.withLock {
            guard !_isDisposed else { return }
            _didPreviouslyCrash = didCrash
            _didCrashGeneration &+= 1
        }
    }

    /// Enables or disables automatic Crashlytics report collection.
    public func setCrashlyticsCollectionEnabled(_ enabled: Bool) {
        applyCollectionEnabled(enabled)
    }

    /// Enables, disables, or resets (`nil`) the Crashlytics collection override.
    public func setCrashlyticsCollectionEnabled(_ enabled: Bool?) {
        applyCollectionEnabled(enabled)
    }

    /// Indicates whether automatic Crashlytics data collection is currently enabled.
    public func isCrashlyticsCollectionEnabled() -> Bool {
        stateLock.withLock { resolveCollectionEnabledLocked() }
    }

    // MARK: - Unsent Reports & Synchronization

    /// Checks whether unsent crash or non-fatal reports are queued on the Crashlytics broker.
    public func checkForUnsentReports() async -> Bool {
        do {
            let job = try enqueueCheckForUnsentReportsTask()
            return try await job.value
        } catch {
            return false
        }
    }

    /// Completion-handler overload of `checkForUnsentReports()`.
    /// Enqueues synchronously onto the FIFO queue before returning and invokes `completion` asynchronously.
    public func checkForUnsentReports(completion: @escaping @Sendable (Bool) -> Void) {
        let job: Task<Bool, any Error>
        do {
            job = try enqueueCheckForUnsentReportsTask()
        } catch {
            Task { completion(false) }
            return
        }
        Task {
            let hasUnsent = (try? await job.value) ?? false
            withExtendedLifetime(self) {
                completion(hasUnsent)
            }
        }
    }

    /// Checks for unsent reports and returns the newest unsent `CrashlyticsReport` for annotation, or `nil` if none exist.
    public func checkAndUpdateUnsentReports() async -> CrashlyticsReport? {
        do {
            let job = try enqueueCheckAndUpdateUnsentReportsTask()
            return try await job.value
        } catch {
            return nil
        }
    }

    /// Completion-handler overload of `checkAndUpdateUnsentReports()`.
    /// Enqueues synchronously onto the FIFO queue before returning and invokes `completion` asynchronously.
    public func checkAndUpdateUnsentReports(completion: @escaping @Sendable (CrashlyticsReport?) -> Void) {
        let job: Task<CrashlyticsReport?, any Error>
        do {
            job = try enqueueCheckAndUpdateUnsentReportsTask()
        } catch {
            Task { completion(nil) }
            return
        }
        Task {
            let report = (try? await job.value) ?? nil
            withExtendedLifetime(self) {
                completion(report)
            }
        }
    }

    /// Enqueues any unsent reports to be promoted and flushed on the Crashlytics broker.
    public func sendUnsentReports() {
        enqueueFireAndForgetOp(method: "crashlytics.sendUnsentReports", params: baseParams())
    }

    /// Deletes any unsent reports queued on the Crashlytics broker.
    public func deleteUnsentReports() {
        enqueueFireAndForgetOp(method: "crashlytics.deleteUnsentReports", params: baseParams())
    }

    /// Drains all enqueued Crashlytics operations and flushes pending reports on the broker.
    public func flush() async throws {
        do {
            let job = try enqueueFlushTask()
            try await job.value
        } catch {
            throw CrashlyticsError.from(error)
        }
    }

    /// Completion-handler overload of `flush()`.
    /// Enqueues synchronously onto the FIFO queue before returning and invokes `completion` asynchronously.
    public func flush(completion: @escaping @Sendable ((any Error)?) -> Void) {
        let job: Task<Void, any Error>
        do {
            job = try enqueueFlushTask()
        } catch {
            let mapped = CrashlyticsError.from(error)
            Task { completion(mapped) }
            return
        }
        Task {
            let outcome: (any Error)?
            do {
                try await job.value
                outcome = nil
            } catch {
                outcome = CrashlyticsError.from(error)
            }
            withExtendedLifetime(self) {
                completion(outcome)
            }
        }
    }

    /// Reads the authoritative per-app Crashlytics sandbox state after draining prior FIFO operations.
    public func getState() async throws -> CrashlyticsStateSnapshot {
        let params = baseParams()
        do {
            let job: Task<CrashlyticsStateSnapshot, any Error> = try stateLock.withLock {
                let expectedGeneration = _didCrashGeneration
                return try serialQueue.enqueueTask { [weak self] in
                    guard let self else {
                        throw CrashlyticsError(code: .cancelled, message: "Crashlytics instance deallocated.")
                    }
                    let raw = try await self.dispatchOp(method: "crashlytics.getState", params: params)
                    let decoded = try CrashlyticsStateSnapshot.fromWire(raw)
                    self.syncDidCrashFlag(
                        decoded.didCrashOnPreviousExecution,
                        ifGeneration: expectedGeneration
                    )
                    return decoded
                }
            }
            return try await job.value
        } catch {
            throw CrashlyticsError.from(error)
        }
    }

    // MARK: - Package Plumbing

    package var isDisposedState: Bool {
        stateLock.withLock { _isDisposed }
    }

    package func applyCollectionEnabled(_ enabled: Bool?) {
        var params = baseParams()
        if let enabled {
            params["enabled"] = .bool(enabled)
        } else {
            params["enabled"] = .null
        }
        let wireParams = params
        stateLock.withLock {
            guard !_isDisposed else { return }
            _collectionOverride = enabled
            enqueueFireAndForgetOp(method: "crashlytics.setCollectionEnabled", params: wireParams)
        }
    }

    /// Reads `FirebaseCrashlyticsCollectionEnabled` from `bundle`, matching upstream
    /// `FIRCLSDataCollectionArbiter` (`Bool`, `NSNumber.boolValue`, `NSString.boolValue`),
    /// and defaults to `true` when absent or of another type.
    package static func defaultCollectionEnabled(in bundle: Bundle = .main) -> Bool {
        let raw = bundle.object(forInfoDictionaryKey: collectionEnabledInfoPlistKey)
        if let boolValue = raw as? Bool {
            return boolValue
        }
        if let numberValue = raw as? NSNumber {
            return numberValue.boolValue
        }
        if let stringValue = raw as? String {
            return (stringValue as NSString).boolValue
        }
        if let nsStringValue = raw as? NSString {
            return nsStringValue.boolValue
        }
        return true
    }

    package func resolveCollectionEnabledLocked() -> Bool {
        if let explicit = _collectionOverride {
            return explicit
        }
        return Self.defaultCollectionEnabled(in: infoBundle)
    }

    package func syncDidCrashFlag(_ remoteDidCrash: Bool, ifGeneration expectedGeneration: UInt64? = nil) {
        stateLock.withLock {
            if let expectedGeneration {
                guard _didCrashGeneration == expectedGeneration else { return }
                _didPreviouslyCrash = remoteDidCrash
                return
            }
            _didPreviouslyCrash = remoteDidCrash
            _didCrashGeneration &+= 1
        }
    }

    package func baseParams() -> [String: AnySendable] {
        var params: [String: AnySendable] = [:]
        if let wireAppID {
            params["appId"] = .string(wireAppID)
        }
        return params
    }

    package func enqueueUnsentReportLog(
        _ msg: String,
        timestampMs: Int64,
        reportID: String
    ) -> Bool {
        var params = baseParams()
        params["message"] = .string(msg)
        params["timestampMs"] = .int(timestampMs)
        params["reportId"] = .string(reportID)
        return enqueueFireAndForgetOp(method: "crashlytics.log", params: params)
    }

    package func enqueueUnsentReportCustomKeys(
        _ keys: [String: AnySendable],
        reportID: String
    ) -> Bool {
        var params = baseParams()
        params["keys"] = .dictionary(keys)
        params["reportId"] = .string(reportID)
        return enqueueFireAndForgetOp(method: "crashlytics.setCustomKeys", params: params)
    }

    package func enqueueUnsentReportUserID(_ userID: String?, reportID: String) -> Bool {
        var params = baseParams()
        params["userId"] = .string(userID ?? "")
        params["reportId"] = .string(reportID)
        return enqueueFireAndForgetOp(method: "crashlytics.setUserId", params: params)
    }

    @discardableResult
    package func enqueueFireAndForgetOp(method: String, params: [String: AnySendable]) -> Bool {
        serialQueue.enqueueFireAndForget { [weak self] in
            guard let self else { return }
            _ = try? await self.dispatchOp(method: method, params: params)
        }
    }

    private func enqueueCheckForUnsentReportsTask() throws -> Task<Bool, any Error> {
        let params = baseParams()
        return try serialQueue.enqueueTask { [weak self] in
            guard let self else { return false }
            let res = try await self.dispatchOp(method: "crashlytics.checkForUnsentReports", params: params)
            return res.dictionaryValue?["hasUnsentReports"]?.boolValue ?? false
        }
    }

    private func enqueueCheckAndUpdateUnsentReportsTask() throws -> Task<CrashlyticsReport?, any Error> {
        let params = baseParams()
        return try stateLock.withLock {
            let expectedGeneration = _didCrashGeneration
            return try serialQueue.enqueueTask { [weak self] in
                guard let self else { return nil }
                let checkRes = try await self.dispatchOp(method: "crashlytics.checkForUnsentReports", params: params)
                guard checkRes.dictionaryValue?["hasUnsentReports"]?.boolValue == true else {
                    return nil
                }
                let stateRaw = try await self.dispatchOp(method: "crashlytics.getState", params: params)
                let snapshot = try CrashlyticsStateSnapshot.fromWire(stateRaw)
                self.syncDidCrashFlag(
                    snapshot.didCrashOnPreviousExecution,
                    ifGeneration: expectedGeneration
                )
                guard let newest = Self.selectNewestUnsentReport(snapshot.unsentReports) else {
                    return nil
                }
                let createdDate = Date(timeIntervalSince1970: Double(newest.timestampMs) / 1000.0)
                return CrashlyticsReport(
                    reportID: newest.reportID,
                    dateCreated: createdDate,
                    hasCrash: newest.fatal,
                    owner: self
                )
            }
        }
    }

    private func enqueueFlushTask() throws -> Task<Void, any Error> {
        let params = baseParams()
        return try serialQueue.enqueueTask { [weak self] in
            guard let self else {
                throw CrashlyticsError(code: .cancelled, message: "Crashlytics instance deallocated.")
            }
            _ = try await self.dispatchOp(method: "crashlytics.flush", params: params)
        }
    }

    private static func selectNewestUnsentReport(
        _ reports: [CrashlyticsRecordedReport]
    ) -> CrashlyticsRecordedReport? {
        guard var newest = reports.first else {
            return nil
        }
        for candidate in reports.dropFirst() where candidate.timestampMs >= newest.timestampMs {
            newest = candidate
        }
        return newest
    }

    package func dispatchOp(method: String, params: [String: AnySendable]) async throws -> AnySendable {
        let client = stateLock.withLock { _bridgeClient }
        return try await client.opWithAppCheck(
            app: app,
            method: method,
            params: params
        )
    }
}
