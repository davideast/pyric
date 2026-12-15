// Run under `node --import @pyric/cli/register`: verifies one or more ID tokens
// with firebase-admin and reports each decoded token's own timestamps.
import { initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";

initializeApp({ projectId: "demo-auth-time" });
const auth = getAuth();

const tokens = process.argv.slice(2);
if (tokens.length === 0) {
  throw new Error("usage: node verify-token.mjs <idToken> [<idToken>...]");
}

const results = [];
for (const token of tokens) {
  const decoded = await auth.verifyIdToken(token);
  results.push({
    uid: decoded.uid,
    auth_time: decoded.auth_time,
    iat: decoded.iat,
    exp: decoded.exp,
    aud: decoded.aud,
    iss: decoded.iss,
  });
}

console.log(`verified ${JSON.stringify(results)}`);
process.exit(0);
