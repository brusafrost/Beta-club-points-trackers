import assert from 'node:assert/strict';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { collection, connectFirestoreEmulator, deleteDoc, doc, getDoc, limit, query, setDoc, terminate, writeBatch } from 'firebase/firestore';
import { db } from './src/firebase.ts';
import App from './src/App.tsx';
import { BetaStorage } from './src/services/storage.ts';
import { clearPersistentPublicCache, clearSessionCachePrefix, estimateBillableReadUnits, getPersistentPublicCache, getSessionCache, getSessionReadBudget, resetSessionReadBudget, resetSessionReadBudgetForTests, setFirestoreReadTraceForTests, setPersistentPublicCache, setSessionCache, trackedGetDocs } from './src/services/firestoreReadBudget.ts';
import { PUBLIC_DIRECTORY_BUCKETS, PUBLIC_DIRECTORY_VERSION, resetPublicDirectoryProjectionCacheForTests } from './src/services/publicDirectory.ts';

const emulatorAddress = process.env.FIRESTORE_EMULATOR_HOST;
if (!emulatorAddress) throw new Error('Run this test through the Firestore emulator; refusing to use a non-emulator database.');

const separatorIndex = emulatorAddress.lastIndexOf(':');
if (separatorIndex <= 0) throw new Error(`Invalid Firestore emulator address: ${emulatorAddress}`);

connectFirestoreEmulator(db, emulatorAddress.slice(0, separatorIndex), Number(emulatorAddress.slice(separatorIndex + 1)));

const localValues = new Map<string, string>();
const sessionValues = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => localValues.get(key) ?? null,
    setItem: (key: string, value: string) => localValues.set(key, value),
    removeItem: (key: string) => localValues.delete(key),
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

const studentId = `8${Date.now().toString().slice(-9)}`;
const accountRef = doc(db, 'members', studentId);
const missingDirectoryStudentId = `7${Date.now().toString().slice(-9)}`;
const missingDirectoryAccountRef = doc(db, 'members', missingDirectoryStudentId);
const directoryMetadataRef = doc(db, 'publicDirectory', '_metadata');
const legacyDuplicateRef = doc(db, 'members', `${studentId}-legacy`);
const ownSubmissionRef = doc(db, 'submissions', `scope-own-${studentId}`);
const ownApprovedSubmissionRef = doc(db, 'submissions', `scope-approved-own-${studentId}`);
const approvalSubmissionRef = doc(db, 'submissions', `scope-approval-${studentId}`);
const officerApprovalRef = doc(db, 'submissions', `zz-officer-approval-${studentId}`);
const otherSubmissionRef = doc(db, 'submissions', `scope-other-${studentId}`);
const createdSubmissionIds: string[] = [];
const matrixMemberRefs = Array.from({ length: 28 }, (_, index) =>
  doc(db, 'members', `matrix-${studentId}-${index}`)
);
const officerRosterRefs = Array.from({ length: 25 }, (_, index) =>
  doc(db, 'members', `officer-roster-${studentId}-${index}`)
);
const pendingSubmissionRefs = Array.from({ length: 30 }, (_, index) =>
  doc(db, 'submissions', `pending-${studentId}-${String(index).padStart(2, '0')}`)
);
const batchApprovalRunId = Date.now().toString();
const batchApprovalMembers = Array.from({ length: 100 }, (_, index) => {
  const suffix = String(index).padStart(3, '0');
  return {
    id: `batch-approval-${batchApprovalRunId}-${suffix}`,
    firstName: 'Batch',
    lastName: `Approver ${suffix}`,
    name: `A Batch Approver ${suffix}`,
    email: `batch-approval-${batchApprovalRunId}-${suffix}@example.invalid`,
    studentId: `${studentId.slice(0, 5)}${String(index).padStart(5, '0')}`,
    totalPoints: 0,
    gradeLevel: 11
  };
});
const batchApprovalMemberRefs = batchApprovalMembers.map(member => doc(db, 'members', member.id));
const batchApprovalSubmissionRefs = batchApprovalMembers.map((_, index) =>
  doc(db, 'submissions', `zz-batch-approval-${batchApprovalRunId}-${String(index).padStart(3, '0')}`)
);
const batchApprovalNonBetaRef = doc(db, 'submissions', `zz-batch-approval-nonbeta-${batchApprovalRunId}`);

