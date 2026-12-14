import { getApps, initializeApp } from "firebase-admin/app";
import { getAppCheck } from "firebase-admin/app-check";

function adminApp() {
  const existing = getApps()[0];
  if (existing) return existing;
  return initializeApp({ projectId: "my-real-project" });
}

function tamperSignature(token) {
  const [header, payload, signature] = token.split(".");
  const at = Math.floor(signature.length / 2);
  const swapped = signature[at] === "A" ? "B" : "A";
  return `${header}.${payload}.${signature.slice(0, at)}${swapped}${signature.slice(at + 1)}`;
}

export async function verifyHeaderToken(token, consume) {
  const standIn = globalThis[Symbol.for("pyric.scenario.jwksStandIn")] ?? { served: [], refused: [] };
  const servedBefore = standIn.served.length;
  try {
    const options = consume ? { consume: true } : undefined;
    const result = await getAppCheck(adminApp()).verifyToken(token, options);
    return {
      ok: true,
      appId: result.appId,
      claims: Object.keys(result.token).sort(),
      appIdClaim: result.token.app_id,
      alreadyConsumed: result.alreadyConsumed ?? null,
      jwksRequests: standIn.served.length - servedBefore,
    };
  } catch (error) {
    return {
      ok: false,
      code: error?.code ?? null,
      message: String(error?.message ?? error),
      jwksRequests: standIn.served.length - servedBefore,
    };
  }
}

export async function verifySandboxTokens(appId) {
  const { token } = await getAppCheck(adminApp()).createToken(appId);
  const valid = await verifyHeaderToken(token, false);
  const tampered = await verifyHeaderToken(tamperSignature(token), false);
  return { valid, tampered };
}
