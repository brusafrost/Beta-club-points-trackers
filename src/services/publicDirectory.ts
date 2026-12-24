import { doc, type Firestore, type Transaction } from 'firebase/firestore';
import type { Member } from '../types';
import { trackedTransactionGet } from './firestoreReadBudget';

export interface PublicDirectoryEntry {
  id: string;
  name: string;
  gradeLevel: number | null;
  totalPoints: number;
}

export interface RankedPublicDirectoryEntry extends PublicDirectoryEntry {
  rank: number;
}

export const PUBLIC_DIRECTORY_BUCKETS = ['9', '10', '11', '12', 'other'] as const;
export const PUBLIC_DIRECTORY_VERSION = 1;
const MAX_DIRECTORY_DOCUMENT_BYTES = 900_000;
const DIRECTORY_METADATA_ID = '_metadata';
let publicDirectoryProjectionUnavailable = false;

export function getPublicDirectoryBucket(gradeLevel: number | undefined): typeof PUBLIC_DIRECTORY_BUCKETS[number] {
  return gradeLevel === 9 || gradeLevel === 10 || gradeLevel === 11 || gradeLevel === 12
    ? String(gradeLevel) as typeof PUBLIC_DIRECTORY_BUCKETS[number]
    : 'other';
}

export function toPublicDirectoryEntry(member: Member): PublicDirectoryEntry {
  const gradeLevel = Number(member.gradeLevel);
  return {
    id: member.id,
    name: String(member.name || `${member.firstName || ''} ${member.lastName || ''}`).trim(),
    gradeLevel: Number.isFinite(gradeLevel) ? gradeLevel : null,
    totalPoints: Number.isFinite(Number(member.totalPoints)) ? Number(member.totalPoints) : 0
  };
}

export function createPublicDirectoryDocuments(members: Member[]): Record<string, PublicDirectoryEntry[]> {
  const documents: Record<string, PublicDirectoryEntry[]> = Object.fromEntries(
    PUBLIC_DIRECTORY_BUCKETS.map(bucket => [bucket, []])
  );
  for (const member of members) {
    documents[getPublicDirectoryBucket(member.gradeLevel)].push(toPublicDirectoryEntry(member));
  }
  for (const entries of Object.values(documents)) {
    entries.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    assertPublicDirectoryDocumentSize(entries);
  }
  return documents;
}

export function assertPublicDirectoryDocumentSize(entries: PublicDirectoryEntry[]): number {
  const bytes = new TextEncoder().encode(JSON.stringify({
    version: PUBLIC_DIRECTORY_VERSION,
    members: entries
  })).length;
  if (bytes > MAX_DIRECTORY_DOCUMENT_BYTES) {
    throw new Error(`A public directory partition is too large (${bytes} bytes). Split the grade into additional partitions before writing.`);
  }
  return bytes;
}

/** Reset only the in-memory availability memo used by emulator tests. */
export function resetPublicDirectoryProjectionCacheForTests(): void {
  publicDirectoryProjectionUnavailable = false;
}

