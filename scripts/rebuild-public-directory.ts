import { collection, connectFirestoreEmulator, doc, documentId, getDoc, getDocs, limit, orderBy, query, startAfter, writeBatch, type DocumentSnapshot, type Firestore, type QueryDocumentSnapshot } from 'firebase/firestore';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { db } from '../src/firebase';
import { assertPublicDirectoryDocumentSize, createPublicDirectoryDocuments, PUBLIC_DIRECTORY_BUCKETS, PUBLIC_DIRECTORY_VERSION, type PublicDirectoryEntry } from '../src/services/publicDirectory';
import type { Member } from '../src/types';

const PROJECT_ID = 'compact-plexus-clcf1';
const PAGE_SIZE = 100;
const METADATA_ID = '_metadata';

async function verifyExistingPublicDirectory(
  database: Firestore,
  metadataSnapshot: DocumentSnapshot
): Promise<number> {
  const metadata = metadataSnapshot.data();
  const issues: string[] = [];
  if (metadata?.version !== PUBLIC_DIRECTORY_VERSION) {
    issues.push(`metadata version must be ${PUBLIC_DIRECTORY_VERSION}`);
  }
  if (typeof metadata?.rebuildId !== 'string' || metadata.rebuildId.length === 0) {
    issues.push('metadata rebuildId must be a non-empty string');
  }
  if (!Number.isInteger(metadata?.memberCount) || metadata.memberCount < 0) {
    issues.push('metadata memberCount must be a non-negative integer');
  }

  const summaries = await Promise.all(PUBLIC_DIRECTORY_BUCKETS.map(async bucket => ({
    bucket,
    snapshot: await getDoc(doc(database, 'publicDirectory', `grade-${bucket}`))
  })));
  const seenMemberIds = new Set<string>();
  let totalMembers = 0;
  for (const { bucket, snapshot } of summaries) {
    if (!snapshot.exists()) {
      issues.push(`grade-${bucket} document is missing`);
      continue;
    }
    const summary = snapshot.data();
    if (summary.version !== PUBLIC_DIRECTORY_VERSION) {
      issues.push(`grade-${bucket} version must be ${PUBLIC_DIRECTORY_VERSION}`);
    }
    if (summary.rebuildId !== metadata?.rebuildId) {
      issues.push(`grade-${bucket} rebuildId does not match metadata`);
    }
    if (!Array.isArray(summary.members)) {
      issues.push(`grade-${bucket} members must be an array`);
      continue;
    }
    totalMembers += summary.members.length;
    for (const entry of summary.members) {
      if (!entry || typeof entry.id !== 'string' || entry.id.length === 0) {
        issues.push(`grade-${bucket} contains a member without a valid ID`);
        continue;
      }
      if (seenMemberIds.has(entry.id)) {
        issues.push(`duplicate member ID ${entry.id} appears in public directory summaries`);
      } else {
        seenMemberIds.add(entry.id);
      }
    }
  }
  if (Number.isInteger(metadata?.memberCount) && totalMembers !== metadata.memberCount) {
    issues.push(`summary member count ${totalMembers} does not match metadata memberCount ${metadata.memberCount}`);
  }
  if (issues.length > 0) {
    throw new Error(`Public directory integrity verification failed: ${issues.join('; ')}.`);
  }
  return metadata!.memberCount as number;
}

export async function rebuildPublicDirectory(database: Firestore): Promise<{ memberCount: number; alreadyBuilt: boolean; partitionSizes: Record<string, { count: number; bytes: number }> }> {
  const metadataRef = doc(database, 'publicDirectory', METADATA_ID);
  const existingMetadata = await getDoc(metadataRef);
  if (existingMetadata.exists()) {
    const memberCount = await verifyExistingPublicDirectory(database, existingMetadata);
    return { memberCount, alreadyBuilt: true, partitionSizes: {} };
  }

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

