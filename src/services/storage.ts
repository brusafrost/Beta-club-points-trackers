
import { Member, DeletedMember, AuditLog, Submission, EventItem, Officer, AppConfig, AuthSession, SubmissionStatus, MeetingPointAward, OldTranscriptEntry, ServiceActivityType } from '../types';
import { collection, doc, setDoc, updateDoc, deleteDoc, writeBatch, limit, query, runTransaction, where, or, orderBy, startAfter, documentId, increment, type Firestore } from 'firebase/firestore';
import { db } from '../firebase';
import { clearPersistentPublicCache, clearSessionCache, clearSessionCachePrefix, getPersistentPublicCache, getSessionCache, getSessionReadBudget, grantStudentHistoryPageReadAllowance, setPersistentPublicCache, setSessionCache, setSessionReadBudgetRole, trackedGetDoc, trackedGetDocs, trackedTransactionGet } from './firestoreReadBudget';
import { awardBulkMeetingPoints } from './bulkMeetingPoints';
import { parseOldTranscriptImportText } from '../utils/oldTranscriptImportParser';
import { createOfficerPointEntry } from './officerPointEntries';
import { submissionBelongsToMember } from '../utils/submissionBelongsToMember';
import { resolveServiceActivityType } from '../utils/serviceActivityType';
import { deleteEventCategory, updateEventCategory } from './eventCatalog';
import { createBatchApprovalPlan } from '../utils/batchApprovalPlan';
import { parsePublicDirectoryEntries, PUBLIC_DIRECTORY_BUCKETS, PUBLIC_DIRECTORY_VERSION, syncPublicDirectoryMembers, toPublicDirectoryEntry, type PublicDirectoryEntry } from './publicDirectory';
import { deleteSubmissionProof, hasSubmissionProof, saveSubmissionProof } from './submissionProofs';
import { ProofImageStore } from './imageStore';
import { USE_SUPABASE } from '../supabase';
import { setSupabaseOfficerToken, SupabaseBackend } from './supabaseBackend';

// Local cache
let localMembers: Member[] = [];
let localDeletedMembers: DeletedMember[] = [];
let localAuditLogs: AuditLog[] = [];
let localMeetingPointAwards: MeetingPointAward[] = [];
let localOldTranscriptEntries: OldTranscriptEntry[] = [];
let localPublicDirectory: PublicDirectoryEntry[] = [];
let localPublicDirectoryLoaded = false;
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
let publicDirectoryScope: string | null = null;
let memberScope: string | null = null;
let catalogCache: { events: EventItem[]; officers: Officer[] } | null = null;
let officerRosterCursor: { name: string; id: string } | null = null;
let officerRosterHasMore = true;
let pendingSubmissionCursor: string | null = null;
let pendingSubmissionsHaveMore = true;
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

type PageLoadResult = { hasMore: boolean; loaded: number };
type RosterPageLoadResult = { members: Member[]; hasMore: boolean };
type StudentHistoryCollection = 'submissions' | 'meetingPointAwards' | 'oldTranscriptEntries';
interface StudentHistoryCursor {
  cursor: string | null;
  hasMore: boolean;
  page: number;
}

const STUDENT_HISTORY_PAGE_SIZE = 10;
const studentHistoryStates = new Map<string, Record<StudentHistoryCollection, StudentHistoryCursor>>();

const inFlightReads = {
  studentData: new Map<string, Promise<void>>(),
  pendingSubmissions: new Map<string, Promise<PageLoadResult>>(),
  roster: new Map<string, Promise<RosterPageLoadResult>>(),
  catalogs: new Map<string, Promise<void>>(),
  adminPages: new Map<string, Promise<PageLoadResult>>(),
  studentHistoryPages: new Map<string, Promise<void>>(),
  studentDirectories: new Map<string, Promise<PublicDirectoryEntry[]>>(),
  studentEvents: new Map<string, Promise<EventItem[]>>()
};

function coalesceInFlight<T>(
  requests: Map<string, Promise<T>>,
  key: string,
  load: () => Promise<T>
): Promise<T> {
  const existing = requests.get(key);
  if (existing) return existing;

  let request: Promise<T>;
  request = load().finally(() => {
    if (requests.get(key) === request) requests.delete(key);
  });
  requests.set(key, request);
  return request;
}

function createStudentHistoryState(): Record<StudentHistoryCollection, StudentHistoryCursor> {
  return {
    submissions: { cursor: null, hasMore: true, page: 0 },
    meetingPointAwards: { cursor: null, hasMore: true, page: 0 },
    oldTranscriptEntries: { cursor: null, hasMore: true, page: 0 }
  };
}

function mergeById<T extends { id: string }>(existing: T[], additions: T[]): T[] {
  return [...new Map([...existing, ...additions].map(item => [item.id, item])).values()];
}

function pauseBetweenPages(ms = 60): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

let officerFullLoadPromise: Promise<void> | null = null;
const studentFullHistoryPromises = new Map<string, Promise<void>>();

function triggerChange() {
  if (onChangeCallback) onChangeCallback();
}

function stripInlineProofForCache(submission: Submission): Submission {
  const inlineProof = submission.proofUrl?.trim() || '';
  if (inlineProof.startsWith('data:')) {
    void ProofImageStore.saveProofImage(submission.id, inlineProof);
    return { ...submission, hasProof: true, proofUrl: '' };
  }
  return hasSubmissionProof(submission)
    ? { ...submission, hasProof: true }
    : submission;
}

function toPublicConfig(config: AppConfig): Omit<AppConfig, 'officerCode'> {
  const { officerCode: _omit, ...publicFields } = config;
  return publicFields;
}

