package dev.pyric.debug.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.google.firebase.auth.FirebaseUser
import dev.pyric.debug.PyricDebugCopy
import dev.pyric.debug.model.SandboxUser

@Composable
internal fun PickerCurrentSessionCard(
    currentUser: FirebaseUser?,
    isSessionBusy: Boolean,
    onSignOut: () -> Unit
) {
    Card(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 8.dp),
        shape = RoundedCornerShape(12.dp),
        colors = CardDefaults.cardColors(
            containerColor = MaterialTheme.colorScheme.surfaceVariant
        )
    ) {
        Column(modifier = Modifier.padding(14.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = "Active Session",
                        style = MaterialTheme.typography.labelMedium,
                        fontWeight = FontWeight.Bold,
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                    Spacer(modifier = Modifier.height(2.dp))
                    Text(
                        text = PyricDebugCopy.sessionPrimaryLabel(currentUser),
                        style = MaterialTheme.typography.titleSmall,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                    if (currentUser != null) {
                        val email = currentUser.email
                        if (!email.isNullOrBlank() && !currentUser.displayName.isNullOrBlank()) {
                            Text(
                                text = email,
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis
                            )
                        }
                        Text(
                            text = "UID: ${currentUser.uid}",
                            fontFamily = FontFamily.Monospace,
                            fontSize = 11.sp,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                    }
                }

                if (currentUser != null) {
                    Spacer(modifier = Modifier.width(8.dp))
                    OutlinedButton(
                        onClick = onSignOut,
                        enabled = !isSessionBusy,
                        shape = RoundedCornerShape(8.dp),
                        colors = ButtonDefaults.outlinedButtonColors(
                            contentColor = PyricDebugColors.ErrorRed
                        )
                    ) {
                        Text("Sign Out", fontSize = 11.sp)
                    }
                }
            }

            if (currentUser != null) {
                val claimBadges = PyricDebugCopy.sortedClaimBadges(
                    claims = currentUser.customClaims,
                    excludingStandardClaims = true,
                    limit = 4
                )
                if (claimBadges.isNotEmpty()) {
                    Spacer(modifier = Modifier.height(8.dp))
                    ClaimBadgesRow(badges = claimBadges)
                }
            }
        }
    }
}

@Composable
internal fun PickerAccountRow(
    user: SandboxUser,
    isSignedIn: Boolean,
    enabled: Boolean,
    onClick: () -> Unit
) {
    val claimBadges = PyricDebugCopy.sortedClaimBadges(user.customClaims, limit = 4)

    Surface(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 4.dp)
            .clickable(enabled = enabled, onClick = onClick),
        shape = RoundedCornerShape(12.dp),
        color = if (isSignedIn) {
            PyricDebugColors.SuccessGreen.copy(alpha = 0.14f)
        } else {
            MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.6f)
        }
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(12.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Box(
                modifier = Modifier
                    .size(38.dp)
                    .clip(CircleShape)
                    .background(
                        if (isSignedIn) PyricDebugColors.SuccessGreen
                        else MaterialTheme.colorScheme.tertiary.copy(alpha = 0.85f)
                    ),
                contentAlignment = Alignment.Center
            ) {
                Text(
                    text = user.displayInitials,
                    color = Color.White,
                    fontWeight = FontWeight.Bold,
                    fontSize = 13.sp
                )
            }

            Spacer(modifier = Modifier.width(12.dp))

            Column(modifier = Modifier.weight(1f)) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween
                ) {
                    Text(
                        text = PyricDebugCopy.userPrimaryLabel(user),
                        style = MaterialTheme.typography.bodyMedium,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f)
                    )
                    Spacer(modifier = Modifier.width(8.dp))
                    if (isSignedIn) {
                        Text(
                            text = "SIGNED IN",
                            fontSize = 10.sp,
                            fontWeight = FontWeight.Bold,
                            color = PyricDebugColors.SuccessGreen,
                            modifier = Modifier
                                .background(
                                    PyricDebugColors.SuccessGreen.copy(alpha = 0.18f),
                                    RoundedCornerShape(4.dp)
                                )
                                .padding(horizontal = 6.dp, vertical = 2.dp)
                        )
                    } else if (user.disabled) {
                        Text(
                            text = "DISABLED",
                            fontSize = 10.sp,
                            fontWeight = FontWeight.Bold,
                            color = PyricDebugColors.ErrorRed
                        )
                    } else {
                        Text(
                            text = "Sign In",
                            fontSize = 11.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = MaterialTheme.colorScheme.primary
                        )
                    }
                }

                if (!user.displayName.isNullOrBlank() && !user.email.isNullOrBlank()) {
                    Text(
                        text = user.email,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                }

                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        text = "UID: ${user.uid}",
                        fontFamily = FontFamily.Monospace,
                        fontSize = 11.sp,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                    user.tenantId?.takeIf { it.isNotBlank() }?.let { tenant ->
                        Text(
                            text = "tenant: $tenant",
                            fontSize = 11.sp,
                            color = PyricDebugColors.AdminPurpleLight
                        )
                    }
                }

                if (claimBadges.isNotEmpty()) {
                    Spacer(modifier = Modifier.height(4.dp))
                    ClaimBadgesRow(badges = claimBadges)
                }
            }
        }
    }
}

