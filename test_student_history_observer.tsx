import React, { useCallback, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { StudentDashboard } from './src/components/StudentDashboard';
import { OfficerDashboard } from './src/components/OfficerDashboard';
import { ToastProvider } from './src/context/ToastContext';
import type { Submission } from './src/types';
import './src/index.css';

declare global {
  interface Window {
    __historyObserverTest?: {
      getRequestCount: () => number;
      getRequestScrollPositions: () => number[];
    };
    __officerDashboardTest?: {
      getPendingRequests: () => number;
      getRosterRequests: () => number;
    };
  }
}

const member = {
  id: 'observer-test-member',
  firstName: 'Test',
  lastName: 'Student',
  name: 'Test Student',
  email: 'observer-test@example.invalid',
  totalPoints: 12
};
const config = {
  pointCap: 40,
  hoursRate: 1,
  betaHoursTarget: 5,
  nonBetaHoursTarget: 35,
  officerCode: '',
  clubName: 'Browser Test',
  academicYear: '2026-2027',
  schoolName: 'Test School'
};
const createSubmissions = (start: number, count: number): Submission[] =>
  Array.from({ length: count }, (_, index) => {
    const number = start + index + 1;
    return {
      id: `observer-history-${number}`,
      studentName: member.name,
      studentId: '900000001',
      studentEmail: member.email,
      category: `History record ${number}`,
      activityType: 'BETA',
      hours: 1,
      points: 1,
      date: '2026-12-01',
      assignedTo: 'Officer',
      proofUrl: '',
      status: 'Approved',
      timestamp: new Date(Date.UTC(2026, 11, number)).toISOString()
    };
  });

function StudentHistoryObserverFixture(): React.JSX.Element {
  const [submissions, setSubmissions] = useState(() => createSubmissions(0, 10));
  const [historyHasMore, setHistoryHasMore] = useState(true);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [requestCount, setRequestCount] = useState(0);
  const [requestScrollPositions, setRequestScrollPositions] = useState<number[]>([]);

  window.__historyObserverTest = {
    getRequestCount: () => requestCount,
    getRequestScrollPositions: () => requestScrollPositions
  };

  const loadNextPage = async (): Promise<void> => {
    const nextRequest = requestCount + 1;
    setRequestCount(nextRequest);
    setRequestScrollPositions(positions => [...positions, window.scrollY]);
    setHistoryLoading(true);
    await new Promise(resolve => window.setTimeout(resolve, 60));
    if (new URLSearchParams(window.location.search).get('mode') === 'error') {
      setHistoryError('Test history request failed.');
      setHistoryLoading(false);
      return;
    }
    const start = 10 + (nextRequest - 1) * 10;
    const count = nextRequest === 2 ? 3 : 10;
    const nextRows = createSubmissions(start, count);
    setSubmissions(current => {
      const byId = new Map(current.map(submission => [submission.id, submission]));
      nextRows.forEach(submission => byId.set(submission.id, submission));
      return [...byId.values()];
    });
    const hasMore = nextRequest < 2;
    setHistoryHasMore(hasMore);
    setHistoryLoading(false);
  };

  return (
    <StudentDashboard
      member={member}
      submissions={submissions}
      meetingPointAwards={[]}
      oldTranscriptEntries={[]}
      events={[]}
      config={config}
      historyComplete={!historyHasMore && !historyError}
      historyHasMore={historyHasMore}
      historyLoading={historyLoading}
      historyError={historyError}
      onLoadNextHistoryPage={loadNextPage}
      onNavigateToSubmit={() => undefined}
      onViewProof={() => undefined}
      onRefreshData={async () => undefined}
    />
  );
}

function OfficerDashboardInitialLoadFixture(): React.JSX.Element {
  const [pendingRequests, setPendingRequests] = useState(0);
  const [rosterRequests, setRosterRequests] = useState(0);
  const mode = new URLSearchParams(window.location.search).get('mode');
  window.__officerDashboardTest = {
    getPendingRequests: () => pendingRequests,
    getRosterRequests: () => rosterRequests
  };
  const delayedResult = useCallback((): Promise<void> => new Promise((resolve, reject) => {
    window.setTimeout(() => {
      if (mode === 'error') {
        reject(Object.assign(new Error('The test database is unavailable.'), { code: 'unavailable' }));
        return;
      }
      resolve();
    }, 250);
  }), [mode]);
  const loadPending = useCallback(async (): Promise<{ hasMore: boolean; loaded: number }> => {
    setPendingRequests(count => count + 1);
    await delayedResult();
    return { hasMore: false, loaded: 0 };
  }, [delayedResult]);
  const loadRoster = useCallback(async (): Promise<{ members: []; hasMore: boolean }> => {
    setRosterRequests(count => count + 1);
    await delayedResult();
    return { members: [], hasMore: false };
  }, [delayedResult]);
  return (
    <ToastProvider>
      <OfficerDashboard
        members={[]}
        submissions={[]}
        meetingPointAwards={[]}
        events={[]}
        officers={[]}
        config={{ pointCap: 40, hoursRate: 1, betaHoursTarget: 5, nonBetaHoursTarget: 35, officerCode: '', clubName: 'Test Club', academicYear: '2026-2027', schoolName: 'Test School' }}
        onRefresh={() => undefined}
        onViewProof={() => undefined}
        onLoadOfficerHistory={async () => ({ hasMore: false, loaded: 0 })}
        onLoadOfficerPending={loadPending}
        onLoadOfficerRosterPage={loadRoster}
        onLoadOfficerCatalogs={async () => undefined}
        onLoadOfficerAdminPage={async () => ({ hasMore: false, loaded: 0 })}
      />
    </ToastProvider>
  );
}

if (new URLSearchParams(window.location.search).get('view') === 'officer') {
  createRoot(document.getElementById('root')!).render(<OfficerDashboardInitialLoadFixture />);
} else {
  createRoot(document.getElementById('root')!).render(<StudentHistoryObserverFixture />);
}
