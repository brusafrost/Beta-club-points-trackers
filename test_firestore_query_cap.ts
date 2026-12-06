import assert from 'node:assert/strict';
import { initializeApp } from 'firebase/app';
import {
  collection,
  connectFirestoreEmulator,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  getFirestore,
  limit,
  query,
  setDoc,
  terminate
} from 'firebase/firestore';

const emulatorAddress = process.env.FIRESTORE_EMULATOR_HOST;
if (!emulatorAddress) {
  throw new Error('Run this test through the Firestore emulator; refusing to use a non-emulator database.');
}

const separatorIndex = emulatorAddress.lastIndexOf(':');
if (separatorIndex <= 0) throw new Error(`Invalid Firestore emulator address: ${emulatorAddress}`);

const databaseId = 'ai-studio-betaclubpointstr-5acfd9f5-9724-4468-8b13-1f8bc6d3f860';
const app = initializeApp({ projectId: 'demo-beta-club' }, `firestore-query-cap-${Date.now()}`);
const database = getFirestore(app, databaseId);
connectFirestoreEmulator(database, emulatorAddress.slice(0, separatorIndex), Number(emulatorAddress.slice(separatorIndex + 1)));

const collectionName = `firestore-query-cap-${Date.now()}`;
const references = Array.from({ length: 26 }, (_, index) =>
  doc(database, collectionName, `doc-${String(index).padStart(2, '0')}`)
);

function isPermissionDenied(error: unknown): boolean {
  return Boolean(
    error
    && typeof error === 'object'
    && 'code' in error
    && error.code === 'permission-denied'
  );
}

try {
  await Promise.all(references.map((reference, index) => setDoc(reference, { index })));

  const allowedPage = await getDocs(query(collection(database, collectionName), limit(25)));
  assert.equal(allowedPage.size, 25, 'queries capped at 25 documents should be allowed');

  await assert.rejects(
    getDocs(query(collection(database, collectionName), limit(26))),
    isPermissionDenied,
    'queries asking for 26 documents should be rejected by Firestore Rules'
  );

  await assert.rejects(
    getDocs(collection(database, collectionName)),
    isPermissionDenied,
    'queries without a limit should be rejected by Firestore Rules'
  );

  const directRead = await getDoc(references[0]);
  assert.equal(directRead.exists(), true, 'single-document reads required by the current client should remain available');

  console.log('Firestore rules test passed: limit 25 allowed; limit 26 and unbounded collection queries denied; direct document reads preserved.');
} finally {
  await Promise.all(references.map(reference => deleteDoc(reference).catch(() => undefined)));
  await terminate(database);
}
