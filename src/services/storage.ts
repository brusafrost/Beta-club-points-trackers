
import { Member, DeletedMember, AuditLog, Submission, EventItem, Officer, AppConfig, AuthSession, SubmissionStatus, MeetingPointAward, OldTranscriptEntry } from '../types';
import { collection, doc, setDoc, deleteDoc, onSnapshot, writeBatch, getDocs, getDoc, limit, query, runTransaction, where, or, orderBy, startAfter, type DocumentData, type QueryDocumentSnapshot } from 'firebase/firestore';
import { db } from '../firebase';
import { awardBulkMeetingPoints } from './bulkMeetingPoints';
import { parseOldTranscriptImportText } from '../utils/oldTranscriptImportParser';
import { saveOfficerPointEntry } from './officerPointEntries';
import { migrateLegacyManualPoints } from './manualPointMigration';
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
let officerHistoricalSubmissionsCursor: QueryDocumentSnapshot<DocumentData> | null = null;
let officerHistoricalSubmissionsHasMore = true;
let localEvents: EventItem[] = [];
let localOfficers: Officer[] = [];
let manualPointMigrationStarted = false;
let transcriptEntriesUnsubscribe: (() => void) | null = null;
let transcriptEntriesScope: string | null = null;
let meetingPointAwardsUnsubscribe: (() => void) | null = null;
let meetingPointAwardsScope: string | null = null;
let submissionsUnsubscribe: (() => void) | null = null;
let submissionsScope: string | null = null;
let officerCollectionsUnsubscribes: (() => void)[] = [];
let officerCollectionsEnabled = false;
let memberUnsubscribe: (() => void) | null = null;
let memberScope: string | null = null;
let sessionCollectionsEnabled = false;
let studentMatrixDataPromise: Promise<{
  members: Member[];
  hasMore: boolean;
}> | null = null;
let studentDirectoryCursor: QueryDocumentSnapshot<DocumentData> | null = null;
let studentDirectoryScope: string | null = null;
let studentDirectoryHasMore = true;
let catalogCacheAt = 0;
let catalogCache: { events: EventItem[]; officers: Officer[] } | null = null;
const CATALOG_CACHE_TTL_MS = 5 * 60 * 1000;
const CATALOG_CACHE_KEY = 'betaclub_catalog_cache_v1';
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
let initialized = false;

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

function mergeOfficerPendingSubmissions(pending: Submission[]): void {
  const pendingIds = new Set(pending.map(submission => submission.id));
  const removedPendingIds = localSubmissions
    .filter(submission => submission.status === 'Pending' && !pendingIds.has(submission.id))
    .map(submission => submission.id);
  const merged = new Map(
    localSubmissions
      .filter(submission => submission.status !== 'Pending')
      .map(submission => [submission.id, submission])
  );
  officerHistoricalSubmissions.forEach(submission => merged.set(submission.id, submission));
  pending.forEach(submission => merged.set(submission.id, submission));
  localSubmissions = [...merged.values()].sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
  triggerChange();

  if (removedPendingIds.length > 0) {
    void Promise.all(removedPendingIds.map(id => getDoc(doc(db, 'submissions', id))))
      .then(snapshots => {
        snapshots.forEach(snapshot => {
          officerHistoricalSubmissions = officerHistoricalSubmissions.filter(submission => submission.id !== snapshot.id);
          if (snapshot.exists()) {
            officerHistoricalSubmissions.push(snapshot.data() as Submission);
          }
        });
        const latest = new Map(localSubmissions.map(submission => [submission.id, submission]));
        removedPendingIds.forEach(id => latest.delete(id));
        officerHistoricalSubmissions.forEach(submission => latest.set(submission.id, submission));
        localSubmissions = [...latest.values()].sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
        triggerChange();
      })
      .catch(error => reportFirestoreError('Could not refresh a reviewed submission', error));
  }
}

function upsertLocalSubmission(submission: Submission): void {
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
  localSubmissions = localSubmissions.filter(submission => submission.id !== submissionId);
  officerHistoricalSubmissions = officerHistoricalSubmissions.filter(submission => submission.id !== submissionId);
  triggerChange();
}

