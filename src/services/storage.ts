
import { Member, DeletedMember, AuditLog, Submission, EventItem, Officer, AppConfig, AuthSession, SubmissionStatus, MeetingPointAward, OldTranscriptEntry } from '../types';
import { collection, doc, setDoc, deleteDoc, writeBatch, limit, query, runTransaction, where, or, and, orderBy, startAfter, documentId, sum } from 'firebase/firestore';
import { db } from '../firebase';
import { clearSessionCache, clearSessionCachePrefix, getSessionCache, getSessionReadBudget, setSessionCache, setSessionReadBudgetRole, trackedGetAggregate, trackedGetDoc, trackedGetDocs, trackedTransactionGet } from './firestoreReadBudget';
import { awardBulkMeetingPoints } from './bulkMeetingPoints';
import { parseOldTranscriptImportText } from '../utils/oldTranscriptImportParser';
import { saveOfficerPointEntry } from './officerPointEntries';
import { submissionBelongsToMember } from '../utils/submissionBelongsToMember';
import { resolveServiceActivityType } from '../utils/serviceActivityType';
import { deleteEventCategory, updateEventCategory } from './eventCatalog';
import { createBatchApprovalPlan } from '../utils/batchApprovalPlan';

// Local cache
let localMembers: Member[] = [];
let localDeletedMembers: DeletedMember[] = [];
let localAuditLogs: AuditLog[] = [];
let localMeetingPointAwards: MeetingPointAward[] = [];
let localOldTranscriptEntries: OldTranscriptEntry[] = [];
let localSubmissions: Submission[] = [];
let officerHistoricalSubmissions: Submission[] = [];
let officerHistoricalSubmissionsPromise: Promise<{ hasMore: boolean; loaded: number }> | null = null;
let officerHistoricalSubmissionsCursor: string | null = null;
let officerHistoricalSubmissionsHasMore = true;
let localEvents: EventItem[] = [];
let localOfficers: Officer[] = [];
let transcriptEntriesScope: string | null = null;
let meetingPointAwardsScope: string | null = null;
let submissionsScope: string | null = null;
let memberScope: string | null = null;
let studentMatrixDataPromise: Promise<{
  members: Member[];
  hasMore: boolean;
}> | null = null;
let studentDirectoryScope: string | null = null;
let studentDirectoryHasMore = true;
let catalogCache: { events: EventItem[]; officers: Officer[] } | null = null;
let officerRosterCursor: { name: string; id: string } | null = null;
let officerRosterHasMore = true;
let pendingSubmissionCursor: string | null = null;
let pendingSubmissionsHaveMore = true;
let studentDirectoryCursor: { name: string; id: string } | null = null;
const adminCursors: Record<string, { value: string; id: string } | null> = {
  deletedMembers: null,
  auditLogs: null,
  meetingPointAwards: null,
  oldTranscriptEntries: null
};
const adminHasMore: Record<string, boolean> = {
  deletedMembers: true,
  auditLogs: true,
  meetingPointAwards: true,
  oldTranscriptEntries: true
};
let localConfig: AppConfig = {
  pointCap: 40,
  hoursRate: 1,
  betaHoursTarget: 5,
  nonBetaHoursTarget: 35,
  officerCode: 'beta4216',
  clubName: 'High School Beta Club',
  academicYear: '2026-2027',
  schoolName: 'Grayson High School'
};
const DEFAULT_OFFICER_CODE = 'beta4216';
let onChangeCallback: (() => void) | null = null;
let onStorageErrorCallback: ((message: string) => void) | null = null;

function triggerChange() {
  if (onChangeCallback) onChangeCallback();
}

function reportFirestoreError(operation: string, error: unknown): void {
  console.error(`${operation}:`, error);
  const code = error && typeof error === 'object' && 'code' in error
    ? String(error.code)
    : '';
  const message = code === 'resource-exhausted'
    ? 'Firestore is temporarily out of capacity. Please wait a few minutes and retry.'
    : code === 'unavailable' || code === 'deadline-exceeded'
      ? 'Firestore is temporarily unavailable. Check your connection and retry.'
      : 'Some shared data could not be loaded or updated. Please retry.';
  onStorageErrorCallback?.(message);
}

function upsertLocalSubmission(submission: Submission): void {
  const member = localMembers.find(profile => profile.studentId === submission.studentId
    || profile.email.toLowerCase() === submission.studentEmail.toLowerCase());
  if (member) clearSessionCache(`student-dashboard-${member.id}`);
  clearSessionCachePrefix('officer-pending-');
  clearSessionCachePrefix('officer-history-');
  localSubmissions = [
    ...localSubmissions.filter(existing => existing.id !== submission.id),
    submission
  ].sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
  if (submission.status !== 'Pending') {
    officerHistoricalSubmissions = [
      ...officerHistoricalSubmissions.filter(existing => existing.id !== submission.id),
      submission
    ];
  }
  triggerChange();
}

function removeLocalSubmission(submissionId: string): void {
  const removed = localSubmissions.find(submission => submission.id === submissionId);
  if (removed) {
    const member = localMembers.find(profile => profile.studentId === removed.studentId
      || profile.email.toLowerCase() === removed.studentEmail.toLowerCase());
    if (member) clearSessionCache(`student-dashboard-${member.id}`);
  }
  clearSessionCachePrefix('officer-pending-');
  clearSessionCachePrefix('officer-history-');
  localSubmissions = localSubmissions.filter(submission => submission.id !== submissionId);
  officerHistoricalSubmissions = officerHistoricalSubmissions.filter(submission => submission.id !== submissionId);
  triggerChange();
}

function saveCatalogCache(cache: { events: EventItem[]; officers: Officer[] }): void {
  catalogCache = cache;
  setSessionCache('catalogs', cache);
}

async function getApprovedPointsForMember(member: Member): Promise<number> {
  const memberFilters = member.studentId
    ? or(
      where('studentEmail', '==', member.email.toLowerCase()),
      where('studentId', '==', member.studentId)
    )
    : where('studentEmail', '==', member.email.toLowerCase());
  const result = await trackedGetAggregate(query(
    collection(db, 'submissions'),
    and(memberFilters, where('status', '==', 'Approved')),
  ), { totalPoints: sum('points') }, {
    file: 'storage.ts',
    functionName: 'getApprovedPointsForMember',
    collection: 'submissions',
    maximum: 1
  });
  return Number(result.data().totalPoints || 0);
}

export class BetaStorage {
  public static setOnChange(cb: () => void) {
    onChangeCallback = cb;
  }

  public static setOnStorageError(cb: (message: string) => void) {
    onStorageErrorCallback = cb;
  }

  public static async initialize(force = false): Promise<void> {
    const cached = force ? null : getSessionCache<AppConfig>('config');
    if (cached) {
      localConfig = cached;
      triggerChange();
      return;
    }

    try {
      const snap = await trackedGetDoc(doc(db, 'config', 'main'), {
        file: 'storage.ts',
        functionName: 'initialize',
        collection: 'config',
        maximum: 1
      });
      if (snap.exists()) {
        const savedConfig = snap.data();
        const schoolName = savedConfig.schoolName === 'Anytown High School'
          ? 'Grayson High School'
          : savedConfig.schoolName || localConfig.schoolName;
        localConfig = { ...localConfig, ...savedConfig, pointCap: 40, schoolName } as AppConfig;
        setSessionCache('config', localConfig);
      } else {
        setSessionCache('config', localConfig);
      }
      triggerChange();
    } catch (error) {
      reportFirestoreError('Could not load Firestore app configuration', error);
      throw error;
    }
  }

