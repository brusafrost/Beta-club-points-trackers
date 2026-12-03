import assert from 'node:assert/strict';
import { connectFirestoreEmulator, deleteDoc, doc, getDoc, setDoc, terminate, writeBatch } from 'firebase/firestore';
import { db } from './src/firebase.ts';
import { BetaStorage } from './src/services/storage.ts';
import { clearSessionCachePrefix, getSessionReadBudget, resetSessionReadBudgetForTests } from './src/services/firestoreReadBudget.ts';
import { createPublicDirectoryDocuments, parsePublicDirectoryEntries, PUBLIC_DIRECTORY_BUCKETS, rankPublicDirectory } from './src/services/publicDirectory.ts';
import { rebuildPublicDirectory } from './scripts/rebuild-public-directory.ts';
import { getStudentLifetimePoints } from './src/utils/studentLifetimePoints.ts';
import type { Member, OldTranscriptEntry, Submission } from './src/types/index.ts';

const emulatorAddress = process.env.FIRESTORE_EMULATOR_HOST;
if (!emulatorAddress) throw new Error('Run this test through the Firestore emulator; refusing to use a non-emulator database.');
const separatorIndex = emulatorAddress.lastIndexOf(':');
if (separatorIndex <= 0) throw new Error(`Invalid Firestore emulator address: ${emulatorAddress}`);
connectFirestoreEmulator(db, emulatorAddress.slice(0, separatorIndex), Number(emulatorAddress.slice(separatorIndex + 1)));

const sessionValues = new Map<string, string>();
const localValues = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => localValues.get(key) ?? null,
    setItem: (key: string, value: string) => localValues.set(key, value),
    removeItem: (key: string) => localValues.delete(key),
    clear: () => localValues.clear(),
    get length() { return localValues.size; },
    key: (index: number) => [...localValues.keys()][index] ?? null
  }
});
Object.defineProperty(globalThis, 'sessionStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => sessionValues.get(key) ?? null,
    setItem: (key: string, value: string) => sessionValues.set(key, value),
    removeItem: (key: string) => sessionValues.delete(key),
    clear: () => sessionValues.clear(),
    get length() { return sessionValues.size; },
    key: (index: number) => [...sessionValues.keys()][index] ?? null
  }
});

const unique = Date.now().toString();
const targetId = `history-target-${unique}`;
const targetStudentId = '900000001';
const targetEmail = `history-${unique}@example.invalid`;
const targetMember: Member = {
  id: targetId,
  firstName: 'History',
  lastName: 'Target',
  name: 'History Target',
  email: targetEmail,
  studentId: targetStudentId,
  totalPoints: 20,
  gradeLevel: 9,
  passwordData: 'must-not-leak',
  hasPassword: true
};
const sampleMembers: Member[] = Array.from({ length: 300 }, (_, index) => {
  const gradeLevel = 9 + (index % 4);
  return {
    id: `directory-sample-${String(index).padStart(3, '0')}`,
    firstName: 'Sample',
    lastName: `Member ${index}`,
    name: `Sample Member ${String(index).padStart(3, '0')}`,
    email: `private-${index}@example.invalid`,
    studentId: String(700000000 + index),
    totalPoints: index % 41,
    gradeLevel,
    passwordData: 'private-hash',
    hasPassword: true
  };
});
sampleMembers[0] = targetMember;
const submissionRefs = Array.from({ length: 35 }, (_, index) =>
  doc(db, 'submissions', `history-${unique}-${String(index).padStart(3, '0')}`)
);
const awardRefs = Array.from({ length: 13 }, (_, index) =>
  doc(db, 'meetingPointAwards', `history-award-${unique}-${String(index).padStart(3, '0')}`)
);
const transcriptRefs = Array.from({ length: 8 }, (_, index) =>
  doc(db, 'oldTranscriptEntries', `history-transcript-${unique}-${String(index).padStart(3, '0')}`)
);
const unrelatedSubmissionRef = doc(db, 'submissions', `history-unrelated-${unique}`);

