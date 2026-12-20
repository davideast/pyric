import Foundation

extension Notification.Name {
    /// Posted to `NotificationCenter.default` whenever a Firebase App Check token is refreshed.
    public static let AppCheckTokenDidChange = Notification.Name(
        "FIRAppCheckAppCheckTokenDidChangeNotification"
    )
}

/// Convenience constant matching Objective-C `FIRAppCheckAppCheckTokenDidChangeNotification`.
public let AppCheckTokenDidChangeNotification = Notification.Name.AppCheckTokenDidChange

/// `userInfo` key for the refreshed JWT string in `Notification.Name.AppCheckTokenDidChange`.
public let AppCheckTokenNotificationKey = "FIRAppCheckTokenNotificationKey"

/// `userInfo` key for `FirebaseApp.name` in `Notification.Name.AppCheckTokenDidChange`.
public let AppCheckAppNameNotificationKey = "FIRAppCheckAppNameNotificationKey"