  public static async loadSessionData(session: AuthSession, force = false): Promise<void> {
    await this.initialize(force);
    if (session.isOfficer) return;

    const cacheKey = `student-dashboard-${session.memberId}`;
    if (force) clearSessionCache(cacheKey);
    const cached = force ? null : getSessionCache<{
      submissions: Submission[];
      awards: MeetingPointAward[];
      transcript: OldTranscriptEntry[];
    }>(cacheKey);
    if (cached) {
      localSubmissions = cached.submissions;
      localMeetingPointAwards = cached.awards;
      localOldTranscriptEntries = cached.transcript;
      triggerChange();
      return;
    }

    const member = localMembers.find(profile => profile.id === session.memberId);
    if (!member) {
      const memberSnapshot = await trackedGetDoc(doc(db, 'members', session.memberId), {
        file: 'storage.ts',
        functionName: 'loadSessionData',
        collection: 'members',
        maximum: 1
      });
      if (!memberSnapshot.exists()) throw new Error('The student profile could not be found.');
      localMembers = [memberSnapshot.data() as Member];
    }

    const budget = getSessionReadBudget().remaining;
    let remaining = budget;
    const submissionLimit = Math.min(15, remaining);
    if (submissionLimit > 0) {
      const submissionQuery = query(
        collection(db, 'submissions'),
        or(
          where('studentEmail', '==', session.email.trim().toLowerCase()),
          where('studentId', '==', session.memberId)
        ),
        limit(submissionLimit)
      );
      const snapshot = await trackedGetDocs(submissionQuery, {
        file: 'storage.ts',
        functionName: 'loadSessionData',
        collection: 'submissions',
        maximum: submissionLimit
      });
      localSubmissions = snapshot.docs.map(document => document.data() as Submission);
      remaining = getSessionReadBudget().remaining;
    }

    const awardsLimit = Math.min(5, remaining);
    if (awardsLimit > 0) {
      const snapshot = await trackedGetDocs(query(
        collection(db, 'meetingPointAwards'),
        where('memberId', '==', session.memberId),
        limit(awardsLimit)
      ), {
        file: 'storage.ts',
        functionName: 'loadSessionData',
        collection: 'meetingPointAwards',
        maximum: awardsLimit
      });
      localMeetingPointAwards = snapshot.docs.map(document => document.data() as MeetingPointAward);
      remaining = getSessionReadBudget().remaining;
    }

    const transcriptLimit = Math.min(3, remaining);
    if (transcriptLimit > 0) {
      const snapshot = await trackedGetDocs(query(
        collection(db, 'oldTranscriptEntries'),
        where('memberId', '==', session.memberId),
        limit(transcriptLimit)
      ), {
        file: 'storage.ts',
        functionName: 'loadSessionData',
        collection: 'oldTranscriptEntries',
        maximum: transcriptLimit
      });
      localOldTranscriptEntries = snapshot.docs.map(document => document.data() as OldTranscriptEntry);
    }

    setSessionCache(cacheKey, {
      submissions: localSubmissions,
      awards: localMeetingPointAwards,
      transcript: localOldTranscriptEntries
    });
    triggerChange();
  }

  public static async loadOfficerPendingSubmissions(force = false): Promise<{ hasMore: boolean; loaded: number }> {
    if (force) {
      localSubmissions = localSubmissions.filter(submission => submission.status !== 'Pending');
      pendingSubmissionCursor = null;
      pendingSubmissionsHaveMore = true;
    }
    if (!pendingSubmissionsHaveMore) return { hasMore: false, loaded: 0 };
    const pageNumber = localSubmissions.filter(submission => submission.status === 'Pending').length;
    const key = `officer-pending-${pageNumber}`;
    const cached = force ? null : getSessionCache<{ submissions: Submission[]; hasMore: boolean; cursor?: string }>(key);
    if (cached) {
      localSubmissions = [...localSubmissions, ...cached.submissions.filter(submission => !localSubmissions.some(existing => existing.id === submission.id))];
      pendingSubmissionCursor = cached.cursor || null;
      pendingSubmissionsHaveMore = cached.hasMore;
      triggerChange();
      return { hasMore: cached.hasMore, loaded: cached.submissions.length };
    }
    if (force) clearSessionCache(key);
    const pageSize = Math.min(25, getSessionReadBudget().remaining);
    if (pageSize < 1) throw new Error('The Firestore read budget is exhausted for this tab session.');
    let pendingQuery = query(
      collection(db, 'submissions'),
      where('status', '==', 'Pending'),
      orderBy(documentId(), 'desc'),
      limit(pageSize)
    );
    if (pendingSubmissionCursor) {
      pendingQuery = query(pendingQuery, startAfter(pendingSubmissionCursor));
    }
    const snapshot = await trackedGetDocs(pendingQuery, {
      file: 'storage.ts',
      functionName: 'loadOfficerPendingSubmissions',
      collection: 'submissions',
      maximum: pageSize
    });
    const lastPending = snapshot.docs.at(-1);
    pendingSubmissionCursor = lastPending?.id || pendingSubmissionCursor;
    pendingSubmissionsHaveMore = snapshot.size === pageSize && getSessionReadBudget().remaining > 0;
    const pageSubmissions = snapshot.docs.map(document => document.data() as Submission);
    localSubmissions = [...localSubmissions, ...pageSubmissions.filter(submission => !localSubmissions.some(existing => existing.id === submission.id))];
    setSessionCache(key, { submissions: pageSubmissions, hasMore: pendingSubmissionsHaveMore, cursor: pendingSubmissionCursor || undefined });
    triggerChange();
    return { hasMore: pendingSubmissionsHaveMore, loaded: snapshot.size };
  }

  public static async loadOfficerRosterPage(force = false): Promise<{ members: Member[]; hasMore: boolean }> {
    if (force) {
      localMembers = [];
      officerRosterCursor = null;
      officerRosterHasMore = true;
    }
    if (!officerRosterHasMore) return { members: [], hasMore: false };
    const pageNumber = localMembers.length;
    const key = `officer-roster-${pageNumber}`;
    const cached = force ? null : getSessionCache<{ members: Member[]; hasMore: boolean; cursor?: { name: string; id: string } }>(key);
    if (cached) {
      localMembers = [...localMembers, ...cached.members.filter(member => !localMembers.some(existing => existing.id === member.id))];
      officerRosterCursor = cached.cursor || null;
      officerRosterHasMore = cached.hasMore;
      triggerChange();
      return { members: cached.members, hasMore: cached.hasMore };
    }
    if (force) clearSessionCache(key);
    const pageSize = Math.min(25, getSessionReadBudget().remaining);
    if (pageSize < 1) throw new Error('The Firestore read budget is exhausted for this tab session.');
    let rosterQuery = query(
      collection(db, 'members'),
      orderBy('name'),
      orderBy(documentId()),
      limit(pageSize)
    );
    if (officerRosterCursor) {
      rosterQuery = query(rosterQuery, startAfter(officerRosterCursor.name, officerRosterCursor.id));
    }
    const snapshot = await trackedGetDocs(rosterQuery, {
      file: 'storage.ts',
      functionName: 'loadOfficerRosterPage',
      collection: 'members',
      maximum: pageSize
    });
    const lastDocument = snapshot.docs.at(-1);
    officerRosterCursor = lastDocument
      ? { name: String(lastDocument.data().name || ''), id: lastDocument.id }
      : officerRosterCursor;
    officerRosterHasMore = snapshot.size === pageSize && getSessionReadBudget().remaining > 0;
    const pageMembers = snapshot.docs.map(document => document.data() as Member);
    localMembers = [...localMembers, ...pageMembers.filter(member => !localMembers.some(existing => existing.id === member.id))];
    setSessionCache(key, { members: pageMembers, hasMore: officerRosterHasMore, cursor: officerRosterCursor });
    triggerChange();
    return { members: pageMembers, hasMore: officerRosterHasMore };
  }

