import Foundation
import PyricFirestore

/// Result of an ID token retrieval containing token string and token claims metadata.
public struct AuthTokenResult: @unchecked Sendable, Equatable {
    public let token: String
    public let expirationDate: Date
    public let authDate: Date
    public let issuedAtDate: Date
    public let signInProvider: String?
    /// Decoded JWT claims matching `FirebaseAuth.AuthTokenResult.claims` (`[String: Any]`).
    public let claims: [String: Any]
    /// Typed `Sendable` representation of `claims` for Swift 6 strict-concurrency callers.
    public let sendableClaims: [String: AnySendable]

    public init(
        token: String,
        expirationDate: Date,
        authDate: Date,
        issuedAtDate: Date,
        signInProvider: String? = nil,
        claims: [String: Any] = [:]
    ) {
        let normalizedSendable = claims.mapValues { AnySendable.from($0) }
        self.token = token
        self.expirationDate = expirationDate
        self.authDate = authDate
        self.issuedAtDate = issuedAtDate
        self.signInProvider = signInProvider
        self.sendableClaims = normalizedSendable
        self.claims = Self.nativeClaims(from: normalizedSendable)
    }

    public init(
        token: String,
        expirationDate: Date,
        authDate: Date,
        issuedAtDate: Date,
        signInProvider: String? = nil,
        sendableClaims: [String: AnySendable]
    ) {
        self.token = token
        self.expirationDate = expirationDate
        self.authDate = authDate
        self.issuedAtDate = issuedAtDate
        self.signInProvider = signInProvider
        self.sendableClaims = sendableClaims
        self.claims = Self.nativeClaims(from: sendableClaims)
    }

    public static func == (lhs: AuthTokenResult, rhs: AuthTokenResult) -> Bool {
        lhs.token == rhs.token
            && lhs.expirationDate == rhs.expirationDate
            && lhs.authDate == rhs.authDate
            && lhs.issuedAtDate == rhs.issuedAtDate
            && lhs.signInProvider == rhs.signInProvider
            && lhs.sendableClaims == rhs.sendableClaims
    }

    public static func fromWire(_ wire: [String: AnySendable]) -> AuthTokenResult {
        let token = wire["token"]?.stringValue ?? ""
        let signInProvider = wire["signInProvider"]?.stringValue
        let claims = wire["claims"]?.dictionaryValue ?? [:]

        let expStr = wire["expirationTime"]?.stringValue
        let authStr = wire["authTime"]?.stringValue
        let iatStr = wire["issuedAtTime"]?.stringValue

        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]

        let fallbackFormatter = ISO8601DateFormatter()

        func parseDate(_ str: String?) -> Date {
            guard let str else { return Date() }
            if let d = formatter.date(from: str) { return d }
            if let d = fallbackFormatter.date(from: str) { return d }
            return Date()
        }

        return AuthTokenResult(
            token: token,
            expirationDate: parseDate(expStr),
            authDate: parseDate(authStr),
            issuedAtDate: parseDate(iatStr),
            signInProvider: signInProvider,
            sendableClaims: claims
        )
    }

    private static func nativeClaims(from sendable: [String: AnySendable]) -> [String: Any] {
        var result: [String: Any] = [:]
        result.reserveCapacity(sendable.count)
        for (key, value) in sendable {
            result[key] = nativeClaimValue(from: value)
        }
        return result
    }

    private static func nativeClaimValue(from value: AnySendable) -> Any {
        switch value {
        case .null:
            return NSNull()
        case .bool(let flag):
            return flag
        case .int(let integer):
            if let nativeInt = Int(exactly: integer) {
                return nativeInt
            }
            return integer
        case .double(let floating):
            return floating
        case .string(let text):
            return text
        case .array(let items):
            return items.map { nativeClaimValue(from: $0) }
        case .dictionary(let entries):
            return nativeClaims(from: entries)
        }
    }
}
