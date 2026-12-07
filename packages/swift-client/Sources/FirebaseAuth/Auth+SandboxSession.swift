import Foundation
import PyricFirestore

extension Auth {
    /// Restores a real sandbox Auth session for `uid` in an explicit tenant scope
    /// (`nil` targets the project-level user pool even when `auth.tenantId` is set).
    public func restoreSession(uid: String, tenantId: String?) async throws -> User? {
        let turn = takeTurn()
        let sendNullTenant = (tenantId == nil && self.tenantId != nil)
        do {
            let res = try await bridgeClient.authRestorePortSession(
                turn: turn,
                uid: uid,
                tenantId: tenantId,
                sendNullTenant: sendNullTenant
            )
            if res.isNull {
                applyUserTransition(nil)
                return nil
            }
            if let user = User.fromWire(auth: self, wire: res) {
                await enrichUserClaimsIfLive(user)
                applyUserTransition(user)
                return user
            }
            return nil
        } catch {
            throw AuthError.from(error: error)
        }
    }
}