  public static async loadOfficerCatalogs(force = false): Promise<void> {
    const cached = force ? null : getSessionCache<{ events: EventItem[]; officers: Officer[] }>('catalogs');
    if (cached) {
      localEvents = cached.events;
      localOfficers = cached.officers;
      catalogCache = cached;
      triggerChange();
      return;
    }
    if (force) clearSessionCache('catalogs');
    const pageSize = Math.min(25, Math.floor(getSessionReadBudget().remaining / 2));
    if (pageSize < 1) throw new Error('The Firestore read budget does not have room for both catalogs.');
    const [events, officers] = await Promise.all([
      trackedGetDocs(query(collection(db, 'events'), orderBy('name'), limit(pageSize)), {
        file: 'storage.ts',
        functionName: 'loadOfficerCatalogs',
        collection: 'events',
        maximum: pageSize
      }),
      trackedGetDocs(query(collection(db, 'officers'), orderBy('email'), limit(pageSize)), {
        file: 'storage.ts',
        functionName: 'loadOfficerCatalogs',
        collection: 'officers',
        maximum: pageSize
      })
    ]);
    catalogCache = {
      events: events.docs.map(document => document.data() as EventItem),
      officers: officers.docs.map(document => document.data() as Officer)
    };
    localEvents = catalogCache.events;
    localOfficers = catalogCache.officers;
    setSessionCache('catalogs', catalogCache);
    triggerChange();
  }

  public static async loadOfficerAdminPage(
    collectionName: 'deletedMembers' | 'auditLogs' | 'meetingPointAwards' | 'oldTranscriptEntries',
    force = false
  ): Promise<{ hasMore: boolean; loaded: number }> {
    const target = collectionName === 'deletedMembers'
      ? localDeletedMembers
      : collectionName === 'auditLogs'
        ? localAuditLogs
        : collectionName === 'meetingPointAwards'
          ? localMeetingPointAwards
          : localOldTranscriptEntries;
    const pageNumber = target.length;
    const key = `officer-${collectionName}-${pageNumber}`;
    const cached = force
      ? null
      : getSessionCache<{ rows: Array<DeletedMember | AuditLog | MeetingPointAward | OldTranscriptEntry>; hasMore: boolean; cursor?: { value: string; id: string } }>(key);
    if (cached) {
      if (collectionName === 'deletedMembers') localDeletedMembers.push(...cached.rows as DeletedMember[]);
      if (collectionName === 'auditLogs') localAuditLogs.push(...cached.rows as AuditLog[]);
      if (collectionName === 'meetingPointAwards') localMeetingPointAwards.push(...cached.rows as MeetingPointAward[]);
      if (collectionName === 'oldTranscriptEntries') localOldTranscriptEntries.push(...cached.rows as OldTranscriptEntry[]);
      adminCursors[collectionName] = cached.cursor || null;
      adminHasMore[collectionName] = cached.hasMore;
      triggerChange();
      return { hasMore: cached.hasMore, loaded: cached.rows.length };
    }
    if (force) clearSessionCache(key);
    if (!adminHasMore[collectionName]) return { hasMore: false, loaded: 0 };

    const pageSize = Math.min(25, getSessionReadBudget().remaining);
    if (pageSize < 1) throw new Error('The Firestore read budget is exhausted for this tab session.');
    const orderField = collectionName === 'deletedMembers'
      ? 'deletedAt'
      : collectionName === 'auditLogs'
        ? 'timestamp'
        : collectionName === 'meetingPointAwards'
          ? 'timestamp'
          : 'importedAt';
    let pageQuery = query(
      collection(db, collectionName),
      orderBy(orderField, 'desc'),
      orderBy(documentId(), 'desc'),
      limit(pageSize)
    );
    const cursor = adminCursors[collectionName];
    if (cursor) pageQuery = query(pageQuery, startAfter(cursor.value, cursor.id));
    const snapshot = await trackedGetDocs(pageQuery, {
      file: 'storage.ts',
      functionName: 'loadOfficerAdminPage',
      collection: collectionName,
      maximum: pageSize
    });
    const last = snapshot.docs.at(-1);
    adminCursors[collectionName] = last
      ? { value: String(last.get(orderField) || ''), id: last.id }
      : cursor;
    adminHasMore[collectionName] = snapshot.size === pageSize && getSessionReadBudget().remaining > 0;
    const rows = snapshot.docs.map(document => document.data()) as Array<DeletedMember | AuditLog | MeetingPointAward | OldTranscriptEntry>;
    if (collectionName === 'deletedMembers') localDeletedMembers.push(...rows as DeletedMember[]);
    if (collectionName === 'auditLogs') localAuditLogs.push(...rows as AuditLog[]);
    if (collectionName === 'meetingPointAwards') localMeetingPointAwards.push(...rows as MeetingPointAward[]);
    if (collectionName === 'oldTranscriptEntries') localOldTranscriptEntries.push(...rows as OldTranscriptEntry[]);
    setSessionCache(key, { rows, hasMore: adminHasMore[collectionName], cursor: adminCursors[collectionName] });
    triggerChange();
    return { hasMore: adminHasMore[collectionName], loaded: rows.length };
  }