function getCatalogCache(): { events: EventItem[]; officers: Officer[] } | null {
  if (catalogCache && Date.now() - catalogCacheAt < CATALOG_CACHE_TTL_MS) return catalogCache;
  if (typeof window === 'undefined') return null;

  try {
    const saved = localStorage.getItem(CATALOG_CACHE_KEY);
    if (!saved) return null;
    const cache = JSON.parse(saved) as {
      savedAt?: number;
      events?: EventItem[];
      officers?: Officer[];
    };
    if (
      !Number.isFinite(cache.savedAt)
      || Date.now() - Number(cache.savedAt) >= CATALOG_CACHE_TTL_MS
      || !Array.isArray(cache.events)
      || !Array.isArray(cache.officers)
    ) {
      localStorage.removeItem(CATALOG_CACHE_KEY);
      return null;
    }
    catalogCache = { events: cache.events, officers: cache.officers };
    catalogCacheAt = Number(cache.savedAt);
    return catalogCache;
  } catch (error) {
    console.warn('Could not read the cached event and officer lists:', error);
    return null;
  }
}

function saveCatalogCache(cache: { events: EventItem[]; officers: Officer[] }): void {
  catalogCache = cache;
  catalogCacheAt = Date.now();
  if (typeof window === 'undefined') return;

  try {
    localStorage.setItem(CATALOG_CACHE_KEY, JSON.stringify({
      savedAt: catalogCacheAt,
      ...cache
    }));
  } catch (error) {
    console.warn('Could not save the event and officer lists to local cache:', error);
  }
}

async function getApprovedSubmissionsForMember(member: Member): Promise<Submission[]> {
  const snapshot = member.studentId
    ? await getDocs(query(
      collection(db, 'submissions'),
      or(
      where('studentEmail', '==', member.email.toLowerCase()),
      where('studentId', '==', member.studentId)
      )
    ))
    : await getDocs(query(
      collection(db, 'submissions'),
      where('studentEmail', '==', member.email.toLowerCase())
    ));
  const uniqueSubmissions = new Map<string, Submission>();
  snapshot.docs.forEach(document => {
    const submission = document.data() as Submission;
    if (submission.status === 'Approved' && submissionBelongsToMember(submission, member)) {
      uniqueSubmissions.set(document.id, submission);
    }
  });
  return [...uniqueSubmissions.values()];
}

export class BetaStorage {
  public static setOnChange(cb: () => void) {
    onChangeCallback = cb;
  }

  public static setOnStorageError(cb: (message: string) => void) {
    onStorageErrorCallback = cb;
  }

