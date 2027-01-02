import { initializeApp } from "firebase/app";
import {
  getBlob,
  getBytes,
  getMetadata,
  getStorage,
  ref,
  uploadBytes,
} from "firebase/storage";

const app = initializeApp({
  apiKey: "demo",
  appId: "demo",
  projectId: "demo-getblob",
  storageBucket: "demo-getblob.appspot.com",
});
const storage = getStorage(app);

async function readBlobSummary(target, cap, passExplicitUndefined = false) {
  let blob;
  if (passExplicitUndefined) {
    blob = await getBlob(target, undefined);
  } else if (cap === undefined) {
    blob = await getBlob(target);
  } else {
    blob = await getBlob(target, cap);
  }
  return {
    isBlob: blob instanceof Blob,
    size: blob.size,
    type: blob.type,
    bytes: Array.from(new Uint8Array(await blob.arrayBuffer())),
  };
}

async function readMissing(target, cap) {
  let pending;
  try {
    pending = cap === undefined ? getBlob(target) : getBlob(target, cap);
  } catch (error) {
    return { threw: true, sync: true, code: error?.code ?? null };
  }
  try {
    await pending;
    return { threw: false, sync: false, code: null };
  } catch (error) {
    return { threw: true, sync: false, code: error?.code ?? null };
  }
}

window.runGetBlobCheck = async (prefix) => {
  const imageRef = ref(storage, `items/${prefix}/item.png`);
  const textRef = ref(storage, `items/${prefix}/item.txt`);
  const untypedRef = ref(storage, `items/${prefix}/untyped.bin`);
  const untypedBlobRef = ref(storage, `items/${prefix}/untyped-blob.bin`);
  const capRef = ref(storage, `items/${prefix}/payload.bin`);
  const missingRef = ref(storage, `items/${prefix}/nonexistent.bin`);

  await uploadBytes(imageRef, new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), {
    contentType: "image/png",
  });
  await uploadBytes(textRef, new TextEncoder().encode("hello blob"), {
    contentType: "text/plain",
  });
  await uploadBytes(untypedRef, new Uint8Array([10, 20, 30, 40]));
  await uploadBytes(untypedBlobRef, new Blob([new Uint8Array([1, 2, 3])]));
  await uploadBytes(
    capRef,
    new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]),
    { contentType: "application/octet-stream" },
  );

  const untypedMeta = await getMetadata(untypedRef);
  const textMeta = await getMetadata(textRef);
  const imageMeta = await getMetadata(imageRef);

  const caps = {};
  for (const [label, cap] of [
    ["unbounded", undefined],
    ["zero", 0],
    ["truncated", 6],
    ["exact", 16],
    ["above", 32],
  ]) {
    const blob = await readBlobSummary(capRef, cap);
    const raw = cap === undefined ? await getBytes(capRef) : await getBytes(capRef, cap);
    const rawBytes = Array.from(new Uint8Array(raw));
    caps[label] = {
      size: blob.size,
      type: blob.type,
      bytesMatchGetBytes:
        blob.bytes.length === rawBytes.length &&
        blob.bytes.every((value, index) => value === rawBytes[index]),
    };
  }

  const explicitUndefined = await readBlobSummary(capRef, undefined, true);
  const imageBlob = await readBlobSummary(imageRef);
  const textBlob = await readBlobSummary(textRef);
  const untypedBlob = await readBlobSummary(untypedRef);
  const fromUntypedBlob = await readBlobSummary(untypedBlobRef);

  return {
    typedImage: {
      storedContentType: imageMeta.contentType ?? null,
      size: imageBlob.size,
      type: imageBlob.type,
      isBlob: imageBlob.isBlob,
    },
    typedText: {
      storedContentType: textMeta.contentType ?? null,
      size: textBlob.size,
      type: textBlob.type,
      isBlob: textBlob.isBlob,
    },
    defaultContentType: {
      storedContentType: untypedMeta.contentType ?? null,
      size: untypedBlob.size,
      type: untypedBlob.type,
      isBlob: untypedBlob.isBlob,
    },
    untypedBlobUpload: {
      size: fromUntypedBlob.size,
      type: fromUntypedBlob.type,
    },
    explicitUndefined: {
      size: explicitUndefined.size,
      type: explicitUndefined.type,
    },
    caps,
    missing: await readMissing(missingRef),
    missingWithCap: await readMissing(missingRef, 6),
  };
};
