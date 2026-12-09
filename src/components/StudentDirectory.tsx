import React, { useMemo, useState } from 'react';
import { Search, Users } from 'lucide-react';
import { rankPublicDirectory, type PublicDirectoryEntry } from '../services/publicDirectory';

interface StudentDirectoryProps {
  members: PublicDirectoryEntry[];
  isLoading: boolean;
  error: string | null;
}

export const StudentDirectory: React.FC<StudentDirectoryProps> = ({ members, isLoading, error }) => {
  const [search, setSearch] = useState('');
  const rankedMembers = useMemo(() => rankPublicDirectory(members, search), [members, search]);

  return (
    <section className="space-y-5">
      <header className="rounded-2xl border border-zinc-200 bg-white p-5 sm:p-6">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <div className="mb-2 flex items-center gap-2 text-teal-800">
              <Users className="h-5 w-5" />
              <span className="text-xs font-mono font-semibold uppercase tracking-wide">Student directory</span>
            </div>
            <h2 className="text-xl font-bold text-zinc-900">Club Roster & Rankings</h2>
            <p className="mt-1 text-xs text-zinc-500">Active members ranked by their stored point balance.</p>
          </div>
          <label className="relative block w-full sm:max-w-xs">
            <span className="sr-only">Search students by name</span>
            <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-400" />
            <input
              type="search"
              value={search}
              onChange={event => setSearch(event.target.value)}
              placeholder="Search student name"
              className="min-h-11 w-full rounded-xl border border-zinc-200 bg-zinc-50 pl-9 pr-3 text-sm focus:border-zinc-500 focus:outline-none"
            />
          </label>
        </div>
      </header>

      {error && (
        <div role="alert" className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-950">
          {error}
        </div>
      )}
      {isLoading && members.length === 0 && (
        <p role="status" className="rounded-xl border border-zinc-200 bg-white p-5 text-sm text-zinc-600">
          Loading club roster...
        </p>
      )}
      {!isLoading && !error && members.length === 0 && (
        <p className="rounded-xl border border-zinc-200 bg-white p-5 text-sm text-zinc-600">
          The shared roster is not available right now. Your personal dashboard, transcript, and submissions still work normally.
        </p>
      )}
      {members.length > 0 && rankedMembers.length === 0 && (
        <p className="rounded-xl border border-zinc-200 bg-white p-5 text-sm text-zinc-600">
          No students match that name.
        </p>
      )}
      {rankedMembers.length > 0 && (
        <div className="overflow-hidden rounded-2xl border border-zinc-200 bg-white">
          <div className="hidden grid-cols-[5rem_minmax(0,1fr)_7rem_8rem] gap-3 border-b border-zinc-200 bg-zinc-50 px-5 py-3 text-[11px] font-mono font-semibold uppercase text-zinc-500 sm:grid">
            <span>Rank</span><span>Student</span><span>Grade</span><span className="text-right">Points</span>
          </div>
          <ol aria-label="Student rankings" className="divide-y divide-zinc-100">
            {rankedMembers.map(member => (
              <li key={member.id} className="grid grid-cols-[3.5rem_minmax(0,1fr)_5rem] items-center gap-3 px-4 py-3 sm:grid-cols-[5rem_minmax(0,1fr)_7rem_8rem] sm:px-5">
                <span className="font-mono text-sm font-bold text-teal-800">#{member.rank}</span>
                <span className="min-w-0 truncate text-sm font-semibold text-zinc-900">{member.name}</span>
                <span className="text-xs text-zinc-600 sm:text-sm">{member.gradeLevel ? `Grade ${member.gradeLevel}` : '-'}</span>
                <span className="text-right font-mono text-sm font-semibold text-zinc-800">{member.totalPoints.toFixed(1)}</span>
              </li>
            ))}
          </ol>
        </div>
      )}
      {isLoading && members.length > 0 && (
        <p role="status" className="text-center text-xs text-zinc-500">Refreshing roster...</p>
      )}
    </section>
  );
};
