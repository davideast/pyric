// swift-tools-version: 6.0
import PackageDescription

var products: [Product] = [
    .library(
        name: "PyricFirestore",
        targets: ["PyricFirestore"]
    ),
    .library(
        name: "FirebaseAuth",
        targets: ["FirebaseAuth"]
    ),
    .library(
        name: "PyricDatabase",
        targets: ["PyricDatabase"]
    ),
    .library(
        name: "PyricAppCheck",
        targets: ["PyricAppCheck"]
    ),
    .library(
        name: "PyricStorage",
        targets: ["PyricStorage"]
    ),
    .library(
        name: "PyricAI",
        targets: ["PyricAI"]
    ),
    .library(
        name: "PyricFunctions",
        targets: ["PyricFunctions"]
    ),
    .library(
        name: "PyricMessaging",
        targets: ["PyricMessaging"]
    ),
    .library(
        name: "PyricCrashlytics",
        targets: ["PyricCrashlytics"]
    ),
    .library(
        name: "PyricDebugUI",
        targets: ["PyricDebugUI"]
    ),
    // Upstream firebase-ios-sdk matching module products
    .library(
        name: "FirebaseCore",
        targets: ["FirebaseCore"]
    ),
    .library(
        name: "FirebaseFirestore",
        targets: ["FirebaseFirestore"]
    ),
    .library(
        name: "FirebaseDatabase",
        targets: ["FirebaseDatabase"]
    ),
    .library(
        name: "FirebaseAppCheck",
        targets: ["FirebaseAppCheck"]
    ),
    .library(
        name: "FirebaseStorage",
        targets: ["FirebaseStorage"]
    ),
    .library(
        name: "FirebaseAI",
        targets: ["FirebaseAI"]
    ),
    .library(
        name: "FirebaseFunctions",
        targets: ["FirebaseFunctions"]
    ),
    .library(
        name: "FirebaseMessaging",
        targets: ["FirebaseMessaging"]
    ),
    .library(
        name: "FirebaseCrashlytics",
        targets: ["FirebaseCrashlytics"]
    ),
]

var targets: [Target] = [
    .target(
        name: "PyricFirestore",
        dependencies: []
    ),
    .target(
        name: "FirebaseAuth",
        dependencies: ["PyricFirestore"]
    ),
    .target(
        name: "PyricDatabase",
        dependencies: ["PyricFirestore", "FirebaseAuth"],
        path: "Sources/PyricDatabase"
    ),
    .target(
        name: "PyricAppCheck",
        dependencies: ["PyricFirestore"],
        path: "Sources/PyricAppCheck"
    ),
    .target(
        name: "PyricStorage",
        dependencies: ["PyricFirestore"],
        path: "Sources/PyricStorage"
    ),
    .target(
        name: "PyricAI",
        dependencies: ["PyricFirestore", "PyricAppCheck"],
        path: "Sources/PyricAI"
    ),
    .target(
        name: "PyricFunctions",
        dependencies: ["PyricFirestore", "FirebaseAuth", "PyricAppCheck"],
        path: "Sources/PyricFunctions"
    ),
    .target(
        name: "PyricMessaging",
        dependencies: ["PyricFirestore"],
        path: "Sources/PyricMessaging"
    ),
    .target(
        name: "PyricCrashlytics",
        dependencies: ["PyricFirestore", "PyricAppCheck"],
        path: "Sources/PyricCrashlytics"
    ),
    // Thin upstream firebase-ios-sdk matching re-export targets
    .target(
        name: "FirebaseCore",
        dependencies: ["PyricFirestore"],
        path: "Sources/FirebaseCore"
    ),
    .target(
        name: "FirebaseFirestore",
        dependencies: ["PyricFirestore"],
        path: "Sources/FirebaseFirestore"
    ),
    .target(
        name: "FirebaseDatabase",
        dependencies: ["PyricDatabase"],
        path: "Sources/FirebaseDatabase"
    ),
    .target(
        name: "FirebaseAppCheck",
        dependencies: ["PyricAppCheck"],
        path: "Sources/FirebaseAppCheck"
    ),
    .target(
        name: "FirebaseStorage",
        dependencies: ["PyricStorage"],
        path: "Sources/FirebaseStorage"
    ),
    .target(
        name: "FirebaseAI",
        dependencies: ["PyricAI"],
        path: "Sources/FirebaseAI"
    ),
    .target(
        name: "FirebaseFunctions",
        dependencies: ["PyricFunctions"],
        path: "Sources/FirebaseFunctions"
    ),
    .target(
        name: "FirebaseMessaging",
        dependencies: ["PyricMessaging"],
        path: "Sources/FirebaseMessaging"
    ),
    .target(
        name: "FirebaseCrashlytics",
        dependencies: ["PyricCrashlytics"],
        path: "Sources/FirebaseCrashlytics"
    ),
    .testTarget(
        name: "FirebaseParityTests",
        dependencies: [
            "FirebaseCore",
            "FirebaseAuth",
            "FirebaseFirestore",
            "FirebaseDatabase",
            "FirebaseAppCheck",
            "FirebaseStorage",
            "FirebaseAI",
            "FirebaseFunctions",
            "FirebaseMessaging",
            "FirebaseCrashlytics",
        ],
        path: "Tests/FirebaseParityTests"
    ),
    .testTarget(
        name: "PyricLiveHostTests",
        dependencies: ["PyricFirestore", "FirebaseAuth", "PyricDatabase"],
        path: "Tests/PyricLiveHostTests"
    ),
    .testTarget(
        name: "PyricAppCheckTests",
        dependencies: ["PyricAppCheck", "PyricFirestore", "FirebaseAuth", "PyricDatabase"],
        path: "Tests/PyricAppCheckTests"
    ),
    .testTarget(
        name: "PyricStorageTests",
        dependencies: ["PyricStorage", "PyricFirestore", "FirebaseAuth", "PyricDatabase", "PyricAppCheck"],
        path: "Tests/PyricStorageTests"
    ),
    .testTarget(
        name: "PyricAITests",
        dependencies: ["PyricAI", "PyricFirestore", "PyricAppCheck", "FirebaseAuth", "PyricDatabase"],
        path: "Tests/PyricAITests"
    ),
    .testTarget(
        name: "PyricFunctionsTests",
        dependencies: ["PyricFunctions", "PyricFirestore", "FirebaseAuth", "PyricAppCheck"],
        path: "Tests/PyricFunctionsTests"
    ),
    .testTarget(
        name: "PyricMessagingTests",
        dependencies: ["PyricMessaging", "PyricFirestore", "FirebaseAuth", "PyricAppCheck"],
        path: "Tests/PyricMessagingTests"
    ),
    .testTarget(
        name: "PyricCrashlyticsTests",
        dependencies: ["PyricCrashlytics", "PyricFirestore", "FirebaseAuth", "PyricAppCheck"],
        path: "Tests/PyricCrashlyticsTests"
    ),
]

