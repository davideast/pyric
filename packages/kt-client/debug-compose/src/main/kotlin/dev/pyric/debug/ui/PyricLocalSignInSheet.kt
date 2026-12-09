package dev.pyric.debug.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.google.firebase.auth.FirebaseUser
import dev.pyric.debug.PyricDebugController
import dev.pyric.debug.PyricDebugCopy
import dev.pyric.debug.model.PyricCustomClaimsParser
import dev.pyric.debug.model.PyricLocalSignInException
import dev.pyric.debug.model.SandboxUserDraft
import kotlinx.coroutines.launch

/**
 * Reusable standalone local sign-in picker for switching real [FirebaseAuth.currentUser] sessions,
 * signing out, or creating and signing in a new local sandbox account with custom claims.
 */
@Composable
fun PyricSignInPicker(
    controller: PyricDebugController,
    modifier: Modifier = Modifier,
    onSignedIn: ((FirebaseUser) -> Unit)? = null
) {
    val currentUser by controller.currentUser.collectAsState()
    val users by controller.filteredUsers.collectAsState()
    val allUsers by controller.users.collectAsState()
    val searchQuery by controller.userSearchQuery.collectAsState()
    val isLoadingUsers by controller.isLoadingUsers.collectAsState()
    val isSessionBusy by controller.isSessionBusy.collectAsState()
    val sessionError by controller.sessionError.collectAsState()

    val coroutineScope = rememberCoroutineScope()

    var displayName by remember { mutableStateOf("") }
    var email by remember { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    var customClaimsText by remember { mutableStateOf("") }
    var customUid by remember { mutableStateOf("") }
    var tenantId by remember { mutableStateOf("") }
    var emailVerified by remember { mutableStateOf(false) }
    var showAdvancedFields by remember { mutableStateOf(false) }
    var localError by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(controller) {
        if (controller.users.value.isEmpty()) {
            controller.refreshUsers()
        }
    }

    val activeError = localError?.takeIf { it.isNotBlank() } ?: sessionError?.takeIf { it.isNotBlank() }

    LazyColumn(modifier = modifier.fillMaxWidth()) {
        if (activeError != null) {
            item(key = "session-error") {
                SessionErrorBanner(
                    message = activeError,
                    onDismiss = {
                        localError = null
                        controller.clearSessionError()
                    },
                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp)
                )
            }
        }

        item(key = "active-session") {
            PickerCurrentSessionCard(
                currentUser = currentUser,
                isSessionBusy = isSessionBusy,
                onSignOut = {
                    localError = null
                    controller.signOut()
                }
            )
        }

        item(key = "accounts-header") {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween
            ) {
                Text(
                    text = "Sandbox Accounts (${users.size})",
                    style = MaterialTheme.typography.titleMedium,
                    fontWeight = FontWeight.Bold
                )
                Row(verticalAlignment = Alignment.CenterVertically) {
                    if (isLoadingUsers || isSessionBusy) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(16.dp),
                            strokeWidth = 2.dp,
                            color = MaterialTheme.colorScheme.primary
                        )
                        Spacer(modifier = Modifier.width(8.dp))
                    }
                    TextButton(
                        onClick = { controller.refreshUsers() },
                        enabled = !isLoadingUsers
                    ) {
                        Text("Refresh", fontSize = 13.sp)
                    }
                }
            }

            OutlinedTextField(
                value = searchQuery,
                onValueChange = { controller.setUserSearchQuery(it) },
                placeholder = { Text("Search by email, name, UID, or claim...") },
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp),
                singleLine = true,
                shape = RoundedCornerShape(12.dp)
            )
            Spacer(modifier = Modifier.height(8.dp))
        }

        if (users.isEmpty()) {
            item(key = "accounts-empty") {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 24.dp, vertical = 16.dp),
                    contentAlignment = Alignment.Center
                ) {
                    Text(
                        text = if (allUsers.isEmpty()) {
                            PyricDebugCopy.EMPTY_USERS_HINT
                        } else {
                            "No accounts matching \"$searchQuery\"."
                        },
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                }
            }
        } else {
            items(users, key = { it.uid }) { user ->
                val isSignedIn = currentUser?.uid == user.uid
                PickerAccountRow(
                    user = user,
                    isSignedIn = isSignedIn,
                    enabled = !isSessionBusy && !user.disabled,
                    onClick = {
                        localError = null
                        coroutineScope.launch {
                            runCatching { controller.signIn(user) }
                                .onSuccess { signedIn -> onSignedIn?.invoke(signedIn) }
                        }
                    }
                )
            }
        }

        item(key = "create-account-form") {
            CreateAndSignInCard(
                displayName = displayName,
                onDisplayNameChange = { displayName = it },
                email = email,
                onEmailChange = { email = it },
                password = password,
                onPasswordChange = { password = it },
                emailVerified = emailVerified,
                onEmailVerifiedChange = { emailVerified = it },
                customClaimsText = customClaimsText,
                onCustomClaimsTextChange = { customClaimsText = it },
                customUid = customUid,
                onCustomUidChange = { customUid = it },
                tenantId = tenantId,
                onTenantIdChange = { tenantId = it },
                showAdvancedFields = showAdvancedFields,
                onToggleAdvancedFields = { showAdvancedFields = !showAdvancedFields },
                isBusy = isSessionBusy,
                onSubmit = {
                    localError = null
                    val parsedClaims = try {
                        PyricCustomClaimsParser.parseInput(customClaimsText)
                    } catch (e: PyricLocalSignInException) {
                        localError = e.message ?: "Invalid custom claims."
                        return@CreateAndSignInCard
                    }
                    val draft = SandboxUserDraft(
                        email = email,
                        displayName = displayName,
                        password = password,
                        uid = customUid,
                        tenantId = tenantId,
                        emailVerified = emailVerified,
                        customClaims = parsedClaims
                    )
                    try {
                        draft.toCreateUserRequest()
                    } catch (e: PyricLocalSignInException) {
                        localError = e.message ?: "Invalid account input."
                        return@CreateAndSignInCard
                    }
                    coroutineScope.launch {
                        runCatching { controller.createAndSignInUser(draft) }
                            .onSuccess { signedIn ->
                                displayName = ""
                                email = ""
                                password = ""
                                customClaimsText = ""
                                customUid = ""
                                tenantId = ""
                                emailVerified = false
                                onSignedIn?.invoke(signedIn)
                            }
                    }
                }
            )
            Spacer(modifier = Modifier.height(24.dp))
        }
    }
}

/**
 * Modal bottom sheet hosting [PyricSignInPicker] and dismissing automatically on sign-in.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun PyricLocalSignInSheet(
    controller: PyricDebugController,
    onDismissRequest: () -> Unit,
    modifier: Modifier = Modifier,
    onSignedIn: ((FirebaseUser) -> Unit)? = null
) {
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)

    ModalBottomSheet(
        onDismissRequest = onDismissRequest,
        sheetState = sheetState,
        modifier = modifier.fillMaxHeight(0.92f),
        containerColor = MaterialTheme.colorScheme.surface
    ) {
        Column(modifier = Modifier.fillMaxWidth()) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 20.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween
            ) {
                Text(
                    text = "Local Sign-In",
                    style = MaterialTheme.typography.titleLarge,
                    fontWeight = FontWeight.Bold,
                    color = MaterialTheme.colorScheme.primary
                )
                TextButton(onClick = onDismissRequest) {
                    Text("Close")
                }
            }

            PyricSignInPicker(
                controller = controller,
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f, fill = false),
                onSignedIn = { user ->
                    onSignedIn?.invoke(user)
                    onDismissRequest()
                }
            )
        }
    }
}