async function run(): Promise<void> {
  assert.equal(estimateBillableReadUnits(0, 'server-response'), 1, 'an empty server query still has a minimum read estimate');
  assert.equal(estimateBillableReadUnits(7, 'server-response'), 7, 'server results should count their returned documents');
  assert.equal(estimateBillableReadUnits(7, 'firestore-cache'), 0, 'cached documents must not consume the local server-read safeguard');
  assert.equal(estimateBillableReadUnits(0, 'app'), 0, 'application-cache hits must not consume the local server-read safeguard');
  clearPersistentPublicCache('student-events-v1');
  setPersistentPublicCache('cache-test', [{ name: 'Public Test Category', type: 'BETA' }]);
  assert.deepEqual(getPersistentPublicCache('cache-test'), [{ name: 'Public Test Category', type: 'BETA' }], 'public reference data should survive in the durable browser cache');
  clearPersistentPublicCache('cache-test');
  assert.equal(getPersistentPublicCache('cache-test'), null, 'public cache entries should be removable');
  try {
    const storageWarnings: string[] = [];
    BetaStorage.setOnStorageError(message => storageWarnings.push(message));
    const registrationWithoutDirectory = await BetaStorage.registerMember(
      'Directory',
      'Unavailable',
      missingDirectoryStudentId,
      `directory-${missingDirectoryStudentId}@example.invalid`
    );
    assert.equal(registrationWithoutDirectory.success, true, 'registration should continue when the public directory has not been initialized');
    assert.equal((await getDoc(missingDirectoryAccountRef)).exists(), true, 'registration should preserve the newly created member record');
    assert.equal(storageWarnings.length, 0, 'an unavailable optional roster must not create student-facing errors');
    assert.equal((await getDoc(directoryMetadataRef)).exists(), false, 'registration must not fabricate or initialize a partial directory projection');
    const pointUpdateWithoutDirectory = await BetaStorage.setMemberTotalPoints(missingDirectoryStudentId, 3);
    assert.equal(pointUpdateWithoutDirectory.success, true, 'member point edits should not be blocked by an uninitialized optional directory projection');
    assert.equal((await getDoc(missingDirectoryAccountRef)).data()?.totalPoints, 3, 'point edits must preserve the authoritative stored balance without a directory');
    await deleteDoc(missingDirectoryAccountRef);
    BetaStorage.clearSession();

    const partialDirectoryStudentId = `6${Date.now().toString().slice(-9)}`;
    const partialDirectoryAccountRef = doc(db, 'members', partialDirectoryStudentId);
    await setDoc(directoryMetadataRef, {
      version: PUBLIC_DIRECTORY_VERSION,
      rebuildId: 'partial-directory-test',
      memberCount: 0
    });
    resetPublicDirectoryProjectionCacheForTests();
    const registrationWithPartialDirectory = await BetaStorage.registerMember(
      'Partial',
      'Directory',
      partialDirectoryStudentId,
      `partial-${partialDirectoryStudentId}@example.invalid`
    );
    assert.equal(registrationWithPartialDirectory.success, true, 'a missing grade partition must not block student registration');
    assert.equal((await getDoc(partialDirectoryAccountRef)).exists(), true, 'registration must still create the authoritative member record');
    assert.equal((await getDoc(doc(db, 'publicDirectory', 'grade-11'))).exists(), false, 'student registration must not fabricate a missing directory partition');
    await deleteDoc(partialDirectoryAccountRef);
    await deleteDoc(directoryMetadataRef);
    BetaStorage.clearSession();

    await setDoc(directoryMetadataRef, {
      version: PUBLIC_DIRECTORY_VERSION,
      rebuildId: 'student-account-test',
      memberCount: 0
    });
    await Promise.all(PUBLIC_DIRECTORY_BUCKETS.map(bucket => setDoc(doc(db, 'publicDirectory', `grade-${bucket}`), {
      version: PUBLIC_DIRECTORY_VERSION,
      rebuildId: 'student-account-test',
      members: []
    })));
    resetPublicDirectoryProjectionCacheForTests();
    setFirestoreReadTraceForTests(true);
    resetSessionReadBudgetForTests();
    BetaStorage.setSessionDataScope(null);
    renderToString(React.createElement(React.StrictMode, null, React.createElement(App)));
    assert.equal(getSessionReadBudget().used, 0, 'rendering the site before login must perform zero Firestore reads');
    await BetaStorage.loginStudent('123');
    assert.equal(getSessionReadBudget().used, 0, 'invalid credentials must not issue a Firestore query');

    const registrationResults = await Promise.all([
      BetaStorage.registerMember('Test', 'Student', studentId, `test-${studentId}@example.invalid`),
      BetaStorage.registerMember('Second', 'Attempt', studentId, `other-${studentId}@example.invalid`)
    ]);
    const winningRegistrationIndex = registrationResults.findIndex(result => result.success);
    assert.notEqual(winningRegistrationIndex, -1, 'one concurrent registration must succeed');
    assert.equal(registrationResults.filter(result => result.success).length, 1, 'concurrent registrations must create only one account');
    const expectedOriginalName = winningRegistrationIndex === 0 ? 'Test Student' : 'Second Attempt';
    assert.equal((await getDoc(accountRef)).exists(), true);
    assert.equal((await getDoc(directoryMetadataRef)).data()?.memberCount, 1, 'registration should keep public-directory metadata synchronized');

    const duplicateRegistration = await BetaStorage.registerMember('Another', 'Attempt', studentId, '');
    assert.equal(duplicateRegistration.success, false, 'a duplicate ID must not create or overwrite a profile');

    const login = await BetaStorage.loginStudent(studentId);
    assert.equal(login.success, true);
    assert.equal(login.member?.id, studentId);

    const member = (await getDoc(accountRef)).data();
    assert.ok(member);
    await setDoc(legacyDuplicateRef, { ...member, id: `${studentId}-legacy` });
    const ambiguousLogin = await BetaStorage.loginStudent(studentId);
    assert.equal(ambiguousLogin.success, false);
    assert.match(ambiguousLogin.error || '', /multiple profiles/i);

    const registeredAccount = (await getDoc(accountRef)).data();
    assert.equal(registeredAccount?.name, expectedOriginalName, 'a failed duplicate registration must preserve the winning profile');
    await deleteDoc(legacyDuplicateRef);

    await Promise.all([
      setDoc(ownSubmissionRef, {
        id: ownSubmissionRef.id,
        studentId,
        studentEmail: registeredAccount?.email,
        timestamp: new Date().toISOString(),
        category: 'Emulator Save Test',
        status: 'Pending',
        points: 1
      }),
      setDoc(otherSubmissionRef, {
        id: otherSubmissionRef.id,
        studentId: `${studentId}0`,
        studentEmail: `outsider-${studentId}@example.invalid`,
        timestamp: new Date().toISOString(),
        category: 'Emulator Save Test',
        status: 'Approved',
        points: 3
      })
    ]);
    sessionValues.clear();
    resetSessionReadBudgetForTests();
    const dashboardLogin = await BetaStorage.loginStudent(studentId);
    assert.equal(dashboardLogin.success, true);
    assert.equal(getSessionReadBudget().used, 1, 'student ID sign-in should read only its matching member document');
    const dashboardSession = {
      token: dashboardLogin.token || 'test-token',
      email: dashboardLogin.member?.email || '',
      isOfficer: false,
      memberId: studentId,
      name: dashboardLogin.member?.name || ''
    };
    BetaStorage.setSessionDataScope(dashboardSession);
    assert.equal(BetaStorage.getMembers().length, 1, 'student sign-in should keep the matching profile already read during login');
    await Promise.all([
      BetaStorage.loadSessionData(dashboardSession),
      BetaStorage.loadSessionData(dashboardSession)
    ]);
    assert.deepEqual(
      BetaStorage.getMembers().map(profile => profile.id),
      [studentId],
      'a student dashboard must load only the student profile'
    );
    assert.deepEqual(
      BetaStorage.getSubmissions().map(submission => submission.id),
      [ownSubmissionRef.id],
      'a student dashboard query must return only that student’s submissions'
    );
    const dashboardReads = getSessionReadBudget().used;
    assert.ok(dashboardReads <= 6, 'student dashboard should load bounded personal history and its event catalog without unnecessary roster reads');
    assert.ok(Array.isArray(getPersistentPublicCache('student-events-v1')), 'student sign-in should automatically cache the event catalog for the submission form');
    await BetaStorage.loadSessionData(dashboardSession);
    assert.equal(getSessionReadBudget().used, dashboardReads, 'a dashboard reload within the TTL must use the session and public caches');
    await BetaStorage.loadSessionData(dashboardSession, true);
    assert.ok(getSessionReadBudget().used <= dashboardReads + 5, 'a forced refresh should add only config, three bounded personal history pages, and one event catalog page at most');

    await setDoc(ownApprovedSubmissionRef, {
      id: ownApprovedSubmissionRef.id,
      studentId,
      studentEmail: registeredAccount?.email,
      timestamp: new Date().toISOString(),
      category: 'Approved Points Test',
      status: 'Approved',
      points: 2
    });
    await setDoc(accountRef, { totalPoints: 2, manualPointAdjustment: 0 }, { merge: true });
    const readsBeforePointEditing = getSessionReadBudget().used;
    assert.equal(await BetaStorage.updateMemberInline(studentId, 'totalPoints', 2), true);
    assert.equal(getSessionReadBudget().used, readsBeforePointEditing + 3, 'inline point edits read the member, projection metadata, and one directory summary');
    const adjustedPoints = await BetaStorage.setMemberTotalPoints(studentId, 5);
    assert.equal(adjustedPoints.success, true, 'manual point editing should update a member total');
    assert.equal(getSessionReadBudget().used, readsBeforePointEditing + 6, 'editing the total should not run an aggregate submission query');
    assert.equal(BetaStorage.getMemberById(studentId)?.manualPointAdjustment, 3, 'manual adjustments should preserve the existing earned-point portion');
    const syncedDirectory = (await getDoc(doc(db, 'publicDirectory', 'grade-11'))).data();
    assert.equal(syncedDirectory?.members.find((entry: { id: string }) => entry.id === studentId)?.totalPoints, 5, 'point changes should update the public roster projection');
    assert.equal((await getDoc(directoryMetadataRef)).data()?.memberCount, 1, 'point changes must preserve the correct directory member count');

    await setDoc(approvalSubmissionRef, {
      id: approvalSubmissionRef.id,
      studentName: expectedOriginalName,
      studentId,
      studentEmail: registeredAccount?.email,
      timestamp: new Date().toISOString(),
      category: 'Officer Bonus Test',
      status: 'Pending',
      points: 1,
      hours: 0
    });
    await BetaStorage.loadSessionData(dashboardSession, true);
    const readsBeforeApproval = getSessionReadBudget().used;
    const [approval, duplicateApproval] = await Promise.all([
      BetaStorage.approveSubmission(approvalSubmissionRef.id),
      BetaStorage.approveSubmission(approvalSubmissionRef.id)
    ]);
    assert.equal([approval, duplicateApproval].filter(result => result.success).length, 1, 'concurrent approvals should award points exactly once');
    const approvedMember = await getDoc(accountRef);
    assert.equal(approvedMember.data()?.totalPoints, 6, 'approval should increment the stored member total');
    assert.ok(getSessionReadBudget().used <= readsBeforeApproval + 12, 'approval should read only the affected records and summary, not rescan history');
    const rejections = await Promise.all([
      BetaStorage.rejectSubmission(approvalSubmissionRef.id),
      BetaStorage.rejectSubmission(approvalSubmissionRef.id)
    ]);
    assert.equal(rejections.filter(result => result.success).length, 1, 'a repeated rejection must not subtract points twice');
    const rejectedMember = await getDoc(accountRef);
    assert.equal(rejectedMember.data()?.totalPoints, 5, 'rejecting an approved submission should remove its points');
    assert.ok(getSessionReadBudget().used <= readsBeforeApproval + 20, 'rejection should read only the affected records and summary, not rescan history');

    await Promise.all([
      setDoc(officerApprovalRef, {
        id: officerApprovalRef.id,
        studentName: expectedOriginalName,
        studentId,
        studentEmail: registeredAccount?.email,
        timestamp: new Date().toISOString(),
        category: 'Officer Approval Test',
        status: 'Pending',
        points: 1,
        hours: 0
      }),
      ...pendingSubmissionRefs.map((reference, index) => setDoc(reference, {
        id: reference.id,
        studentId: `${studentId}-pending-${index}`,
        studentEmail: `pending-${index}@example.invalid`,
        timestamp: new Date(Date.now() - index * 1000).toISOString(),
        category: 'Queue Test',
        status: 'Pending',
        points: 1
      })),
      ...matrixMemberRefs.map((reference, index) => setDoc(reference, {
        id: reference.id,
        firstName: 'Matrix',
        lastName: `Student ${index}`,
        name: `Matrix Student ${index}`,
        email: `matrix-${studentId}-${index}@example.invalid`,
        studentId: `${studentId.slice(0, 7)}${String(index).padStart(2, '0')}`,
        totalPoints: index
      })),
      ...officerRosterRefs.map((reference, index) => setDoc(reference, {
        id: reference.id,
        firstName: 'Officer',
        lastName: `Roster ${index}`,
        name: `Officer Roster ${index}`,
        email: `officer-roster-${studentId}-${index}@example.invalid`,
        studentId: `${studentId.slice(0, 7)}${String(index + 30).padStart(2, '0')}`,
        totalPoints: index
      }))
    ]);

    sessionValues.clear();
    resetSessionReadBudgetForTests();
    BetaStorage.setSessionDataScope({
      token: 'officer-test-token',
      email: 'officer@example.invalid',
      isOfficer: true
    });
    await BetaStorage.loadSessionData({ token: 'officer-test-token', email: 'officer@example.invalid', isOfficer: true });
    assert.equal(getSessionReadBudget().limit, 2500, 'officer sessions should receive the 2500-read ceiling');
    const [pendingPage, duplicatePendingPage] = await Promise.all([
      BetaStorage.loadOfficerPendingSubmissions(),
      BetaStorage.loadOfficerPendingSubmissions()
    ]);
    assert.equal(pendingPage.loaded, 25, 'officer pending queue should be capped at 25 records');
    assert.deepEqual(duplicatePendingPage, pendingPage, 'concurrent pending-page requests should share a single Firestore query');
    assert.equal(BetaStorage.getMembers().length, 0, 'loading the pending queue should not fetch the full roster');
    const approvalWithoutRoster = await BetaStorage.approveSubmission(officerApprovalRef.id);
    assert.equal(approvalWithoutRoster.success, true, 'officers should be able to approve a submission without first loading the full roster');
    assert.equal((await getDoc(accountRef)).data()?.totalPoints, 6, 'approval should find and update only the submitting member');
    const [firstRosterPage, duplicateRosterPage] = await Promise.all([
      BetaStorage.loadOfficerRosterPage(),
      BetaStorage.loadOfficerRosterPage()
    ]);
    assert.equal(firstRosterPage.members.length, 25, 'the first officer roster page should load 25 records');
    assert.deepEqual(duplicateRosterPage, firstRosterPage, 'concurrent roster-page requests should share a single Firestore query');
    assert.equal(firstRosterPage.hasMore, true);
    const secondRosterPage = await BetaStorage.loadOfficerRosterPage();
    assert.equal(secondRosterPage.members.length, 25, 'officers should be able to load a full second roster page');
    assert.equal(secondRosterPage.hasMore, true);
    assert.equal(getSessionReadBudget().used, 81, 'officer config, approvals, directory metadata/synchronization, and two roster pages should fit below 500 reads');

    setFirestoreReadTraceForTests(false);
    const emptyReadQuery = query(collection(db, 'read-budget-empty-test'), limit(1));
    const readsToOfficerCeiling = getSessionReadBudget().remaining;
    for (let index = 0; index < readsToOfficerCeiling; index++) {
      await trackedGetDocs(emptyReadQuery, {
        file: 'test_student_account.ts',
        functionName: 'officerBudgetCeilingTest',
        collection: 'read-budget-empty-test',
        maximum: 1
      });
    }
    assert.equal(getSessionReadBudget().used, 2500, 'the officer read ceiling should stop at exactly 2500 estimates');
    await assert.rejects(
      trackedGetDocs(emptyReadQuery, {
        file: 'test_student_account.ts',
        functionName: 'officerBudgetCeilingTest',
        collection: 'read-budget-empty-test',
        maximum: 1
      }),
      /read budget reached \(2500\/2500\)/,
      'further officer reads must be blocked after the 2500-read ceiling'
    );
    resetSessionReadBudget();
    assert.equal(getSessionReadBudget().used, 0, 'an explicit budget reset should allow an officer to continue');
    assert.equal(getSessionReadBudget().limit, 2500, 'resetting an officer budget must preserve the officer limit');
    await Promise.all(officerRosterRefs.map(reference => deleteDoc(reference)));

    const batchApprovalGradeRef = doc(db, 'publicDirectory', 'grade-11');
    const [originalDirectoryMetadata, originalGradeDirectory] = await Promise.all([
      getDoc(directoryMetadataRef),
      getDoc(batchApprovalGradeRef)
    ]);
    assert.ok(originalDirectoryMetadata.exists(), 'the 100-approval test needs initialized directory metadata');
    assert.ok(originalGradeDirectory.exists(), 'the 100-approval test needs an initialized grade summary');
    const originalMetadataData = originalDirectoryMetadata.data()!;
    const originalGradeData = originalGradeDirectory.data()!;
    const originalGradeMembers = Array.isArray(originalGradeData.members) ? originalGradeData.members : [];
    try {
      const setupBatch = writeBatch(db);
      batchApprovalMembers.forEach((member, index) => {
        setupBatch.set(batchApprovalMemberRefs[index], member);
        setupBatch.set(batchApprovalSubmissionRefs[index], {
          id: batchApprovalSubmissionRefs[index].id,
          studentName: member.name,
          studentId: member.studentId,
          studentEmail: member.email,
          timestamp: new Date().toISOString(),
          category: '100-person approval regression',
          activityType: 'BETA',
          status: 'Pending',
          points: 1,
          hours: 0
        });
      });
      setupBatch.set(batchApprovalNonBetaRef, {
        id: batchApprovalNonBetaRef.id,
        studentName: batchApprovalMembers[0].name,
        studentId: batchApprovalMembers[0].studentId,
        studentEmail: batchApprovalMembers[0].email,
        timestamp: new Date().toISOString(),
        category: 'Non-Beta approval isolation regression',
        activityType: 'NONBETA',
        status: 'Pending',
        points: 1,
        hours: 1
      });
      setupBatch.set(batchApprovalGradeRef, {
        ...originalGradeData,
        members: [
          ...originalGradeMembers,
          ...batchApprovalMembers.map(member => ({
            id: member.id,
            name: member.name,
            gradeLevel: member.gradeLevel,
            totalPoints: member.totalPoints
          }))
        ]
      });
      setupBatch.set(directoryMetadataRef, {
        ...originalMetadataData,
        memberCount: Number(originalMetadataData.memberCount || 0) + batchApprovalMembers.length
      });
      await setupBatch.commit();

      sessionValues.clear();
      resetSessionReadBudgetForTests();
      BetaStorage.setSessionDataScope(null);
      const batchApprovalSession = {
        token: 'officer-100-approval-test-token',
        email: 'officer@example.invalid',
        isOfficer: true
      };
      BetaStorage.setSessionDataScope(batchApprovalSession);
      await BetaStorage.loadSessionData(batchApprovalSession);
      for (let page = 0; page < 4; page++) await BetaStorage.loadOfficerRosterPage();
      for (let page = 0; page < 5; page++) await BetaStorage.loadOfficerPendingSubmissions();

      const loadedMemberIds = new Set(BetaStorage.getMembers().map(member => member.id));
      const loadedSubmissionIds = new Set(BetaStorage.getSubmissions().map(submission => submission.id));
      assert.ok(batchApprovalMembers.every(member => loadedMemberIds.has(member.id)), 'the four roster pages should load all 100 approval targets');
      assert.ok(batchApprovalSubmissionRefs.every(reference => loadedSubmissionIds.has(reference.id)), 'the four queue pages should load all 100 pending submissions');
      assert.equal(getSessionReadBudget().limit, 2500, 'the approval workflow should use the larger officer safeguard');

      const budgetProbe = query(collection(db, 'batch-approval-budget-probe'), limit(1));
      while (getSessionReadBudget().remaining > 40) {
        await trackedGetDocs(budgetProbe, {
          file: 'test_student_account.ts',
          functionName: 'batchApprovalReserveRegression',
          collection: 'batch-approval-budget-probe',
          maximum: 1
        });
      }
      const protectedBatchResult = await BetaStorage.batchApproveAllPending('BETA');
      assert.equal(protectedBatchResult.success, false, 'batch approval must refuse to consume the 250-read safety reserve');
      assert.match(protectedBatchResult.error || '', /250.*reserve/i, 'the refusal should explain the protected read reserve');
      assert.equal((await getDoc(batchApprovalSubmissionRefs[0])).data()?.status, 'Pending', 'a refused batch must not change submission status');
      resetSessionReadBudget();

      const batchApprovalResult = await BetaStorage.batchApproveAllPending('BETA');
      assert.equal(batchApprovalResult.success, true, batchApprovalResult.error);
      assert.equal(batchApprovalResult.count, 100, 'the officer should be able to approve 100 unique students in one batch');
      assert.equal((await getDoc(batchApprovalNonBetaRef)).data()?.status, 'Pending', 'approving Beta-specific submissions must leave Non-Beta submissions untouched');
      assert.ok(getSessionReadBudget().remaining >= 250, 'a successful batch must preserve the 250-read safety reserve');
      assert.equal(batchApprovalResult.skipped, 0, 'all 100 test submissions should match a unique student');
      assert.ok(getSessionReadBudget().used <= 2500, 'loading and approving 100 students should fit within the officer safeguard');
      assert.equal(
        BetaStorage.getSubmissions().filter(submission =>
          batchApprovalSubmissionRefs.some(reference => reference.id === submission.id)
          && submission.status === 'Approved'
        ).length,
        100,
        'all 100 local queue entries should update after successful approval'
      );
      assert.equal((await getDoc(batchApprovalMemberRefs[0])).data()?.totalPoints, 1, 'approval should persist the student point total');
    } finally {
      const cleanupBatch = writeBatch(db);
      batchApprovalMemberRefs.forEach(reference => cleanupBatch.delete(reference));
      batchApprovalSubmissionRefs.forEach(reference => cleanupBatch.delete(reference));
      cleanupBatch.delete(batchApprovalNonBetaRef);
      cleanupBatch.set(batchApprovalGradeRef, originalGradeData);
      cleanupBatch.set(directoryMetadataRef, originalMetadataData);
      await cleanupBatch.commit();
      BetaStorage.setSessionDataScope(null);
    }

    sessionValues.clear();
    resetSessionReadBudgetForTests();
    BetaStorage.setSessionDataScope({
      token: 'officer-history-test-token',
      email: 'officer@example.invalid',
      isOfficer: true
    });
    await BetaStorage.loadOfficerHistoricalSubmissions();
    assert.ok(
      BetaStorage.getSubmissions().some(submission => submission.id === otherSubmissionRef.id),
      'approved submissions should load only after the history page is requested'
    );

    const archiveResult = await BetaStorage.archiveApprovedSubmissions([otherSubmissionRef.id]);
    assert.equal(archiveResult.success, true, 'archiving should resolve after Firestore accepts the update');
    assert.equal((await getDoc(otherSubmissionRef)).data()?.isArchivedFromQueue, true, 'archive state must be saved before the method reports success');
    const unarchiveResult = await BetaStorage.unarchiveSubmissions([otherSubmissionRef.id]);
    assert.equal(unarchiveResult.success, true, 'unarchiving should resolve after Firestore accepts the update');
    assert.equal((await getDoc(otherSubmissionRef)).data()?.isArchivedFromQueue, false, 'unarchive state must be saved before the method reports success');

    sessionValues.clear();
    resetSessionReadBudgetForTests();
    const privacyLogin = await BetaStorage.loginStudent(studentId);
    assert.equal(privacyLogin.success, true, 'the student privacy test should use the normal Student ID login path before changing session scope');
    BetaStorage.setSessionDataScope({
      token: 'student-privacy-test-token',
      email: registeredAccount?.email || '',
      isOfficer: false,
      memberId: studentId
    });
    assert.deepEqual(
      BetaStorage.getMembers().map(profile => profile.id),
      [studentId],
      'switching to a student session must retain only that student profile'
    );
    assert.equal(getSessionReadBudget().used, 0, 'entering a student session must not load the shared student directory');
    assert.equal(getSessionReadBudget().limit, 200, 'regular student sessions must retain the 200-read ceiling');
    resetSessionReadBudget();
    const studentEmptyReadQuery = query(collection(db, 'read-budget-empty-test'), limit(1));
    for (let index = 0; index < 200; index++) {
      await trackedGetDocs(studentEmptyReadQuery, {
        file: 'test_student_account.ts',
        functionName: 'studentBudgetCeilingTest',
        collection: 'read-budget-empty-test',
        maximum: 1
      });
    }
    assert.equal(getSessionReadBudget().used, 200, 'student read estimates should stop at 200');
    await assert.rejects(
      trackedGetDocs(studentEmptyReadQuery, {
        file: 'test_student_account.ts',
        functionName: 'studentBudgetCeilingTest',
        collection: 'read-budget-empty-test',
        maximum: 1
      }),
      /read budget reached \(200\/200\)/,
      'student reads must be blocked above the 200-read ceiling'
    );

    const readsBeforeStudentSubmissions = getSessionReadBudget().used;
    const savedSubmission = await BetaStorage.addSubmission(
      expectedOriginalName,
      registeredAccount?.email || '',
      'Emulator Save Test',
      1,
      new Date().toISOString().slice(0, 10),
      'Officer',
      '',
      'Testing confirmed writes',
      studentId
    );
    assert.equal(savedSubmission.success, true);
    assert.ok(savedSubmission.submission);
    createdSubmissionIds.push(savedSubmission.submission.id);
    for (let index = 1; index < 30; index++) {
      const additionalSubmission = await BetaStorage.addSubmission(
        expectedOriginalName,
        registeredAccount?.email || '',
        `Emulator Save Test ${index + 1}`,
        1,
        new Date().toISOString().slice(0, 10),
        'Officer',
        '',
        'Testing confirmed writes',
        studentId
      );
      assert.equal(additionalSubmission.success, true, `student submission ${index + 1} should be saved`);
      assert.ok(additionalSubmission.submission);
      createdSubmissionIds.push(additionalSubmission.submission.id);
    }
    assert.equal(
      getSessionReadBudget().used,
      readsBeforeStudentSubmissions,
      '30 student submissions should not consume additional Firestore read-budget units'
    );
    assert.equal(
      getSessionCache(`student-dashboard-${studentId}`),
      null,
      'saving a submission should invalidate the cached student dashboard'
    );
    setSessionCache('officer-pending-test', { rows: [] });
    clearSessionCachePrefix('officer-pending-');
    assert.equal(getSessionCache('officer-pending-test'), null, 'prefix invalidation should clear cached approval pages');
    assert.equal(
      (await getDoc(doc(db, 'submissions', savedSubmission.submission.id))).exists(),
      true,
      'submission save must resolve only after Firestore stores the record'
    );

    const savedMessage = await BetaStorage.addDirectCommentToOfficers(
      expectedOriginalName,
      registeredAccount?.email || '',
      'Emulator Message Test',
      'Testing confirmed officer message writes',
      'Officer',
      studentId
    );
    assert.equal(savedMessage.success, true);
    assert.ok(savedMessage.submission);
    createdSubmissionIds.push(savedMessage.submission.id);
    assert.equal(
      (await getDoc(doc(db, 'submissions', savedMessage.submission.id))).exists(),
      true,
      'officer message save must resolve only after Firestore stores the record'
    );

    const noteResult = await BetaStorage.updateSubmissionOfficerNotes(savedMessage.submission.id, 'Verified by officer test');
    assert.equal(noteResult.success, true, 'officer notes should report success only after the server write completes');
    assert.equal((await getDoc(doc(db, 'submissions', savedMessage.submission.id))).data()?.officerNotes, 'Verified by officer test');

    const commentResult = await BetaStorage.updateSubmissionComments(savedSubmission.submission.id, 'Updated student comment');
    assert.equal(commentResult.success, true, 'submission comments should report success only after the server write completes');
    assert.equal((await getDoc(doc(db, 'submissions', savedSubmission.submission.id))).data()?.comments, 'Updated student comment');

    const rejected = await BetaStorage.batchRejectAllPending('Emulator rejection confirmation');
    assert.equal(rejected.success, true, 'bulk rejection should wait for the batch commit');
    assert.equal((await getDoc(doc(db, 'submissions', savedSubmission.submission.id))).data()?.status, 'Rejected');
    assert.equal((await getDoc(doc(db, 'submissions', savedMessage.submission.id))).data()?.status, 'Rejected');

    const deleted = await BetaStorage.deleteSubmission(savedMessage.submission.id);
    assert.equal(deleted.success, true, 'submission deletion should wait for the server response');
    assert.equal((await getDoc(doc(db, 'submissions', savedMessage.submission.id))).exists(), false);

    await BetaStorage.updateConfig({ officerCode: 'emulator-officer-code' });
    resetSessionReadBudgetForTests();
    const retiredDefaultLogin = await BetaStorage.loginOfficer('beta4216');
    assert.equal(retiredDefaultLogin.success, false, 'the built-in default code must stop working after an officer changes the saved code');
    const configuredOfficerLogin = await BetaStorage.loginOfficer('emulator-officer-code');
    assert.equal(configuredOfficerLogin.success, true, 'the latest saved officer code should still sign officers in');
    BetaStorage.clearSession();

    BetaStorage.setSessionDataScope(null);
    assert.deepEqual(BetaStorage.getSubmissions(), [], 'logging out clears student-scoped submission data');
    console.log('Student account emulator test passed: scoped login/history, read budgets and paging, confirmed writes, code rotation, archive/unarchive, notes/comments, bulk rejection, and deletion.');
  } finally {
    BetaStorage.setSessionDataScope(null);
    setFirestoreReadTraceForTests(false);
    await Promise.all([
      accountRef,
      legacyDuplicateRef,
      ownSubmissionRef,
      ownApprovedSubmissionRef,
      approvalSubmissionRef,
      officerApprovalRef,
      missingDirectoryAccountRef,
      otherSubmissionRef,
      directoryMetadataRef,
      ...matrixMemberRefs,
      ...officerRosterRefs,
      ...pendingSubmissionRefs,
      ...PUBLIC_DIRECTORY_BUCKETS.map(bucket => doc(db, 'publicDirectory', `grade-${bucket}`)),
      ...createdSubmissionIds.map(id => doc(db, 'submissions', id))
    ].map(reference => deleteDoc(reference).catch(() => undefined)));
    await terminate(db);
  }
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});