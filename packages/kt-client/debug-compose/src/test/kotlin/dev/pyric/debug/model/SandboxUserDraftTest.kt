package dev.pyric.debug.model

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows

class SandboxUserDraftTest {

    @Test
    fun parseInputHandlesEmptyAndWhitespace() {
        assertEquals(emptyMap<String, Any?>(), PyricCustomClaimsParser.parseInput(""))
        assertEquals(emptyMap<String, Any?>(), PyricCustomClaimsParser.parseInput("   \n\t  "))
        assertEquals(emptyMap<String, Any?>(), PyricCustomClaimsParser.parseJsonObject("   "))
    }

    @Test
    fun parseInputParsesJsonObjectWithScalarsArraysAndNestedMaps() {
        val raw = """
            {
              "hasAccess": true,
              "suspended": false,
              "role": "admin",
              "tier": 2,
              "score": 4.5,
              "note": null,
              "tags": ["alpha", "beta"],
              "meta": {"org": "acme", "level": 3}
            }
        """.trimIndent()

        val claims = PyricCustomClaimsParser.parseInput(raw)
        assertEquals(true, claims["hasAccess"])
        assertEquals(false, claims["suspended"])
        assertEquals("admin", claims["role"])
        assertEquals(2L, claims["tier"])
        assertEquals(4.5, claims["score"])
        assertTrue(claims.containsKey("note"))
        assertNull(claims["note"])
        assertEquals(listOf("alpha", "beta"), claims["tags"])
        assertEquals(mapOf("org" to "acme", "level" to 3L), claims["meta"])
    }

    @Test
    fun parseInputParsesKeyValueLinesIncludingScalarsJsonValuesAndBareStrings() {
        val raw = listOf(
            "hasAccess = true",
            "disabledFlag = false",
            "emptyVal = null",
            "tier = 2",
            "ratio = 1.75",
            "tags = [\"pro\", \"beta\"]",
            "meta = {\"region\": \"us-west\"}",
            "quoted = \"hello world\"",
            "role = editor",
            "expr = a=b=c",
            "   "
        ).joinToString("\r\n")

        val claims = PyricCustomClaimsParser.parseInput(raw)
        assertEquals(true, claims["hasAccess"])
        assertEquals(false, claims["disabledFlag"])
        assertTrue(claims.containsKey("emptyVal"))
        assertNull(claims["emptyVal"])
        assertEquals(2L, claims["tier"])
        assertEquals(1.75, claims["ratio"])
        assertEquals(listOf("pro", "beta"), claims["tags"])
        assertEquals(mapOf("region" to "us-west"), claims["meta"])
        assertEquals("hello world", claims["quoted"])
        assertEquals("editor", claims["role"])
        assertEquals("a=b=c", claims["expr"])
    }

    @Test
    fun parseInputAndValidateClaimsRejectEveryReservedClaimName() {
        assertEquals(
            setOf(
                "acr", "amr", "at_hash", "aud", "auth_time", "azp", "cnf", "c_hash",
                "exp", "iat", "iss", "jti", "nbf", "nonce", "sub", "firebase"
            ),
            PyricCustomClaimsParser.reservedClaimNames
        )

        for (reserved in PyricCustomClaimsParser.reservedClaimNames) {
            val directEx = assertThrows<PyricLocalSignInException> {
                PyricCustomClaimsParser.validateClaims(mapOf(reserved to "value"))
            }
            assertTrue(directEx.message!!.contains(reserved))

            val jsonEx = assertThrows<PyricLocalSignInException> {
                PyricCustomClaimsParser.parseInput("""{"$reserved": "value"}""")
            }
            assertTrue(jsonEx.message!!.contains(reserved))

            val kvEx = assertThrows<PyricLocalSignInException> {
                PyricCustomClaimsParser.parseInput("$reserved=value")
            }
            assertTrue(kvEx.message!!.contains(reserved))
        }
    }

    @Test
    fun parseInputRejectsMalformedJsonAndInvalidKeyValueLines() {
        val malformedInputs = listOf(
            """{"hasAccess": true""",
            """{"hasAccess": true} trailing""",
            """{"hasAccess": true,}""",
            """{"bad": tru}""",
            """{"bad": 1.}""",
            """[1, 2, 3]""",
            "missingEqualsLine",
            "=missingKey",
            "   =onlyWhitespaceKey"
        )
        for (bad in malformedInputs) {
            assertThrows<PyricLocalSignInException>("Expected failure for: $bad") {
                PyricCustomClaimsParser.parseInput(bad)
            }
        }

        assertThrows<PyricLocalSignInException> {
            PyricCustomClaimsParser.parseJsonObject("[1, 2, 3]")
        }
        assertThrows<PyricLocalSignInException> {
            PyricCustomClaimsParser.parseJsonObject("\"just-a-string\"")
        }
    }

    @Test
    fun draftBuildsTrimmedCreateUserRequestWithCustomClaims() {
        val draft = SandboxUserDraft(
            email = "  alice@example.com  ",
            displayName = "  Alice Member  ",
            password = "SecretPassword!123",
            uid = "  uid-alice-01  ",
            tenantId = "  tenant-corp  ",
            emailVerified = true,
            customClaims = mapOf("hasAccess" to true, "role" to "editor", "tier" to 2L)
        )

        val request = draft.toCreateUserRequest()
        assertEquals("uid-alice-01", request["uid"])
        assertEquals("alice@example.com", request["email"])
        assertEquals("Alice Member", request["displayName"])
        assertEquals("SecretPassword!123", request["password"])
        assertEquals("tenant-corp", request["tenantId"])
        assertEquals(true, request["emailVerified"])
        assertEquals(
            mapOf("hasAccess" to true, "role" to "editor", "tier" to 2L),
            request["customClaims"]
        )
    }

    @Test
    fun emptyDraftProducesEmptyRequestMap() {
        val request = SandboxUserDraft().toCreateUserRequest()
        assertTrue(request.isEmpty())
        assertFalse(request.containsKey("emailVerified"))
        assertFalse(request.containsKey("customClaims"))
    }

    @Test
    fun draftRejectsPasswordWithoutNonBlankEmail() {
        val exBlankEmail = assertThrows<PyricLocalSignInException> {
            SandboxUserDraft(email = "   ", password = "Password!123").toCreateUserRequest()
        }
        assertTrue(exBlankEmail.message!!.contains("email", ignoreCase = true))

        assertThrows<PyricLocalSignInException> {
            SandboxUserDraft(password = "Password!123").toCreateUserRequest()
        }
    }

    @Test
    fun draftRejectsReservedCustomClaims() {
        val ex = assertThrows<PyricLocalSignInException> {
            SandboxUserDraft(
                email = "bob@example.com",
                customClaims = mapOf("hasAccess" to true, "sub" to "spoofed")
            ).toCreateUserRequest()
        }
        assertTrue(ex.message!!.contains("sub"))
    }
}
