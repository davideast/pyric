package dev.pyric.debug.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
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
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.google.firebase.auth.FirebaseUser
import dev.pyric.debug.PyricClaimBadge
import dev.pyric.debug.PyricDebugCopy

@Composable
internal fun SessionErrorBanner(
    message: String,
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier
) {
    Card(
        modifier = modifier.fillMaxWidth(),
        shape = RoundedCornerShape(10.dp),
        colors = CardDefaults.cardColors(
            containerColor = PyricDebugColors.ErrorRed.copy(alpha = 0.14f)
        )
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween
        ) {
            Text(
                text = message,
                style = MaterialTheme.typography.bodySmall,
                color = PyricDebugColors.ErrorRed,
                modifier = Modifier.weight(1f)
            )
            TextButton(onClick = onDismiss) {
                Text("Dismiss", fontSize = 11.sp, color = PyricDebugColors.ErrorRed)
            }
        }
    }
}

@Composable
internal fun ClaimBadgesRow(
    badges: List<PyricClaimBadge>,
    modifier: Modifier = Modifier
) {
    if (badges.isEmpty()) return
    Row(
        modifier = modifier
            .fillMaxWidth()
            .horizontalScroll(rememberScrollState()),
        horizontalArrangement = Arrangement.spacedBy(6.dp)
    ) {
        for (badge in badges) {
            Text(
                text = badge.formatted,
                fontSize = 10.sp,
                fontWeight = FontWeight.Medium,
                color = PyricDebugColors.UserTealLight,
                modifier = Modifier
                    .background(
                        PyricDebugColors.UserTeal.copy(alpha = 0.16f),
                        RoundedCornerShape(4.dp)
                    )
                    .padding(horizontal = 6.dp, vertical = 2.dp)
            )
        }
    }
}

@Composable
internal fun SignedInSessionCard(
    currentUser: FirebaseUser?,
    isSessionBusy: Boolean,
    sessionError: String?,
    hasRulesLensOverride: Boolean,
    onDismissError: () -> Unit,
    onOpenSignInSheet: () -> Unit,
    onSignOut: () -> Unit,
    onResetRulesLens: () -> Unit,
    modifier: Modifier = Modifier
) {
    Card(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 12.dp),
        shape = RoundedCornerShape(12.dp),
        colors = CardDefaults.cardColors(
            containerColor = if (currentUser != null) {
                PyricDebugColors.SuccessGreen.copy(alpha = 0.12f)
            } else {
                MaterialTheme.colorScheme.surfaceVariant
            }
        )
    ) {
        Column(modifier = Modifier.padding(16.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween
            ) {
                Text(
                    text = "Signed-In Session (FirebaseAuth.currentUser)",
                    style = MaterialTheme.typography.labelMedium,
                    fontWeight = FontWeight.Bold,
                    color = MaterialTheme.colorScheme.onSurface
                )
                if (currentUser != null) {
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
                }
            }

            if (sessionError != null) {
                Spacer(modifier = Modifier.height(8.dp))
                SessionErrorBanner(message = sessionError, onDismiss = onDismissError)
            }

            Spacer(modifier = Modifier.height(10.dp))

            if (currentUser != null) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Box(
                        modifier = Modifier
                            .size(38.dp)
                            .clip(CircleShape)
                            .background(PyricDebugColors.SuccessGreen),
                        contentAlignment = Alignment.Center
                    ) {
                        Text(
                            text = PyricDebugCopy.userInitials(
                                displayName = currentUser.displayName,
                                email = currentUser.email,
                                uid = currentUser.uid,
                                isAnonymous = currentUser.isAnonymous
                            ),
                            color = Color.White,
                            fontWeight = FontWeight.Bold,
                            fontSize = 13.sp
                        )
                    }

                    Spacer(modifier = Modifier.width(12.dp))

                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            text = PyricDebugCopy.sessionPrimaryLabel(currentUser),
                            style = MaterialTheme.typography.titleSmall,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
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
                        currentUser.tenantId?.takeIf { it.isNotBlank() }?.let { tenant ->
                            Text(
                                text = "Tenant: $tenant",
                                fontSize = 11.sp,
                                color = PyricDebugColors.UserTealLight
                            )
                        }
                    }
                }

                val claimBadges = PyricDebugCopy.sortedClaimBadges(
                    claims = currentUser.customClaims,
                    excludingStandardClaims = true,
                    limit = 5
                )
                if (claimBadges.isNotEmpty()) {
                    Spacer(modifier = Modifier.height(8.dp))
                    ClaimBadgesRow(badges = claimBadges)
                }

                if (hasRulesLensOverride) {
                    Spacer(modifier = Modifier.height(8.dp))
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween
                    ) {
                        Text(
                            text = "Rules lens override active (currentUser unchanged)",
                            fontSize = 11.sp,
                            color = PyricDebugColors.AdminPurpleLight,
                            modifier = Modifier.weight(1f)
                        )
                        TextButton(onClick = onResetRulesLens) {
                            Text("Use Session", fontSize = 11.sp)
                        }
                    }
                }
            } else {
                Text(
                    text = PyricDebugCopy.SIGNED_OUT_SESSION_LABEL,
                    style = MaterialTheme.typography.titleSmall,
                    fontWeight = FontWeight.SemiBold,
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
                Spacer(modifier = Modifier.height(2.dp))
                Text(
                    text = "Sign in as a local sandbox user to update FirebaseAuth.currentUser and Bearer ID tokens.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
            }

            Spacer(modifier = Modifier.height(12.dp))

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                Button(
                    onClick = onOpenSignInSheet,
                    enabled = !isSessionBusy,
                    shape = RoundedCornerShape(8.dp),
                    modifier = Modifier.weight(1f)
                ) {
                    Text(
                        text = "Switch / Sign In\u2026",
                        fontSize = 12.sp,
                        fontWeight = FontWeight.SemiBold
                    )
                }

                if (currentUser != null) {
                    OutlinedButton(
                        onClick = onSignOut,
                        enabled = !isSessionBusy,
                        shape = RoundedCornerShape(8.dp),
                        colors = ButtonDefaults.outlinedButtonColors(
                            contentColor = PyricDebugColors.ErrorRed
                        )
                    ) {
                        Text("Sign Out", fontSize = 12.sp)
                    }
                }
            }
        }
    }
}
