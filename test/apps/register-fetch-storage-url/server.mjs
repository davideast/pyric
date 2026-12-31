// Writes an object through firebase-admin/storage and fetches it back via
// standard production Firebase Storage and Cloud Storage download URLs under
// `pyric run` without custom sandbox branches.
import { initializeApp } from "firebase-admin/app";
import { getStorage } from "firebase-admin/storage";

const unrelatedUrl = process.argv[2];

initializeApp();

const bucketName = "demo-project.appspot.com";
await getStorage()
  .bucket(bucketName)
  .file("items/hello.txt")
  .save(Buffer.from("hello"), {
    resumable: false,
    metadata: { contentType: "text/plain" },
  });

const downloadUrl =
  `https://firebasestorage.googleapis.com/v0/b/${bucketName}/o/items%2Fhello.txt?alt=media`;

const getRes = await fetch(downloadUrl);
const getText = await getRes.text();

const headRes = await fetch(new Request(downloadUrl, { method: "HEAD" }));
const headText = await headRes.text();

const rangeRes = await fetch(new URL(downloadUrl), {
  headers: { Range: "bytes=0-1" },
});
const rangeText = await rangeRes.text();

const gcsRes = await fetch(`https://storage.googleapis.com/${bucketName}/items/hello.txt`);
const gcsText = await gcsRes.text();

const missingRes = await fetch(
  `https://firebasestorage.googleapis.com/v0/b/${bucketName}/o/items%2Fmissing.txt?alt=media`,
);

let unrelatedText = null;
if (unrelatedUrl) {
  const unrelatedRes = await fetch(unrelatedUrl);
  unrelatedText = await unrelatedRes.text();
}

console.log(
  JSON.stringify({
    getStatus: getRes.status,
    getText,
    getContentType: getRes.headers.get("content-type"),
    headStatus: headRes.status,
    headContentLength: headRes.headers.get("content-length"),
    headText,
    rangeStatus: rangeRes.status,
    contentRange: rangeRes.headers.get("content-range"),
    rangeText,
    gcsStatus: gcsRes.status,
    gcsText,
    missingStatus: missingRes.status,
    unrelatedText,
  }),
);
process.exit(0);