@Composable
internal fun CreateAndSignInCard(
    displayName: String,
    onDisplayNameChange: (String) -> Unit,
    email: String,
    onEmailChange: (String) -> Unit,
    password: String,
    onPasswordChange: (String) -> Unit,
    emailVerified: Boolean,
    onEmailVerifiedChange: (Boolean) -> Unit,
    customClaimsText: String,
    onCustomClaimsTextChange: (String) -> Unit,
    customUid: String,
    onCustomUidChange: (String) -> Unit,
    tenantId: String,
    onTenantIdChange: (String) -> Unit,
    showAdvancedFields: Boolean,
    onToggleAdvancedFields: () -> Unit,
    isBusy: Boolean,
    onSubmit: () -> Unit
) {
    Card(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 12.dp),
        shape = RoundedCornerShape(12.dp),
        colors = CardDefaults.cardColors(
            containerColor = MaterialTheme.colorScheme.surfaceVariant
        )
    ) {
        Column(modifier = Modifier.padding(16.dp)) {
            Text(
                text = "Create & Sign In New User",
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.Bold
            )
            Spacer(modifier = Modifier.height(10.dp))

            OutlinedTextField(
                value = displayName,
                onValueChange = onDisplayNameChange,
                label = { Text("Display Name (optional)") },
                singleLine = true,
                enabled = !isBusy,
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(10.dp)
            )
            Spacer(modifier = Modifier.height(8.dp))

            OutlinedTextField(
                value = email,
                onValueChange = onEmailChange,
                label = { Text("Email (optional)") },
                singleLine = true,
                enabled = !isBusy,
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(10.dp)
            )
            Spacer(modifier = Modifier.height(8.dp))

            OutlinedTextField(
                value = password,
                onValueChange = onPasswordChange,
                label = { Text("Password (optional, requires email)") },
                singleLine = true,
                enabled = !isBusy,
                visualTransformation = PasswordVisualTransformation(),
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(10.dp)
            )
            Spacer(modifier = Modifier.height(8.dp))

            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween
            ) {
                Text(
                    text = "Email Verified",
                    style = MaterialTheme.typography.bodyMedium
                )
                Switch(
                    checked = emailVerified,
                    onCheckedChange = onEmailVerifiedChange,
                    enabled = !isBusy
                )
            }
            Spacer(modifier = Modifier.height(8.dp))

            OutlinedTextField(
                value = customClaimsText,
                onValueChange = onCustomClaimsTextChange,
                label = { Text("Custom Claims (JSON object or key=value lines)") },
                placeholder = { Text("{\"hasAccess\": true} or hasAccess=true") },
                minLines = 2,
                maxLines = 4,
                enabled = !isBusy,
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(10.dp)
            )

            TextButton(
                onClick = onToggleAdvancedFields,
                modifier = Modifier.padding(top = 4.dp)
            ) {
                Text(
                    text = if (showAdvancedFields) "Hide Advanced (UID, Tenant)" else "Show Advanced (UID, Tenant)",
                    fontSize = 12.sp
                )
            }

            if (showAdvancedFields) {
                OutlinedTextField(
                    value = customUid,
                    onValueChange = onCustomUidChange,
                    label = { Text("Custom UID (optional)") },
                    singleLine = true,
                    enabled = !isBusy,
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(10.dp)
                )
                Spacer(modifier = Modifier.height(8.dp))
                OutlinedTextField(
                    value = tenantId,
                    onValueChange = onTenantIdChange,
                    label = { Text("Tenant ID (optional)") },
                    singleLine = true,
                    enabled = !isBusy,
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(10.dp)
                )
            }

            Spacer(modifier = Modifier.height(12.dp))

            Button(
                onClick = onSubmit,
                enabled = !isBusy,
                shape = RoundedCornerShape(10.dp),
                modifier = Modifier.fillMaxWidth()
            ) {
                if (isBusy) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(18.dp),
                        strokeWidth = 2.dp,
                        color = MaterialTheme.colorScheme.onPrimary
                    )
                } else {
                    Text(
                        text = "Create & Sign In",
                        fontWeight = FontWeight.SemiBold
                    )
                }
            }
        }
    }
}
