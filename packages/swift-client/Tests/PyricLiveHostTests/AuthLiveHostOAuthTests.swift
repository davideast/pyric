import Foundation
import Testing
@testable import PyricFirestore
import FirebaseAuth

extension AuthLiveHostConformanceTests {
    @Test("auth-swift#55..58: GoogleAuthProvider, OAuthProvider, and Auth.signIn(with:) async and completion over live host")
    func oauthProvidersAndSignInWithCredentialConformance() async throws {
        guard let (host, port) = try liveHostEndpoint() else {
            return
        }

        let app = makeLiveApp(prefix: "auth-oauth", host: host, port: port)
        let auth = Auth.auth(app: app)
        let firestore = Firestore.firestore(app: app)
        let tag = UUID().uuidString.lowercased()

        // auth-swift#55: GoogleAuthProvider.credential(withIDToken:accessToken:)
        let googleCred = GoogleAuthProvider.credential(
            withIDToken: "google-id-tok-\(tag)",
            accessToken: "google-access-tok-\(tag)"
        )
        #expect(googleCred.provider == "google.com")
        let googleOAuth = try #require(googleCred as? OAuthCredential)
        #expect(googleOAuth.idToken == "google-id-tok-\(tag)")
        #expect(googleOAuth.accessToken == "google-access-tok-\(tag)")

        // auth-swift#57: Auth.signIn(with:) async against live Pyric host with staged Google identity
        let googleUid = "google-uid-\(tag)"
        let googleEmail = "google-\(tag)@example.test"
        let googlePhoto = try #require(URL(string: "https://example.test/avatars/google-user.png"))
        try await auth.stageSignInResult(
            providerID: GoogleAuthProvider.providerID,
            uid: googleUid,
            email: googleEmail,
            displayName: "Alan Turing",
            photoURL: googlePhoto,
            isEmailVerified: true,
            customClaims: ["role": .string("cryptanalysis")]
        )

        let googleFirst = try await auth.signIn(with: googleCred)
        #expect(googleFirst.user.uid == googleUid)
        #expect(googleFirst.user.email == googleEmail)
        #expect(googleFirst.user.displayName == "Alan Turing")
        #expect(googleFirst.user.photoURL == googlePhoto)
        #expect(googleFirst.user.isEmailVerified == true)
        #expect(googleFirst.additionalUserInfo?.providerID == "google.com")
        #expect(googleFirst.additionalUserInfo?.isNewUser == true)
        #expect(auth.currentUser?.uid == googleUid)
        #expect(googleFirst.user.claims["role"]?.stringValue == "cryptanalysis")
        #expect(googleFirst.user.claims["firebase"]?.dictionaryValue?["sign_in_provider"]?.stringValue == "google.com")

        // Authenticated Google user passes live Firestore owner + custom-claim rules immediately
        try await firestore.document("users/\(googleUid)").setData(["provider": "google.com"])
        try await firestore.document("role_items/cryptanalysis/items/enigma").setData(["solved": true])
        let solvedSnap = try await firestore.document("role_items/cryptanalysis/items/enigma").getDocument()
        #expect(solvedSnap.data()?["solved"] as? Bool == true)

        // Re-signing in the same Google account marks isNewUser == false
        try auth.signOut()
        try await auth.stageSignInResult(
            providerID: GoogleAuthProvider.providerID,
            uid: googleUid,
            email: googleEmail,
            displayName: "Alan Turing",
            photoURL: googlePhoto,
            isEmailVerified: true
        )
        let googleRepeat = try await auth.signIn(with: googleCred)
        #expect(googleRepeat.user.uid == googleUid)
        #expect(googleRepeat.additionalUserInfo?.isNewUser == false)

        // auth-swift#56 & auth-swift#58: OAuthProvider.credential(...) + Auth.signIn(with:completion:) callback
        try auth.signOut()
        let appleCred = OAuthProvider.credential(
            withProviderID: "apple.com",
            idToken: "apple-id-tok-\(tag)",
            rawNonce: "raw-nonce-\(tag)",
            accessToken: "apple-acc-tok-\(tag)"
        )
        #expect(appleCred.provider == "apple.com")
        #expect(appleCred.idToken == "apple-id-tok-\(tag)")
        #expect(appleCred.rawNonce == "raw-nonce-\(tag)")
        #expect(appleCred.accessToken == "apple-acc-tok-\(tag)")

        let appleUid = "apple-uid-\(tag)"
        let appleEmail = "apple-\(tag)@privaterelay.example.test"
        try await auth.stageSignInResult(
            providerID: "apple.com",
            uid: appleUid,
            email: appleEmail,
            displayName: "Joan Clarke",
            isEmailVerified: true
        )

        let appleResult = try await awaitCompletion { done in
            auth.signIn(with: appleCred, completion: done)
        }
        #expect(appleResult.user.uid == appleUid)
        #expect(appleResult.user.email == appleEmail)
        #expect(appleResult.user.displayName == "Joan Clarke")
        #expect(appleResult.additionalUserInfo?.providerID == "apple.com")
        #expect(appleResult.additionalUserInfo?.isNewUser == true)
        #expect(auth.currentUser?.uid == appleUid)

        // Staged sign-in is consumed one-shot: a second un-staged call fails with .noMockConfigured
        let consumedErr = await expectAuthError {
            _ = try await auth.signIn(with: appleCred)
        }
        #expect(consumedErr?.code == .noMockConfigured)

        await app.disconnectSharedBridge()
    }
}