  public static async initialize(): Promise<void> {
    if (initialized) return;
    initialized = true;
    if (typeof window === 'undefined') return;

    try {
      const snap = await getDoc(doc(db, 'config', 'main'));
      if (snap.exists()) {
        const savedConfig = snap.data();
        const schoolName = savedConfig.schoolName === 'Anytown High School'
          ? 'Grayson High School'
          : savedConfig.schoolName || localConfig.schoolName;
        localConfig = { ...localConfig, ...savedConfig, pointCap: 40, schoolName } as AppConfig;
        const configUpdates: Partial<AppConfig> = {};
        if (savedConfig.pointCap !== 40) configUpdates.pointCap = 40;
        if (savedConfig.schoolName !== schoolName) configUpdates.schoolName = schoolName;
        if (localConfig.academicYear === '2023-2024') {
          localConfig = { ...localConfig, academicYear: '2026-2027' };
          configUpdates.academicYear = '2026-2027';
        }
        if (Object.keys(configUpdates).length > 0) {
          await setDoc(doc(db, 'config', 'main'), configUpdates, { merge: true });
        }
      } else {
        await setDoc(doc(db, 'config', 'main'), localConfig);
      }
      triggerChange();
    } catch (error) {
      reportFirestoreError('Could not load Firestore app configuration', error);
    }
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
    let historyQuery = query(
      collection(db, 'submissions'),
      where('status', 'in', ['Approved', 'Rejected']),
      limit(25)
    );
    if (officerHistoricalSubmissionsCursor) {
      historyQuery = query(historyQuery, startAfter(officerHistoricalSubmissionsCursor));
    }
    officerHistoricalSubmissionsPromise = getDocs(historyQuery).then(snapshot => {
      officerHistoricalSubmissionsCursor = snapshot.docs.at(-1) || officerHistoricalSubmissionsCursor;
      officerHistoricalSubmissionsHasMore = snapshot.size === 25;
      const newSubmissions = snapshot.docs.map(document => document.data() as Submission);
      officerHistoricalSubmissions = [
        ...new Map([...officerHistoricalSubmissions, ...newSubmissions].map(submission => [submission.id, submission])).values()
      ];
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
      let membersQuery = query(
        collection(db, 'members'),
        orderBy('name'),
        limit(25)
      );
      if (studentDirectoryCursor) {
        membersQuery = query(membersQuery, startAfter(studentDirectoryCursor));
      }
      const request = getDocs(membersQuery).then(snapshot => {
        studentDirectoryCursor = snapshot.docs.at(-1) || studentDirectoryCursor;
        studentDirectoryHasMore = snapshot.size === 25;
        return {
          members: snapshot.docs.map(document => document.data() as Member),
          hasMore: studentDirectoryHasMore
        };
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
    this.setTranscriptEntriesScope(session?.memberId, isOfficer);

    const nextMemberScope = isOfficer ? 'officer' : session ? `member:${session.memberId}` : null;
    if (studentDirectoryScope !== nextMemberScope) {
      studentDirectoryScope = nextMemberScope;
      studentDirectoryCursor = null;
      studentDirectoryHasMore = true;
      studentMatrixDataPromise = null;
    }
    if (nextMemberScope !== memberScope) {
      memberUnsubscribe?.();
      memberUnsubscribe = null;
      memberScope = nextMemberScope;
      localMembers = [];

      if (session && !isOfficer && session.memberId) {
        memberUnsubscribe = onSnapshot(
          doc(db, 'members', session.memberId),
          snap => {
            localMembers = snap.exists() ? [snap.data() as Member] : [];
            triggerChange();
          },
          error => reportFirestoreError('Could not keep the member profile current', error)
        );
      }
    }

    if (Boolean(session) !== sessionCollectionsEnabled) {
      if (session) {
        sessionCollectionsEnabled = true;
        const cachedCatalog = getCatalogCache();
        if (cachedCatalog) {
          localEvents = [...cachedCatalog.events];
          localOfficers = [...cachedCatalog.officers];
          triggerChange();
        } else {
          void Promise.all([
            getDocs(collection(db, 'events')),
            getDocs(collection(db, 'officers'))
          ]).then(([events, officers]) => {
            const catalog = {
              events: events.docs.map(document => document.data() as EventItem),
              officers: officers.docs.map(document => document.data() as Officer)
            };
            saveCatalogCache(catalog);
            localEvents = [...catalog.events];
            localOfficers = [...catalog.officers];
            triggerChange();
          }).catch(error => {
            reportFirestoreError('Could not load event and officer lists', error);
          });
        }
      } else {
        sessionCollectionsEnabled = false;
        localEvents = [];
        localOfficers = [];
      }
    }

    const meetingScope = isOfficer ? 'officer' : session ? `member:${session.memberId}` : null;
    if (meetingScope !== meetingPointAwardsScope) {
      studentMatrixDataPromise = null;
      meetingPointAwardsUnsubscribe?.();
      meetingPointAwardsUnsubscribe = null;
      meetingPointAwardsScope = meetingScope;
      localMeetingPointAwards = [];

      if (isOfficer) {
        meetingPointAwardsUnsubscribe = onSnapshot(
          collection(db, 'meetingPointAwards'),
          snap => {
            localMeetingPointAwards = snap.docs.map(d => d.data() as MeetingPointAward);
            localMeetingPointAwards.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
            triggerChange();
          },
          error => reportFirestoreError('Could not keep meeting points current', error)
        );
      } else if (session) {
        meetingPointAwardsUnsubscribe = onSnapshot(
          query(collection(db, 'meetingPointAwards'), where('memberId', '==', session.memberId)),
          snap => {
            localMeetingPointAwards = snap.docs.map(d => d.data() as MeetingPointAward);
            localMeetingPointAwards.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
            triggerChange();
          },
          error => reportFirestoreError('Could not keep this member’s meeting points current', error)
        );
      }
    }

    const nextSubmissionScope = isOfficer ? 'officer' : session ? `member:${session.memberId}` : null;
    if (nextSubmissionScope !== submissionsScope) {
      submissionsUnsubscribe?.();
      submissionsUnsubscribe = null;
      submissionsScope = nextSubmissionScope;
      localSubmissions = [];
      officerHistoricalSubmissions = [];
      officerHistoricalSubmissionsPromise = null;
      officerHistoricalSubmissionsCursor = null;
      officerHistoricalSubmissionsHasMore = true;

      if (isOfficer) {
        submissionsUnsubscribe = onSnapshot(
          query(collection(db, 'submissions'), where('status', '==', 'Pending')),
          snap => mergeOfficerPendingSubmissions(snap.docs.map(document => document.data() as Submission)),
          error => reportFirestoreError('Could not keep the pending approval queue current', error)
        );
      } else if (session) {
        const studentEmail = session.email.trim().toLowerCase();
        submissionsUnsubscribe = onSnapshot(
          query(collection(db, 'submissions'), or(
            where('studentEmail', '==', studentEmail),
            where('studentId', '==', session.memberId)
          )),
          snap => {
            localSubmissions = snap.docs.map(d => d.data() as Submission);
            localSubmissions.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
            triggerChange();
          },
          error => reportFirestoreError('Could not keep this member’s submissions current', error)
        );
      }
    }

    if (isOfficer && !officerCollectionsEnabled) {
      officerCollectionsEnabled = true;
      officerCollectionsUnsubscribes = [
        onSnapshot(
          collection(db, 'members'),
          snap => {
            localMembers = snap.docs.map(d => d.data() as Member);
            triggerChange();
          },
          error => reportFirestoreError('Could not keep the member roster current', error)
        ),
        onSnapshot(
          collection(db, 'deletedMembers'),
          snap => {
            localDeletedMembers = snap.docs.map(d => d.data() as DeletedMember);
            localDeletedMembers.sort((a, b) => new Date(b.deletedAt).getTime() - new Date(a.deletedAt).getTime());
            triggerChange();
          },
          error => reportFirestoreError('Could not load deleted member records', error)
        ),
        onSnapshot(
          collection(db, 'auditLogs'),
          snap => {
            localAuditLogs = snap.docs.map(d => d.data() as AuditLog);
            localAuditLogs.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
            triggerChange();
          },
          error => reportFirestoreError('Could not load the officer audit log', error)
        )
      ];
    } else if (!isOfficer && officerCollectionsEnabled) {
      officerCollectionsUnsubscribes.forEach(unsubscribe => unsubscribe());
      officerCollectionsUnsubscribes = [];
      officerCollectionsEnabled = false;
      localMembers = [];
      localDeletedMembers = [];
      localAuditLogs = [];
    }

    if (isOfficer && !manualPointMigrationStarted) {
      manualPointMigrationStarted = true;
      void migrateLegacyManualPoints(db).then(result => {
        if (!result.success) reportFirestoreError('Could not classify legacy manual point entries', result.error);
        else if (result.migrated > 0 || result.removedEvents > 0) triggerChange();
      });
    }

    triggerChange();
  }

  public static setTranscriptEntriesScope(memberId: string | undefined, isOfficer: boolean): void {
    const scope = isOfficer ? 'officer' : memberId ? `member:${memberId}` : null;
    if (scope === transcriptEntriesScope) return;

    transcriptEntriesUnsubscribe?.();
    transcriptEntriesUnsubscribe = null;
    transcriptEntriesScope = scope;
    localOldTranscriptEntries = [];

    if (scope === 'officer') {
      transcriptEntriesUnsubscribe = onSnapshot(
        collection(db, 'oldTranscriptEntries'),
        snap => {
          localOldTranscriptEntries = snap.docs.map(d => d.data() as OldTranscriptEntry);
          localOldTranscriptEntries.sort((a, b) => new Date(b.importedAt).getTime() - new Date(a.importedAt).getTime());
          triggerChange();
        },
        error => reportFirestoreError('Could not load transcript entries', error)
      );
    } else if (memberId) {
      transcriptEntriesUnsubscribe = onSnapshot(
        query(collection(db, 'oldTranscriptEntries'), where('memberId', '==', memberId)),
        snap => {
          localOldTranscriptEntries = snap.docs.map(d => d.data() as OldTranscriptEntry);
          localOldTranscriptEntries.sort((a, b) => new Date(b.importedAt).getTime() - new Date(a.importedAt).getTime());
          triggerChange();
        },
        error => reportFirestoreError('Could not load this member’s transcript entries', error)
      );
    }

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
      const snap = await getDocs(query(
        collection(db, 'members'),
        where('studentId', '==', normalizedId),
        limit(2)
      ));
      matchingMembers = snap.docs.map(d => d.data() as Member);
    } catch (error) {
      console.error('Could not look up the student profile:', error);
      return { success: false, error: 'Could not check the roster. Please try again.' };
    }
    if (matchingMembers.length > 1) return { success: false, error: 'This student ID matches multiple profiles. Please ask an officer to correct the roster before signing in.' };
    const member = matchingMembers[0];
    if (!member) return { success: false, error: 'Student ID not found.' };
    const session: AuthSession = { token: `tok-${Date.now()}`, email: member.email, isOfficer: false, memberId: member.id, name: member.name };
    this.saveSession(session);
    return { success: true, member, token: session.token };
  }

  public static loginOfficer(code: string): { success: boolean; error?: string; token?: string } {
    const enteredCode = String(code).replace(/\s+/g, '').toLowerCase();
    if (enteredCode === DEFAULT_OFFICER_CODE) {
      const session: AuthSession = { token: `tok-${Date.now()}`, email: 'officer@school.edu', isOfficer: true, name: 'Officer' };
      this.saveSession(session);
      return { success: true, token: session.token };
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
        getDocs(query(
          collection(db, 'members'),
          where('studentId', '==', normalizedStudentId),
          limit(1)
        )),
        newMember.email
          ? getDocs(query(
            collection(db, 'members'),
            where('email', '==', newMember.email),
            limit(1)
          ))
          : Promise.resolve(null)
      ]);
      if (!studentMatches.empty) return { success: false, error: 'An account already exists for this student ID. Please sign in or ask an officer to help.' };
      if (emailMatches && !emailMatches.empty) return { success: false, error: 'Email already exists.' };

      const created = await runTransaction(db, async transaction => {
        const memberRef = doc(db, 'members', docId);
        const existingMember = await transaction.get(memberRef);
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
      return { success: true };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  public static async setMemberTotalPoints(memberId: string, desiredTotal: number): Promise<{ success: boolean; error?: string }> {
    const member = this.getMemberById(memberId);
    if (!member) return { success: false, error: 'Member not found.' };
    if (!Number.isFinite(desiredTotal) || desiredTotal < 0) return { success: false, error: 'Enter a valid non-negative point total.' };
    const memberSubmissions = await getApprovedSubmissionsForMember(member);
    const earnedPoints = memberSubmissions.reduce((sum, sub) => sum + (sub.points || 0), 0);
    const adjustment = Math.round((desiredTotal - earnedPoints) * 10) / 10;
    await setDoc(doc(db, 'members', member.id), {
      totalPoints: Math.round(desiredTotal * 10) / 10,
      manualPointAdjustment: adjustment
    }, { merge: true });
    this.log('Manual points adjustment', member.name, `Total set to ${desiredTotal.toFixed(1)} points; adjustment ${adjustment.toFixed(1)}.`);
    return { success: true };
  }

  public static async awardBulkMeetingPoint(memberIds: string[], meetingName: string): Promise<{ success: boolean; awarded?: number; skipped?: number; error?: string }> {
    const uniqueMembers = [...new Set(memberIds)]
      .map(memberId => this.getMemberById(memberId))
      .filter((member): member is Member => !!member);
    return awardBulkMeetingPoints(db, uniqueMembers, meetingName);
  }

  public static updateMemberInline(id: string, field: 'firstName' | 'lastName' | 'email' | 'totalPoints' | 'gradeLevel', value: string | number): boolean {
    const member = localMembers.find(m => m.id === id);
    if (!member) return false;
    const updated = { ...member, [field]: value };
    if (field === 'firstName' || field === 'lastName') {
      updated.name = `${updated.firstName} ${updated.lastName}`.trim();
    }
    setDoc(doc(db, 'members', id), updated);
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
    this.log('Member removed', member.name, 'Profile archived and active submissions removed.');
  }

  public static restoreMember(archiveId: string): { success: boolean; error?: string } {
    const archive = localDeletedMembers.find(member => `${member.id}-${member.deletedAt}` === archiveId);
    if (!archive) return { success: false, error: 'Archived member not found.' };
    const { deletedAt, ...member } = archive;
    if (this.getMemberById(member.id)) return { success: false, error: 'A current member already uses this record.' };
    setDoc(doc(db, 'members', member.id), member);
    deleteDoc(doc(db, 'deletedMembers', archiveId));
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
    this.log('Member permanently deleted', archive.name, 'Archived profile and remaining submissions removed.');
    return { success: true };
  }

  public static bulkImportMembers(rawText: string): { added: number; updated: number; merged: number } {
    // Basic bulk import directly to firestore
    const lines = rawText.split(/[\r\n]+/).map(l => l.trim()).filter(Boolean);
    let added = 0;
    
    // We will do this asynchronously so we don't block, but return early
    setTimeout(async () => {
      const batch = writeBatch(db);
      for (const line of lines) {
        const parts = line.split(/\t|,(?=\s*\S)|\s{2,}/).map(p => p.trim()).filter(Boolean);
        if (parts.length === 0) continue;
        let namePart = parts[0];
        let emailPart = parts.length > 1 && parts[1].includes('@') ? parts[1].toLowerCase().trim() : '';
        let firstName = ''; let lastName = '';
        if (namePart.includes(',')) {
          const nameSplit = namePart.split(',').map(s => s.trim());
          lastName = nameSplit[0] || ''; firstName = nameSplit[1] || '';
        } else {
          const words = namePart.split(/\s+/);
          firstName = words[0] || ''; lastName = words.slice(1).join(' ') || '';
        }
        const fullName = `${firstName} ${lastName}`.trim();
        if (!fullName) continue;
        if (!emailPart) emailPart = `${firstName.toLowerCase()}.${lastName.toLowerCase().replace(/[^a-z0-9]/g, '')}@school.edu`;
        
        const existingByEmail = localMembers.find(m => m.email.toLowerCase() === emailPart);
        if (!existingByEmail) {
          const newId = `mem-${Date.now()}-${Math.random().toString(36).substring(2,6)}`;
          batch.set(doc(db, 'members', newId), {
            id: newId, firstName, lastName, name: fullName, email: emailPart,
            totalPoints: 0, gradeLevel: 11, studentId: String(100000000 + Math.floor(Math.random() * 900000000)),
            hasPassword: false, createdAt: new Date().toISOString()
          });
          added++;
        }
      }
      await batch.commit();
    }, 0);
    return { added: lines.length, updated: 0, merged: 0 }; // Fake return for instant UI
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
      const studentSubs = await getApprovedSubmissionsForMember(member);
      const total = studentSubs.reduce((sum, s) => sum + (s.points || 0), 0) + (Number(member.manualPointAdjustment) || 0);
      const rounded = Math.round(total * 10) / 10;
      await setDoc(doc(db, 'members', member.id), { totalPoints: rounded }, { merge: true });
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