export async function syncPublicDirectoryMembers(
  database: Firestore,
  transaction: Transaction,
  removedMembers: Member[],
  addedMembers: Member[]
): Promise<boolean> {
  // Skip redundant directory transactions when a member's public fields
  // (name, gradeLevel, totalPoints) did not actually change.
  if (removedMembers.length === addedMembers.length && removedMembers.length > 0) {
    const addedById = new Map(addedMembers.map(member => [member.id, toPublicDirectoryEntry(member)]));
    const unchanged = removedMembers.every(removed => {
      const next = addedById.get(removed.id);
      if (!next) return false;
      const prev = toPublicDirectoryEntry(removed);
      return prev.name === next.name
        && prev.gradeLevel === next.gradeLevel
        && prev.totalPoints === next.totalPoints;
    });
    if (unchanged) return true;
  }

  // The public directory is an optional read-only projection. The members
  // collection remains authoritative, so a missing, stale, or partial
  // projection must never block student registration or member/point updates.
  if (publicDirectoryProjectionUnavailable) return false;
  try {
    const metadataSnapshot = await trackedTransactionGet(
      transaction,
      doc(database, 'publicDirectory', DIRECTORY_METADATA_ID),
      {
        file: 'publicDirectory.ts',
        functionName: 'syncPublicDirectoryMembers',
        collection: 'publicDirectory',
        maximum: 1
      }
    );
    if (!metadataSnapshot.exists()) {
      publicDirectoryProjectionUnavailable = true;
      return false;
    }

    const metadata = metadataSnapshot.data();
    if (
      metadata.version !== PUBLIC_DIRECTORY_VERSION
      || typeof metadata.rebuildId !== 'string'
      || !metadata.rebuildId
      || !Number.isInteger(metadata.memberCount)
      || metadata.memberCount < 0
    ) {
      console.warn('Skipping optional public-directory sync because its metadata is missing or unsupported.');
      publicDirectoryProjectionUnavailable = true;
      return false;
    }

    const touchedBuckets = new Set([
      ...removedMembers.map(member => getPublicDirectoryBucket(member.gradeLevel)),
      ...addedMembers.map(member => getPublicDirectoryBucket(member.gradeLevel))
    ]);
    const snapshots = await Promise.all([...touchedBuckets].map(async bucket => {
      const snapshot = await trackedTransactionGet(transaction, doc(database, 'publicDirectory', `grade-${bucket}`), {
        file: 'publicDirectory.ts',
        functionName: 'syncPublicDirectoryMembers',
        collection: 'publicDirectory',
        maximum: 1
      });
      if (!snapshot.exists()) return null;
      const data = snapshot.data();
      if (
        data.version !== PUBLIC_DIRECTORY_VERSION
        || data.rebuildId !== metadata.rebuildId
        || !Array.isArray(data.members)
      ) return null;
      try {
        return { bucket, snapshot, entries: parsePublicDirectoryEntries(data.members) };
      } catch {
        return null;
      }
    }));

    const validSnapshots = snapshots.filter((snapshot): snapshot is NonNullable<typeof snapshot> => snapshot !== null);
    if (validSnapshots.length !== snapshots.length) {
      console.warn('Skipping optional public-directory sync because one or more grade summaries are missing or invalid.');
      publicDirectoryProjectionUnavailable = true;
      return false;
    }

    const removedIds = new Set(removedMembers.map(member => member.id));
    let memberCountDelta = 0;
    const updates = validSnapshots.map(({ bucket, snapshot, entries }) => {
      const updated = new Map(
        entries
          .filter(entry => !removedIds.has(entry.id))
          .map(entry => [entry.id, entry])
      );
      addedMembers
        .filter(member => getPublicDirectoryBucket(member.gradeLevel) === bucket)
        .forEach(member => updated.set(member.id, toPublicDirectoryEntry(member)));
      const sorted = [...updated.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
      assertPublicDirectoryDocumentSize(sorted);
      memberCountDelta += sorted.length - entries.length;
      return { ref: snapshot.ref, members: sorted };
    });

    // Validate every summary before queueing any projection write, so a
    // malformed/oversized optional bucket cannot leave a partial projection.
    const updatedAt = new Date().toISOString();
    updates.forEach(update => {
      transaction.update(update.ref, { members: update.members, updatedAt });
    });
    transaction.update(metadataSnapshot.ref, {
      memberCount: metadata.memberCount + memberCountDelta,
      updatedAt
    });
    return true;
  } catch (error) {
    // Includes local read-budget exhaustion and an unavailable Firestore
    // projection. Do not let this derived directory break core member writes.
    console.warn('Skipping optional public-directory sync:', error);
    publicDirectoryProjectionUnavailable = true;
    return false;
  }
}

export function parsePublicDirectoryEntries(value: unknown): PublicDirectoryEntry[] {
  if (!Array.isArray(value)) throw new Error('The student directory projection is missing or malformed.');
  return value.map((raw: unknown) => {
    if (!raw || typeof raw !== 'object') throw new Error('The student directory contains a malformed entry.');
    const entry = raw as Partial<PublicDirectoryEntry>;
    if (typeof entry.id !== 'string' || typeof entry.name !== 'string') {
      throw new Error('The student directory contains an entry without a display name.');
    }
    const gradeLevel = Number(entry.gradeLevel);
    const totalPoints = Number(entry.totalPoints);
    return {
      id: entry.id,
      name: entry.name,
      gradeLevel: Number.isFinite(gradeLevel) ? gradeLevel : null,
      totalPoints: Number.isFinite(totalPoints) ? totalPoints : 0
    };
  });
}

export function rankPublicDirectory(
  entries: PublicDirectoryEntry[],
  search = ''
): RankedPublicDirectoryEntry[] {
  const searchTerm = search.trim().toLowerCase();
  const ordered = [...entries].sort((a, b) =>
    b.totalPoints - a.totalPoints || a.name.localeCompare(b.name) || a.id.localeCompare(b.id)
  );
  let previousPoints: number | null = null;
  let currentRank = 0;
  return ordered.map((member, index) => {
    if (member.totalPoints !== previousPoints) currentRank = index + 1;
    previousPoints = member.totalPoints;
    return { ...member, rank: currentRank };
  }).filter(member => member.name.toLowerCase().includes(searchTerm));
}
