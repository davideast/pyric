import Foundation
import PyricFirestore
import FirebaseAuth

/// Deterministic display representation of a single custom claim entry.
public struct PyricClaimBadge: Identifiable, Sendable, Equatable {
    public let key: String
    public let value: String

    public var id: String { key }

    public init(key: String, value: String) {
        self.key = key
        self.value = value
    }

    public var formatted: String {
        "\(key): \(value)"
    }
}

/// Centralized copy and formatting helpers shared across PyricDebugUI views and Linux tests.
public enum PyricDebugCopy {
    public static let adminBypassSubtitle =
        "Bypasses Firestore and Realtime Database Security Rules"

    public static let emptyDenialsSubtitle =
        "All Firestore and Realtime Database operations evaluated cleanly against Security Rules."

    public static let emptyUsersHint =
        "No sandbox users found. Create a local account below or in Pyric Studio."

    public static let signedOutSessionLabel = "Signed Out"

    /// Standard Firebase JWT/ID-token fields omitted when rendering developer custom claim badges.
    public static let standardTokenClaimKeys: Set<String> = [
        "aud", "auth_time", "email", "email_verified", "exp", "firebase",
        "iat", "iss", "name", "phone_number", "picture", "sub", "user_id",
    ]

    public static func engineDisplayName(for engine: String) -> String {
        switch engine.lowercased() {
        case "firestore":
            return "Firestore"
        case "rtdb", "database":
            return "Realtime Database"
        case "storage":
            return "Cloud Storage"
        default:
            return engine
        }
    }

    public static func proposedDataTitle(for report: RulesDenialReport) -> String {
        if report.isRtdb {
            return "Proposed Value (newData)"
        }
        return "Proposed Data (request.resource.data)"
    }

    public static func proposedValueTitle(for report: RulesDenialReport) -> String {
        if report.isRtdb {
            return "Proposed Value (newData)"
        }
        return "Proposed Value"
    }

    public static func existingDataTitle(for report: RulesDenialReport) -> String {
        if report.isRtdb {
            return "Existing Data (data)"
        }
        return "Existing Data (resource.data)"
    }

    public static func userPrimaryLabel(for user: SandboxUserRecord) -> String {
        if let name = user.displayName, !name.isEmpty {
            return name
        }
        if let email = user.email, !email.isEmpty {
            return email
        }
        return user.uid
    }

    public static func userInitials(for user: SandboxUserRecord) -> String {
        userInitials(displayName: user.displayName, email: user.email, uid: user.uid)
    }

    public static func userInitials(displayName: String?, email: String?, uid: String) -> String {
        if let name = displayName, let first = name.first {
            return String(first).uppercased()
        }
        if let email = email, let first = email.first {
            return String(first).uppercased()
        }
        return String(uid.prefix(2)).uppercased()
    }

    public static func sessionPrimaryLabel(for user: User?) -> String {
        guard let user else {
            return signedOutSessionLabel
        }
        if let displayName = user.displayName, !displayName.isEmpty {
            return displayName
        }
        if let email = user.email, !email.isEmpty {
            return email
        }
        return user.uid
    }

    public static func lensDisplayTitle(
        for lens: AuthLens,
        users: [SandboxUserRecord],
        currentUser: User? = nil
    ) -> String {
        switch lens {
        case .admin:
            return "ADMIN"
        case .anon:
            return "ANONYMOUS"
        case .appSession:
            return "APP SESSION"
        case .custom:
            return "CUSTOM"
        case .asUser(let uid, let tenant, _):
            if let user = users.first(where: { $0.uid == uid }) {
                if let email = user.email, !email.isEmpty {
                    return email
                }
                if let displayName = user.displayName, !displayName.isEmpty {
                    return displayName
                }
            }
            if let currentUser, currentUser.uid == uid {
                if let email = currentUser.email, !email.isEmpty {
                    return email
                }
                if let displayName = currentUser.displayName, !displayName.isEmpty {
                    return displayName
                }
            }
            if let tenant, !tenant.isEmpty {
                return "\(uid) (\(tenant))"
            }
            return uid
        }
    }

    public static func sortedClaimBadges(
        for claims: [String: AnySendable],
        excludingStandardClaims: Bool = false,
        limit: Int? = nil
    ) -> [PyricClaimBadge] {
        let sortedKeys = claims.keys.sorted().filter { key in
            if excludingStandardClaims {
                return !standardTokenClaimKeys.contains(key)
            }
            return true
        }
        let selectedKeys: [String]
        if let limit, limit >= 0 {
            selectedKeys = Array(sortedKeys.prefix(limit))
        } else {
            selectedKeys = sortedKeys
        }
        return selectedKeys.compactMap { key in
            guard let val = claims[key] else { return nil }
            return PyricClaimBadge(key: key, value: formatClaimValue(val))
        }
    }

    private static func formatClaimValue(_ value: AnySendable) -> String {
        switch value {
        case .string(let text):
            return text
        case .bool(let flag):
            return flag ? "true" : "false"
        case .int(let number):
            return String(number)
        case .double(let number):
            return String(number)
        case .null:
            return "null"
        case .array, .dictionary:
            return value.description
        }
    }

    public static func filterUsers(
        _ users: [SandboxUserRecord],
        matching query: String
    ) -> [SandboxUserRecord] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return users
        }
        return users.filter { user in
            if let email = user.email, email.localizedCaseInsensitiveContains(trimmed) {
                return true
            }
            if let displayName = user.displayName, displayName.localizedCaseInsensitiveContains(trimmed) {
                return true
            }
            if user.uid.localizedCaseInsensitiveContains(trimmed) {
                return true
            }
            if let tenant = user.tenantId, tenant.localizedCaseInsensitiveContains(trimmed) {
                return true
            }
            for (key, value) in user.customClaims {
                if key.localizedCaseInsensitiveContains(trimmed)
                    || value.description.localizedCaseInsensitiveContains(trimmed) {
                    return true
                }
            }
            return false
        }
    }
}