#if os(Linux)
let debugUISourceExcludes: [String] = [
    "PyricDebugManager.swift",
    "PyricDebugOverlayModifier.swift",
    "PyricDebugPillView.swift",
    "PyricDebugSheetView.swift",
    "PyricLocalSignInSheet.swift",
    "RulesDenialCardView.swift",
]
let debugUITestExcludes: [String] = [
    "Fixtures",
    "ChallengerM4StressTests.swift",
    "PyricDebugManagerTests.swift",
    "RemoteLensSyncTests.swift",
]
#else
let debugUISourceExcludes: [String] = []
let debugUITestExcludes: [String] = ["Fixtures"]
#endif

targets.append(contentsOf: [
    .target(
        name: "PyricDebugUI",
        dependencies: ["PyricFirestore", "FirebaseAuth"],
        path: "Sources/PyricDebugUI",
        exclude: debugUISourceExcludes
    ),
    .testTarget(
        name: "PyricDebugUITests",
        dependencies: ["PyricDebugUI", "PyricFirestore", "FirebaseAuth", "PyricDatabase"],
        path: "Tests/PyricDebugUITests",
        // Captured wire envelopes, read from disk by path.
        exclude: debugUITestExcludes
    ),
])

#if !os(Linux)
targets.append(contentsOf: [
    .testTarget(
        name: "PyricFirestoreTests",
        // PyricDatabase lets the reconnect tests drive `.info/connected`
        // on the fake reconnecting bridge kept in this target.
        dependencies: ["PyricFirestore", "FirebaseAuth", "PyricDatabase"]
    ),
    .testTarget(
        name: "PyricAuthTests",
        dependencies: ["FirebaseAuth", "PyricFirestore"]
    ),
    .testTarget(
        name: "PyricDatabaseTests",
        dependencies: ["PyricDatabase", "PyricFirestore", "FirebaseAuth"],
        path: "Tests/PyricDatabaseTests"
    ),
])
#endif

let package = Package(
    name: "PyricFirestore",
    platforms: [
        .macOS(.v13),
        .iOS(.v16)
    ],
    products: products,
    dependencies: [],
    targets: targets
)