  // ---- SYNCHRONOUS GETTERS ----
  public static getConfig(): AppConfig { return localConfig; }
  public static getMembers(): Member[] { return [...localMembers]; }
  public static getDeletedMembers(): DeletedMember[] { return [...localDeletedMembers]; }
  public static getAuditLogs(): AuditLog[] { return [...localAuditLogs]; }
  public static getMeetingPointAwards(): MeetingPointAward[] { return [...localMeetingPointAwards]; }
  public static loadOfficerHistoricalSubmissions(): Promise<{ hasMore: boolean; loaded: number }> {
    if (!officerHistoricalSubmissionsHasMore) return Promise.resolve({ hasMore: false, loaded: 0 });
    if (officerHistoricalSubmissionsPromise) return officerHistoricalSubmissionsPromise;
    const pageNumber = officerHistoricalSubmissions.length;
    const cacheKey = `officer-history-${pageNumber}`;
    const cached = getSessionCache<{ rows: Submission[]; hasMore: boolean; cursor?: string }>(cacheKey);
    if (cached) {
      officerHistoricalSubmissions = [...officerHistoricalSubmissions, ...cached.rows];
      officerHistoricalSubmissionsCursor = cached.cursor || null;
      officerHistoricalSubmissionsHasMore = cached.hasMore;
      const merged = new Map(localSubmissions.map(submission => [submission.id, submission]));
      officerHistoricalSubmissions.forEach(submission => merged.set(submission.id, submission));
      localSubmissions = [...merged.values()].sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
      triggerChange();
      return Promise.resolve({ hasMore: cached.hasMore, loaded: cached.rows.length });
    }
    const pageSize = Math.min(25, getSessionReadBudget().remaining);
    if (pageSize < 1) return Promise.reject(new Error('The Firestore read budget is exhausted for this tab session.'));
    let historyQuery = query(
      collection(db, 'submissions'),
      where('status', 'in', ['Approved', 'Rejected']),
      orderBy(documentId(), 'desc'),
      limit(pageSize)
    );
    if (officerHistoricalSubmissionsCursor) {
      historyQuery = query(historyQuery, startAfter(officerHistoricalSubmissionsCursor));
    }
    officerHistoricalSubmissionsPromise = trackedGetDocs(historyQuery, {
      file: 'storage.ts',
      functionName: 'loadOfficerHistoricalSubmissions',
      collection: 'submissions',
      maximum: pageSize
    }).then(snapshot => {
      const lastHistorical = snapshot.docs.at(-1);
      officerHistoricalSubmissionsCursor = lastHistorical?.id || officerHistoricalSubmissionsCursor;
      officerHistoricalSubmissionsHasMore = snapshot.size === pageSize && getSessionReadBudget().remaining > 0;
      const newSubmissions = snapshot.docs.map(document => document.data() as Submission);
      officerHistoricalSubmissions = [
        ...new Map([...officerHistoricalSubmissions, ...newSubmissions].map(submission => [submission.id, submission])).values()
      ];
      setSessionCache(cacheKey, {
        rows: newSubmissions,
        hasMore: officerHistoricalSubmissionsHasMore,
        cursor: officerHistoricalSubmissionsCursor || undefined
      });
      const merged = new Map(localSubmissions.map(submission => [submission.id, submission]));
      officerHistoricalSubmissions.forEach(submission => merged.set(submission.id, submission));
      localSubmissions = [...merged.values()].sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
      triggerChange();
      return { hasMore: officerHistoricalSubmissionsHasMore, loaded: newSubmissions.length };
    }).catch(error => {
      officerHistoricalSubmissionsPromise = null;
      reportFirestoreError('Could not load approved and rejected submission history', error);
      throw error;
    }).finally(() => {
      officerHistoricalSubmissionsPromise = null;
    });
    return officerHistoricalSubmissionsPromise;
  }
  public static hasMoreOfficerHistoricalSubmissions(): boolean {
    return officerHistoricalSubmissionsHasMore;
  }
  public static loadStudentMatrixData(): Promise<{
    members: Member[];
    hasMore: boolean;
  }> {
    if (!studentMatrixDataPromise) {
      if (!studentDirectoryHasMore) return Promise.resolve({ members: [], hasMore: false });
      const cached = studentDirectoryCursor
        ? null
        : getSessionCache<{ members: Member[]; hasMore: boolean; cursor?: { name: string; id: string } }>('student-matrix-page-0');
      if (cached) {
        studentDirectoryHasMore = cached.hasMore;
        studentDirectoryCursor = cached.cursor || null;
        const request = Promise.resolve(cached);
        studentMatrixDataPromise = request;
        return request.finally(() => {
          if (studentMatrixDataPromise === request) studentMatrixDataPromise = null;
        });
      }
      const pageSize = Math.min(25, getSessionReadBudget().remaining);
      if (pageSize < 1) return Promise.reject(new Error('The Firestore read budget is exhausted for this tab session.'));
      let membersQuery = query(
        collection(db, 'members'),
        orderBy('name'),
        orderBy(documentId()),
        limit(pageSize)
      );
      if (studentDirectoryCursor) {
        membersQuery = query(membersQuery, startAfter(studentDirectoryCursor.name, studentDirectoryCursor.id));
      }
      const request = trackedGetDocs(membersQuery, {
        file: 'storage.ts',
        functionName: 'loadStudentMatrixData',
        collection: 'members',
        maximum: pageSize
      }).then(snapshot => {
        const lastMember = snapshot.docs.at(-1);
        studentDirectoryCursor = lastMember
          ? { name: String(lastMember.data().name || ''), id: lastMember.id }
          : studentDirectoryCursor;
        studentDirectoryHasMore = snapshot.size === pageSize && getSessionReadBudget().remaining > 0;
        const page = {
          members: snapshot.docs.map(document => document.data() as Member),
          hasMore: studentDirectoryHasMore
        };
        if (page.members.length > 0) {
          setSessionCache('student-matrix-page-0', {
            ...page,
            cursor: studentDirectoryCursor || undefined
          });
        }
        return page;
      });
      studentMatrixDataPromise = request;
      return request.finally(() => {
        if (studentMatrixDataPromise === request) studentMatrixDataPromise = null;
      });
    }
    return studentMatrixDataPromise;
  }
  public static getOldTranscriptEntries(): OldTranscriptEntry[] { return [...localOldTranscriptEntries]; }
  public static getOldTranscriptEntriesForMember(memberId: string): OldTranscriptEntry[] {
    return localOldTranscriptEntries.filter(entry => entry.memberId === memberId);
  }
  public static setSessionDataScope(session: AuthSession | null): void {
    const isOfficer = session?.isOfficer === true;
    setSessionReadBudgetRole(isOfficer);
    const nextMemberScope = isOfficer ? 'officer' : session ? `member:${session.memberId}` : null;
    if (studentDirectoryScope !== nextMemberScope) {
      studentDirectoryScope = nextMemberScope;
      studentDirectoryCursor = null;
      studentDirectoryHasMore = true;
      studentMatrixDataPromise = null;
    }
    if (nextMemberScope !== memberScope) {
      memberScope = nextMemberScope;
      localMembers = [];
      officerRosterCursor = null;
      officerRosterHasMore = true;
      pendingSubmissionCursor = null;
      pendingSubmissionsHaveMore = true;
      Object.keys(adminCursors).forEach(key => { adminCursors[key] = null; });
      Object.keys(adminHasMore).forEach(key => { adminHasMore[key] = true; });
      localDeletedMembers = [];
      localAuditLogs = [];
      localMeetingPointAwards = [];
      localOldTranscriptEntries = [];
      localSubmissions = [];
      officerHistoricalSubmissions = [];
      officerHistoricalSubmissionsPromise = null;
      officerHistoricalSubmissionsCursor = null;
      officerHistoricalSubmissionsHasMore = true;
    }

    const meetingScope = isOfficer ? 'officer' : session ? `member:${session.memberId}` : null;
    if (meetingScope !== meetingPointAwardsScope) {
      studentMatrixDataPromise = null;
      meetingPointAwardsScope = meetingScope;
      localMeetingPointAwards = [];
    }

    const nextSubmissionScope = isOfficer ? 'officer' : session ? `member:${session.memberId}` : null;
    if (nextSubmissionScope !== submissionsScope) {
      submissionsScope = nextSubmissionScope;
      localSubmissions = [];
    }

    triggerChange();
  }

