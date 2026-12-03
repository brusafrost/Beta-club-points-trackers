import assert from 'node:assert/strict';
import { connectFirestoreEmulator, deleteDoc, doc, getDoc, setDoc, terminate } from 'firebase/firestore';
import { db } from './src/firebase.ts';
import { BetaStorage } from './src/services/storage.ts';

const emulatorAddress = process.env.FIRESTORE_EMULATOR_HOST;
if (!emulatorAddress) throw new Error('Run this test through the Firestore emulator; refusing to use a non-emulator database.');

const separatorIndex = emulatorAddress.lastIndexOf(':');
if (separatorIndex <= 0) throw new Error(`Invalid Firestore emulator address: ${emulatorAddress}`);

connectFirestoreEmulator(db, emulatorAddress.slice(0, separatorIndex), Number(emulatorAddress.slice(separatorIndex + 1)));

const localValues = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => localValues.get(key) ?? null,
    setItem: (key: string, value: string) => localValues.set(key, value),
    removeItem: (key: string) => localValues.delete(key)
  }
});

const studentId = `8${Date.now().toString().slice(-9)}`;
const accountRef = doc(db, 'members', studentId);
const legacyDuplicateRef = doc(db, 'members', `${studentId}-legacy`);
const ownSubmissionRef = doc(db, 'submissions', `scope-own-${studentId}`);
const otherSubmissionRef = doc(db, 'submissions', `scope-other-${studentId}`);
const createdSubmissionIds: string[] = [];
const matrixMemberRefs = Array.from({ length: 28 }, (_, index) =>
  doc(db, 'members', `matrix-${studentId}-${index}`)
);

async function run(): Promise<void> {
  try {
    const registrationResults = await Promise.all([
      BetaStorage.registerMember('Test', 'Student', studentId, `test-${studentId}@example.invalid`),
      BetaStorage.registerMember('Second', 'Attempt', studentId, `other-${studentId}@example.invalid`)
    ]);
    const winningRegistrationIndex = registrationResults.findIndex(result => result.success);
    assert.notEqual(winningRegistrationIndex, -1, 'one concurrent registration must succeed');
    assert.equal(registrationResults.filter(result => result.success).length, 1, 'concurrent registrations must create only one account');
    const expectedOriginalName = winningRegistrationIndex === 0 ? 'Test Student' : 'Second Attempt';
    assert.equal((await getDoc(accountRef)).exists(), true);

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
    BetaStorage.setSessionDataScope({
      token: 'test-token',
      email: registeredAccount?.email || '',
      isOfficer: false,
      memberId: studentId
    });

    const deadline = Date.now() + 5000;
    while (!BetaStorage.getSubmissions().some(submission => submission.id === ownSubmissionRef.id) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.deepEqual(
      BetaStorage.getMembers().map(profile => profile.id),
      [studentId],
      'a student session must subscribe only to its own profile'
    );
    assert.deepEqual(
      BetaStorage.getSubmissions().map(submission => submission.id),
      [ownSubmissionRef.id],
      'a student submission listener must return only that student’s records'
    );

    BetaStorage.setSessionDataScope({
      token: 'officer-test-token',
      email: 'officer@example.invalid',
      isOfficer: true
    });
    const officerDeadline = Date.now() + 5000;
    while (!BetaStorage.getSubmissions().some(submission => submission.id === ownSubmissionRef.id) && Date.now() < officerDeadline) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.deepEqual(
      BetaStorage.getSubmissions().map(submission => submission.id),
      [ownSubmissionRef.id],
      'the initial officer listener must contain only pending submissions'
    );
    await BetaStorage.loadOfficerHistoricalSubmissions();
    assert.ok(
      BetaStorage.getSubmissions().some(submission => submission.id === otherSubmissionRef.id),
      'approved submissions should load through the separate historical page'
    );

    await Promise.all(matrixMemberRefs.map((reference, index) => setDoc(reference, {
      id: reference.id,
      firstName: 'Matrix',
      lastName: `Student ${index}`,
      name: `Matrix Student ${index}`,
      email: `matrix-${studentId}-${index}@example.invalid`,
      studentId: `${studentId.slice(0, 7)}${String(index).padStart(2, '0')}`,
      totalPoints: index
    })));
    BetaStorage.setSessionDataScope({
      token: 'test-token',
      email: registeredAccount?.email || '',
      isOfficer: false,
      memberId: studentId
    });
    const firstMatrixPage = await BetaStorage.loadStudentMatrixData();
    assert.equal(firstMatrixPage.members.length, 25, 'student matrix must load at most 25 directory records per page');
    assert.equal(firstMatrixPage.hasMore, true);
    const secondMatrixPage = await BetaStorage.loadStudentMatrixData();
    assert.equal(secondMatrixPage.members.length, 5);
    assert.equal(secondMatrixPage.hasMore, false);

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

    BetaStorage.setSessionDataScope(null);
    assert.deepEqual(BetaStorage.getSubmissions(), [], 'logging out clears student-scoped submission data');
    console.log('Student account emulator test passed: scoped profile and submission listeners, on-demand matrix loading, and confirmed submission/message writes.');
  } finally {
    BetaStorage.setSessionDataScope(null);
    await Promise.all([
      accountRef,
      legacyDuplicateRef,
      ownSubmissionRef,
      otherSubmissionRef,
      ...matrixMemberRefs,
      ...createdSubmissionIds.map(id => doc(db, 'submissions', id))
    ].map(reference => deleteDoc(reference).catch(() => undefined)));
    await terminate(db);
  }
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