async function seedData(): Promise<void> {
  for (let offset = 0; offset < sampleMembers.length; offset += 400) {
    const batch = writeBatch(db);
    sampleMembers.slice(offset, offset + 400).forEach(member => batch.set(doc(db, 'members', member.id), member));
    await batch.commit();
  }
  const batch = writeBatch(db);
  submissionRefs.forEach((reference, index) => {
    const submission: Submission = {
      id: reference.id,
      studentName: targetMember.name,
      studentId: targetStudentId,
      studentEmail: targetEmail,
      category: 'Beta Service',
      activityType: 'BETA',
      hours: 1,
      points: 1,
      date: `2026-10-${String((index % 28) + 1).padStart(2, '0')}`,
      assignedTo: 'Officer',
      proofUrl: '',
      status: index % 4 === 0 ? 'Pending' : 'Approved',
      timestamp: new Date(Date.UTC(2026, 9, index)).toISOString()
    };
    batch.set(reference, submission);
  });
  awardRefs.forEach((reference, index) => batch.set(reference, {
    id: reference.id,
    memberId: targetId,
    meetingName: `Meeting ${index}`,
    points: 1,
    awardedBy: 'Officer',
    timestamp: new Date(Date.UTC(2026, 8, index)).toISOString()
  }));
  transcriptRefs.forEach((reference, index) => {
    const entry: OldTranscriptEntry = {
      id: reference.id,
      memberId: targetId,
      studentId: targetStudentId,
      studentName: targetMember.name,
      sourceYear: '2025-2026',
      category: `Carryover ${index}`,
      points: index + 1,
      importedAt: new Date(Date.UTC(2026, 7, index)).toISOString(),
      status: 'matched',
      matchedBy: 'studentId'
    };
    batch.set(reference, entry);
  });
  batch.set(unrelatedSubmissionRef, {
    id: unrelatedSubmissionRef.id,
    studentId: '900000002',
    studentEmail: 'someone-else@example.invalid',
    category: 'Other student',
    status: 'Approved',
    points: 500,
    timestamp: new Date().toISOString()
  });
  await batch.commit();
}

