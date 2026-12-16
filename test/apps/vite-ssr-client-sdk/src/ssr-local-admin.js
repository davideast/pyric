// A server-rendered module that calls a package Vite externalizes, which
// imports firebase-admin itself.
import { readUser } from "local-admin-lib";

export async function run(uid = "someone") {
  const user = await readUser(uid);
  return { uid: user.uid };
}
