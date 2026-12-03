import type { OldTranscriptEntry } from '../types';

export function getStudentLifetimePoints(
  storedPoints: number,
  transcriptEntries: OldTranscriptEntry[],
  historyComplete: boolean
): number | null {
  if (!historyComplete) return null;
  const carryover = transcriptEntries.reduce((sum, entry) => sum + (Number(entry.points) || 0), 0);
  return Math.max(0, (Number(storedPoints) || 0) + carryover);
}
