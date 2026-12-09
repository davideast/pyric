@file:Suppress("DEPRECATION")

package dev.pyric.smoke.consumer

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.credentials.CredentialManager
import com.google.android.gms.auth.api.signin.GoogleSignIn
import com.google.android.gms.tasks.Tasks
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.google.firebase.ai.FirebaseAI
import com.google.firebase.appcheck.FirebaseAppCheck
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.crashlytics.FirebaseCrashlytics
import com.google.firebase.database.FirebaseDatabase
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.storage.FirebaseStorage
import dev.pyric.debug.PyricDebugController
import dev.pyric.debug.model.PyricCustomClaimsParser
import dev.pyric.debug.model.SandboxUserDraft
import dev.pyric.debug.ui.PyricDebugBottomSheet
import dev.pyric.debug.ui.PyricDebugOverlay
import dev.pyric.debug.ui.PyricLocalSignInSheet
import dev.pyric.debug.ui.PyricSignInPicker
import kotlinx.coroutines.tasks.await

class SmokeActivity : ComponentActivity() {

    private lateinit var debugController: PyricDebugController

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val options = FirebaseOptions.Builder()
            .setProjectId("pyric-smoke-project")
            .setApiKey("smoke-api-key")
            .setApplicationId("1:1234567890:android:abcdef123456")
            .setDatabaseUrl("https://pyric-smoke-project.firebaseio.com")
            .setStorageBucket("pyric-smoke-project.appspot.com")
            .build()

        val app = if (FirebaseApp.getApps(this).isEmpty()) {
            FirebaseApp.initializeApp(this, options)
        } else {
            FirebaseApp.getInstance()
        }
        app.useEmulator("10.0.2.2", 4000)

        val auth = FirebaseAuth.getInstance(app)
        auth.useEmulator("10.0.2.2", 4000)

        val crashlytics = FirebaseCrashlytics.getInstance()
        crashlytics.useEmulator("10.0.2.2", 4000)
        crashlytics.recordFatalException(RuntimeException("smoke"))
        crashlytics.simulatePreviousCrashForTesting(true)

        val appCheck = FirebaseAppCheck.getInstance(app)
        val database = FirebaseDatabase.getInstance(app)
        val firestore = FirebaseFirestore.getInstance(app)
        val ai = FirebaseAI.getInstance(app)
        val storage = FirebaseStorage.getInstance(app)

        // Verify Android Activity-scoped CancellableTask listener overload compiles cleanly.
        val uploadTask = storage.reference.child("smoke/probe.txt").putBytes(byteArrayOf(1, 2, 3))
        uploadTask.addOnSuccessListener(this) { }
        uploadTask.cancel()

        // Verify Play Services Auth + Credentials APIs coexist with zero duplicate-class conflicts.
        val lastAccount = GoogleSignIn.getLastSignedInAccount(this)
        val credentialManager = CredentialManager.create(this)

        val claims = PyricCustomClaimsParser.parseInput("""{"role":"tester","tier":1}""")
        val draft = SandboxUserDraft(
            email = "smoke@example.com",
            displayName = "Smoke User",
            customClaims = claims
        )
        val requestPreview = draft.toCreateUserRequest()

        debugController = PyricDebugController(auth = auth, firestore = firestore)

        setContent {
            MaterialTheme {
                SmokeScreen(
                    controller = debugController,
                    auth = auth,
                    summary = listOf(
                        app.name,
                        appCheck.app.name,
                        database.url,
                        ai.app.name,
                        lastAccount?.email ?: "none",
                        credentialManager.javaClass.simpleName,
                        requestPreview.size.toString()
                    ).joinToString(" | ")
                )
            }
        }
    }

    override fun onDestroy() {
        if (::debugController.isInitialized) {
            debugController.close()
        }
        super.onDestroy()
    }

    internal suspend fun exerciseAsyncApis(auth: FirebaseAuth): String {
        val taskValue = Tasks.forResult("ok").await()
        val restored = auth.restoreSession("uid-1", null)
        return "$taskValue:${restored?.uid ?: "none"}"
    }

    internal fun cleanupSandboxApp(app: FirebaseApp) {
        app.delete()
    }
}

@Composable
private fun SmokeScreen(
    controller: PyricDebugController,
    auth: FirebaseAuth,
    summary: String
) {
    var showDebugSheet by remember { mutableStateOf(false) }
    var showSignInSheet by remember { mutableStateOf(false) }
    var asyncStatus by remember { mutableStateOf("pending") }

    LaunchedEffect(auth) {
        val result = Tasks.forResult("ok").await()
        runCatching { auth.restoreSession("uid-1", null) }
        asyncStatus = result
    }

    Surface(modifier = Modifier.fillMaxSize()) {
        Box(modifier = Modifier.fillMaxSize()) {
            Column(modifier = Modifier.fillMaxSize()) {
                Text(text = "$summary ($asyncStatus)")
                PyricSignInPicker(controller = controller)
            }

            PyricDebugOverlay(controller = controller)

            if (showDebugSheet) {
                PyricDebugBottomSheet(
                    controller = controller,
                    onDismissRequest = { showDebugSheet = false }
                )
            }

            if (showSignInSheet) {
                PyricLocalSignInSheet(
                    controller = controller,
                    onDismissRequest = { showSignInSheet = false }
                )
            }
        }
    }
}
