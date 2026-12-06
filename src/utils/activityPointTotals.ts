import type { EventItem, MeetingPointAward, Member, OldTranscriptEntry, Submission } from '../types';
import { BetaStorage } from '../services/storage';
import { resolveServiceActivityType } from './serviceActivityType';
import { submissionBelongsToMember } from './submissionBelongsToMember';

const BETA_SPECIFIC_POINT_LIMIT = 4;
const NON_BETA_POINT_LIMIT = 36;
const TOTAL_POINT_LIMIT = 40;

export interface ActivityPointTotals {
  betaSpecific: number;
  nonBeta: number;
}

export function getActivityPointTotals(
  member: Member,
  submissions: Submission[],
  meetingPointAwards: MeetingPointAward[],
  events: EventItem[],
  oldTranscriptEntries?: OldTranscriptEntry[]
): ActivityPointTotals {
  const totals: ActivityPointTotals = { betaSpecific: 0, nonBeta: 0 };

  submissions.forEach(submission => {
    if (submission.status !== 'Approved' || submission.category.toLowerCase().startsWith('bonus:')) return;
    if (!submissionBelongsToMember(submission, member)) return;

    const type = resolveServiceActivityType(submission, events);
    if (type === 'BETA' || submission.id.startsWith('officer-')) totals.betaSpecific += submission.points || 0;
    else if (type === 'NONBETA') totals.nonBeta += submission.points || 0;
  });

  const memberAwards = meetingPointAwards
    .filter(award => award.memberId === member.id)
    .reduce((sum, award) => sum + (award.points || 0), 0);

  const oldTranscriptCarryover = (oldTranscriptEntries || BetaStorage.getOldTranscriptEntriesForMember(member.id))
    .filter(entry => entry.memberId === member.id)
    .reduce((sum, entry) => sum + (entry.points || 0), 0);

  totals.betaSpecific += memberAwards;
  totals.betaSpecific += (Number(member.manualPointAdjustment) || 0) - memberAwards;
  totals.betaSpecific += oldTranscriptCarryover;
  // Keep the 40-point overall cap split into 4 Beta-specific and 36 Non-Beta
  // points. Overflow is transferred in either direction instead of being lost.
  const rawBetaSpecific = Math.max(0, totals.betaSpecific);
  const rawNonBeta = Math.max(0, totals.nonBeta);
  const combinedPoints = Math.min(TOTAL_POINT_LIMIT, rawBetaSpecific + rawNonBeta);

  const betaSpecificAfterTransfer = Math.min(
    BETA_SPECIFIC_POINT_LIMIT,
    combinedPoints,
    Math.min(rawBetaSpecific, BETA_SPECIFIC_POINT_LIMIT)
      + Math.max(0, rawNonBeta - NON_BETA_POINT_LIMIT)
  );

  totals.betaSpecific = betaSpecificAfterTransfer;
  totals.nonBeta = Math.min(
    NON_BETA_POINT_LIMIT,
    Math.max(0, combinedPoints - betaSpecificAfterTransfer)
  );

  return totals;
}