  public static setTranscriptEntriesScope(memberId: string | undefined, isOfficer: boolean): void {
    const scope = isOfficer ? 'officer' : memberId ? `member:${memberId}` : null;
    if (scope === transcriptEntriesScope) return;
    transcriptEntriesScope = scope;
    localOldTranscriptEntries = [];
    triggerChange();
  }
  private static log(action: string, target: string, details: string): void {
    const entry: AuditLog = { id: `audit-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, action, target, details, timestamp: new Date().toISOString() };
    setDoc(doc(db, 'auditLogs', entry.id), entry);
  }
  public static getMemberById(id: string): Member | undefined { return localMembers.find(m => m.id === id); }
  public static getMemberByStudentId(studentId: string): Member | undefined {
    const matches = localMembers.filter(member => (member.studentId || '').trim() === studentId.trim());
    return matches.length === 1 ? matches[0] : undefined;
  }
  public static getMemberByEmail(email: string): Member | undefined { return localMembers.find(m => m.email.toLowerCase() === email.toLowerCase()); }
  public static getSubmissions(): Submission[] { return [...localSubmissions]; }
  public static getEvents(): EventItem[] { return [...localEvents]; }
  public static getOfficers(): Officer[] { return [...localOfficers]; }

  // ---- CONFIG ----
  public static updateConfig(newConfig: Partial<AppConfig>): AppConfig {
    const updated = { ...localConfig, ...newConfig, pointCap: 40 };
    setDoc(doc(db, 'config', 'main'), updated);
    localConfig = updated;
    setSessionCache('config', updated);
    triggerChange();
    return updated;
  }

  // ---- OFFICERS ----
  public static addOfficer(officer: Officer): void {
    void setDoc(doc(db, 'officers', officer.email), officer).then(() => {
      localOfficers = [...localOfficers.filter(existing => existing.email !== officer.email), officer];
      saveCatalogCache({ events: localEvents, officers: localOfficers });
      triggerChange();
    }).catch(error => console.error('Could not save officer profile:', error));
  }
  public static removeOfficer(email: string): void {
    void deleteDoc(doc(db, 'officers', email)).then(() => {
      localOfficers = localOfficers.filter(officer => officer.email !== email);
      saveCatalogCache({ events: localEvents, officers: localOfficers });
      triggerChange();
    }).catch(error => console.error('Could not remove officer profile:', error));
  }

  // ---- EVENTS ----
  public static addEvent(evt: Omit<EventItem, 'id'>): EventItem {
    const id = `evt-${Date.now()}`;
    const newEvent = { ...evt, id };
    void setDoc(doc(db, 'events', id), newEvent).then(() => {
      localEvents = [...localEvents, newEvent];
      saveCatalogCache({ events: localEvents, officers: localOfficers });
      triggerChange();
    }).catch(error => console.error('Could not save event category:', error));
    return newEvent;
  }
  public static async updateEvent(id: string, type: EventItem['type'], description: string): Promise<{ success: boolean; preserved?: number; error?: string }> {
    const event = localEvents.find(item => item.id === id);
    if (!event) return { success: false, error: 'Event category not found.' };
    const result = await updateEventCategory(db, event, type, description);
    if (result.success) {
      localEvents = localEvents.map(item => item.id === id ? { ...item, type, description: description.trim() } : item);
      saveCatalogCache({ events: localEvents, officers: localOfficers });
      this.log('Event category updated', event.name, `Type set to ${type}; ${result.preserved} historical submissions retained their prior type.`);
      triggerChange();
    }
    return result;
  }
  public static async deleteEvent(id: string): Promise<{ success: boolean; preserved?: number; error?: string }> {
    const event = localEvents.find(item => item.id === id);
    if (!event) return { success: false, error: 'Event category not found.' };
    const result = await deleteEventCategory(db, event);
    if (result.success) {
      localEvents = localEvents.filter(item => item.id !== id);
      saveCatalogCache({ events: localEvents, officers: localOfficers });
      this.log('Event category deleted', event.name, `${result.preserved} approved submissions retained their prior type; submissions and points were not deleted.`);
      triggerChange();
    }
    return result;
  }

  // ---- AUTH & SESSION ----
  public static getSession(): AuthSession | null {
    if (typeof window === 'undefined') return null;
    const s = localStorage.getItem('betaclub_auth_session_v3');
    return s ? JSON.parse(s) : null;
  }
  public static saveSession(session: AuthSession): void {
    localStorage.setItem('betaclub_auth_session_v3', JSON.stringify(session));
  }
  public static clearSession(): void {
    localStorage.removeItem('betaclub_auth_session_v3');
  }

  public static async loginStudent(studentId: string): Promise<{ success: boolean; member?: Member; error?: string; token?: string }> {
    if (!/^\d{9,10}$/.test(studentId.trim())) return { success: false, error: 'Student ID must contain 9 or 10 numbers.' };
    const normalizedId = studentId.trim();
    let matchingMembers: Member[];
    try {
      const snap = await trackedGetDocs(query(
        collection(db, 'members'),
        where('studentId', '==', normalizedId),
        limit(2)
      ), {
        file: 'storage.ts',
        functionName: 'loginStudent',
        collection: 'members',
        maximum: 2
      });
      matchingMembers = snap.docs.map(d => d.data() as Member);
    } catch (error) {
      console.error('Could not look up the student profile:', error);
      return { success: false, error: 'Could not check the roster. Please try again.' };
    }
    if (matchingMembers.length > 1) return { success: false, error: 'This student ID matches multiple profiles. Please ask an officer to correct the roster before signing in.' };
    const member = matchingMembers[0];
    if (!member) return { success: false, error: 'Student ID not found.' };
    const session: AuthSession = { token: `tok-${Date.now()}`, email: member.email, isOfficer: false, memberId: member.id, name: member.name };
    localMembers = [member];
    this.saveSession(session);
    return { success: true, member, token: session.token };
  }

  public static async loginOfficer(code: string): Promise<{ success: boolean; error?: string; token?: string }> {
    const enteredCode = String(code).replace(/\s+/g, '').toLowerCase();
    if (enteredCode === DEFAULT_OFFICER_CODE) {
      const session: AuthSession = { token: `tok-${Date.now()}`, email: 'officer@school.edu', isOfficer: true, name: 'Officer' };
      this.saveSession(session);
      return { success: true, token: session.token };
    }
    try {
      await this.initialize();
    } catch {
      return { success: false, error: 'Could not verify officer access. Please retry.' };
    }
    const configuredCode = String(localConfig.officerCode || DEFAULT_OFFICER_CODE).replace(/\s+/g, '').toLowerCase();
    if (enteredCode === configuredCode) {
      const session: AuthSession = { token: `tok-${Date.now()}`, email: 'officer@school.edu', isOfficer: true, name: 'Officer' };
      this.saveSession(session);
      return { success: true, token: session.token };
    }
    return { success: false, error: 'Invalid officer code' };
  }

  public static async registerMember(firstName: string, lastName: string, studentId: string, email: string, gradeLevel: number = 11): Promise<{ success: boolean; member?: Member; error?: string }> {
    const normalizedStudentId = studentId.trim();
    if (!/^\d{9,10}$/.test(studentId.trim())) {
      return { success: false, error: 'Student ID must contain 9 or 10 numbers.' };
    }

    const fullName = `${firstName} ${lastName}`.trim();
    const docId = normalizedStudentId; // Use studentId as the document key for absolute uniqueness

    const newMember: Member = {
      id: docId,
      firstName, lastName, name: fullName, email: email.trim().toLowerCase(),
      totalPoints: 0, gradeLevel, studentId: normalizedStudentId,
      createdAt: new Date().toISOString()
    };

    try {
      const [studentMatches, emailMatches] = await Promise.all([
        trackedGetDocs(query(
          collection(db, 'members'),
          where('studentId', '==', normalizedStudentId),
          limit(1)
        ), {
          file: 'storage.ts',
          functionName: 'registerMember',
          collection: 'members',
          maximum: 1
        }),
        newMember.email
          ? trackedGetDocs(query(
            collection(db, 'members'),
            where('email', '==', newMember.email),
            limit(1)
          ), {
            file: 'storage.ts',
            functionName: 'registerMember',
            collection: 'members',
            maximum: 1
          })
          : Promise.resolve(null)
      ]);
      if (!studentMatches.empty) return { success: false, error: 'An account already exists for this student ID. Please sign in or ask an officer to help.' };
      if (emailMatches && !emailMatches.empty) return { success: false, error: 'Email already exists.' };

      const created = await runTransaction(db, async transaction => {
        const memberRef = doc(db, 'members', docId);
        const existingMember = await trackedTransactionGet(transaction, memberRef, {
          file: 'storage.ts',
          functionName: 'registerMember',
          collection: 'members',
          maximum: 1
        });
        if (existingMember.exists()) return false;
        transaction.set(memberRef, newMember);
        return true;
      });
      if (!created) return { success: false, error: 'An account already exists for this student ID. Please sign in or ask an officer to help.' };
    } catch (error) {
      console.error('Could not register the student profile:', error);
      return { success: false, error: 'Could not verify or create the account. Please try again.' };
    }

    // Immediately log in the student
    const session: AuthSession = { 
      token: `tok-${Date.now()}`, 
      email: newMember.email, 
      isOfficer: false, 
      memberId: newMember.id, 
      name: newMember.name 
    };
    localMembers = [newMember];
    this.saveSession(session);
    
    return { success: true, member: newMember };
  }

  // ---- MEMBERS ----
  public static async updateProfile(memberId: string, firstName: string, lastName: string, newEmail: string, gradeLevel?: number, studentId?: string): Promise<{ success: boolean; error?: string }> {
    const member = localMembers.find(m => m.id === memberId);
    if (!member) return { success: false, error: 'Member not found.' };
    if (studentId && !/^\d{9,10}$/.test(studentId.trim())) return { success: false, error: 'Student ID must contain 9 or 10 numbers.' };
    const duplicate = studentId && localMembers.some(m => m.id !== memberId && m.studentId === studentId.trim());
    if (duplicate) return { success: false, error: 'Student ID already belongs to another member.' };
    try {
      await setDoc(doc(db, 'members', member.id), {
        firstName,
        lastName,
        name: `${firstName} ${lastName}`.trim(),
        email: newEmail.toLowerCase(),
        gradeLevel: gradeLevel || member.gradeLevel,
        studentId: studentId?.trim() || member.studentId
      }, { merge: true });
      localMembers = localMembers.map(existing => existing.id === memberId ? {
        ...existing,
        firstName,
        lastName,
        name: `${firstName} ${lastName}`.trim(),
        email: newEmail.toLowerCase(),
        gradeLevel: gradeLevel || member.gradeLevel,
        studentId: studentId?.trim() || member.studentId
      } : existing);
      clearSessionCache(`student-dashboard-${memberId}`);
      clearSessionCachePrefix('officer-roster-');
      clearSessionCachePrefix('student-matrix-page-');
      triggerChange();
      return { success: true };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  public static async setMemberTotalPoints(memberId: string, desiredTotal: number): Promise<{ success: boolean; error?: string }> {
    const member = this.getMemberById(memberId);
    if (!member) return { success: false, error: 'Member not found.' };
    if (!Number.isFinite(desiredTotal) || desiredTotal < 0) return { success: false, error: 'Enter a valid non-negative point total.' };
    const earnedPoints = await getApprovedPointsForMember(member);
    const adjustment = Math.round((desiredTotal - earnedPoints) * 10) / 10;
    await setDoc(doc(db, 'members', member.id), {
      totalPoints: Math.round(desiredTotal * 10) / 10,
      manualPointAdjustment: adjustment
    }, { merge: true });
    localMembers = localMembers.map(existing => existing.id === member.id
      ? { ...existing, totalPoints: Math.round(desiredTotal * 10) / 10, manualPointAdjustment: adjustment }
      : existing);
    clearSessionCachePrefix('officer-roster-');
    clearSessionCachePrefix('student-matrix-page-');
    clearSessionCache(`student-dashboard-${member.id}`);
    triggerChange();
    this.log('Manual points adjustment', member.name, `Total set to ${desiredTotal.toFixed(1)} points; adjustment ${adjustment.toFixed(1)}.`);
    return { success: true };
  }

  public static async awardBulkMeetingPoint(memberIds: string[], meetingName: string): Promise<{ success: boolean; awarded?: number; skipped?: number; error?: string }> {
    const uniqueMembers = [...new Set(memberIds)]
      .map(memberId => this.getMemberById(memberId))
      .filter((member): member is Member => !!member);
    const result = await awardBulkMeetingPoints(db, uniqueMembers, meetingName);
    if (result.success && result.awards?.length) {
      const awardedIds = new Set(result.awards.map(award => award.memberId));
      localMembers = localMembers.map(member => awardedIds.has(member.id) ? {
        ...member,
        totalPoints: (Number(member.totalPoints) || 0) + 1,
        manualPointAdjustment: (Number(member.manualPointAdjustment) || 0) + 1
      } : member);
      localMeetingPointAwards = [...result.awards, ...localMeetingPointAwards];
      clearSessionCachePrefix('officer-roster-');
      uniqueMembers.forEach(member => clearSessionCache(`student-dashboard-${member.id}`));
      triggerChange();
    }
    return result;
  }

  public static updateMemberInline(id: string, field: 'firstName' | 'lastName' | 'email' | 'totalPoints' | 'gradeLevel', value: string | number): boolean {
    const member = localMembers.find(m => m.id === id);
    if (!member) return false;
    const updated = { ...member, [field]: value };
    if (field === 'firstName' || field === 'lastName') {
      updated.name = `${updated.firstName} ${updated.lastName}`.trim();
    }
    setDoc(doc(db, 'members', id), updated);
    localMembers = localMembers.map(existing => existing.id === id ? updated : existing);
    clearSessionCachePrefix('officer-roster-');
    clearSessionCachePrefix('student-matrix-page-');
    clearSessionCache(`student-dashboard-${id}`);
    triggerChange();
    return true;
  }

  public static removeMember(id: string): void {
    const member = this.getMemberById(id);
    if (!member) return;
    const archive: DeletedMember = { ...member, deletedAt: new Date().toISOString() };
    const batch = writeBatch(db);
    batch.set(doc(db, 'deletedMembers', `${member.id}-${archive.deletedAt}`), archive);
    batch.delete(doc(db, 'members', id));
    localSubmissions
      .filter(sub => submissionBelongsToMember(sub, member))
      .forEach(sub => batch.delete(doc(db, 'submissions', sub.id)));
    batch.commit();
    localMembers = localMembers.filter(existing => existing.id !== id);
    localDeletedMembers = [archive, ...localDeletedMembers];
    localSubmissions = localSubmissions.filter(submission => !submissionBelongsToMember(submission, member));
    clearSessionCache(`student-dashboard-${member.id}`);
    clearSessionCachePrefix('officer-roster-');
    clearSessionCachePrefix('student-matrix-page-');
    clearSessionCachePrefix('officer-deletedMembers-');
    clearSessionCachePrefix('officer-pending-');
    clearSessionCachePrefix('officer-history-');
    triggerChange();
    this.log('Member removed', member.name, 'Profile archived and active submissions removed.');
  }

  public static restoreMember(archiveId: string): { success: boolean; error?: string } {
    const archive = localDeletedMembers.find(member => `${member.id}-${member.deletedAt}` === archiveId);
    if (!archive) return { success: false, error: 'Archived member not found.' };
    const { deletedAt, ...member } = archive;
    if (this.getMemberById(member.id)) return { success: false, error: 'A current member already uses this record.' };
    setDoc(doc(db, 'members', member.id), member);
    deleteDoc(doc(db, 'deletedMembers', archiveId));
    localMembers = [...localMembers, member];
    localDeletedMembers = localDeletedMembers.filter(existing => `${existing.id}-${existing.deletedAt}` !== archiveId);
    clearSessionCache(`student-dashboard-${member.id}`);
    clearSessionCachePrefix('officer-roster-');
    clearSessionCachePrefix('student-matrix-page-');
    clearSessionCachePrefix('officer-deletedMembers-');
    triggerChange();
    return { success: true };
  }

  public static permanentlyDeleteArchivedMember(archiveId: string): { success: boolean; error?: string } {
    const archive = localDeletedMembers.find(member => `${member.id}-${member.deletedAt}` === archiveId);
    if (!archive) return { success: false, error: 'Archived member not found.' };
    const batch = writeBatch(db);
    batch.delete(doc(db, 'deletedMembers', archiveId));
    localSubmissions
      .filter(sub => submissionBelongsToMember(sub, archive))
      .forEach(sub => batch.delete(doc(db, 'submissions', sub.id)));
    batch.commit();
    localDeletedMembers = localDeletedMembers.filter(existing => `${existing.id}-${existing.deletedAt}` !== archiveId);
    localSubmissions = localSubmissions.filter(submission => !submissionBelongsToMember(submission, archive));
    clearSessionCache(`student-dashboard-${archive.id}`);
    clearSessionCachePrefix('officer-deletedMembers-');
    clearSessionCachePrefix('officer-history-');
    triggerChange();
    this.log('Member permanently deleted', archive.name, 'Archived profile and remaining submissions removed.');
    return { success: true };
  }

  public static async bulkImportMembers(rawText: string): Promise<{ added: number; updated: number; merged: number }> {
    const lines = rawText.split(/[\r\n]+/).map(l => l.trim()).filter(Boolean);
    const batch = writeBatch(db);
    const importedMembers: Member[] = [];
    const knownEmails = new Set(localMembers.map(member => member.email.toLowerCase()));
    for (const line of lines) {
      const parts = line.split(/\t|,(?=\s*\S)|\s{2,}/).map(part => part.trim()).filter(Boolean);
      if (parts.length === 0) continue;
      const namePart = parts[0];
      let emailPart = parts.length > 1 && parts[1].includes('@') ? parts[1].toLowerCase().trim() : '';
      let firstName = '';
      let lastName = '';
      if (namePart.includes(',')) {
        const nameSplit = namePart.split(',').map(part => part.trim());
        lastName = nameSplit[0] || '';
        firstName = nameSplit[1] || '';
      } else {
        const words = namePart.split(/\s+/);
        firstName = words[0] || '';
        lastName = words.slice(1).join(' ') || '';
      }
      const fullName = `${firstName} ${lastName}`.trim();
      if (!fullName) continue;
      if (!emailPart) emailPart = `${firstName.toLowerCase()}.${lastName.toLowerCase().replace(/[^a-z0-9]/g, '')}@school.edu`;
      if (knownEmails.has(emailPart)) continue;
      knownEmails.add(emailPart);
      const newId = `mem-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
      const member: Member = {
        id: newId,
        firstName,
        lastName,
        name: fullName,
        email: emailPart,
        totalPoints: 0,
        gradeLevel: 11,
        studentId: String(100000000 + Math.floor(Math.random() * 900000000)),
        hasPassword: false,
        createdAt: new Date().toISOString()
      };
      batch.set(doc(db, 'members', newId), member);
      importedMembers.push(member);
    }
    if (importedMembers.length) await batch.commit();
    localMembers = [...localMembers, ...importedMembers];
    clearSessionCachePrefix('officer-roster-');
    clearSessionCachePrefix('student-matrix-page-');
    triggerChange();
    return { added: importedMembers.length, updated: 0, merged: 0 };
  }

