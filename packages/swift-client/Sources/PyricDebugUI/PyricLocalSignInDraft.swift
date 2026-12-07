import Foundation
import PyricFirestore

/// Errors thrown while validating, creating, or switching local sandbox Auth sessions.
public enum PyricLocalSignInError: Error, LocalizedError, Sendable, Equatable {
    case userNotFound(uid: String)
    case invalidCustomClaimsJSON(String)
    case reservedCustomClaim(String)
    case passwordRequiresEmail
    case createUserReturnedInvalidRecord

    public var errorDescription: String? {
        switch self {
        case .userNotFound(let uid):
            return "Sandbox user '\(uid)' could not be restored. Verify the account exists and is enabled."
        case .invalidCustomClaimsJSON(let detail):
            return "Invalid custom claims: \(detail)"
        case .reservedCustomClaim(let key):
            return "Custom claim '\(key)' is reserved by Firebase Auth and cannot be set."
        case .passwordRequiresEmail:
            return "A password requires an email address when creating a local sandbox user."
        case .createUserReturnedInvalidRecord:
            return "Sandbox auth.adminCreateUser did not return a valid user record."
        }
    }
}

/// Parses and validates custom claims input (JSON object or `key=value` lines).
public enum PyricCustomClaimsParser {
    /// Reserved Firebase JWT claim names refused by `auth.adminCreateUser`.
    public static let reservedClaimNames: Set<String> = [
        "acr", "amr", "at_hash", "aud", "auth_time", "azp", "cnf", "c_hash",
        "exp", "iat", "iss", "jti", "nbf", "nonce", "sub", "firebase",
    ]

    /// Validates that no claim key collides with a reserved Firebase Auth JWT claim.
    public static func validateClaims(_ claims: [String: AnySendable]) throws {
        for key in claims.keys.sorted() {
            if reservedClaimNames.contains(key) {
                throw PyricLocalSignInError.reservedCustomClaim(key)
            }
        }
    }

    /// Parses a JSON object string (e.g. `{"role": "admin", "tier": 2}`) into `[String: AnySendable]`.
    public static func parseJSONObject(_ raw: String) throws -> [String: AnySendable] {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return [:]
        }
        guard let data = trimmed.data(using: .utf8) else {
            throw PyricLocalSignInError.invalidCustomClaimsJSON("Input is not valid UTF-8.")
        }
        let decoded: AnySendable
        do {
            decoded = try JSONDecoder().decode(AnySendable.self, from: data)
        } catch {
            throw PyricLocalSignInError.invalidCustomClaimsJSON("Expected a valid JSON object.")
        }
        guard let dict = decoded.dictionaryValue else {
            throw PyricLocalSignInError.invalidCustomClaimsJSON("Custom claims must be a JSON object.")
        }
        try validateClaims(dict)
        return dict
    }

    /// Parses either a JSON object (`{...}`) or newline-delimited `key=value` pairs.
    public static func parseInput(_ raw: String) throws -> [String: AnySendable] {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return [:]
        }
        if trimmed.hasPrefix("{") {
            return try parseJSONObject(trimmed)
        }
        var claims: [String: AnySendable] = [:]
        for rawLine in trimmed.split(whereSeparator: \.isNewline) {
            let line = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
            if line.isEmpty {
                continue
            }
            guard let eqIndex = line.firstIndex(of: "=") else {
                throw PyricLocalSignInError.invalidCustomClaimsJSON(
                    "Expected JSON object or 'key=value' lines; could not parse '\(line)'."
                )
            }
            let key = String(line[..<eqIndex]).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !key.isEmpty else {
                throw PyricLocalSignInError.invalidCustomClaimsJSON(
                    "Claim key cannot be empty in '\(line)'."
                )
            }
            let valueStart = line.index(after: eqIndex)
            let rawValue = String(line[valueStart...]).trimmingCharacters(in: .whitespacesAndNewlines)
            claims[key] = parseScalarOrJSONValue(rawValue)
        }
        try validateClaims(claims)
        return claims
    }

    private static func parseScalarOrJSONValue(_ rawValue: String) -> AnySendable {
        if rawValue == "true" {
            return .bool(true)
        }
        if rawValue == "false" {
            return .bool(false)
        }
        if rawValue == "null" {
            return .null
        }
        if let intVal = Int64(rawValue) {
            return .int(intVal)
        }
        if let doubleVal = Double(rawValue) {
            return .double(doubleVal)
        }
        if rawValue.hasPrefix("[") || rawValue.hasPrefix("{") || rawValue.hasPrefix("\"") {
            if let data = rawValue.data(using: .utf8),
               let parsed = try? JSONDecoder().decode(AnySendable.self, from: data) {
                return parsed
            }
        }
        return .string(rawValue)
    }
}

/// Form draft describing a new local sandbox user to create and sign in.
public struct SandboxUserDraft: Sendable, Equatable {
    public var email: String
    public var displayName: String
    public var password: String
    public var uid: String
    public var tenantId: String
    public var emailVerified: Bool
    public var customClaims: [String: AnySendable]

    public init(
        email: String = "",
        displayName: String = "",
        password: String = "",
        uid: String = "",
        tenantId: String = "",
        emailVerified: Bool = false,
        customClaims: [String: AnySendable] = [:]
    ) {
        self.email = email
        self.displayName = displayName
        self.password = password
        self.uid = uid
        self.tenantId = tenantId
        self.emailVerified = emailVerified
        self.customClaims = customClaims
    }

    /// Validates and builds the `request` dictionary for `auth.adminCreateUser`.
    public func toCreateUserRequest() throws -> [String: AnySendable] {
        try PyricCustomClaimsParser.validateClaims(customClaims)

        let trimmedEmail = email.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedDisplayName = displayName.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedUid = uid.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedTenant = tenantId.trimmingCharacters(in: .whitespacesAndNewlines)

        if !password.isEmpty && trimmedEmail.isEmpty {
            throw PyricLocalSignInError.passwordRequiresEmail
        }

        var request: [String: AnySendable] = [:]
        if !trimmedUid.isEmpty {
            request["uid"] = .string(trimmedUid)
        }
        if !trimmedEmail.isEmpty {
            request["email"] = .string(trimmedEmail)
        }
        if !trimmedDisplayName.isEmpty {
            request["displayName"] = .string(trimmedDisplayName)
        }
        if !password.isEmpty {
            request["password"] = .string(password)
        }
        if !trimmedTenant.isEmpty {
            request["tenantId"] = .string(trimmedTenant)
        }
        if emailVerified {
            request["emailVerified"] = .bool(true)
        }
        if !customClaims.isEmpty {
            request["customClaims"] = .dictionary(customClaims)
        }
        return request
    }
}
