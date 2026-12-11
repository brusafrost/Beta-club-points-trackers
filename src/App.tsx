import React, { useState, useEffect, useCallback } from 'react';
import { AuthSession, Member, Submission, EventItem, Officer, AppConfig, MeetingPointAward, OldTranscriptEntry } from './types';
import { BetaStorage } from './services/storage';
import { Navbar } from './components/Navbar';
import { LoginView } from './components/LoginView';
import { StudentDashboard } from './components/StudentDashboard';
import { SubmissionForm } from './components/SubmissionForm';
import { MemberRoster } from './components/MemberRoster';
import { PointsTrackerMatrix } from './components/PointsTrackerMatrix';
import { DeepDiveCharts } from './components/DeepDiveCharts';
import { OfficerDashboard } from './components/OfficerDashboard';
import { StudentSettingsModal } from './components/StudentSettingsModal';
import { ProofModal } from './components/ProofModal';
import { StudentDirectory } from './components/StudentDirectory';
import type { PublicDirectoryEntry } from './services/publicDirectory';

import { MemberHistoryModal } from './components/MemberHistoryModal';

export default function App() {
  const [session, setSession] = useState<AuthSession | null>(null);
  const [storageError, setStorageError] = useState<string | null>(null);
  const [config, setConfig] = useState<AppConfig>(() => BetaStorage.getConfig());
  const [members, setMembers] = useState<Member[]>([]);
  const [submissions, setSubmissions] = useState<Submission[]>([]);
  const [meetingPointAwards, setMeetingPointAwards] = useState<MeetingPointAward[]>([]);
  const [oldTranscriptEntries, setOldTranscriptEntries] = useState<OldTranscriptEntry[]>([]);
  const [studentDirectory, setStudentDirectory] = useState<PublicDirectoryEntry[]>([]);
  const [isStudentDirectoryLoading, setIsStudentDirectoryLoading] = useState(false);
  const [studentDirectoryError, setStudentDirectoryError] = useState<string | null>(null);
  const [studentHistoryLoadError, setStudentHistoryLoadError] = useState<string | null>(null);
  const [isStudentHistoryLoading, setIsStudentHistoryLoading] = useState(false);
  const [isOfficerAnalyticsDataLoading, setIsOfficerAnalyticsDataLoading] = useState(false);
  const [events, setEvents] = useState<EventItem[]>([]);
  const [officers, setOfficers] = useState<Officer[]>([]);
  const [activeSection, setActiveSection] = useState<string>('dashboard');
  const [selectedProofSub, setSelectedProofSub] = useState<Submission | null>(null);
  const [selectedHistoryMember, setSelectedHistoryMember] = useState<Member | null>(null);
  const [isSelectedHistoryLoading, setIsSelectedHistoryLoading] = useState(false);
  const [isSettingsOpen, setIsSettingsOpen] = useState<boolean>(false);
  

  // Reload all state from BetaStorage
  const refreshAllData = useCallback(() => {
    setConfig(BetaStorage.getConfig());
    setMembers(BetaStorage.getMembers());
    setSubmissions(BetaStorage.getSubmissions());
    setMeetingPointAwards(BetaStorage.getMeetingPointAwards());
    setOldTranscriptEntries(BetaStorage.getOldTranscriptEntries());
    setEvents(BetaStorage.getEvents());
    setOfficers(BetaStorage.getOfficers());
  }, []);

  const loadOfficerHistoryPage = useCallback(
    () => BetaStorage.loadOfficerHistoricalSubmissions(),
    []
  );
  const refreshSessionData = useCallback(async () => {
    if (!session) return;
    try {
      setStudentHistoryLoadError(null);
      await BetaStorage.loadSessionData(session, true);
      refreshAllData();
    } catch (error) {
      setStorageError(error instanceof Error ? error.message : 'Could not refresh data. Please try again.');
    }
  }, [session, refreshAllData]);
  const loadNextStudentHistoryPage = useCallback(async () => {
    if (!session || studentHistoryLoadError) return;
    setIsStudentHistoryLoading(true);
    try {
      await BetaStorage.loadNextStudentHistoryPage(session);
    } catch (error) {
      setStudentHistoryLoadError(error instanceof Error ? error.message : 'Could not load more student history.');
    } finally {
      setIsStudentHistoryLoading(false);
    }
  }, [session, studentHistoryLoadError]);

  const loadOfficerRosterPage = useCallback(async () => {
    const page = await BetaStorage.loadOfficerRosterPage();
    setMembers(BetaStorage.getMembers());
    return page;
  }, []);

  const loadOfficerMemberHistory = useCallback(
    (member: Member) => BetaStorage.loadOfficerMemberHistory(member),
    []
  );

  const openMemberHistory = useCallback(async (member: Member) => {
    setSelectedHistoryMember(member);
    setIsSelectedHistoryLoading(true);
    try {
      await BetaStorage.loadOfficerMemberHistory(member);
      refreshAllData();
    } catch (error) {
      setStorageError(error instanceof Error ? error.message : 'Could not load this member transcript.');
    } finally {
      setIsSelectedHistoryLoading(false);
    }
  }, [refreshAllData]);

  const loadOfficerPending = useCallback(async () => {
    const page = await BetaStorage.loadOfficerPendingSubmissions();
    setSubmissions(BetaStorage.getSubmissions());
    return page;
  }, []);

  const loadOfficerCatalogs = useCallback(async () => {
    await BetaStorage.loadOfficerCatalogs();
    refreshAllData();
  }, [refreshAllData]);

  const loadOfficerAdminPage = useCallback(async (
    collectionName: 'deletedMembers' | 'auditLogs' | 'meetingPointAwards' | 'oldTranscriptEntries'
  ) => {
    const page = await BetaStorage.loadOfficerAdminPage(collectionName);
    refreshAllData();
    return page;
  }, [refreshAllData]);

  useEffect(() => {
    BetaStorage.setOnChange(refreshAllData);
    BetaStorage.setOnStorageError(setStorageError);
  }, [refreshAllData]);
  // Tracker and analytics pages require complete datasets. Load their pages
  // automatically only when an officer opens either section; storage reuses
  // its short-lived session cache when the officer returns.
  useEffect(() => {
    if (!session?.isOfficer || (activeSection !== 'tracker' && activeSection !== 'analytics')) {
      setIsOfficerAnalyticsDataLoading(false);
      return;
    }
    let active = true;
    setIsOfficerAnalyticsDataLoading(true);

    const loadCompleteAnalyticsData = async () => {
      try {
        let rosterPage = await BetaStorage.loadOfficerRosterPage();
        while (active && rosterPage.hasMore) {
          rosterPage = await BetaStorage.loadOfficerRosterPage();
        }

        let historyPage = await BetaStorage.loadOfficerHistoricalSubmissions();
        while (active && historyPage.hasMore) {
          historyPage = await BetaStorage.loadOfficerHistoricalSubmissions();
        }

        let awardsPage = await BetaStorage.loadOfficerAdminPage('meetingPointAwards');
        while (active && awardsPage.hasMore) {
          awardsPage = await BetaStorage.loadOfficerAdminPage('meetingPointAwards');
        }

        await BetaStorage.loadOfficerCatalogs();
        if (active) refreshAllData();
      } catch (error) {
        if (active) {
          setStorageError(error instanceof Error ? error.message : 'Could not load complete tracker data.');
        }
      } finally {
        if (active) setIsOfficerAnalyticsDataLoading(false);
      }
    };

    void loadCompleteAnalyticsData();
    return () => {
      active = false;
    };
  }, [session, activeSection, refreshAllData]);


  useEffect(() => {
    if (!session || session.isOfficer || activeSection !== 'roster') return;
    let active = true;
    setIsStudentDirectoryLoading(true);
    setStudentDirectoryError(null);
    void BetaStorage.loadStudentDirectory()
      .then(entries => { if (active) setStudentDirectory(entries); })
      .catch(error => {
        if (active) setStudentDirectoryError(error instanceof Error ? error.message : 'Could not load the student directory.');
      })
      .finally(() => { if (active) setIsStudentDirectoryLoading(false); });
    return () => { active = false; };
  }, [session, activeSection]);

  const handleLoginSuccess = (newSession: AuthSession) => {
    BetaStorage.setSessionDataScope(newSession);
    setSession(newSession);
    setStudentHistoryLoadError(null);
    setStudentDirectory([]);
    setStudentDirectoryError(null);
    refreshAllData();
    setActiveSection(newSession.isOfficer ? 'officer-dash' : 'dashboard');
    void BetaStorage.loadSessionData(newSession)
      .then(refreshAllData)
      .catch(error => setStorageError(error instanceof Error ? error.message : 'Could not load dashboard data.'));
  };

  const handleLogout = () => {
    BetaStorage.setSessionDataScope(null);
    BetaStorage.clearSession();
    setSession(null);
    setStudentHistoryLoadError(null);
    setStudentDirectory([]);
    setStudentDirectoryError(null);
    setActiveSection('dashboard');
  };

  // Current logged in student profile
  const currentMember = session && !session.isOfficer
    ? members.find(m => m.id === session.memberId) || (session.email ? members.find(m => m.email.toLowerCase().trim() === session.email.toLowerCase().trim()) : undefined) || null
    : null;

  const pendingCount = submissions.filter(s => s.status === 'Pending').length;
  const studentHistoryStatus = currentMember
    ? BetaStorage.getStudentHistoryStatus(currentMember.id)
    : { complete: false, hasMore: false };

  if (!session) {
    return (
      <LoginView
        onLoginSuccess={handleLoginSuccess}
        storageError={storageError}
      />
    );
  }

  return (
    <div className="portal-shell min-h-screen text-zinc-900 flex flex-col selection:bg-zinc-900 selection:text-white">
      
      {/* Outer Container */}
      <div className="flex-1 max-w-7xl w-full mx-auto p-4 sm:p-6 lg:p-8 flex flex-col">
        
        {/* Top Navbar */}
        <Navbar
          session={session}
          config={config}
          activeSection={activeSection}
          onSelectSection={setActiveSection}
          onOpenSettings={() => setIsSettingsOpen(true)}
          
          onLogout={handleLogout}
          pendingCount={pendingCount}
        />

        {storageError && (
          <div role="alert" className="mb-4 flex items-center justify-between gap-3 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-950">
            <span>{storageError}</span>
            <button type="button" onClick={() => setStorageError(null)} className="font-semibold underline">Dismiss</button>
          </div>
        )}

        {/* Main Content Area */}
        <main className="flex-1">
          {session.isOfficer && (activeSection === 'tracker' || activeSection === 'analytics') && isOfficerAnalyticsDataLoading && (
            <div role="status" aria-live="polite" className="mb-4 rounded-xl border border-zinc-200 bg-white px-3 py-2 text-xs text-zinc-600">
              Loading the complete tracker data automatically…
            </div>
          )}
          
          {/* STUDENT DASHBOARD */}
          {activeSection === 'dashboard' && currentMember && (
            <StudentDashboard
              member={currentMember}
              submissions={submissions}
              meetingPointAwards={meetingPointAwards}
              oldTranscriptEntries={oldTranscriptEntries}
              events={events}
              config={config}
              historyComplete={studentHistoryStatus.complete}
              historyHasMore={studentHistoryStatus.hasMore}
              historyLoading={isStudentHistoryLoading}
              historyError={studentHistoryLoadError}
              onLoadNextHistoryPage={loadNextStudentHistoryPage}
              onNavigateToSubmit={() => setActiveSection('submit')}
              onViewProof={setSelectedProofSub}
              onRefreshData={refreshSessionData}
              onDataChanged={refreshAllData}
            />
          )}

          {/* SUBMISSION FORM */}
          {activeSection === 'submit' && currentMember && (
            <SubmissionForm
              member={currentMember}
              events={events}
              officers={officers}
              config={config}
              onSubmitSuccess={() => {
                refreshAllData();
                setActiveSection('dashboard');
              }}
            />
          )}

          {/* MEMBER ROSTER */}
          {session.isOfficer && activeSection === 'roster' && (
            <MemberRoster
              members={members}
              config={config}
              isOfficer={session.isOfficer}
              onRefresh={refreshAllData}
              onViewHistory={openMemberHistory}
              onLoadMore={loadOfficerRosterPage}
            />
          )}
          {!session.isOfficer && activeSection === 'roster' && (
            <StudentDirectory
              members={studentDirectory}
              isLoading={isStudentDirectoryLoading}
              error={studentDirectoryError}
            />
          )}

          {/* FULL POINTS TRACKER MATRIX */}
          {session.isOfficer && activeSection === 'tracker' && (
            <PointsTrackerMatrix
              members={members}
              submissions={submissions}
              events={events}
              meetingPointAwards={meetingPointAwards}
              config={config}
              isOfficer={session.isOfficer}
              viewerMemberId={currentMember?.studentId || currentMember?.email.toLowerCase().trim()}
            />
          )}

          {/* DEEP DIVE ANALYTICS & CHARTS (OFFICERS ONLY) */}
          {activeSection === 'analytics' && session.isOfficer && (
            <DeepDiveCharts
              members={members}
              submissions={submissions}
              events={events}
              config={config}
              currentMember={currentMember}
            />
          )}

          {/* OFFICER DASHBOARD */}
          {activeSection === 'officer-dash' && session.isOfficer && (
            <OfficerDashboard
              members={members}
              submissions={submissions}
              meetingPointAwards={meetingPointAwards}
              events={events}
              officers={officers}
              config={config}
              onRefresh={refreshAllData}
              onViewProof={setSelectedProofSub}
              onViewMemberHistory={openMemberHistory}
              onLoadMemberHistory={loadOfficerMemberHistory}
              onLoadOfficerHistory={loadOfficerHistoryPage}
              onLoadOfficerPending={loadOfficerPending}
              onLoadOfficerRosterPage={loadOfficerRosterPage}
              onLoadOfficerCatalogs={loadOfficerCatalogs}
              onLoadOfficerAdminPage={loadOfficerAdminPage}
            />
          )}

        </main>

        {/* Minimalist Footer */}
        <footer className="mt-8 py-4 px-6 rounded-2xl border border-zinc-200 bg-white text-zinc-500 text-xs">
          <div className="flex flex-col sm:flex-row items-center justify-between gap-3 text-center sm:text-left">
            <div>
              <strong className="text-zinc-900">{config.clubName}</strong> &bull; {config.schoolName} ({config.academicYear})
            </div>
            <div className="flex items-center gap-3 font-mono">
              <span>Cloud Firestore Integrated</span>
              <span>&bull;</span>
              <span>500 Members High-Concurrency Ready</span>
            </div>
          </div>
        </footer>

      </div>

      {/* Modals */}
      {currentMember && (
        <StudentSettingsModal
          member={currentMember}
          isOpen={isSettingsOpen}
          onClose={() => setIsSettingsOpen(false)}
          onProfileUpdated={() => {
            refreshAllData();
          }}
        />
      )}

      {selectedHistoryMember && (
        <MemberHistoryModal
          member={selectedHistoryMember}
          submissions={submissions}
          meetingPointAwards={meetingPointAwards}
          events={events}
          config={config}
          isOpen={Boolean(selectedHistoryMember)}
          isLoading={isSelectedHistoryLoading}
          onClose={() => setSelectedHistoryMember(null)}
          onViewProof={setSelectedProofSub}
        />
      )}

      <ProofModal
        submission={selectedProofSub}
        onClose={() => setSelectedProofSub(null)}
      />

      

    </div>
  );
}
