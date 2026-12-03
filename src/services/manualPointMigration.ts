import { collection, doc, documentId, getDocs, limit, orderBy, query, startAfter, where, writeBatch, type Firestore } from 'firebase/firestore';
import type { EventItem, Submission } from '../types';
import { getSessionReadBudget, trackedGetDoc, trackedGetDocs } from './firestoreReadBudget';

const LEGACY_MANUAL_EVENT_DESCRIPTIONS = new Set([
  'Officer-entered point event',
  'Meeting point awards'
]);
const MAX_MIGRATION_PAGE = 19;

export async function migrateLegacyManualPoints(
  database: Firestore,
  migrationId = 'manual-points-beta-v1'
): Promise<{ success: boolean; migrated: number; removedEvents: number; error?: string }> {
  const markerRef = doc(database, 'appMigrations', migrationId);
  try {
    const markerSnapshot = await trackedGetDoc(markerRef, {
      file: 'manualPointMigration.ts',
      functionName: 'migrateLegacyManualPoints',
      collection: 'appMigrations',
      maximum: 1
    });
    const marker = markerSnapshot.data();
    if (marker?.completedAt) {
      return { success: true, migrated: 0, removedEvents: 0 };
    }

    const savedLegacyEventTypes = marker?.legacyEventTypes;
    const hasSavedEventTypes = !!savedLegacyEventTypes
      && typeof savedLegacyEventTypes === 'object'
      && !Array.isArray(savedLegacyEventTypes);
    let legacyEventTypes = new Map<string, EventItem['type']>(
      hasSavedEventTypes
        ? Object.entries(savedLegacyEventTypes) as Array<[string, EventItem['type']]>
        : []
    );
    let legacyEvents: Array<{ id: string; event: EventItem }> = [];
    if (!hasSavedEventTypes) {
      const eventLimit = Math.min(MAX_MIGRATION_PAGE, Math.floor((getSessionReadBudget().remaining - 1) / 2));
      if (eventLimit < 1) return { success: false, migrated: 0, removedEvents: 0, error: 'The per-tab read budget is too low to continue the manual migration.' };
      const eventSnapshot = await trackedGetDocs(query(
        collection(database, 'events'),
        where('description', 'in', [...LEGACY_MANUAL_EVENT_DESCRIPTIONS]),
        limit(eventLimit)
      ), {
        file: 'manualPointMigration.ts',
        functionName: 'migrateLegacyManualPoints',
        collection: 'events',
        maximum: eventLimit
      });
      if (eventSnapshot.size === eventLimit) {
        return { success: false, migrated: 0, removedEvents: 0, error: 'Too many legacy event categories to migrate in one bounded operation.' };
      }
      legacyEvents = eventSnapshot.docs.map(document => ({ id: document.id, event: document.data() as EventItem }));
      legacyEventTypes = new Map(legacyEvents.map(({ event }) => [event.name.trim().toLowerCase(), event.type]));
    }

    const submissionLimit = Math.min(MAX_MIGRATION_PAGE, getSessionReadBudget().remaining);
    if (submissionLimit < 1) return { success: false, migrated: 0, removedEvents: 0, error: 'The per-tab read budget is exhausted. Continue this migration in a new tab session.' };
    let submissionsQuery = query(
      collection(database, 'submissions'),
      orderBy(documentId()),
      limit(submissionLimit)
    );
    if (typeof marker?.lastSubmissionId === 'string') {
      submissionsQuery = query(submissionsQuery, startAfter(marker.lastSubmissionId));
    }
    const submissionSnapshot = await trackedGetDocs(submissionsQuery, {
      file: 'manualPointMigration.ts',
      functionName: 'migrateLegacyManualPoints',
      collection: 'submissions',
      maximum: submissionLimit
    });
    const manualSubmissions: Array<{ id: string; submission: Submission }> = [];
    const submissionsToClassify: Array<{ id: string; type: EventItem['type'] }> = [];

    submissionSnapshot.docs.forEach(document => {
      const submission = document.data() as Submission;
      if (document.id.startsWith('officer-')) {
        if (submission.activityType !== 'BETA') manualSubmissions.push({ id: document.id, submission });
        return;
      }

      if (!submission.activityType) {
        const type = legacyEventTypes.get(submission.category.trim().toLowerCase());
        if (type) submissionsToClassify.push({ id: document.id, type });
      }
    });

    const batch = writeBatch(database);
    manualSubmissions.forEach(({ id }) => {
      batch.update(doc(database, 'submissions', id), { activityType: 'BETA' });
    });
    submissionsToClassify.forEach(({ id, type }) => {
      batch.update(doc(database, 'submissions', id), { activityType: type });
    });
    legacyEvents.forEach(({ id }) => batch.delete(doc(database, 'events', id)));
    await batch.commit();

    const hasMoreSubmissions = submissionSnapshot.size === submissionLimit;
    const lastSubmissionId = submissionSnapshot.docs.at(-1)?.id || marker?.lastSubmissionId || null;
    const markerBatch = writeBatch(database);
    markerBatch.set(markerRef, {
      id: migrationId,
      ...(hasMoreSubmissions ? { lastSubmissionId } : { completedAt: new Date().toISOString() }),
      legacyEventTypes: Object.fromEntries(legacyEventTypes),
      migratedManualEntries: Number(marker?.migratedManualEntries || 0) + manualSubmissions.length,
      removedLegacyEvents: Number(marker?.removedLegacyEvents || 0) + legacyEvents.length
    }, { merge: true });
    await markerBatch.commit();

    return {
      success: true,
      migrated: manualSubmissions.length,
      removedEvents: legacyEvents.length
    };
  } catch (error) {
    return {
      success: false,
      migrated: 0,
      removedEvents: 0,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}