  // ---- SUBMISSIONS & POINTS ----
  public static async addSubmission(studentName: string, studentEmail: string, category: string, hours: number, date: string, assignedTo: string, proofUrl: string, comments?: string, studentId?: string): Promise<{ success: boolean; submission?: Submission; error?: string }> {
    const calculatedPoints = Math.round(hours * localConfig.hoursRate * 10) / 10;
    const subId = `sub-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
    const finalCategory = category.trim();

    const newSub: Submission = {
      id: subId, studentName: studentName.trim(), studentId: studentId?.trim(), studentEmail: studentEmail.toLowerCase().trim(),
      category: finalCategory, hours, points: calculatedPoints, date, assignedTo: assignedTo.trim() || 'Officer',
      proofUrl: proofUrl || '', status: 'Pending', timestamp: new Date().toISOString(), comments: comments ? comments.trim() : ''
    };
    try {
      await setDoc(doc(db, 'submissions', subId), newSub);
      upsertLocalSubmission(newSub);
      return { success: true, submission: newSub };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  public static async addDirectCommentToOfficers(studentName: string, studentEmail: string, inquiryTopic: string, comments: string, assignedTo?: string, studentId?: string): Promise<{ success: boolean; submission?: Submission; error?: string }> {
    return this.addSubmission(studentName, studentEmail, inquiryTopic || 'Direct Officer Inquiry', 0, new Date().toISOString().split('T')[0], assignedTo || 'Officer', '', comments, studentId);
  }

  public static updateSubmissionOfficerNotes(subId: string, notes: string): { success: boolean; error?: string } {
    const sub = localSubmissions.find(s => s.id === subId);
    if (!sub) return { success: false, error: 'Not found' };
    const updated = { ...sub, officerNotes: notes };
    setDoc(doc(db, 'submissions', subId), updated, { merge: true });
    upsertLocalSubmission(updated);
    return { success: true };
  }

  public static updateSubmissionComments(subId: string, comments: string): { success: boolean; error?: string } {
    const sub = localSubmissions.find(s => s.id === subId);
    if (!sub) return { success: false, error: 'Not found' };
    const updated = { ...sub, comments };
    setDoc(doc(db, 'submissions', subId), updated, { merge: true });
    upsertLocalSubmission(updated);
    return { success: true };
  }

  public static deleteSubmission(subId: string): { success: boolean; error?: string } {
    deleteDoc(doc(db, 'submissions', subId));
    removeLocalSubmission(subId);
    return { success: true };
  }

  public static approveSubmission(subId: string, customPoints?: number, notes?: string, activityType?: Submission['activityType']): { success: boolean; actualPoints: number; capMsg?: string; error?: string } {
    const sub = localSubmissions.find(s => s.id === subId);
    if (!sub) return { success: false, actualPoints: 0, error: 'Not found' };
    const approvedActivityType = activityType || resolveServiceActivityType(sub, localEvents);
    if (sub.hours > 0 && !approvedActivityType) return { success: false, actualPoints: 0, error: 'Choose Beta-specific or Non-Beta before approving this unlisted service category.' };
    const member = sub.studentId ? this.getMemberByStudentId(sub.studentId) : this.getMemberByEmail(sub.studentEmail);
    const requested = typeof customPoints === 'number' && !isNaN(customPoints) ? customPoints : sub.points;
    const currentPoints = member ? member.totalPoints : 0;
    const cap = localConfig.pointCap;
    const actual = Math.min(requested, Math.max(0, cap - currentPoints));
    
    const updatedSub = { ...sub, activityType: approvedActivityType, points: actual, status: 'Approved' as SubmissionStatus };
    if (notes) updatedSub.officerNotes = notes;
    setDoc(doc(db, 'submissions', subId), updatedSub);
    upsertLocalSubmission(updatedSub);
    this.log('Submission approved', sub.studentName, `${sub.category}: ${actual.toFixed(1)} points${notes ? `; ${notes}` : ''}`);
    
    // Recalculate member points asynchronously (after a short delay to let sub save)
    setTimeout(() => this.recalculateMemberPoints(sub.studentId || sub.studentEmail), 500);

    const capMsg = requested > actual ? ` (Capped at ${actual.toFixed(1)} due to cap)` : '';
    return { success: true, actualPoints: actual, capMsg };
  }

  public static rejectSubmission(subId: string, notes?: string): { success: boolean; error?: string } {
    const sub = localSubmissions.find(s => s.id === subId);
    if (!sub) return { success: false, error: 'Not found' };
    const updated = { ...sub, status: 'Rejected' as SubmissionStatus };
    if (notes) updated.officerNotes = notes;
    setDoc(doc(db, 'submissions', subId), updated);
    upsertLocalSubmission(updated);
    this.log('Submission rejected', sub.studentName, `${sub.category}${notes ? `; ${notes}` : ''}`);
    setTimeout(() => this.recalculateMemberPoints(sub.studentId || sub.studentEmail), 500);
    return { success: true };
  }

  public static awardBonusPoints(memberId: string, points: number, reason: string, allowOverCap: boolean): { success: boolean; actualPoints: number; capMsg?: string; error?: string } {
    const member = this.getMemberById(memberId);
    if (!member) return { success: false, actualPoints: 0, error: 'Not found' };
    const current = member.totalPoints;
    const actual = allowOverCap ? points : Math.min(points, Math.max(0, localConfig.pointCap - current));
    
    const newSub: Submission = {
      id: `bonus-${Date.now()}`, studentName: member.name, studentId: member.studentId, studentEmail: member.email, category: `Bonus: ${reason}`,
      hours: 0, points: actual, date: new Date().toISOString().split('T')[0], assignedTo: 'Officer',
      proofUrl: '', status: 'Approved', timestamp: new Date().toISOString(), officerNotes: `Awarded by officer: ${reason}`
    };
    setDoc(doc(db, 'submissions', newSub.id), newSub);
    upsertLocalSubmission(newSub);
    this.log('Bonus awarded', member.name, `${actual.toFixed(1)} points: ${reason}`);
    setTimeout(() => this.recalculateMemberPoints(member.studentId || member.email), 500);
    return { success: true, actualPoints: actual };
  }

  public static async addOfficerPointsEntry(memberId: string, category: string, points: number, notes: string): Promise<{ success: boolean; error?: string }> {
    const member = this.getMemberById(memberId);
    if (!member) {
      return { success: false, error: 'Student, event, and positive points are required.' };
    }
    const result = await saveOfficerPointEntry(db, member, category, points, notes);
    if (!result.success || !result.submission) return { success: false, error: result.error };
    upsertLocalSubmission(result.submission);
    this.log('Officer points added', member.name, `${result.submission.category}: ${result.submission.points.toFixed(1)} points.`);
    setTimeout(() => this.recalculateMemberPoints(member.studentId || member.email), 500);
    return { success: true };
  }

  public static async recalculateMemberPoints(studentIdOrEmail: string): Promise<number> {
    const norm = studentIdOrEmail.toLowerCase().trim();
    const idMatches = localMembers.filter(m => (m.studentId || '').toLowerCase().trim() === norm);
    const member = idMatches.length > 0
      ? (idMatches.length === 1 ? idMatches[0] : undefined)
      : localMembers.find(m => m.email.toLowerCase().trim() === norm);
    if (!member) return 0;
    
    try {
      const earnedPoints = await getApprovedPointsForMember(member);
      const total = earnedPoints + (Number(member.manualPointAdjustment) || 0);
      const rounded = Math.round(total * 10) / 10;
      await setDoc(doc(db, 'members', member.id), { totalPoints: rounded }, { merge: true });
      localMembers = localMembers.map(existing => existing.id === member.id ? { ...existing, totalPoints: rounded } : existing);
      clearSessionCachePrefix('officer-roster-');
      clearSessionCachePrefix('student-matrix-page-');
      clearSessionCache(`student-dashboard-${member.id}`);
      triggerChange();
      return rounded;
    } catch (error) {
      console.error(`Could not recalculate points for ${member.id}:`, error);
      return 0;
    }
  }

  public static async importOldTranscriptEntries(rawText: string, defaultSourceYear?: string): Promise<{ success: boolean; saved: number; review: number; duplicate: number; skipped: number; error?: string }> {
    const parsed = parseOldTranscriptImportText(rawText, defaultSourceYear);
    if (parsed.rows.length === 0) {
      return { success: true, saved: 0, review: 0, duplicate: 0, skipped: 0 };
    }

    const batch = writeBatch(db);
    let saved = 0;
    let review = 0;
    let duplicate = 0;

    for (const row of parsed.rows) {
      if (row.status !== 'saved') {
        review += 1;
        continue;
      }

      const member = this.getMemberByStudentId(row.studentId) || localMembers.find(m =>
        m.name.trim().toLowerCase() === row.studentName.trim().toLowerCase()
      );
      if (!member) {
        review += 1;
        continue;
      }

      const sourceYear = row.sourceYear || defaultSourceYear || '2024-2025';
      const alreadyExists = localOldTranscriptEntries.some(entry =>
        entry.memberId === member.id &&
        entry.sourceYear === sourceYear &&
        entry.points === row.points &&
        entry.category === row.category &&
        entry.studentId === (member.studentId || row.studentId)
      );
      if (alreadyExists) {
        duplicate += 1;
        continue;
      }

      const id = `old-transcript-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const entry: OldTranscriptEntry = {
        id,
        memberId: member.id,
        studentId: member.studentId || row.studentId,
        studentName: member.name,
        sourceYear,
        category: row.category || 'Previous Year History',
        points: row.points,
        notes: row.notes || 'Imported from prior transcript',
        importedAt: new Date().toISOString(),
        status: 'matched',
        matchedBy: row.studentId ? 'studentId' : 'name'
      };

      batch.set(doc(db, 'oldTranscriptEntries', id), entry);
      saved += 1;
    }

