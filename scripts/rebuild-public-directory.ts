import { collection, connectFirestoreEmulator, doc, documentId, getDoc, getDocs, limit, orderBy, query, startAfter, writeBatch, type Firestore, type QueryDocumentSnapshot } from 'firebase/firestore';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { db } from '../src/firebase';
import { assertPublicDirectoryDocumentSize, createPublicDirectoryDocuments, PUBLIC_DIRECTORY_BUCKETS, PUBLIC_DIRECTORY_VERSION, type PublicDirectoryEntry } from '../src/services/publicDirectory';
import type { Member } from '../src/types';

const PROJECT_ID = 'compact-plexus-clcf1';
const PAGE_SIZE = 100;
const METADATA_ID = '_metadata';

export async function rebuildPublicDirectory(database: Firestore): Promise<{ memberCount: number; alreadyBuilt: boolean; partitionSizes: Record<string, { count: number; bytes: number }> }> {
  const metadataRef = doc(database, 'publicDirectory', METADATA_ID);
  const existingMetadata = await getDoc(metadataRef);
  if (existingMetadata.exists()) return { memberCount: Number(existingMetadata.data().memberCount) || 0, alreadyBuilt: true, partitionSizes: {} };

  const members: Member[] = [];
  let cursor: QueryDocumentSnapshot | null = null;
  while (true) {
    let membersQuery = query(
      collection(database, 'members'),
      orderBy(documentId()),
      limit(PAGE_SIZE)
    );
    if (cursor) membersQuery = query(membersQuery, startAfter(cursor));
    const snapshot = await getDocs(membersQuery);
    members.push(...snapshot.docs.map(memberDoc => ({
      ...memberDoc.data(),
      id: memberDoc.id
    } as Member)));
    cursor = snapshot.docs.at(-1) || null;
    if (snapshot.size < PAGE_SIZE) break;
  }

  const documents = createPublicDirectoryDocuments(members);
  const results: Array<{ bucket: string; entries: PublicDirectoryEntry[]; bytes: number }> = [];
  const rebuildId = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  for (const bucket of PUBLIC_DIRECTORY_BUCKETS) {
    const entries = documents[bucket];
    results.push({ bucket, entries, bytes: assertPublicDirectoryDocumentSize(entries) });
  }
  const batch = writeBatch(database);
  for (const { bucket, entries } of results) {
    batch.set(doc(database, 'publicDirectory', `grade-${bucket}`), {
      version: PUBLIC_DIRECTORY_VERSION,
      rebuildId,
      members: entries,
      updatedAt: new Date().toISOString()
    });
  }
  batch.set(metadataRef, {
    version: PUBLIC_DIRECTORY_VERSION,
    rebuildId,
    memberCount: members.length,
    completedAt: new Date().toISOString()
  });
  await batch.commit();

  const verified = await Promise.all(PUBLIC_DIRECTORY_BUCKETS.map(bucket =>
    getDoc(doc(database, 'publicDirectory', `grade-${bucket}`))
  ));
  if (verified.some(snapshot => !snapshot.exists() || snapshot.data().rebuildId !== rebuildId)) {
    throw new Error('Public directory verification failed; one or more grade partitions are missing.');
  }
  return {
    memberCount: members.length,
    alreadyBuilt: false,
    partitionSizes: Object.fromEntries(results.map(({ bucket, entries, bytes }) => [bucket, { count: entries.length, bytes }]))
  };
}

async function main(): Promise<void> {
  const isEmulator = Boolean(process.env.FIRESTORE_EMULATOR_HOST);
  if (isEmulator) {
    const emulatorAddress = process.env.FIRESTORE_EMULATOR_HOST;
    if (!emulatorAddress) throw new Error('Firestore emulator address was not configured.');
    const [host, port] = emulatorAddress.split(':');
    connectFirestoreEmulator(db, host, Number(port));
  }
  if (!isEmulator && process.env.CONFIRM_PUBLIC_DIRECTORY_REBUILD !== PROJECT_ID) {
    throw new Error(`Refusing a production rebuild. Set CONFIRM_PUBLIC_DIRECTORY_REBUILD=${PROJECT_ID} after pausing officer writes and confirming the target project.`);
  }
  if (db.app.options.projectId !== PROJECT_ID) {
    throw new Error(`Configured Firebase project ${db.app.options.projectId} does not match ${PROJECT_ID}.`);
  }
  const result = await rebuildPublicDirectory(db);
  if (result.alreadyBuilt) {
    console.log('Public directory rebuild already completed; no writes were made.');
    return;
  }
  for (const [bucket, size] of Object.entries(result.partitionSizes)) {
    console.log(`grade-${bucket}: ${size.count} public entries, ${size.bytes} bytes`);
  }
  console.log(`Rebuilt public directory for ${result.memberCount} members using ${Math.ceil(result.memberCount / PAGE_SIZE)} bounded member pages.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error('Public directory rebuild failed:', error);
    process.exitCode = 1;
  });
}

