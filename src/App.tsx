import React, { useState, useEffect, useCallback, useRef } from 'react';
import { AuthSession, Member, Submission, EventItem, Officer, AppConfig, MeetingPointAward } from './types';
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

import { MemberHistoryModal } from './components/MemberHistoryModal';

function studentDirectoryErrorMessage(error: unknown): string {
  const code = error && typeof error === 'object' && 'code' in error
    ? String(error.code)
    : '';
  if (code === 'resource-exhausted') {
    return 'Firestore is temporarily out of capacity. Your dashboard is still available; please try loading more students later.';
  }
  if (code === 'unavailable' || code === 'deadline-exceeded') {
    return 'The student directory is temporarily unavailable. Check your connection and try again.';
  }
  return 'Could not load the student directory. Please try again.';
}

export default function App() {
  const [session, setSession] = useState<AuthSession | null>(null);
  const [storageError, setStorageError] = useState<string | null>(null);
  const [config, setConfig] = useState<AppConfig>(() => {
    BetaStorage.initialize();
    return BetaStorage.getConfig();
  });
  const [members, setMembers] = useState<Member[]>([]);
  const [submissions, setSubmissions] = useState<Submission[]>([]);
  const [meetingPointAwards, setMeetingPointAwards] = useState<MeetingPointAward[]>([]);
  const [events, setEvents] = useState<EventItem[]>([]);
  const [officers, setOfficers] = useState<Officer[]>([]);
  const [studentMatrixData, setStudentMatrixData] = useState<{ members: Member[]; hasMore: boolean } | null>(null);
  const [isLoadingStudentMatrix, setIsLoadingStudentMatrix] = useState(false);
  const [studentMatrixError, setStudentMatrixError] = useState<string | null>(null);
  const studentMatrixRequestActive = useRef(false);

  const [activeSection, setActiveSection] = useState<string>('dashboard');
  const [selectedProofSub, setSelectedProofSub] = useState<Submission | null>(null);
  const [selectedHistoryMember, setSelectedHistoryMember] = useState<Member | null>(null);
  const [isSettingsOpen, setIsSettingsOpen] = useState<boolean>(false);
  

  // Reload all state from BetaStorage
  const refreshAllData = useCallback(() => {
    setConfig(BetaStorage.getConfig());
    setMembers(BetaStorage.getMembers());
    setSubmissions(BetaStorage.getSubmissions());
    setMeetingPointAwards(BetaStorage.getMeetingPointAwards());
    setEvents(BetaStorage.getEvents());
    setOfficers(BetaStorage.getOfficers());
  }, []);

  const loadOfficerHistoryPage = useCallback(
    () => BetaStorage.loadOfficerHistoricalSubmissions(),
    []
  );
  const loadAllOfficerHistory = useCallback(async () => {
    let hasMore = true;
    while (hasMore) {
      const page = await BetaStorage.loadOfficerHistoricalSubmissions();
      hasMore = page.hasMore;
    }
  }, []);

  useEffect(() => {
    if (
      session?.isOfficer
      && (activeSection === 'analytics' || activeSection === 'tracker' || selectedHistoryMember)
    ) {
      void loadAllOfficerHistory().catch(() => undefined);
    }
  }, [session?.isOfficer, activeSection, selectedHistoryMember, loadAllOfficerHistory]);

  const loadStudentMatrix = useCallback(() => {
    if (studentMatrixRequestActive.current || studentMatrixData?.hasMore === false) return;
    studentMatrixRequestActive.current = true;
    setIsLoadingStudentMatrix(true);
    setStudentMatrixError(null);
    void BetaStorage.loadStudentMatrixData()
      .then(page => setStudentMatrixData(current => ({
        members: [...(current?.members || []), ...page.members],
        hasMore: page.hasMore
      })))
      .catch(error => {
        console.error('Could not load student directory page:', error);
        setStudentMatrixError(studentDirectoryErrorMessage(error));
      })
      .finally(() => {
        studentMatrixRequestActive.current = false;
        setIsLoadingStudentMatrix(false);
      });
  }, [studentMatrixData?.hasMore]);


  // Initialize app
  useEffect(() => {
    (async () => {
      BetaStorage.setOnChange(refreshAllData);
      BetaStorage.setOnStorageError(setStorageError);
      await BetaStorage.initialize();
      refreshAllData();
      const savedSession = BetaStorage.getSession();
      if (savedSession) {
        BetaStorage.setSessionDataScope(savedSession);
        setSession(savedSession);
        setActiveSection(savedSession.isOfficer ? 'officer-dash' : 'dashboard');
      }
    })();
  }, [refreshAllData]);


  const handleLoginSuccess = (newSession: AuthSession) => {
    BetaStorage.setSessionDataScope(newSession);
    setStudentMatrixData(null);
    setStudentMatrixError(null);
    studentMatrixRequestActive.current = false;
    setSession(newSession);
    refreshAllData();
    setActiveSection(newSession.isOfficer ? 'officer-dash' : 'dashboard');
  };

  const handleLogout = () => {
    BetaStorage.setSessionDataScope(null);
    setStudentMatrixData(null);
    setStudentMatrixError(null);
    studentMatrixRequestActive.current = false;
    BetaStorage.clearSession();
    setSession(null);
    setActiveSection('dashboard');
  };

  // Current logged in student profile
  const currentMember = session && !session.isOfficer
    ? members.find(m => m.id === session.memberId) || (session.email ? members.find(m => m.email.toLowerCase().trim() === session.email.toLowerCase().trim()) : undefined) || null
    : null;

  const pendingCount = submissions.filter(s => s.status === 'Pending').length;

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
          
          {/* STUDENT DASHBOARD */}
          {activeSection === 'dashboard' && currentMember && (
            <StudentDashboard
              member={currentMember}
              submissions={submissions}
              meetingPointAwards={meetingPointAwards}
              events={events}
              config={config}
              studentMatrixData={studentMatrixData}
              isLoadingStudentMatrix={isLoadingStudentMatrix}
              studentMatrixError={studentMatrixError}
              onLoadStudentMatrix={loadStudentMatrix}
              onNavigateToSubmit={() => setActiveSection('submit')}
              onViewProof={setSelectedProofSub}
              onRefreshData={refreshAllData}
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
          {activeSection === 'roster' && (
            <MemberRoster
              members={members}
              config={config}
              isOfficer={session.isOfficer}
              onRefresh={refreshAllData}
              onViewHistory={setSelectedHistoryMember}
            />
          )}

          {/* FULL POINTS TRACKER MATRIX */}
          {activeSection === 'tracker' && (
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
              onViewMemberHistory={setSelectedHistoryMember}
              onLoadOfficerHistory={loadOfficerHistoryPage}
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
