import Foundation

/// An object representing a Firebase App Check token, mirroring `FIRAppCheckToken` (`AppCheckToken`).
public final class AppCheckToken: NSObject, @unchecked Sendable {
    /// A Firebase App Check JWT string.
    public let token: String

    /// The App Check token's expiration date in the device's local time.
    public let expirationDate: Date

    /// Expiration timestamp in epoch milliseconds, clamped to `Int64` bounds.
    public var expireTimeMillis: Int64 {
        Self.clampEpochMillis(expirationDate.timeIntervalSince1970 * 1000.0)
    }

    static func clampEpochMillis(_ millis: Double) -> Int64 {
        let rounded = millis.rounded()
        if rounded.isNaN {
            return 0
        }
        if rounded >= Double(Int64.max) {
            return Int64.max
        }
        if rounded <= Double(Int64.min) {
            return Int64.min
        }
        return Int64(rounded)
    }

    public init(token: String, expirationDate: Date) {
        self.token = token
        self.expirationDate = expirationDate
        super.init()
    }

    public convenience init(token: String, expireTimeMillis: Int64) {
        self.init(
            token: token,
            expirationDate: Date(timeIntervalSince1970: TimeInterval(expireTimeMillis) / 1000.0)
        )
    }

    public override func isEqual(_ object: Any?) -> Bool {
        guard let other = object as? AppCheckToken else {
            return false
        }
        return token == other.token && expirationDate == other.expirationDate
    }

    public override var hash: Int {
        var hasher = Hasher()
        hasher.combine(token)
        hasher.combine(expirationDate)
        return hasher.finalize()
    }
}