function applyLocalPublicDirectoryChanges(removedMembers: Member[], addedMembers: Member[]): void {
  clearSessionCache('student-directory-v1');
  clearPersistentPublicCache('student-directory-v1');
  if (!localPublicDirectoryLoaded) return;
  const removedIds = new Set(removedMembers.map(member => member.id));
  localPublicDirectory = mergeById(
    localPublicDirectory.filter(entry => !removedIds.has(entry.id)),
    addedMembers.map(toPublicDirectoryEntry)
  ).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  setSessionCache('student-directory-v1', localPublicDirectory);
  setPersistentPublicCache('student-directory-v1', localPublicDirectory);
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

function describeOperationError(error: unknown): string {
  const code = error && typeof error === 'object' && 'code' in error
    ? String(error.code)
    : '';
  const message = error instanceof Error ? error.message : String(error);
  return code ? `Firestore error (${code}): ${message}` : message;
}

function upsertLocalSubmission(submission: Submission): void {
  const subEmail = (submission.studentEmail || '').trim().toLowerCase();
  const member = localMembers.find(profile =>
    (Boolean(submission.studentId?.trim()) && (profile.studentId || '').trim() === submission.studentId!.trim())
    || (Boolean(subEmail) && (profile.email || '').trim().toLowerCase() === subEmail)
  );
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
    const removedEmail = (removed.studentEmail || '').trim().toLowerCase();
    const member = localMembers.find(profile =>
      (Boolean(removed.studentId?.trim()) && (profile.studentId || '').trim() === removed.studentId!.trim())
      || (Boolean(removedEmail) && (profile.email || '').trim().toLowerCase() === removedEmail)
    );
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
  // Keep an already-established complete public cache in sync with officer
  // edits. Do not seed a durable cache from a possibly truncated officer page.
  if (getPersistentPublicCache<EventItem[]>('student-events-v1')) {
    setPersistentPublicCache('student-events-v1', cache.events);
  }
}

export class BetaStorage {
  public static setOnChange(cb: () => void) {
    onChangeCallback = cb;
  }

  public static setOnStorageError(cb: (message: string) => void) {
    onStorageErrorCallback = cb;
  }

  public static async initialize(force = false): Promise<void> {
    if (USE_SUPABASE) {
      if (!force) {
        const sessionCached = getSessionCache<AppConfig>('config');
        if (sessionCached) {
          localConfig = sessionCached;
          triggerChange();
          return;
        }
      }
      const cfg = await SupabaseBackend.getPublicConfig();
      localConfig = { ...cfg, pointCap: 40 };
      setSessionCache('config', localConfig);
      setPersistentPublicCache('config-public-v1', toPublicConfig(localConfig));
      triggerChange();
      return;
    }
    if (!force) {
      const sessionCached = getSessionCache<AppConfig>('config');
      if (sessionCached) {
        localConfig = sessionCached;
        triggerChange();
        return;
      }
      // For student views, reuse non-secret public chapter config from durable
      // localStorage so opening a new tab does not re-read config/main.
      const publicCached = getPersistentPublicCache<Omit<AppConfig, 'officerCode'>>('config-public-v1');
      if (publicCached) {
        localConfig = { ...localConfig, ...publicCached, pointCap: 40 };
        triggerChange();
        return;
      }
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
        setPersistentPublicCache('config-public-v1', toPublicConfig(localConfig));
      } else {
        setSessionCache('config', localConfig);
        setPersistentPublicCache('config-public-v1', toPublicConfig(localConfig));
      }
      triggerChange();
    } catch (error) {
      reportFirestoreError('Could not load Firestore app configuration', error);
      throw error;
    }
  }

  public static loadSessionData(session: AuthSession, force = false): Promise<void> {
    return coalesceInFlight(
      inFlightReads.studentData,
      session.memberId || session.email,
      () => this.loadSessionDataOnce(session, force)
    );
  }

  private static async loadSessionDataOnce(session: AuthSession, force: boolean): Promise<void> {
    await this.initialize(force);
    if (session.isOfficer) return;

    const memberId = session.memberId;
    if (!memberId) throw new Error('The student session is missing its member ID.');
    const refreshingHistory = force && studentHistoryStates.has(memberId);
    if (force || !studentHistoryStates.has(memberId)) {
      studentHistoryStates.set(memberId, createStudentHistoryState());
      if (force) {
        localSubmissions = [];
        localMeetingPointAwards = [];
        localOldTranscriptEntries = [];
        clearSessionCachePrefix(`student-history-v1-${memberId}-`);
        if (refreshingHistory) grantStudentHistoryPageReadAllowance();
      }
    }

    const member = localMembers.find(profile => profile.id === memberId);
    if (!member) {
      const memberSnapshot = await trackedGetDoc(doc(db, 'members', memberId), {
        file: 'storage.ts',
        functionName: 'loadSessionData',
        collection: 'members',
        maximum: 1
      });
      if (!memberSnapshot.exists()) throw new Error('The student profile could not be found.');
      localMembers = [{ ...memberSnapshot.data(), id: memberSnapshot.id } as Member];
    }

    await Promise.all([
      this.loadStudentHistoryCollectionPage(session, 'submissions'),
      this.loadStudentHistoryCollectionPage(session, 'meetingPointAwards'),
      this.loadStudentHistoryCollectionPage(session, 'oldTranscriptEntries')
    ]);

    // Student submission forms depend on the event catalog. Load it
    // automatically after personal history so history gets first claim on
    // the bounded read budget. Failure to load this optional catalog does
    // not block the dashboard or the student's existing records.
    try {
      // Event categories are public reference data; keep using the durable
      // cache even during a personal-history refresh.
      await this.loadStudentEvents(false);
    } catch (error) {
      console.warn('Could not load the student event catalog:', error);
    }
  }

  private static loadStudentHistoryCollectionPage(
    session: AuthSession,
    collectionName: StudentHistoryCollection
  ): Promise<void> {
    const memberId = session.memberId;
    if (!memberId) return Promise.reject(new Error('The student session is missing its member ID.'));
    const state = studentHistoryStates.get(memberId) || createStudentHistoryState();
    studentHistoryStates.set(memberId, state);
    const pageState = state[collectionName];
    if (!pageState.hasMore) return Promise.resolve();
    const pageNumber = pageState.page;
    const requestKey = `${memberId}:${collectionName}:${pageNumber}`;

    return coalesceInFlight(inFlightReads.studentHistoryPages, requestKey, async () => {
      const cacheKey = `student-history-v1-${memberId}-${collectionName}-${pageNumber}`;
      const cached = getSessionCache<{
        rows: Array<Submission | MeetingPointAward | OldTranscriptEntry>;
        cursor: string | null;
        hasMore: boolean;
      }>(cacheKey);
      if (cached) {
        pageState.cursor = cached.cursor;
        pageState.hasMore = cached.hasMore;
        pageState.page += 1;
        if (memberScope === `member:${memberId}`) this.appendStudentHistory(collectionName, cached.rows);
        return;
      }

      if (USE_SUPABASE) {
        const offset = pageState.page * STUDENT_HISTORY_PAGE_SIZE;
        const page = await SupabaseBackend.getStudentHistoryPage<Submission | MeetingPointAward | OldTranscriptEntry>(
          memberId,
          collectionName,
          STUDENT_HISTORY_PAGE_SIZE,
          offset
        );
        pageState.cursor = String(offset + page.rows.length);
        pageState.hasMore = page.hasMore;
        pageState.page += 1;
        setSessionCache(cacheKey, { rows: page.rows, cursor: pageState.cursor, hasMore: pageState.hasMore });
        if (memberScope === `member:${memberId}`) this.appendStudentHistory(collectionName, page.rows);
        return;
      }

      const normalizedEmail = session.email.trim().toLowerCase();
      const memberProfile = localMembers.find(profile => profile.id === memberId);
      const canonicalStudentId = (memberProfile?.studentId || memberId).trim();

      let historyQuery;
      if (collectionName === 'submissions') {
        const filters = [];
        if (normalizedEmail) filters.push(where('studentEmail', '==', normalizedEmail));
        if (canonicalStudentId) filters.push(where('studentId', '==', canonicalStudentId));
        historyQuery = query(
          collection(db, 'submissions'),
          filters.length === 1 ? filters[0] : or(...filters),
          orderBy(documentId(), 'desc'),
          limit(STUDENT_HISTORY_PAGE_SIZE)
        );
      } else {
        historyQuery = query(
          collection(db, collectionName),
          where('memberId', '==', memberId),
          orderBy(documentId(), 'desc'),
          limit(STUDENT_HISTORY_PAGE_SIZE)
        );
      }
      if (pageState.cursor) historyQuery = query(historyQuery, startAfter(pageState.cursor));

      const snapshot = await trackedGetDocs(historyQuery, {
        file: 'storage.ts',
        functionName: `loadStudentHistory:${collectionName}`,
        collection: collectionName,
        maximum: STUDENT_HISTORY_PAGE_SIZE
      });

      const rows = snapshot.docs.map(document => {
        const raw = { ...(document.data() as Record<string, unknown>), id: document.id };
        return collectionName === 'submissions'
          ? stripInlineProofForCache(raw as Submission)
          : raw;
      }) as Array<Submission | MeetingPointAward | OldTranscriptEntry>;
      pageState.cursor = snapshot.docs.at(-1)?.id || pageState.cursor;
      pageState.hasMore = snapshot.size === STUDENT_HISTORY_PAGE_SIZE;
      pageState.page += 1;
      setSessionCache(cacheKey, { rows, cursor: pageState.cursor, hasMore: pageState.hasMore });
      if (memberScope === `member:${memberId}`) this.appendStudentHistory(collectionName, rows);
    });
  }

  private static appendStudentHistory(
    collectionName: StudentHistoryCollection,
    rows: Array<Submission | MeetingPointAward | OldTranscriptEntry>
  ): void {
    if (collectionName === 'submissions') {
      localSubmissions = mergeById(localSubmissions, rows as Submission[]);
    } else if (collectionName === 'meetingPointAwards') {
      localMeetingPointAwards = mergeById(localMeetingPointAwards, rows as MeetingPointAward[]);
    } else {
      localOldTranscriptEntries = mergeById(localOldTranscriptEntries, rows as OldTranscriptEntry[]);
    }
    triggerChange();
  }

  public static loadNextStudentHistoryPage(session: AuthSession): Promise<void> {
    if (session.isOfficer || !session.memberId) {
      return Promise.reject(new Error('Student history is only available to a signed-in student.'));
    }
    const state = studentHistoryStates.get(session.memberId);
    if (!state || !Object.values(state).some(page => page.hasMore)) return Promise.resolve();
    return coalesceInFlight(inFlightReads.studentHistoryPages, `${session.memberId}:next-page`, async () => {
      grantStudentHistoryPageReadAllowance();
      await Promise.all([
        this.loadStudentHistoryCollectionPage(session, 'submissions'),
        this.loadStudentHistoryCollectionPage(session, 'meetingPointAwards'),
        this.loadStudentHistoryCollectionPage(session, 'oldTranscriptEntries')
      ]);
    });
  }

  public static getStudentHistoryStatus(memberId: string): { complete: boolean; hasMore: boolean } {
    const state = studentHistoryStates.get(memberId);
    const hasMore = !!state && Object.values(state).some(page => page.hasMore);
    return { complete: !!state && !hasMore, hasMore };
  }

  public static loadAllStudentHistory(session: AuthSession): Promise<void> {
    if (session.isOfficer || !session.memberId) return Promise.resolve();
    const memberId = session.memberId;
    const existing = studentFullHistoryPromises.get(memberId);
    if (existing) return existing;

    const run = (async () => {
      await this.loadSessionData(session);
      while (memberScope === `member:${memberId}` && this.getStudentHistoryStatus(memberId).hasMore) {
        await pauseBetweenPages(60);
        if (memberScope !== `member:${memberId}`) break;
        await this.loadNextStudentHistoryPage(session);
      }
    })().finally(() => {
      if (studentFullHistoryPromises.get(memberId) === run) {
        studentFullHistoryPromises.delete(memberId);
      }
    });

    studentFullHistoryPromises.set(memberId, run);
    return run;
  }

  public static getOfficerDataStatus(): {
    pendingHasMore: boolean;
    historyHasMore: boolean;
    rosterHasMore: boolean;
    awardsHaveMore: boolean;
    oldTranscriptsHaveMore: boolean;
    deletedHasMore: boolean;
    auditHasMore: boolean;
  } {
    return {
      pendingHasMore: pendingSubmissionsHaveMore,
      historyHasMore: officerHistoricalSubmissionsHasMore,
      rosterHasMore: officerRosterHasMore,
      awardsHaveMore: adminHasMore.meetingPointAwards,
      oldTranscriptsHaveMore: adminHasMore.oldTranscriptEntries,
      deletedHasMore: adminHasMore.deletedMembers,
      auditHasMore: adminHasMore.auditLogs
    };
  }

  public static loadAllOfficerAdminCollection(
    collectionName: 'deletedMembers' | 'auditLogs' | 'meetingPointAwards' | 'oldTranscriptEntries'
  ): Promise<void> {
    return (async () => {
      while (memberScope === 'officer' && adminHasMore[collectionName]) {
        const page = await this.loadOfficerAdminPage(collectionName);
        if (!page.hasMore) break;
        await pauseBetweenPages(60);
      }
    })();
  }

  public static loadAllOfficerData(
    onProgress?: (progress: { stage: string; members: number; submissions: number; awards: number; oldTranscripts: number }) => void
  ): Promise<void> {
    if (memberScope !== 'officer') return Promise.resolve();
    if (officerFullLoadPromise) return officerFullLoadPromise;

    const emit = (stage: string) => {
      onProgress?.({
        stage,
        members: localMembers.length,
        submissions: localSubmissions.length,
        awards: localMeetingPointAwards.length,
        oldTranscripts: localOldTranscriptEntries.length
      });
    };

    const run = (async () => {
      emit('catalogs');
      await this.loadOfficerCatalogs();
      if (memberScope !== 'officer') return;

      emit('pending');
      while (memberScope === 'officer' && pendingSubmissionsHaveMore) {
        const page = await this.loadOfficerPendingSubmissions();
        emit('pending');
        if (!page.hasMore) break;
        await pauseBetweenPages(60);
      }

      emit('roster');
      while (memberScope === 'officer' && officerRosterHasMore) {
        const page = await this.loadOfficerRosterPage();
        emit('roster');
        if (!page.hasMore) break;
        await pauseBetweenPages(60);
      }

      emit('history');
      while (memberScope === 'officer' && officerHistoricalSubmissionsHasMore) {
        const page = await this.loadOfficerHistoricalSubmissions();
        emit('history');
        if (!page.hasMore) break;
        await pauseBetweenPages(60);
      }

      emit('awards');
      while (memberScope === 'officer' && adminHasMore.meetingPointAwards) {
        const page = await this.loadOfficerAdminPage('meetingPointAwards');
        emit('awards');
        if (!page.hasMore) break;
        await pauseBetweenPages(60);
      }

      emit('oldTranscripts');
      while (memberScope === 'officer' && adminHasMore.oldTranscriptEntries) {
        const page = await this.loadOfficerAdminPage('oldTranscriptEntries');
        emit('oldTranscripts');
        if (!page.hasMore) break;
        await pauseBetweenPages(60);
      }

      emit('done');
    })().finally(() => {
      if (officerFullLoadPromise === run) {
        officerFullLoadPromise = null;
      }
    });

    officerFullLoadPromise = run;
    return run;
  }

  public static loadOfficerPendingSubmissions(force = false): Promise<PageLoadResult> {
    return coalesceInFlight(
      inFlightReads.pendingSubmissions,
      'pending',
      () => this.loadOfficerPendingSubmissionsOnce(force)
    );
  }

  private static async loadOfficerPendingSubmissionsOnce(force: boolean): Promise<PageLoadResult> {
    if (force) {
      clearSessionCachePrefix('officer-pending-');
      localSubmissions = localSubmissions.filter(submission => submission.status !== 'Pending');
      pendingSubmissionCursor = null;
      pendingSubmissionsHaveMore = true;
    }
    if (!pendingSubmissionsHaveMore) return { hasMore: false, loaded: 0 };
    if (USE_SUPABASE) {
      const offset = localSubmissions.filter(s => s.status === 'Pending').length;
      const page = await SupabaseBackend.officerGetSubmissionsPage('Pending', 25, force ? 0 : offset);
      pendingSubmissionsHaveMore = page.hasMore;
      localSubmissions = [...localSubmissions, ...page.rows.filter(s => !localSubmissions.some(e => e.id === s.id))];
      triggerChange();
      return { hasMore: page.hasMore, loaded: page.rows.length };
    }
    const key = `officer-pending-${pendingSubmissionCursor || 'start'}`;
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
    pendingSubmissionsHaveMore = snapshot.size === pageSize;
    const pageSubmissions = snapshot.docs.map(document =>
      stripInlineProofForCache({ ...(document.data() as Submission), id: document.id })
    );
    localSubmissions = [...localSubmissions, ...pageSubmissions.filter(submission => !localSubmissions.some(existing => existing.id === submission.id))];
    setSessionCache(key, { submissions: pageSubmissions, hasMore: pendingSubmissionsHaveMore, cursor: pendingSubmissionCursor || undefined });
    triggerChange();
    return { hasMore: pendingSubmissionsHaveMore, loaded: snapshot.size };
  }

  public static loadOfficerRosterPage(force = false): Promise<RosterPageLoadResult> {
    return coalesceInFlight(
      inFlightReads.roster,
      'roster',
      () => this.loadOfficerRosterPageOnce(force)
    );
  }

  private static async loadOfficerRosterPageOnce(force: boolean): Promise<RosterPageLoadResult> {
    if (force) {
      clearSessionCachePrefix('officer-roster-');
      localMembers = [];
      officerRosterCursor = null;
      officerRosterHasMore = true;
    }
    if (!officerRosterHasMore) return { members: [], hasMore: false };
    if (USE_SUPABASE) {
      const page = await SupabaseBackend.officerGetRosterPage(25, force ? 0 : localMembers.length);
      officerRosterHasMore = page.hasMore;
      localMembers = [...localMembers, ...page.rows.filter(m => !localMembers.some(e => e.id === m.id))];
      triggerChange();
      return { members: page.rows, hasMore: page.hasMore };
    }
    const key = `officer-roster-${officerRosterCursor ? `${officerRosterCursor.name}:${officerRosterCursor.id}` : 'start'}`;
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
    officerRosterHasMore = snapshot.size === pageSize;
    const pageMembers = snapshot.docs.map(document => ({
      ...(document.data() as Member),
      id: document.id
    }));
    localMembers = [...localMembers, ...pageMembers.filter(member => !localMembers.some(existing => existing.id === member.id))];
    setSessionCache(key, { members: pageMembers, hasMore: officerRosterHasMore, cursor: officerRosterCursor });
    triggerChange();
    return { members: pageMembers, hasMore: officerRosterHasMore };
  }

  public static loadStudentEvents(force = false): Promise<EventItem[]> {
    return coalesceInFlight(inFlightReads.studentEvents, 'student-events', async () => {
      if (USE_SUPABASE) {
        const events = await SupabaseBackend.getStudentEvents();
        localEvents = events;
        setPersistentPublicCache('student-events-v1', events);
        triggerChange();
        return events;
      }
      const cached = force ? null : getPersistentPublicCache<EventItem[]>('student-events-v1');
      if (cached && Array.isArray(cached)) {
        localEvents = cached;
        triggerChange();
        return [...localEvents];
      }

      const pageSize = Math.min(25, getSessionReadBudget().remaining);
      if (pageSize < 1) return [...localEvents];

      try {
        const snapshot = await trackedGetDocs(
          query(collection(db, 'events'), orderBy('name'), limit(pageSize)),
          {
            file: 'storage.ts',
            functionName: 'loadStudentEvents',
            collection: 'events',
            maximum: pageSize
          }
        );
        localEvents = snapshot.docs.map(document => ({
          ...(document.data() as EventItem),
          id: document.id
        }));
        // Persist only when the result proves that the collection ended.
        // An exactly full page could be truncated, even at the 25-item cap.
        if (snapshot.size < pageSize) {
          setPersistentPublicCache('student-events-v1', localEvents);
        }
        triggerChange();
        return [...localEvents];
      } catch (error) {
        console.warn('Could not load student event categories:', error);
        return [...localEvents];
      }
    });
  }

  public static loadOfficerCatalogs(force = false): Promise<void> {
    return coalesceInFlight(
      inFlightReads.catalogs,
      'catalogs',
      () => this.loadOfficerCatalogsOnce(force)
    );
  }

  private static async loadOfficerCatalogsOnce(force: boolean): Promise<void> {
    const cached = force ? null : getSessionCache<{ events: EventItem[]; officers: Officer[] }>('catalogs');
    if (cached) {
      localEvents = cached.events;
      localOfficers = cached.officers;
      catalogCache = cached;
      triggerChange();
      return;
    }
    if (force) clearSessionCache('catalogs');
    if (USE_SUPABASE) {
      const [events, officersPage] = await Promise.all([
        SupabaseBackend.getStudentEvents(),
        SupabaseBackend.officerGetAdminPage<Officer>('officers', 100, 0)
      ]);
      catalogCache = { events, officers: officersPage.rows };
      localEvents = events;
      localOfficers = officersPage.rows;
      setSessionCache('catalogs', catalogCache);
      triggerChange();
      return;
    }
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
      events: events.docs.map(document => ({ ...(document.data() as EventItem), id: document.id })),
      officers: officers.docs.map(document => ({ ...(document.data() as Officer), email: document.data().email || document.id }))
    };
    localEvents = catalogCache.events;
    localOfficers = catalogCache.officers;
    setSessionCache('catalogs', catalogCache);
    triggerChange();
  }

  public static async loadOfficerAdminPage(
    collectionName: 'deletedMembers' | 'auditLogs' | 'meetingPointAwards' | 'oldTranscriptEntries',
    force = false
  ): Promise<PageLoadResult> {
    if (USE_SUPABASE) {
      const current = collectionName === 'deletedMembers' ? localDeletedMembers
        : collectionName === 'auditLogs' ? localAuditLogs
        : collectionName === 'meetingPointAwards' ? localMeetingPointAwards
        : localOldTranscriptEntries;
      const offset = force ? 0 : current.length;
      const page = await SupabaseBackend.officerGetAdminPage(collectionName, 25, offset);
      adminHasMore[collectionName] = page.hasMore;
      if (collectionName === 'deletedMembers') {
        localDeletedMembers = force ? (page.rows as DeletedMember[]) : [...localDeletedMembers, ...(page.rows as DeletedMember[])];
      } else if (collectionName === 'auditLogs') {
        localAuditLogs = force ? (page.rows as AuditLog[]) : mergeById(localAuditLogs, page.rows as AuditLog[]);
      } else if (collectionName === 'meetingPointAwards') {
        localMeetingPointAwards = force ? (page.rows as MeetingPointAward[]) : mergeById(localMeetingPointAwards, page.rows as MeetingPointAward[]);
      } else {
        localOldTranscriptEntries = force ? (page.rows as OldTranscriptEntry[]) : mergeById(localOldTranscriptEntries, page.rows as OldTranscriptEntry[]);
      }
      triggerChange();
      return { hasMore: page.hasMore, loaded: page.rows.length };
    }
    return coalesceInFlight(
      inFlightReads.adminPages,
      collectionName,
      () => this.loadOfficerAdminPageOnce(collectionName, force)
    );
  }

  private static async loadOfficerAdminPageOnce(
    collectionName: 'deletedMembers' | 'auditLogs' | 'meetingPointAwards' | 'oldTranscriptEntries',
    force: boolean
  ): Promise<PageLoadResult> {
    if (force) {
      clearSessionCachePrefix(`officer-${collectionName}-`);
      adminCursors[collectionName] = null;
      adminHasMore[collectionName] = true;
      if (collectionName === 'deletedMembers') localDeletedMembers = [];
      if (collectionName === 'auditLogs') localAuditLogs = [];
      if (collectionName === 'meetingPointAwards') localMeetingPointAwards = [];
      if (collectionName === 'oldTranscriptEntries') localOldTranscriptEntries = [];
    }
    if (!adminHasMore[collectionName]) return { hasMore: false, loaded: 0 };
    const cursor = adminCursors[collectionName];
    const key = `officer-${collectionName}-${cursor ? `${cursor.value}:${cursor.id}` : 'start'}`;
    const cached = force
      ? null
      : getSessionCache<{ rows: Array<DeletedMember | AuditLog | MeetingPointAward | OldTranscriptEntry>; hasMore: boolean; cursor?: { value: string; id: string } }>(key);
    if (cached) {
      if (collectionName === 'deletedMembers') localDeletedMembers = mergeById(localDeletedMembers, cached.rows as DeletedMember[]);
      if (collectionName === 'auditLogs') localAuditLogs = mergeById(localAuditLogs, cached.rows as AuditLog[]);
      if (collectionName === 'meetingPointAwards') localMeetingPointAwards = mergeById(localMeetingPointAwards, cached.rows as MeetingPointAward[]);
      if (collectionName === 'oldTranscriptEntries') localOldTranscriptEntries = mergeById(localOldTranscriptEntries, cached.rows as OldTranscriptEntry[]);
      adminCursors[collectionName] = cached.cursor || null;
      adminHasMore[collectionName] = cached.hasMore;
      triggerChange();
      return { hasMore: cached.hasMore, loaded: cached.rows.length };
    }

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
    adminHasMore[collectionName] = snapshot.size === pageSize;
    const rows = snapshot.docs.map(document => ({
      ...(document.data() as Record<string, unknown>),
      id: document.id
    })) as Array<DeletedMember | AuditLog | MeetingPointAward | OldTranscriptEntry>;
    if (collectionName === 'deletedMembers') localDeletedMembers = mergeById(localDeletedMembers, rows as DeletedMember[]);
    if (collectionName === 'auditLogs') localAuditLogs = mergeById(localAuditLogs, rows as AuditLog[]);
    if (collectionName === 'meetingPointAwards') localMeetingPointAwards = mergeById(localMeetingPointAwards, rows as MeetingPointAward[]);
    if (collectionName === 'oldTranscriptEntries') localOldTranscriptEntries = mergeById(localOldTranscriptEntries, rows as OldTranscriptEntry[]);
    setSessionCache(key, { rows, hasMore: adminHasMore[collectionName], cursor: adminCursors[collectionName] });
    triggerChange();
    return { hasMore: adminHasMore[collectionName], loaded: rows.length };
  }

  // ---- SYNCHRONOUS GETTERS ----
  public static getConfig(): AppConfig { return localConfig; }
  public static getMembers(): Member[] { return [...localMembers]; }
  public static getStudentDirectory(): PublicDirectoryEntry[] { return [...localPublicDirectory]; }
  public static loadStudentDirectory(force = false): Promise<PublicDirectoryEntry[]> {
    if (USE_SUPABASE) {
      return coalesceInFlight(inFlightReads.studentDirectories, 'student-directory', async () => {
        const entries = await SupabaseBackend.getStudentDirectory();
        localPublicDirectory = entries;
        localPublicDirectoryLoaded = true;
        triggerChange();
        return entries;
      });
    }
    if (!force) {
      const sessionCached = getSessionCache<PublicDirectoryEntry[]>('student-directory-v1');
      if (sessionCached) {
        localPublicDirectory = parsePublicDirectoryEntries(sessionCached);
        localPublicDirectoryLoaded = true;
        return Promise.resolve([...localPublicDirectory]);
      }
      const durableCached = getPersistentPublicCache<PublicDirectoryEntry[]>('student-directory-v1');
      if (durableCached) {
        localPublicDirectory = parsePublicDirectoryEntries(durableCached);
        localPublicDirectoryLoaded = true;
        setSessionCache('student-directory-v1', localPublicDirectory);
        return Promise.resolve([...localPublicDirectory]);
      }
      // Negative-cache an unavailable optional roster for the short session
      // TTL so opening this tab again does not repeatedly read five missing docs.
      if (getSessionCache<boolean>('student-directory-unavailable-v1')) {
        localPublicDirectory = [];
        localPublicDirectoryLoaded = false;
        return Promise.resolve([]);
      }
    }

    return coalesceInFlight(inFlightReads.studentDirectories, 'public-directory', async () => {
      if (getSessionReadBudget().remaining < PUBLIC_DIRECTORY_BUCKETS.length) {
        setSessionCache('student-directory-unavailable-v1', true);
        localPublicDirectory = [];
        localPublicDirectoryLoaded = false;
        return [];
      }
      try {
        const snapshots = await Promise.all(PUBLIC_DIRECTORY_BUCKETS.map(bucket =>
          trackedGetDoc(doc(db, 'publicDirectory', `grade-${bucket}`), {
            file: 'storage.ts',
            functionName: 'loadStudentDirectory',
            collection: 'publicDirectory',
            maximum: 1
          })
        ));
        if (snapshots.some(snapshot => !snapshot.exists())) {
          setSessionCache('student-directory-unavailable-v1', true);
          localPublicDirectory = [];
          localPublicDirectoryLoaded = false;
          return [];
        }
        const rebuildIds = snapshots.map(snapshot => String(snapshot.data().rebuildId || ''));
        if (!rebuildIds[0] || rebuildIds.some(id => id !== rebuildIds[0])) {
          setSessionCache('student-directory-unavailable-v1', true);
          localPublicDirectory = [];
          localPublicDirectoryLoaded = false;
          return [];
        }
        const entries = snapshots.flatMap(snapshot =>
          parsePublicDirectoryEntries(snapshot.data().members)
        ).sort((a, b) => b.totalPoints - a.totalPoints || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
        localPublicDirectory = entries;
        localPublicDirectoryLoaded = true;
        clearSessionCache('student-directory-unavailable-v1');
        setSessionCache('student-directory-v1', localPublicDirectory);
        setPersistentPublicCache('student-directory-v1', localPublicDirectory);
        triggerChange();
        return [...localPublicDirectory];
      } catch (error) {
        // Directory data is optional; never turn its outage into a student
        // dashboard, login, submission, or transcript failure.
        console.warn('Student directory unavailable:', error);
        setSessionCache('student-directory-unavailable-v1', true);
        localPublicDirectory = [];
        localPublicDirectoryLoaded = false;
        return [];
      }
    });
  }
  public static getDeletedMembers(): DeletedMember[] { return [...localDeletedMembers]; }
  public static getAuditLogs(): AuditLog[] { return [...localAuditLogs]; }
  public static getMeetingPointAwards(): MeetingPointAward[] { return [...localMeetingPointAwards]; }
  public static loadOfficerHistoricalSubmissions(): Promise<{ hasMore: boolean; loaded: number }> {
    if (!officerHistoricalSubmissionsHasMore) return Promise.resolve({ hasMore: false, loaded: 0 });
    if (USE_SUPABASE) {
      return SupabaseBackend.officerGetSubmissionsPage('HISTORICAL', 25, officerHistoricalSubmissions.length).then(page => {
        officerHistoricalSubmissionsHasMore = page.hasMore;
        officerHistoricalSubmissions = mergeById(officerHistoricalSubmissions, page.rows);
        localSubmissions = mergeById(localSubmissions, page.rows);
        triggerChange();
        return { hasMore: page.hasMore, loaded: page.rows.length };
      });
    }
    if (officerHistoricalSubmissionsPromise) return officerHistoricalSubmissionsPromise;
    const cacheKey = `officer-history-${officerHistoricalSubmissionsCursor || 'start'}`;
    const cached = getSessionCache<{ rows: Submission[]; hasMore: boolean; cursor?: string }>(cacheKey);
    if (cached) {
      officerHistoricalSubmissions = mergeById(officerHistoricalSubmissions, cached.rows);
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
      officerHistoricalSubmissionsHasMore = snapshot.size === pageSize;
      const newSubmissions = snapshot.docs.map(document =>
        stripInlineProofForCache({ ...(document.data() as Submission), id: document.id })
      );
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
  public static getOldTranscriptEntries(): OldTranscriptEntry[] { return [...localOldTranscriptEntries]; }
  public static getOldTranscriptEntriesForMember(memberId: string): OldTranscriptEntry[] {
    return localOldTranscriptEntries.filter(entry => entry.memberId === memberId);
  }
  public static setSessionDataScope(session: AuthSession | null): void {
    const isOfficer = session?.isOfficer === true;
    const nextMemberScope = isOfficer ? 'officer' : session ? `member:${session.memberId}` : null;
    setSessionReadBudgetRole(isOfficer, nextMemberScope || 'anonymous');
    if (nextMemberScope !== memberScope) {
      const signedInMember = !isOfficer && session
        ? localMembers.find(profile => profile.id === session.memberId)
        : undefined;
      memberScope = nextMemberScope;
      localMembers = signedInMember ? [signedInMember] : [];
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
      studentHistoryStates.clear();
      inFlightReads.studentHistoryPages.clear();
      officerFullLoadPromise = null;
      studentFullHistoryPromises.clear();
    }

    const meetingScope = isOfficer ? 'officer' : session ? `member:${session.memberId}` : null;
    if (meetingScope !== meetingPointAwardsScope) {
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
    void setDoc(doc(db, 'auditLogs', entry.id), entry).catch(error => {
      console.error('Could not write officer audit log:', error);
    });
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
  public static async updateConfig(newConfig: Partial<AppConfig>): Promise<AppConfig> {
    if (USE_SUPABASE) {
      const updated = await SupabaseBackend.officerUpdateConfig(newConfig);
      localConfig = { ...updated, pointCap: 40 };
      setSessionCache('config', localConfig);
      setPersistentPublicCache('config-public-v1', toPublicConfig(localConfig));
      triggerChange();
      return localConfig;
    }
    const updated = { ...localConfig, ...newConfig, pointCap: 40 };
    await setDoc(doc(db, 'config', 'main'), updated);
    localConfig = updated;
    setSessionCache('config', updated);
    setPersistentPublicCache('config-public-v1', toPublicConfig(updated));
    triggerChange();
    return updated;
  }

  // ---- OFFICERS ----
  public static addOfficer(officer: Officer): void {
    if (USE_SUPABASE) {
      void SupabaseBackend.officerAddOfficer(officer).then(() => {
        localOfficers = [...localOfficers.filter(existing => existing.email !== officer.email), officer];
        triggerChange();
      }).catch(error => console.error('Could not save officer profile:', error));
      return;
    }
    void setDoc(doc(db, 'officers', officer.email), officer).then(() => {
      localOfficers = [...localOfficers.filter(existing => existing.email !== officer.email), officer];
      saveCatalogCache({ events: localEvents, officers: localOfficers });
      triggerChange();
    }).catch(error => console.error('Could not save officer profile:', error));
  }
  public static removeOfficer(email: string): void {
    if (USE_SUPABASE) {
      void SupabaseBackend.officerRemoveOfficer(email).then(() => {
        localOfficers = localOfficers.filter(officer => officer.email !== email);
        triggerChange();
      }).catch(error => console.error('Could not remove officer profile:', error));
      return;
    }
    void deleteDoc(doc(db, 'officers', email)).then(() => {
      localOfficers = localOfficers.filter(officer => officer.email !== email);
      saveCatalogCache({ events: localEvents, officers: localOfficers });
      triggerChange();
    }).catch(error => console.error('Could not remove officer profile:', error));
  }

  // ---- EVENTS ----
  public static async addEvent(evt: Omit<EventItem, 'id'>): Promise<EventItem> {
    const id = `evt-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const newEvent = { ...evt, id };
    if (USE_SUPABASE) {
      const saved = await SupabaseBackend.officerAddEvent(newEvent);
      localEvents = [...localEvents, saved];
      triggerChange();
      return saved;
    }
    await setDoc(doc(db, 'events', id), newEvent);
    localEvents = [...localEvents, newEvent];
    saveCatalogCache({ events: localEvents, officers: localOfficers });
    triggerChange();
    return newEvent;
  }
  public static async updateEvent(id: string, type: EventItem['type'], description: string): Promise<{ success: boolean; preserved?: number; error?: string }> {
    const event = localEvents.find(item => item.id === id);
    if (!event) return { success: false, error: 'Event category not found.' };
    if (USE_SUPABASE) {
      const res = await SupabaseBackend.officerUpdateEvent(id, type, description);
      if (res.success) {
        localEvents = localEvents.map(item => item.id === id ? { ...item, type, description: description.trim() } : item);
        triggerChange();
      }
      return res;
    }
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
    if (USE_SUPABASE) {
      const res = await SupabaseBackend.officerDeleteEvent(id);
      if (res.success) {
        localEvents = localEvents.filter(item => item.id !== id);
        triggerChange();
      }
      return res;
    }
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
    const parsed = s ? (JSON.parse(s) as AuthSession) : null;
    if (USE_SUPABASE && parsed?.isOfficer && parsed.token) {
      setSupabaseOfficerToken(parsed.token);
    }
    return parsed;
  }
  public static saveSession(session: AuthSession): void {
    localStorage.setItem('betaclub_auth_session_v3', JSON.stringify(session));
    if (USE_SUPABASE && session.isOfficer && session.token) {
      setSupabaseOfficerToken(session.token);
    }
  }
  public static clearSession(): void {
    if (USE_SUPABASE) {
      void SupabaseBackend.revokeOfficerSession();
    }
    localStorage.removeItem('betaclub_auth_session_v3');
  }

  public static async loginStudent(studentId: string): Promise<{ success: boolean; member?: Member; error?: string; token?: string }> {
    if (!/^\d{9,10}$/.test(studentId.trim())) return { success: false, error: 'Student ID must contain 9 or 10 numbers.' };
    const normalizedId = studentId.trim();
    if (USE_SUPABASE) {
      try {
        const res = await SupabaseBackend.loginStudent(normalizedId);
        if (!res.success || !res.member) return res;
        const session: AuthSession = { token: `tok-${Date.now()}`, email: res.member.email, isOfficer: false, memberId: res.member.id, name: res.member.name };
        localMembers = [res.member];
        this.saveSession(session);
        return { success: true, member: res.member, token: session.token };
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : 'Could not check the roster.' };
      }
    }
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
      matchingMembers = snap.docs.map(d => ({ ...(d.data() as Member), id: d.id }));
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
    if (!enteredCode) return { success: false, error: 'Enter the officer code.' };
    if (USE_SUPABASE) {
      try {
        const res = await SupabaseBackend.verifyOfficerCode(String(code).trim());
        if (!res.success || !res.token) return { success: false, error: res.error || 'Invalid officer code' };
        const session: AuthSession = { token: res.token, email: 'officer@school.edu', isOfficer: true, name: 'Officer' };
        this.saveSession(session);
        return { success: true, token: session.token };
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : 'Could not verify officer access.' };
      }
    }
    try {
      // Read the latest saved code so a previous default or stale tab cache cannot bypass a code change.
      await this.initialize(true);
    } catch {
      return { success: false, error: 'Could not verify officer access. Please retry.' };
    }
    const configuredCode = String(localConfig.officerCode || DEFAULT_OFFICER_CODE).replace(/\s+/g, '').toLowerCase();
    if (enteredCode !== configuredCode) return { success: false, error: 'Invalid officer code' };

    const session: AuthSession = { token: `tok-${Date.now()}`, email: 'officer@school.edu', isOfficer: true, name: 'Officer' };
    this.saveSession(session);
    return { success: true, token: session.token };
  }

  public static async registerMember(firstName: string, lastName: string, studentId: string, email: string, gradeLevel: number = 11): Promise<{ success: boolean; member?: Member; error?: string }> {
    const normalizedStudentId = studentId.trim();
    if (!/^\d{9,10}$/.test(studentId.trim())) {
      return { success: false, error: 'Student ID must contain 9 or 10 numbers.' };
    }
    if (USE_SUPABASE) {
      const res = await SupabaseBackend.registerMember(firstName, lastName, normalizedStudentId, email, gradeLevel);
      if (res.success && res.member) {
        localMembers = [res.member];
        triggerChange();
      }
      return res;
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
        if (existingMember.exists()) return { created: false, directorySynced: false };
        const directorySynced = await syncPublicDirectoryMembers(db, transaction, [], [newMember]);
        transaction.set(memberRef, newMember);
        return { created: true, directorySynced };
      });
      if (!created.created) return { success: false, error: 'An account already exists for this student ID. Please sign in or ask an officer to help.' };
      // A missing public directory is expected to be non-blocking. The
      // authoritative member record was saved successfully either way.
    } catch (error) {
      const details = describeOperationError(error);
      console.error('Could not register the student profile:', details);
      return { success: false, error: `Registration failed: ${details}` };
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
    if (USE_SUPABASE) {
      const res = await SupabaseBackend.updateStudentProfile(
        memberId,
        studentId || member.studentId || '',
        firstName,
        lastName,
        newEmail,
        gradeLevel
      );
      if (res.success) {
        localMembers = localMembers.map(m =>
          m.id === memberId ? { ...m, firstName, lastName, name: `${firstName} ${lastName}`.trim(), email: newEmail.trim().toLowerCase(), gradeLevel: gradeLevel ?? m.gradeLevel } : m
        );
        triggerChange();
      }
      return res;
    }
    if (studentId && !/^\d{9,10}$/.test(studentId.trim())) return { success: false, error: 'Student ID must contain 9 or 10 numbers.' };
    const duplicate = studentId && localMembers.some(m => m.id !== memberId && m.studentId === studentId.trim());
    if (duplicate) return { success: false, error: 'Student ID already belongs to another member.' };
    try {
      const memberRef = doc(db, 'members', member.id);
      const updatedMember = await runTransaction(db, async transaction => {
        const snapshot = await trackedTransactionGet(transaction, memberRef, {
          file: 'storage.ts',
          functionName: 'updateProfile',
          collection: 'members',
          maximum: 1
        });
        if (!snapshot.exists()) throw new Error('Member not found.');
        const current = { ...snapshot.data(), id: snapshot.id } as Member;
        const updated = {
          ...current,
          firstName,
          lastName,
          name: `${firstName} ${lastName}`.trim(),
          email: newEmail.toLowerCase(),
          gradeLevel: gradeLevel || current.gradeLevel,
          studentId: studentId?.trim() || current.studentId
        };
        await syncPublicDirectoryMembers(db, transaction, [current], [updated]);
        transaction.set(memberRef, updated);
        return updated;
      });
      localMembers = localMembers.map(existing => existing.id === memberId ? updatedMember : existing);
      applyLocalPublicDirectoryChanges([member], [updatedMember]);
      clearSessionCache(`student-dashboard-${memberId}`);
      clearSessionCachePrefix(`student-history-v1-${memberId}-`);
      clearSessionCachePrefix('officer-roster-');
      triggerChange();
      return { success: true };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  public static async setMemberTotalPoints(memberId: string, desiredTotal: number): Promise<{ success: boolean; error?: string }> {
    if (USE_SUPABASE) {
      const res = await SupabaseBackend.officerSetMemberTotalPoints(memberId, desiredTotal);
      if (res.success) {
        localMembers = localMembers.map(m => m.id === memberId ? { ...m, totalPoints: Math.round(Math.max(0, desiredTotal) * 100) / 100 } : m);
        triggerChange();
      }
      return res;
    }
    const member = this.getMemberById(memberId);
    if (!member) return { success: false, error: 'Member not found.' };
    if (!Number.isFinite(desiredTotal) || desiredTotal < 0) return { success: false, error: 'Enter a valid non-negative point total.' };
    const memberRef = doc(db, 'members', member.id);
    let updatedMember: Member;
    try {
      updatedMember = await runTransaction(db, async transaction => {
        const snapshot = await trackedTransactionGet(transaction, memberRef, {
          file: 'storage.ts',
          functionName: 'setMemberTotalPoints',
          collection: 'members',
          maximum: 1
        });
        if (!snapshot.exists()) throw new Error('Member not found.');
        const current = { ...snapshot.data(), id: snapshot.id } as Member;
        const earnedPoints = (Number(current.totalPoints) || 0) - (Number(current.manualPointAdjustment) || 0);
        const adjustment = Math.round((desiredTotal - earnedPoints) * 10) / 10;
        const updated = {
          ...current,
          totalPoints: Math.round(desiredTotal * 10) / 10,
          manualPointAdjustment: adjustment
        };
        await syncPublicDirectoryMembers(db, transaction, [current], [updated]);
        transaction.set(memberRef, updated);
        return updated;
      });
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
    localMembers = localMembers.map(existing => existing.id === member.id
      ? updatedMember
      : existing);
    applyLocalPublicDirectoryChanges([member], [updatedMember]);
    clearSessionCachePrefix('officer-roster-');
    clearSessionCache(`student-dashboard-${member.id}`);
    triggerChange();
    this.log('Manual points adjustment', member.name, `Total set to ${desiredTotal.toFixed(1)} points; adjustment ${(Number(updatedMember.manualPointAdjustment) || 0).toFixed(1)}.`);
    return { success: true };
  }

  public static async awardBulkMeetingPoint(memberIds: string[], meetingName: string): Promise<{ success: boolean; awarded?: number; skipped?: number; error?: string }> {
    if (USE_SUPABASE) {
      const res = await SupabaseBackend.officerAwardBulkMeetingPoint([...new Set(memberIds)], meetingName);
      if (res.success) {
        await this.loadOfficerRosterPage(true);
        await this.loadOfficerAdminPage('meetingPointAwards', true);
      }
      return res;
    }
    const uniqueMembers = [...new Set(memberIds)]
      .map(memberId => this.getMemberById(memberId))
      .filter((member): member is Member => !!member);
    const result = await awardBulkMeetingPoints(db, uniqueMembers, meetingName);
    if (result.success && result.awards?.length) {
      const updatedMembers = result.updatedMembers || [];
      const updatedById = new Map(updatedMembers.map(member => [member.id, member]));
      const previousMembers = localMembers.filter(member => updatedById.has(member.id));
      localMembers = localMembers.map(member => updatedById.get(member.id) || member);
      applyLocalPublicDirectoryChanges(previousMembers, updatedMembers);
      localMeetingPointAwards = [...result.awards, ...localMeetingPointAwards];
      clearSessionCachePrefix('officer-roster-');
      uniqueMembers.forEach(member => clearSessionCache(`student-dashboard-${member.id}`));
      triggerChange();
    }
    return result;
  }

  public static async updateMemberInline(id: string, field: 'firstName' | 'lastName' | 'email' | 'totalPoints' | 'gradeLevel', value: string | number): Promise<boolean> {
    if (USE_SUPABASE) {
      const ok = await SupabaseBackend.officerUpdateMemberInline(id, field, value);
      if (ok) {
        await this.loadOfficerRosterPage(true);
      }
      return ok;
    }
    const member = localMembers.find(m => m.id === id);
    if (!member) return false;
    try {
      const memberRef = doc(db, 'members', id);
      const updated = await runTransaction(db, async transaction => {
        const snapshot = await trackedTransactionGet(transaction, memberRef, {
          file: 'storage.ts',
          functionName: 'updateMemberInline',
          collection: 'members',
          maximum: 1
        });
        if (!snapshot.exists()) return null;
        const current = { ...snapshot.data(), id } as Member;
        const next = { ...current, [field]: value };
        if (field === 'firstName' || field === 'lastName') {
          next.name = `${next.firstName} ${next.lastName}`.trim();
        }
        if (field === 'totalPoints') next.totalPoints = Number(value);
        if (field === 'gradeLevel') next.gradeLevel = Number(value);
        await syncPublicDirectoryMembers(db, transaction, [current], [next]);
        transaction.set(memberRef, next);
        return next;
      });
      if (!updated) return false;
      localMembers = localMembers.map(existing => existing.id === id ? updated : existing);
      applyLocalPublicDirectoryChanges([member], [updated]);
      clearSessionCachePrefix('officer-roster-');
      clearSessionCache(`student-dashboard-${id}`);
      triggerChange();
      return true;
    } catch (error) {
      reportFirestoreError('Could not update member details', error);
      return false;
    }
  }

  public static async removeMember(id: string): Promise<{ success: boolean; error?: string }> {
    if (USE_SUPABASE) {
      const res = await SupabaseBackend.officerRemoveMember(id);
      if (res.success) {
        localMembers = localMembers.filter(m => m.id !== id);
        await this.loadOfficerAdminPage('deletedMembers', true);
        triggerChange();
      }
      return res;
    }
    const member = this.getMemberById(id);
    if (!member) return { success: false, error: 'Member not found.' };
    const archive: DeletedMember = { ...member, deletedAt: new Date().toISOString() };
    try {
      await runTransaction(db, async transaction => {
        const memberRef = doc(db, 'members', id);
        const snapshot = await trackedTransactionGet(transaction, memberRef, {
          file: 'storage.ts',
          functionName: 'removeMember',
          collection: 'members',
          maximum: 1
        });
        if (!snapshot.exists()) throw new Error('Member not found.');
        const current = { ...snapshot.data(), id: snapshot.id } as Member;
        await syncPublicDirectoryMembers(db, transaction, [current], []);
        transaction.set(doc(db, 'deletedMembers', `${member.id}-${archive.deletedAt}`), {
          ...current,
          deletedAt: archive.deletedAt
        });
        transaction.delete(memberRef);
      });
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
    const submissionsBatch = writeBatch(db);
    const removedSubmissions = localSubmissions.filter(sub => submissionBelongsToMember(sub, member));
    removedSubmissions.forEach(sub => submissionsBatch.delete(doc(db, 'submissions', sub.id)));
    try {
      if (removedSubmissions.length) await submissionsBatch.commit();
    } catch (error) {
      reportFirestoreError('Member was archived, but loaded submissions could not be removed', error);
    }
    applyLocalPublicDirectoryChanges([member], []);
    localMembers = localMembers.filter(existing => existing.id !== id);
    localDeletedMembers = [archive, ...localDeletedMembers];
    localSubmissions = localSubmissions.filter(submission => !submissionBelongsToMember(submission, member));
    clearSessionCache(`student-dashboard-${member.id}`);
    clearSessionCachePrefix('officer-roster-');
    clearSessionCachePrefix('officer-deletedMembers-');
    clearSessionCachePrefix('officer-pending-');
    clearSessionCachePrefix('officer-history-');
    triggerChange();
    this.log('Member removed', member.name, 'Profile archived and active submissions removed.');
    return { success: true };
  }

  public static async restoreMember(archiveId: string): Promise<{ success: boolean; error?: string }> {
    if (USE_SUPABASE) {
      const res = await SupabaseBackend.officerRestoreMember(archiveId);
      if (res.success) {
        localDeletedMembers = localDeletedMembers.filter(d => (d.archiveId || `${d.id}-${d.deletedAt}`) !== archiveId);
        await this.loadOfficerRosterPage(true);
        triggerChange();
      }
      return res;
    }
    const archive = localDeletedMembers.find(member => `${member.id}-${member.deletedAt}` === archiveId);
    if (!archive) return { success: false, error: 'Archived member not found.' };
    const { deletedAt, ...member } = archive;
    if (this.getMemberById(member.id)) return { success: false, error: 'A current member already uses this record.' };
    let restoredMember: Member;
    try {
      restoredMember = await runTransaction(db, async transaction => {
        const memberRef = doc(db, 'members', member.id);
        const memberSnapshot = await trackedTransactionGet(transaction, memberRef, {
          file: 'storage.ts',
          functionName: 'restoreMember',
          collection: 'members',
          maximum: 1
        });
        if (memberSnapshot.exists()) throw new Error('A current member already uses this record.');
        const updated = { ...member, id: member.id };
        await syncPublicDirectoryMembers(db, transaction, [], [updated]);
        transaction.set(memberRef, updated);
        transaction.delete(doc(db, 'deletedMembers', archiveId));
        return updated;
      });
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
    applyLocalPublicDirectoryChanges([], [restoredMember]);
    localMembers = [...localMembers, restoredMember];
    localDeletedMembers = localDeletedMembers.filter(existing => `${existing.id}-${existing.deletedAt}` !== archiveId);
    clearSessionCache(`student-dashboard-${member.id}`);
    clearSessionCachePrefix('officer-roster-');
    clearSessionCachePrefix('officer-deletedMembers-');
    triggerChange();
    return { success: true };
  }

  public static async permanentlyDeleteArchivedMember(archiveId: string): Promise<{ success: boolean; error?: string }> {
    if (USE_SUPABASE) {
      const res = await SupabaseBackend.officerPermanentlyDeleteArchivedMember(archiveId);
      if (res.success) {
        localDeletedMembers = localDeletedMembers.filter(d => (d.archiveId || `${d.id}-${d.deletedAt}`) !== archiveId);
        triggerChange();
      }
      return res;
    }
    const archive = localDeletedMembers.find(member => `${member.id}-${member.deletedAt}` === archiveId);
    if (!archive) return { success: false, error: 'Archived member not found.' };
    const remainingSubmissions = localSubmissions.filter(submission => submissionBelongsToMember(submission, archive));
    if (remainingSubmissions.length > 499) {
      return { success: false, error: 'Too many loaded submissions to delete safely in one batch. Load a smaller page and try again.' };
    }

    const batch = writeBatch(db);
    batch.delete(doc(db, 'deletedMembers', archiveId));
    remainingSubmissions.forEach(sub => batch.delete(doc(db, 'submissions', sub.id)));
    try {
      await batch.commit();
    } catch (error) {
      reportFirestoreError('Could not permanently delete the archived member', error);
      return { success: false, error: error instanceof Error ? error.message : 'The archived records could not be deleted.' };
    }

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
      importedMembers.push(member);
    }
    if (USE_SUPABASE) {
      const res = await SupabaseBackend.officerBulkImportMembers(importedMembers as unknown as Array<Record<string, unknown>>);
      await this.loadOfficerRosterPage(true);
      return res;
    }
    for (let offset = 0; offset < importedMembers.length; offset += 400) {
      const chunk = importedMembers.slice(offset, offset + 400);
      await runTransaction(db, async transaction => {
        await syncPublicDirectoryMembers(db, transaction, [], chunk);
        chunk.forEach(member => transaction.set(doc(db, 'members', member.id), member));
      });
    }
    localMembers = [...localMembers, ...importedMembers];
    applyLocalPublicDirectoryChanges([], importedMembers);
    clearSessionCachePrefix('officer-roster-');
    triggerChange();
    return { added: importedMembers.length, updated: 0, merged: 0 };
  }

  // ---- SUBMISSIONS & POINTS ----
  public static async addSubmission(studentName: string, studentEmail: string, category: string, hours: number, date: string, assignedTo: string, proofUrl: string, comments?: string, studentId?: string): Promise<{ success: boolean; submission?: Submission; error?: string }> {
    const subId = `sub-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
    if (USE_SUPABASE) {
      const res = await SupabaseBackend.submitServiceHours({
        id: subId,
        studentName: studentName.trim(),
        studentId: studentId?.trim(),
        studentEmail: studentEmail.toLowerCase().trim(),
        category: category.trim(),
        hours,
        date,
        assignedTo: assignedTo.trim() || 'Officer',
        proofUrl: (proofUrl || '').trim(),
        comments: comments ? comments.trim() : undefined
      });
      if (res.success && res.submission) {
        upsertLocalSubmission(res.submission);
      }
      return res;
    }
    const calculatedPoints = Math.round(hours * localConfig.hoursRate * 10) / 10;
    const finalCategory = category.trim();
    const trimmedProof = (proofUrl || '').trim();
    const hasProof = trimmedProof.length > 0;

    // Store only lightweight metadata in submissions/{id} (~0.5 KB = 1 read unit).
    // Detached proof images live in submissionProofs/{id} and IndexedDB.
    const newSub: Submission = {
      id: subId,
      studentName: studentName.trim(),
      studentId: studentId?.trim(),
      studentEmail: studentEmail.toLowerCase().trim(),
      category: finalCategory,
      hours,
      points: calculatedPoints,
      date,
      assignedTo: assignedTo.trim() || 'Officer',
      proofUrl: '',
      hasProof,
      status: 'Pending',
      timestamp: new Date().toISOString(),
      comments: comments ? comments.trim() : ''
    };
    try {
      if (hasProof) {
        await saveSubmissionProof(subId, trimmedProof);
      }
      await setDoc(doc(db, 'submissions', subId), newSub);
      upsertLocalSubmission(newSub);
      return { success: true, submission: newSub };
    } catch (error) {
      if (hasProof) {
        await deleteSubmissionProof(subId);
      }
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  public static async addDirectCommentToOfficers(studentName: string, studentEmail: string, inquiryTopic: string, comments: string, assignedTo?: string, studentId?: string): Promise<{ success: boolean; submission?: Submission; error?: string }> {
    return this.addSubmission(studentName, studentEmail, inquiryTopic || 'Direct Officer Inquiry', 0, new Date().toISOString().split('T')[0], assignedTo || 'Officer', '', comments, studentId);
  }

  public static async updateSubmissionOfficerNotes(subId: string, notes: string): Promise<{ success: boolean; error?: string }> {
    const sub = localSubmissions.find(s => s.id === subId);
    if (!sub) return { success: false, error: 'Not found' };
    if (USE_SUPABASE) {
      const res = await SupabaseBackend.officerUpdateSubmissionNotes(subId, notes);
      if (res.success) upsertLocalSubmission({ ...sub, officerNotes: notes });
      return res;
    }
    const updated = { ...sub, officerNotes: notes };
    try {
      await updateDoc(doc(db, 'submissions', subId), { officerNotes: notes });
      upsertLocalSubmission(updated);
      return { success: true };
    } catch (error) {
      reportFirestoreError('Could not save officer review notes', error);
      return { success: false, error: error instanceof Error ? error.message : 'Could not save the officer note.' };
    }
  }

  public static async updateSubmissionComments(subId: string, comments: string): Promise<{ success: boolean; error?: string }> {
    const sub = localSubmissions.find(s => s.id === subId);
    if (!sub) return { success: false, error: 'Not found' };
    if (USE_SUPABASE) {
      const res = await SupabaseBackend.updateStudentSubmissionComment(subId, sub.studentId || '', comments);
      if (res.success) upsertLocalSubmission({ ...sub, comments });
      return res;
    }
    const updated = { ...sub, comments };
    try {
      await updateDoc(doc(db, 'submissions', subId), { comments });
      upsertLocalSubmission(updated);
      return { success: true };
    } catch (error) {
      reportFirestoreError('Could not save submission comments', error);
      return { success: false, error: error instanceof Error ? error.message : 'Could not save the comment.' };
    }
  }

  public static async deleteSubmission(subId: string): Promise<{ success: boolean; error?: string }> {
    if (USE_SUPABASE) {
      const res = await SupabaseBackend.officerDeleteSubmission(subId);
      if (res.success) {
        void deleteSubmissionProof(subId);
        removeLocalSubmission(subId);
      }
      return res;
    }
    try {
      await deleteDoc(doc(db, 'submissions', subId));
      void deleteSubmissionProof(subId);
      removeLocalSubmission(subId);
      return { success: true };
    } catch (error) {
      reportFirestoreError('Could not delete the submission', error);
      return { success: false, error: error instanceof Error ? error.message : 'Could not delete the submission.' };
    }
  }

  private static async findMemberForSubmission(submission: Submission): Promise<Member | null> {
    const subId = (submission.studentId || '').trim();
    const subEmail = (submission.studentEmail || '').trim().toLowerCase();
    const matchesLocal = localMembers.filter(member =>
      (Boolean(subId) && (member.studentId || '').trim() === subId)
      || (Boolean(subEmail) && (member.email || '').trim().toLowerCase() === subEmail)
    );
    if (matchesLocal.length === 1) return matchesLocal[0];
    if (matchesLocal.length > 1) return null;

    const filters = [];
    if (subId) filters.push(where('studentId', '==', subId));
    if (subEmail) filters.push(where('email', '==', subEmail));
    if (filters.length === 0) return null;

    const memberQuery = query(
      collection(db, 'members'),
      filters.length === 1 ? filters[0] : or(...filters),
      limit(2)
    );
    const snapshot = await trackedGetDocs(memberQuery, {
      file: 'storage.ts',
      functionName: 'findMemberForSubmission',
      collection: 'members',
      maximum: 2
    });
    if (snapshot.size !== 1) return null;

    const document = snapshot.docs[0];
    const member = { ...document.data(), id: document.id } as Member;
    localMembers = [...localMembers.filter(existing => existing.id !== member.id), member];
    return member;
  }

  public static async approveSubmission(subId: string, customPoints?: number, notes?: string, activityType?: Submission['activityType']): Promise<{ success: boolean; actualPoints: number; capMsg?: string; error?: string }> {
    if (USE_SUPABASE) {
      const res = await SupabaseBackend.officerApproveSubmission(subId, customPoints, notes, activityType);
      if (res.success) {
        const sub = localSubmissions.find(s => s.id === subId);
        if (sub) {
          upsertLocalSubmission({ ...sub, status: 'Approved', points: res.actualPoints, activityType: activityType ?? sub.activityType, officerNotes: notes ?? sub.officerNotes });
        }
        await this.loadOfficerRosterPage(true);
      }
      return res;
    }
    const sub = localSubmissions.find(s => s.id === subId);
    if (!sub) return { success: false, actualPoints: 0, error: 'Not found' };
    if (sub.status !== 'Pending') return { success: false, actualPoints: 0, error: 'This submission is no longer pending.' };
    const approvedActivityType = activityType || resolveServiceActivityType(sub, localEvents);
    if (sub.hours > 0 && !approvedActivityType) return { success: false, actualPoints: 0, error: 'Choose Beta-specific or Non-Beta before approving this unlisted service category.' };
    let member: Member | null;
    try {
      member = await this.findMemberForSubmission(sub);
    } catch (error) {
      reportFirestoreError('Could not find the student profile for approval', error);
      return { success: false, actualPoints: 0, error: 'Could not verify the student profile. No points were changed.' };
    }
    if (!member) return { success: false, actualPoints: 0, error: 'The student profile could not be found uniquely. No points were changed.' };

    const submissionRef = doc(db, 'submissions', subId);
    const memberRef = doc(db, 'members', member.id);
    const requested = typeof customPoints === 'number' && Number.isFinite(customPoints)
      ? Math.max(0, customPoints)
      : Math.max(0, Number(sub.points) || 0);
    let updatedSub: Submission;
    let newTotal: number;
    let actual: number;
    try {
      const result = await runTransaction(db, async transaction => {
        const submissionSnapshot = await trackedTransactionGet(transaction, submissionRef, {
          file: 'storage.ts',
          functionName: 'approveSubmission',
          collection: 'submissions',
          maximum: 1
        });
        if (!submissionSnapshot.exists()) return { error: 'This submission no longer exists.' };
        const currentSubmission = submissionSnapshot.data() as Submission;
        if (currentSubmission.status !== 'Pending') return { error: 'This submission is no longer pending.' };

        const memberSnapshot = await trackedTransactionGet(transaction, memberRef, {
          file: 'storage.ts',
          functionName: 'approveSubmission',
          collection: 'members',
          maximum: 1
        });
        if (!memberSnapshot.exists()) return { error: 'The student profile no longer exists.' };

        const currentMember = memberSnapshot.data() as Member;
        const currentPoints = Number(currentMember.totalPoints) || 0;
        const pointsAwarded = Math.min(requested, Math.max(0, localConfig.pointCap - currentPoints));
        const currentMemberWithId = { ...currentMember, id: memberSnapshot.id };
        const updatedMember = {
          ...currentMemberWithId,
          totalPoints: Math.round((currentPoints + pointsAwarded) * 10) / 10
        };
        if (pointsAwarded > 0) {
          await syncPublicDirectoryMembers(db, transaction, [currentMemberWithId], [updatedMember]);
        }
        const submissionUpdate: Partial<Submission> = {
          ...(approvedActivityType ? { activityType: approvedActivityType } : {}),
          points: pointsAwarded,
          status: 'Approved',
          ...(notes ? { officerNotes: notes } : {})
        };
        const nextSubmission: Submission = stripInlineProofForCache({
          ...currentSubmission,
          ...submissionUpdate,
          id: submissionSnapshot.id
        });
        const nextTotal = Math.round((currentPoints + pointsAwarded) * 10) / 10;

        transaction.update(submissionRef, submissionUpdate);
        if (pointsAwarded > 0) transaction.update(memberRef, { totalPoints: increment(pointsAwarded) });
        return { nextSubmission, nextTotal, pointsAwarded };
      });
      if ('error' in result) return { success: false, actualPoints: 0, error: result.error };
      updatedSub = result.nextSubmission;
      newTotal = result.nextTotal;
      actual = result.pointsAwarded;
    } catch (error) {
      reportFirestoreError('Could not approve the submission', error);
      return { success: false, actualPoints: 0, error: 'The submission could not be approved. No points were changed.' };
    }

    localMembers = localMembers.map(existing => existing.id === member.id
      ? { ...existing, totalPoints: newTotal }
      : existing);
    if (actual > 0) {
      const currentMember = localMembers.find(existing => existing.id === member.id) || member;
      applyLocalPublicDirectoryChanges([currentMember], [{
        ...currentMember,
        totalPoints: newTotal
      }]);
      clearSessionCachePrefix('officer-roster-');
      clearSessionCache(`student-dashboard-${member.id}`);
      clearSessionCachePrefix(`student-history-v1-${member.id}-`);
    }
    upsertLocalSubmission(updatedSub);
    triggerChange();
    this.log('Submission approved', sub.studentName, `${sub.category}: ${actual.toFixed(1)} points${notes ? `; ${notes}` : ''}`);

    const capMsg = requested > actual ? ` (Capped at ${actual.toFixed(1)} due to cap)` : '';
    return { success: true, actualPoints: actual, capMsg };
  }

  public static async rejectSubmission(subId: string, notes?: string): Promise<{ success: boolean; error?: string }> {
    if (USE_SUPABASE) {
      const res = await SupabaseBackend.officerRejectSubmission(subId, notes);
      if (res.success) {
        const sub = localSubmissions.find(s => s.id === subId);
        if (sub) upsertLocalSubmission({ ...sub, status: 'Rejected', points: 0, officerNotes: notes ?? sub.officerNotes });
        await this.loadOfficerRosterPage(true);
      }
      return res;
    }
    const sub = localSubmissions.find(s => s.id === subId);
    if (!sub) return { success: false, error: 'Not found' };
    if (sub.status !== 'Pending' && sub.status !== 'Approved') {
      return { success: false, error: 'This submission is already rejected.' };
    }
    let member: Member | null = null;
    if (sub.status === 'Approved') {
      try {
        member = await this.findMemberForSubmission(sub);
      } catch (error) {
        reportFirestoreError('Could not find the student profile for rejection', error);
        return { success: false, error: 'Could not verify the student profile. No points were changed.' };
      }
    }
    if (sub.status === 'Approved' && !member) {
      return { success: false, error: 'The student profile could not be found uniquely. No points were changed.' };
    }

    const submissionRef = doc(db, 'submissions', subId);
    let updated: Submission;
    let newTotal: number | null = null;
    try {
      const result = await runTransaction(db, async transaction => {
        const submissionSnapshot = await trackedTransactionGet(transaction, submissionRef, {
          file: 'storage.ts',
          functionName: 'rejectSubmission',
          collection: 'submissions',
          maximum: 1
        });
        if (!submissionSnapshot.exists()) return { error: 'This submission no longer exists.' };
        const currentSubmission = submissionSnapshot.data() as Submission;
        if (currentSubmission.status !== sub.status) return { error: 'This submission changed. Refresh and try again.' };
        if (currentSubmission.status !== 'Pending' && currentSubmission.status !== 'Approved') {
          return { error: 'This submission is already rejected.' };
        }

        let nextTotal: number | null = null;
        if (currentSubmission.status === 'Approved' && member) {
          const memberRef = doc(db, 'members', member.id);
          const memberSnapshot = await trackedTransactionGet(transaction, memberRef, {
            file: 'storage.ts',
            functionName: 'rejectSubmission',
            collection: 'members',
            maximum: 1
          });
          if (!memberSnapshot.exists()) return { error: 'The student profile no longer exists.' };
          const currentTotal = Number((memberSnapshot.data() as Member).totalPoints) || 0;
          nextTotal = Math.max(0, Math.round((currentTotal - currentSubmission.points) * 10) / 10);
          const currentMember = { ...memberSnapshot.data(), id: member.id } as Member;
          const updatedMember = { ...currentMember, totalPoints: nextTotal };
          await syncPublicDirectoryMembers(db, transaction, [currentMember], [updatedMember]);
          transaction.update(memberRef, { totalPoints: nextTotal });
        }

        const submissionUpdate: Partial<Submission> = {
          status: 'Rejected',
          ...(notes ? { officerNotes: notes } : {})
        };
        const nextSubmission: Submission = stripInlineProofForCache({
          ...currentSubmission,
          ...submissionUpdate,
          id: submissionSnapshot.id
        });
        transaction.update(submissionRef, submissionUpdate);
        return { nextSubmission, nextTotal };
      });
      if ('error' in result) return { success: false, error: result.error };
      updated = result.nextSubmission;
      newTotal = result.nextTotal;
    } catch (error) {
      reportFirestoreError('Could not reject the submission', error);
      return { success: false, error: 'The submission could not be rejected. No points were changed.' };
    }

    if (member && newTotal !== null) {
      const currentMember = localMembers.find(existing => existing.id === member.id) || member;
      applyLocalPublicDirectoryChanges([currentMember], [{
        ...currentMember,
        totalPoints: newTotal
      }]);
      localMembers = localMembers.map(existing => existing.id === member.id
        ? { ...existing, totalPoints: newTotal }
        : existing);
      clearSessionCachePrefix('officer-roster-');
      clearSessionCache(`student-dashboard-${member.id}`);
      clearSessionCachePrefix(`student-history-v1-${member.id}-`);
    }
    upsertLocalSubmission(updated);
    triggerChange();
    this.log('Submission rejected', sub.studentName, `${sub.category}${notes ? `; ${notes}` : ''}`);
    return { success: true };
  }

  public static async awardBonusPoints(memberId: string, points: number, reason: string, allowOverCap: boolean): Promise<{ success: boolean; actualPoints: number; capMsg?: string; error?: string }> {
    if (USE_SUPABASE) {
      const res = await SupabaseBackend.officerAwardBonusPoints(memberId, points, reason, allowOverCap);
      if (res.success) {
        await this.loadOfficerRosterPage(true);
        await this.loadOfficerAdminPage('meetingPointAwards', true);
      }
      return res;
    }
    const member = this.getMemberById(memberId);
    if (!member) return { success: false, actualPoints: 0, error: 'Not found' };
    const newSub: Submission = {
      id: `bonus-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, studentName: member.name, studentId: member.studentId, studentEmail: member.email, category: `Bonus: ${reason}`,
      hours: 0, points: 0, date: new Date().toISOString().split('T')[0], assignedTo: 'Officer',
      proofUrl: '', status: 'Approved', timestamp: new Date().toISOString(), officerNotes: `Awarded by officer: ${reason}`
    };
    try {
      const memberRef = doc(db, 'members', member.id);
      const result = await runTransaction(db, async transaction => {
        const snapshot = await trackedTransactionGet(transaction, memberRef, {
          file: 'storage.ts',
          functionName: 'awardBonusPoints',
          collection: 'members',
          maximum: 1
        });
        if (!snapshot.exists()) throw new Error('Member not found.');
        const currentMember = { ...snapshot.data(), id: snapshot.id } as Member;
        const current = Number(currentMember.totalPoints) || 0;
        const actual = allowOverCap ? points : Math.min(points, Math.max(0, localConfig.pointCap - current));
        const updatedMember = { ...currentMember, totalPoints: Math.round((current + actual) * 10) / 10 };
        if (actual > 0) {
          await syncPublicDirectoryMembers(db, transaction, [currentMember], [updatedMember]);
          transaction.update(memberRef, { totalPoints: increment(actual) });
        }
        transaction.set(doc(db, 'submissions', newSub.id), { ...newSub, points: actual });
        return { actual, updatedMember };
      });
      newSub.points = result.actual;
      upsertLocalSubmission(newSub);
      if (result.actual > 0) {
        localMembers = localMembers.map(existing => existing.id === member.id ? result.updatedMember : existing);
        applyLocalPublicDirectoryChanges([member], [result.updatedMember]);
        clearSessionCachePrefix('officer-roster-');
        clearSessionCache(`student-dashboard-${member.id}`);
        clearSessionCachePrefix(`student-history-v1-${member.id}-`);
        triggerChange();
      }
      this.log('Bonus awarded', member.name, `${result.actual.toFixed(1)} points: ${reason}`);
      const capMsg = result.actual < points ? ` (Capped at ${result.actual.toFixed(1)} due to cap)` : '';
      return { success: true, actualPoints: result.actual, capMsg };
    } catch (error) {
      reportFirestoreError('Could not award bonus points', error);
      return { success: false, actualPoints: 0, error: error instanceof Error ? error.message : 'Could not award points.' };
    }
  }

  public static async addOfficerPointsEntry(memberId: string, category: string, points: number, notes: string): Promise<{ success: boolean; error?: string }> {
    if (USE_SUPABASE) {
      const res = await SupabaseBackend.officerAddPointsEntry(memberId, category, points, notes);
      if (res.success) {
        await this.loadOfficerRosterPage(true);
        await this.loadOfficerAdminPage('meetingPointAwards', true);
      }
      return res;
    }
    const member = this.getMemberById(memberId);
    if (!member) {
      return { success: false, error: 'Student, event, and positive points are required.' };
    }
    const result = createOfficerPointEntry(member, category, points, notes);
    if (!result.success || !result.submission) return { success: false, error: result.error };
    try {
      const memberRef = doc(db, 'members', member.id);
      const updatedMember = await runTransaction(db, async transaction => {
        const snapshot = await trackedTransactionGet(transaction, memberRef, {
          file: 'storage.ts',
          functionName: 'addOfficerPointsEntry',
          collection: 'members',
          maximum: 1
        });
        if (!snapshot.exists()) throw new Error('Member not found.');
        const currentMember = { ...snapshot.data(), id: snapshot.id } as Member;
        const updated = {
          ...currentMember,
          totalPoints: Math.round(((Number(currentMember.totalPoints) || 0) + result.submission!.points) * 10) / 10
        };
        await syncPublicDirectoryMembers(db, transaction, [currentMember], [updated]);
        transaction.set(doc(db, 'submissions', result.submission!.id), result.submission!);
        transaction.update(memberRef, { totalPoints: updated.totalPoints });
        return updated;
      });
      upsertLocalSubmission(result.submission);
      localMembers = localMembers.map(existing => existing.id === member.id ? updatedMember : existing);
      applyLocalPublicDirectoryChanges([member], [updatedMember]);
      clearSessionCachePrefix('officer-roster-');
      clearSessionCache(`student-dashboard-${member.id}`);
      clearSessionCachePrefix(`student-history-v1-${member.id}-`);
      triggerChange();
      this.log('Officer points added', member.name, `${result.submission.category}: ${result.submission.points.toFixed(1)} points.`);
      return { success: true };
    } catch (error) {
      reportFirestoreError('Could not save officer points', error);
      return { success: false, error: error instanceof Error ? error.message : 'Could not save this point entry.' };
    }
  }

  public static async importOldTranscriptEntries(rawText: string, defaultSourceYear?: string): Promise<{ success: boolean; saved: number; review: number; duplicate: number; skipped: number; error?: string }> {
    const parsed = parseOldTranscriptImportText(rawText, defaultSourceYear);
    if (USE_SUPABASE) {
      const entries: OldTranscriptEntry[] = parsed.rows.map((row, idx) => ({
        id: `old-${Date.now()}-${idx}`,
        memberId: '',
        studentId: row.studentId,
        studentName: row.studentName,
        sourceYear: row.sourceYear || defaultSourceYear || '',
        category: row.category,
        points: row.points,
        notes: row.notes,
        importedAt: new Date().toISOString(),
        status: 'review',
        matchedBy: 'studentId'
      }));
      const res = await SupabaseBackend.officerImportOldTranscriptEntries(entries);
      if (res.success) await this.loadOfficerAdminPage('oldTranscriptEntries', true);
      return res;
    }
    if (parsed.rows.length === 0) {
      return { success: true, saved: 0, review: 0, duplicate: 0, skipped: 0 };
    }

    const entriesToSave: OldTranscriptEntry[] = [];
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
      const alreadyExists = [...localOldTranscriptEntries, ...entriesToSave].some(entry =>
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

      entriesToSave.push(entry);
    }

    for (let offset = 0; offset < entriesToSave.length; offset += 400) {
      const chunk = entriesToSave.slice(offset, offset + 400);
      const batch = writeBatch(db);
      chunk.forEach(entry => batch.set(doc(db, 'oldTranscriptEntries', entry.id), entry));
      await batch.commit();
    }

    if (entriesToSave.length > 0) {
      localOldTranscriptEntries = mergeById(localOldTranscriptEntries, entriesToSave);
      clearSessionCachePrefix('officer-oldTranscriptEntries-');
      triggerChange();
    }

    return {
      success: true,
      saved: entriesToSave.length,
      review,
      duplicate,
      skipped: review + duplicate,
    };
  }

  public static async batchApproveAllPending(activityType?: ServiceActivityType): Promise<{ success: boolean; count: number; skipped: number; capped: number; error?: string }> {
    if (USE_SUPABASE) {
      const res = await SupabaseBackend.officerBatchApprovePending(activityType);
      if (res.success) {
        await this.loadOfficerPendingSubmissions(true);
        await this.loadOfficerRosterPage(true);
      }
      return res;
    }
    const pending = localSubmissions.filter(submission =>
      submission.status === 'Pending'
      && (!activityType || resolveServiceActivityType(submission, localEvents) === activityType)
    );
    if (pending.length === 0) return { success: true, count: 0, skipped: 0, capped: 0 };

    const identityKey = (submission: Submission) =>
      `${(submission.studentId || '').trim()}|${submission.studentEmail.toLowerCase().trim()}`;
    const localMatches = (submission: Submission) => {
      const subId = (submission.studentId || '').trim();
      const subEmail = (submission.studentEmail || '').trim().toLowerCase();
      return localMembers.filter(member =>
        (Boolean(subId) && (member.studentId || '').trim() === subId)
        || (Boolean(subEmail) && (member.email || '').trim().toLowerCase() === subEmail)
      );
    };
    const lookupKeys = new Set(
      pending
        .filter(submission => localMatches(submission).length === 0 && Boolean(submission.studentId || submission.studentEmail))
        .map(identityKey)
    );
    const memberKeys = new Set(pending.map(identityKey));
    // findMemberForSubmission reserves up to two reads for each uncached identity.
    // The transaction then reads each submission/member plus the directory metadata
    // and up to five grade summaries. Keep a fixed reserve for transaction retries
    // and other officer actions instead of allowing this batch to consume the tab budget.
    const estimatedReadUnits = (lookupKeys.size * 2) + pending.length + memberKeys.size + 6;
    const budget = getSessionReadBudget();
    const safetyReserve = Math.max(50, Math.ceil(budget.limit * 0.1));
    if (budget.remaining < estimatedReadUnits + safetyReserve) {
      return {
        success: false,
        count: 0,
        skipped: pending.length,
        capped: 0,
        error: `Batch approval was not started to protect the read budget. This batch may need up to ${estimatedReadUnits} read units, but only ${budget.remaining} remain. The system keeps at least ${safetyReserve} units in reserve; no submissions or points were changed.`
      };
    }

    const resolvedMembers = new Map<string, Member>();
    const resolvedIdentities = new Set<string>();
    const unresolvedIdentities = new Set<string>();
    try {
      for (const submission of pending) {
        const key = identityKey(submission);
        if (resolvedIdentities.has(key) || unresolvedIdentities.has(key)) continue;
        const member = await this.findMemberForSubmission(submission);
        if (member) {
          resolvedMembers.set(member.id, member);
          resolvedIdentities.add(key);
        } else {
          unresolvedIdentities.add(key);
        }
      }
    } catch (error) {
      reportFirestoreError('Could not resolve students for batch approval', error);
      return {
        success: false,
        count: 0,
        skipped: pending.length,
        capped: 0,
        error: error instanceof Error ? error.message : 'Student profiles could not be verified. No submissions were approved.'
      };
    }

    const plan = createBatchApprovalPlan(pending, [...resolvedMembers.values()], localEvents, localConfig.pointCap);
    if (plan.approvals.length === 0) {
      return { success: true, count: 0, skipped: pending.length, capped: plan.capped };
    }
    try {
      const result = await runTransaction(db, async transaction => {
        const submissionSnapshots = await Promise.all(plan.approvals.map(approval =>
          trackedTransactionGet(transaction, doc(db, 'submissions', approval.submissionId), {
            file: 'storage.ts',
            functionName: 'batchApproveAllPending',
            collection: 'submissions',
            maximum: 1
          })
        ));
        const memberIds = Array.from(new Set<string>(plan.approvals.map(approval => approval.memberId)));
        const memberSnapshots = await Promise.all(memberIds.map(memberId =>
          trackedTransactionGet(transaction, doc(db, 'members', memberId), {
            file: 'storage.ts',
            functionName: 'batchApproveAllPending',
            collection: 'members',
            maximum: 1
          })
        ));
        const currentMembers = memberSnapshots
          .filter(snapshot => snapshot.exists())
          .map(snapshot => ({ ...snapshot.data(), id: snapshot.id } as Member));
        const currentMembersById = new Map<string, Member>(currentMembers.map(member => [member.id, member]));
        const totals = new Map<string, number>(currentMembers.map(member => [member.id, Number(member.totalPoints) || 0]));
        const approvals: Array<{ submission: Submission; points: number; activityType?: Submission['activityType'] }> = [];
        let capped = 0;
        plan.approvals.forEach((approval, index) => {
          const submissionSnapshot = submissionSnapshots[index];
          const member = currentMembersById.get(approval.memberId);
          if (!submissionSnapshot.exists() || !member) return;
          const submission = { ...submissionSnapshot.data(), id: submissionSnapshot.id } as Submission;
          if (submission.status !== 'Pending') return;
          const currentTotal = totals.get(member.id) || 0;
          const points = Math.min(approval.points, Math.max(0, localConfig.pointCap - currentTotal));
          if (points < approval.points) capped += 1;
          totals.set(member.id, Math.round((currentTotal + points) * 10) / 10);
          approvals.push({ submission, points, activityType: approval.activityType });
        });
        const updatedMembers = currentMembers
          .filter(member => totals.get(member.id) !== Number(member.totalPoints || 0))
          .map(member => ({ ...member, totalPoints: totals.get(member.id) || 0 }));
        await syncPublicDirectoryMembers(db, transaction, currentMembers.filter(member => updatedMembers.some(updated => updated.id === member.id)), updatedMembers);
        approvals.forEach(approval => {
          transaction.update(doc(db, 'submissions', approval.submission.id), {
            status: 'Approved',
            points: approval.points,
            ...(approval.activityType ? { activityType: approval.activityType } : {})
          });
        });
        updatedMembers.forEach(member => transaction.update(doc(db, 'members', member.id), { totalPoints: member.totalPoints }));
        return { approvals, updatedMembers, capped };
      });

      result.approvals.forEach(approval => {
        upsertLocalSubmission({
          ...approval.submission,
          status: 'Approved',
          points: approval.points,
          ...(approval.activityType ? { activityType: approval.activityType } : {})
        });
      });
      const oldMembers = localMembers.filter(member => result.updatedMembers.some(updated => updated.id === member.id));
      const updatedById = new Map<string, Member>(result.updatedMembers.map(member => [member.id, member]));
      localMembers = localMembers.map(member => updatedById.get(member.id) || member);
      applyLocalPublicDirectoryChanges(oldMembers, result.updatedMembers);
      result.updatedMembers.forEach(member => {
        clearSessionCache(`student-dashboard-${member.id}`);
        clearSessionCachePrefix(`student-history-v1-${member.id}-`);
      });
      clearSessionCachePrefix('officer-roster-');
      triggerChange();
      const skipped = pending.length - result.approvals.length;
      const capped = plan.capped + result.capped;
      const scopeLabel = activityType === 'BETA'
        ? 'Beta-specific'
        : activityType === 'NONBETA'
          ? 'Non-Beta'
          : 'all';
      this.log('Bulk approval', `${result.approvals.length} ${scopeLabel} submissions`, `${skipped} unclassified, unmatched, or changed submissions left pending; ${capped} approvals reduced to remain within the point cap.`);
      return { success: true, count: result.approvals.length, skipped, capped };
    } catch (error) {
      reportFirestoreError('Could not approve the pending submission batch', error);
      return { success: false, count: 0, skipped: pending.length, capped: 0, error: error instanceof Error ? error.message : 'The batch could not be saved.' };
    }
  }

  public static async batchRejectAllPending(notes: string): Promise<{ success: boolean; count: number; error?: string }> {
    if (USE_SUPABASE) {
      const res = await SupabaseBackend.officerBatchRejectPending(notes.trim());
      if (res.success) await this.loadOfficerPendingSubmissions(true);
      return res;
    }
    const pending = localSubmissions.filter(s => s.status === 'Pending');
    if (pending.length === 0) return { success: true, count: 0 };
    if (pending.length > 500) return { success: false, count: 0, error: 'Too many pending records for one safe batch. Load and process a smaller page.' };

    const batch = writeBatch(db);
    pending.forEach(sub => batch.update(doc(db, 'submissions', sub.id), { status: 'Rejected', officerNotes: notes.trim() }));
    try {
      await batch.commit();
    } catch (error) {
      reportFirestoreError('Could not reject pending submissions', error);
      return { success: false, count: 0, error: error instanceof Error ? error.message : 'The pending submissions could not be rejected.' };
    }

    pending.forEach(sub => upsertLocalSubmission({ ...sub, status: 'Rejected', officerNotes: notes.trim() }));
    this.log('Bulk rejection', `${pending.length} submissions`, notes.trim() || 'All pending submissions rejected.');
    return { success: true, count: pending.length };
  }

  public static async archiveApprovedSubmissions(subIds?: string[]): Promise<{ success: boolean; count: number; error?: string }> {
    if (USE_SUPABASE) {
      const res = await SupabaseBackend.officerArchiveSubmissions(subIds);
      if (res.success) {
        localSubmissions = localSubmissions.map(s => (s.status !== 'Pending' && (!subIds || subIds.includes(s.id))) ? { ...s, isArchivedFromQueue: true } : s);
        triggerChange();
      }
      return res;
    }
    const approved = localSubmissions.filter(sub =>
      sub.status === 'Approved' && (!subIds || subIds.includes(sub.id)) && sub.isArchivedFromQueue !== true
    );
    if (approved.length === 0) return { success: true, count: 0 };
    if (approved.length > 500) return { success: false, count: 0, error: 'Too many approved records for one safe batch. Load and archive a smaller page.' };

    const batch = writeBatch(db);
    approved.forEach(sub => batch.update(doc(db, 'submissions', sub.id), { isArchivedFromQueue: true }));
    try {
      await batch.commit();
    } catch (error) {
      reportFirestoreError('Could not archive approved submissions', error);
      return { success: false, count: 0, error: error instanceof Error ? error.message : 'The approved submissions could not be archived.' };
    }

    approved.forEach(sub => upsertLocalSubmission({ ...sub, isArchivedFromQueue: true }));
    return { success: true, count: approved.length };
  }

  public static async unarchiveSubmissions(subIds?: string[]): Promise<{ success: boolean; count: number; error?: string }> {
    if (USE_SUPABASE) {
      const res = await SupabaseBackend.officerUnarchiveSubmissions(subIds);
      if (res.success) {
        localSubmissions = localSubmissions.map(s => (s.isArchivedFromQueue && (!subIds || subIds.includes(s.id))) ? { ...s, isArchivedFromQueue: false } : s);
        triggerChange();
      }
      return res;
    }
    const archived = localSubmissions.filter(sub =>
      sub.isArchivedFromQueue && (!subIds || subIds.includes(sub.id))
    );
    if (archived.length === 0) return { success: true, count: 0 };
    if (archived.length > 500) return { success: false, count: 0, error: 'Too many archived records for one safe batch. Load and restore a smaller page.' };

    const batch = writeBatch(db);
    archived.forEach(sub => batch.update(doc(db, 'submissions', sub.id), { isArchivedFromQueue: false }));
    try {
      await batch.commit();
    } catch (error) {
      reportFirestoreError('Could not restore archived submissions', error);
      return { success: false, count: 0, error: error instanceof Error ? error.message : 'The archived submissions could not be restored.' };
    }

    archived.forEach(sub => upsertLocalSubmission({ ...sub, isArchivedFromQueue: false }));
    return { success: true, count: archived.length };
  }

  // --- STUBS FOR OLD FEATURES ---
  public static ensureDemoStudent(): Member { return localMembers[0] || {} as Member; }
  public static resetToDemoState(): void {}
  public static clearToZeroState(): void {}
  public static resetToSeedData(): void {}
  public static getRemoteGasUrl(): string { return ''; }
  public static setRemoteGasUrl(url: string): void {}
}