    if (saved > 0) {
      await batch.commit();
    }

    return {
      success: true,
      saved,
      review,
      duplicate,
      skipped: review + duplicate,
    };
  }

  public static async batchApproveAllPending(): Promise<{ success: boolean; count: number; skipped: number; capped: number; error?: string }> {
    const pending = localSubmissions.filter(s => s.status === 'Pending');
    const plan = createBatchApprovalPlan(pending, localMembers, localEvents, localConfig.pointCap);
    if (plan.approvals.length === 0) {
      return { success: true, count: 0, skipped: plan.skipped, capped: plan.capped };
    }
    const batch = writeBatch(db);
    plan.approvals.forEach(approval => {
      batch.update(doc(db, 'submissions', approval.submissionId), {
        status: 'Approved',
        points: approval.points,
        ...(approval.activityType ? { activityType: approval.activityType } : {})
      });
    });
    try {
      await batch.commit();
      plan.approvals.forEach(approval => {
        const submission = localSubmissions.find(item => item.id === approval.submissionId);
        if (submission) {
          upsertLocalSubmission({
            ...submission,
            status: 'Approved',
            points: approval.points,
            ...(approval.activityType ? { activityType: approval.activityType } : {})
          });
        }
      });
      const affectedMembers = new Set(plan.approvals.map(approval => approval.memberId));
      affectedMembers.forEach(memberId => {
        const member = this.getMemberById(memberId);
        if (member) this.recalculateMemberPoints(member.studentId || member.email);
      });
      this.log('Bulk approval', `${plan.approvals.length} submissions`, `${plan.skipped} unclassified or unmatched submissions left pending; ${plan.capped} approvals reduced to remain within the point cap.`);
      return { success: true, count: plan.approvals.length, skipped: plan.skipped, capped: plan.capped };
    } catch {
      return { success: false, count: 0, skipped: pending.length, capped: 0, error: 'The batch could not be saved. No submissions were approved.' };
    }
  }

  public static batchRejectAllPending(notes: string): { success: boolean; count: number } {
    const pending = localSubmissions.filter(s => s.status === 'Pending');
    if (pending.length === 0) return { success: true, count: 0 };
    const batch = writeBatch(db);
    pending.forEach(sub => batch.update(doc(db, 'submissions', sub.id), { status: 'Rejected', officerNotes: notes.trim() }));
    batch.commit();
    pending.forEach(sub => upsertLocalSubmission({ ...sub, status: 'Rejected', officerNotes: notes.trim() }));
    this.log('Bulk rejection', `${pending.length} submissions`, notes.trim() || 'All pending submissions rejected.');
    return { success: true, count: pending.length };
  }

  public static archiveApprovedSubmissions(subIds?: string[]): { success: boolean; count: number } {
    const batch = writeBatch(db);
    let count = 0;
    localSubmissions.forEach(sub => {
      if (sub.status === 'Approved' && (!subIds || subIds.includes(sub.id))) {
        batch.update(doc(db, 'submissions', sub.id), { isArchivedFromQueue: true });
        upsertLocalSubmission({ ...sub, isArchivedFromQueue: true });
        count++;
      }
    });
    batch.commit();
    return { success: true, count };
  }

  public static unarchiveSubmissions(subIds?: string[]): { success: boolean; count: number } {
    const batch = writeBatch(db);
    let count = 0;
    localSubmissions.forEach(sub => {
      if (sub.isArchivedFromQueue && (!subIds || subIds.includes(sub.id))) {
        batch.update(doc(db, 'submissions', sub.id), { isArchivedFromQueue: false });
        upsertLocalSubmission({ ...sub, isArchivedFromQueue: false });
        count++;
      }
    });
    batch.commit();
    return { success: true, count };
  }

  // --- STUBS FOR OLD FEATURES ---
  public static ensureDemoStudent(): Member { return localMembers[0] || {} as Member; }
  public static resetToDemoState(): void {}
  public static clearToZeroState(): void {}
  public static resetToSeedData(): void {}
  public static getRemoteGasUrl(): string { return ''; }
  public static setRemoteGasUrl(url: string): void {}
}