async function run(): Promise<void> {
  try {
    resetSessionReadBudgetForTests();
    clearSessionCachePrefix('student-directory');
    await seedData();

    const rebuild = await rebuildPublicDirectory(db);
    assert.equal(rebuild.memberCount, 300);
    assert.equal(rebuild.alreadyBuilt, false);
    assert.deepEqual(Object.keys(rebuild.partitionSizes).sort(), [...PUBLIC_DIRECTORY_BUCKETS].sort());
    assert.ok(Object.values(rebuild.partitionSizes).every(partition => partition.bytes < 900_000));
    const secondRebuild = await rebuildPublicDirectory(db);
    assert.equal(secondRebuild.alreadyBuilt, true, 'the one-time rebuild should be a no-write operation on repeat');

    BetaStorage.setSessionDataScope({
      token: 'directory-student-token',
      email: targetEmail,
      isOfficer: false,
      memberId: targetId
    });
    const directoryReadsBefore = getSessionReadBudget().used;
    const directory = await BetaStorage.loadStudentDirectory();
    assert.equal(directory.length, 300);
    assert.equal(getSessionReadBudget().used - directoryReadsBefore, 5, 'the complete directory should load in five summary-document reads');
    assert.ok(directory.every(entry => Object.keys(entry).sort().join(',') === 'gradeLevel,id,name,totalPoints'));
    assert.equal(directory.some(entry => 'email' in entry || 'studentId' in entry || 'passwordData' in entry), false);
    const ranked = rankPublicDirectory(directory);
    assert.equal(ranked[0].name, 'Sample Member 040');
    assert.equal(rankPublicDirectory(directory, 'history target')[0].name, 'History Target');
    const builtDocs = createPublicDirectoryDocuments(sampleMembers);
    assert.equal(Object.values(builtDocs).reduce((sum, entries) => sum + entries.length, 0), 300);
    assert.deepEqual(parsePublicDirectoryEntries(builtDocs['9'])[0], {
      id: targetId,
      name: targetMember.name,
      gradeLevel: 9,
      totalPoints: 20
    });

    const login = await BetaStorage.loginStudent(targetStudentId);
    assert.equal(login.success, true);
    const studentSession = {
      token: login.token || 'history-test-token',
      email: login.member?.email || targetEmail,
      isOfficer: false,
      memberId: targetId
    };
    BetaStorage.setSessionDataScope(studentSession);
    await BetaStorage.loadSessionData(studentSession);
    assert.equal(BetaStorage.getSubmissions().length, 10, 'the initial submission history page should be bounded to ten');
    assert.equal(BetaStorage.getMeetingPointAwards().length, 10, 'the initial meeting history page should be bounded to ten');
    assert.equal(BetaStorage.getOldTranscriptEntriesForMember(targetId).length, 8, 'the first transcript page should include all fewer-than-ten entries');
    assert.equal(BetaStorage.getSubmissions().some(submission => submission.id === unrelatedSubmissionRef.id), false);

    let safetyPages = 0;
    while (BetaStorage.getStudentHistoryStatus(targetId).hasMore) {
      await BetaStorage.loadNextStudentHistoryPage(studentSession);
      safetyPages += 1;
      assert.ok(safetyPages <= 5, 'cursor paging should reach history completion without looping');
    }
    assert.equal(BetaStorage.getStudentHistoryStatus(targetId).complete, true);
    assert.equal(BetaStorage.getSubmissions().length, 35, 'all records beyond 15 and 30 must be appended');
    assert.equal(new Set(BetaStorage.getSubmissions().map(item => item.id)).size, 35, 'paged submissions must be deduplicated by document ID');
    assert.equal(BetaStorage.getMeetingPointAwards().length, 13);
    assert.equal(new Set(BetaStorage.getMeetingPointAwards().map(item => item.id)).size, 13);
    assert.equal(BetaStorage.getOldTranscriptEntriesForMember(targetId).length, 8);
    assert.equal(
      getStudentLifetimePoints(20, BetaStorage.getOldTranscriptEntriesForMember(targetId), true),
      56,
      'stored member points plus all previous-year transcript entries should form the lifetime total'
    );
    assert.equal(getStudentLifetimePoints(20, BetaStorage.getOldTranscriptEntriesForMember(targetId).slice(0, 3), false), null);

    const updatedPoints = await BetaStorage.setMemberTotalPoints(targetId, 27);
    assert.equal(updatedPoints.success, true);
    const updatedProfile = await BetaStorage.updateProfile(targetId, 'Updated', 'History Target', targetEmail, 12, targetStudentId);
    assert.equal(updatedProfile.success, true);
    const updatedDirectory = await BetaStorage.loadStudentDirectory();
    const updatedEntry = updatedDirectory.find(entry => entry.id === targetId);
    assert.deepEqual(updatedEntry, {
      id: targetId,
      name: 'Updated History Target',
      gradeLevel: 12,
      totalPoints: 27
    }, 'directory summaries must track point and profile edits atomically');

    const memberDoc = await getDoc(doc(db, 'members', targetId));
    assert.equal(memberDoc.data()?.totalPoints, 27);
    console.log('Student history and directory emulator test passed: 300-member directory in five reads, private fields excluded, 35 submissions, 13 meeting awards, 8 transcript rows, automatic-page API completion, accurate carryover points, and atomic profile/point summary updates.');
  } finally {
    BetaStorage.setSessionDataScope(null);
    await Promise.all([
      ...sampleMembers.map(member => deleteDoc(doc(db, 'members', member.id))),
      ...submissionRefs.map(reference => deleteDoc(reference)),
      ...awardRefs.map(reference => deleteDoc(reference)),
      ...transcriptRefs.map(reference => deleteDoc(reference)),
      deleteDoc(unrelatedSubmissionRef),
      ...PUBLIC_DIRECTORY_BUCKETS.map(bucket => deleteDoc(doc(db, 'publicDirectory', `grade-${bucket}`))),
      deleteDoc(doc(db, 'publicDirectory', '_metadata'))
    ].map(request => request.catch(() => undefined)));
    await terminate(db);
  }
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
