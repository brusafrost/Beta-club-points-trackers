import React, { useState, useMemo, useEffect, useRef } from 'react';
import { Member, Submission, EventItem, Officer, AppConfig, MeetingPointAward, ServiceActivityType } from '../types';
import { BetaStorage } from '../services/storage';
import { getSessionReadBudget, resetSessionReadBudget } from '../services/firestoreReadBudget';
import { getUniqueMembers } from '../utils/memberDeduplicator';
import { formatDate, formatDateTime, formatFriendlyTimestamp } from '../utils/dateFormatter';
import { submissionBelongsToMember } from '../utils/submissionBelongsToMember';
import { resolveServiceActivityType } from '../utils/serviceActivityType';
import { parseBulkPointEntries } from '../utils/bulkPointEntryParser';
import { parseOldTranscriptImportText } from '../utils/oldTranscriptImportParser';
import { ProofImageStore } from '../services/imageStore';
import { useToast } from '../context/ToastContext';
import {
  CheckCircle2,
  XCircle,
  Clock,
  Award,
  Plus,
  Trash2,
  Settings,
  Download,
  Search,
  AlertCircle,
  FileText,
  CheckCheck,
  Sparkles,
  Archive,
  ArchiveRestore,
  History,
  MessageSquare,
  Send,
  Eye,
  Calendar,
  User,
  ShieldCheck,
  ArrowRight,
  Filter,
  UserCheck,
  Check,
  ChevronRight,
  ChevronDown,
  Database,
  HardDrive,
  Save
} from 'lucide-react';
import { AllStudentsMatrix } from './AllStudentsMatrix';
import { MemberRoster } from './MemberRoster';

function describeOfficerReadError(error: unknown): string {
  const code = error && typeof error === 'object' && 'code' in error
    ? String(error.code)
    : '';
  const message = error instanceof Error ? error.message : 'Could not load officer records.';
  return code ? `Firestore error (${code}): ${message}` : message;
}

interface OfficerDashboardProps {
  members: Member[];
  submissions: Submission[];
  meetingPointAwards: MeetingPointAward[];
  events: EventItem[];
  officers: Officer[];
  config: AppConfig;
  onRefresh: () => void;
  onViewProof: (sub: Submission) => void;
  onViewMemberHistory?: (member: Member) => void;
  onLoadOfficerHistory: () => Promise<{ hasMore: boolean; loaded: number }>;
  onLoadOfficerPending: (force?: boolean) => Promise<{ hasMore: boolean; loaded: number }>;
  onLoadOfficerRosterPage: () => Promise<{ members: Member[]; hasMore: boolean }>;
  onLoadOfficerCatalogs: () => Promise<void>;
  onLoadOfficerAdminPage: (collectionName: 'deletedMembers' | 'auditLogs' | 'meetingPointAwards' | 'oldTranscriptEntries') => Promise<{ hasMore: boolean; loaded: number }>;
}

export const OfficerDashboard: React.FC<OfficerDashboardProps> = ({
  members,
  submissions,
  meetingPointAwards,
  events,
  officers,
  config,
  onRefresh,
  onViewProof,
  onViewMemberHistory,
  onLoadOfficerHistory,
  onLoadOfficerPending,
  onLoadOfficerRosterPage,
  onLoadOfficerCatalogs,
  onLoadOfficerAdminPage
}) => {
  const { showToast } = useToast();
  // 4-tab layout: Inbox, Student History & Transcripts, Tools/Bonus, Settings
  const [activeTab, setActiveTab] = useState<'inbox' | 'history' | 'tools' | 'settings' | 'students' | 'roster' | 'deleted' | 'audit'>('inbox');

  // Filter within Inbox tab
  const [inboxFilter, setInboxFilter] = useState<'pending' | 'comments' | 'approved' | 'archived' | 'all'>('pending');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [isApproveAllMenuOpen, setIsApproveAllMenuOpen] = useState(false);
  const [areApprovalCatalogsLoaded, setAreApprovalCatalogsLoaded] = useState(false);
  const [isLoadingApprovalCatalogs, setIsLoadingApprovalCatalogs] = useState(false);
  const [isBatchApproving, setIsBatchApproving] = useState(false);

  // Student History Tab state
  const [selectedStudentMemberId, setSelectedStudentMemberId] = useState<string>(members[0]?.id || '');
  const [studentSearchQuery, setStudentSearchQuery] = useState<string>('');
  const [editingMember, setEditingMember] = useState<Member | null>(null);
  const [editMemFirstName, setEditMemFirstName] = useState("");
  const [editMemLastName, setEditMemLastName] = useState("");
  const [editMemEmail, setEditMemEmail] = useState("");
  const [editMemGrade, setEditMemGrade] = useState(11);
  const [editMemPoints, setEditMemPoints] = useState("");
  const [historyStatusFilter, setHistoryStatusFilter] = useState<'ALL' | 'Approved' | 'Pending' | 'Rejected'>('ALL');

  // Inline note editing state
  const [inlineNotes, setInlineNotes] = useState<{ [subId: string]: string }>({});

  // Point Adjustment modal
  const [reviewSub, setReviewSub] = useState<Submission | null>(null);
  const [customPts, setCustomPts] = useState<string>('');
  const [reviewNote, setReviewNote] = useState<string>('');
  const [reviewActivityType, setReviewActivityType] = useState<'BETA' | 'NONBETA' | ''>('');

  // Event creation
  const [newEventName, setNewEventName] = useState<string>('');
  const [newEventType, setNewEventType] = useState<'BETA' | 'NONBETA'>('BETA');
  const [newEventDesc, setNewEventDesc] = useState<string>('');
  const [editingEventId, setEditingEventId] = useState<string | null>(null);
  const [editingEventType, setEditingEventType] = useState<'BETA' | 'NONBETA'>('NONBETA');
  const [editingEventDescription, setEditingEventDescription] = useState<string>('');

  // Officer creation
  const [newOffEmail, setNewOffEmail] = useState<string>('');
  const [newOffTitle, setNewOffTitle] = useState<string>('');

  // Bonus Points
  const [bonusMemberId, setBonusMemberId] = useState<string>(members[0]?.id || '');
  const [bonusPts, setBonusPts] = useState<string>('5.0');
  const [bonusReason, setBonusReason] = useState<string>('');
  const [bonusOverCap, setBonusOverCap] = useState<boolean>(false);
  const [bulkPointsText, setBulkPointsText] = useState<string>('');
  const [isSavingBulkPoints, setIsSavingBulkPoints] = useState<boolean>(false);
  const [meetingPointText, setMeetingPointText] = useState<string>('');
  const [meetingPointLabel, setMeetingPointLabel] = useState<string>('');
  const [excludedMeetingPointMemberIds, setExcludedMeetingPointMemberIds] = useState<Set<string>>(() => new Set());
  const [isAwardingMeetingPoints, setIsAwardingMeetingPoints] = useState<boolean>(false);
  const [oldTranscriptText, setOldTranscriptText] = useState<string>('');
  const [oldTranscriptYear, setOldTranscriptYear] = useState<string>('2024-2025');
  const [isImportingOldTranscript, setIsImportingOldTranscript] = useState<boolean>(false);

  // Settings
  const [editRate, setEditRate] = useState<string>(String(config.hoursRate || 1.0));
  const [editBetaHoursTarget, setEditBetaHoursTarget] = useState<string>(String(config.betaHoursTarget ?? 5));
  const [editNonBetaHoursTarget, setEditNonBetaHoursTarget] = useState<string>(String(config.nonBetaHoursTarget ?? 35));
  const [editCode, setEditCode] = useState<string>(config.officerCode || 'beta4216');
  const [editClubName, setEditClubName] = useState<string>(config.clubName || 'National Beta Club');
  const [editSchoolName, setEditSchoolName] = useState<string>(config.schoolName || 'Grayson High School');

  // Storage Stats
  const [storageEstimate, setStorageEstimate] = useState<{ usageMB: string; quotaMB: string; percent: string }>({
    usageMB: '< 1 MB',
    quotaMB: 'IndexedDB',
    percent: '< 1%'
  });

  useEffect(() => {
    ProofImageStore.getStorageEstimate().then(setStorageEstimate);
  }, []);

  const [pendingHasMore, setPendingHasMore] = useState(true);
  const [historyHasMore, setHistoryHasMore] = useState(true);
  const [rosterHasMore, setRosterHasMore] = useState(true);
  const [awardsHaveMore, setAwardsHaveMore] = useState(true);
  const historySupportStarted = useRef(false);
  const loadPendingPage = async (force = false) => {
    const page = await onLoadOfficerPending(force);
    setPendingHasMore(page.hasMore);
  };
  const loadHistoryPage = async () => {
    const page = await onLoadOfficerHistory();
    setHistoryHasMore(page.hasMore);
  };
  const loadRosterPage = async () => {
    const page = await onLoadOfficerRosterPage();
    setRosterHasMore(page.hasMore);
  };
  const loadAwardsPage = async () => {
    const page = await onLoadOfficerAdminPage('meetingPointAwards');
    setAwardsHaveMore(page.hasMore);
  };

  const [readError, setReadError] = useState<string | null>(null);
  const [isInitialDashboardLoading, setIsInitialDashboardLoading] = useState(true);
  const runReadAction = async (action: () => Promise<unknown>) => {
    setReadError(null);
    try {
      await action();
    } catch (error) {
      setReadError(describeOfficerReadError(error));
    }
  };

  useEffect(() => {
    let active = true;
    setIsInitialDashboardLoading(true);
    setReadError(null);
    // One bounded page per dataset, not an automatic scan of the collection.
    void Promise.allSettled([
      onLoadOfficerPending().then(page => { if (active) setPendingHasMore(page.hasMore); }),
      onLoadOfficerHistory().then(page => { if (active) setHistoryHasMore(page.hasMore); }),
      onLoadOfficerCatalogs()
    ]).then(results => {
      const failure = results.find(result => result.status === 'rejected');
      if (active && failure?.status === 'rejected') setReadError(describeOfficerReadError(failure.reason));
    }).finally(() => { if (active) setIsInitialDashboardLoading(false); });
    return () => { active = false; };
  // The dashboard is remounted for each session. Do not restart these reads
  // merely because a parent renders with new callback identities.
  }, []);

  // Open the selector with one page each. Further pages require an explicit click.
  useEffect(() => {
    if (activeTab !== 'history' || historySupportStarted.current) return;
    historySupportStarted.current = true;
    void Promise.allSettled([loadRosterPage(), loadAwardsPage()]).then(results => {
      const failure = results.find(result => result.status === 'rejected');
      if (failure?.status === 'rejected') setReadError(describeOfficerReadError(failure.reason));
    });
  }, [activeTab]);

  // Archive and audit pages are fetched only when the matching officer tab opens.
  useEffect(() => {
    const collectionName = activeTab === 'deleted'
      ? 'deletedMembers'
      : activeTab === 'audit'
        ? 'auditLogs'
        : null;
    if (!collectionName) return;
    let active = true;

    const loadCompleteAdminList = async () => {
      try {
        let page = await onLoadOfficerAdminPage(collectionName);
        while (active && page.hasMore) {
          page = await onLoadOfficerAdminPage(collectionName);
        }
      } catch (error) {
        if (active) setReadError(describeOfficerReadError(error));
      }
    };

    void loadCompleteAdminList();
    return () => {
      active = false;
    };
  }, [activeTab, onLoadOfficerAdminPage]);

  // The All Students matrix needs a complete roster for search, totals, and export.
  // Fetch it only when that tab is opened, in the same bounded pages used elsewhere.
  useEffect(() => {
    if (activeTab !== 'students') return;
    let active = true;

    const loadCompleteRoster = async () => {
      setReadError(null);
      try {
        let page = await onLoadOfficerRosterPage();
        while (active && page.hasMore) {
          page = await onLoadOfficerRosterPage();
        }

        // The matrix also calculates event totals from approved/rejected history.
        // Load that after the roster so the 500-read local safeguard prioritizes
        // a complete member list instead of racing two paginated datasets.
        let historyPage = await onLoadOfficerHistory();
        while (active && historyPage.hasMore) {
          historyPage = await onLoadOfficerHistory();
        }
      } catch (error) {
        if (active) setReadError(describeOfficerReadError(error));
      }
    };

    void loadCompleteRoster();
    return () => {
      active = false;
    };
  }, [activeTab, onLoadOfficerRosterPage, onLoadOfficerHistory]);

  const meetingPointPreview = useMemo(() => {
    const membersByStudentId = new Map<string, Member[]>();
    members.forEach(member => {
      const studentId = (member.studentId || '').trim();
      if (!studentId) return;
      membersByStudentId.set(studentId, [...(membersByStudentId.get(studentId) || []), member]);
    });

    const seen = new Set<string>();
    const matched: Member[] = [];
    const unmatched: string[] = [];
    const ambiguous: string[] = [];
    let invalid = 0;
    let duplicates = 0;

    const values = meetingPointText.split(/[\r\n\t,;]+/).flatMap(cell => {
      const value = cell.trim().replace(/^['"]|['"]$/g, '');
      if (!value || /^(student\s*id|student\s*number|id)$/i.test(value)) return [];
      return value.split(/\s+/);
    });

    values.forEach(value => {
      const studentId = value.trim();
      if (!studentId) return;
      if (!/^\d{9,10}$/.test(studentId)) {
        invalid++;
        return;
      }
      if (seen.has(studentId)) {
        duplicates++;
        return;
      }
      seen.add(studentId);
      const idMatches = membersByStudentId.get(studentId) || [];
      if (idMatches.length > 1) ambiguous.push(studentId);
      else if (idMatches.length === 1) matched.push(idMatches[0]);
      else unmatched.push(studentId);
    });

    return { matched, unmatched, ambiguous, invalid, duplicates };
  }, [members, meetingPointText]);
  const selectedMeetingPointMembers = useMemo(
    () => meetingPointPreview.matched.filter(member => !excludedMeetingPointMemberIds.has(member.id)),
    [meetingPointPreview, excludedMeetingPointMemberIds]
  );
  const oldTranscriptPreview = useMemo(
    () => parseOldTranscriptImportText(oldTranscriptText, oldTranscriptYear),
    [oldTranscriptText, oldTranscriptYear]
  );
  const unlistedSubmissionCategories = useMemo(() => {
    const officialCategories = new Set(events.map(event => event.name.trim().toLowerCase()));
    const categories = new Map<string, { name: string; submissions: number; approvedHours: number }>();
    submissions.forEach(submission => {
      if (submission.hours <= 0 || submission.category.toLowerCase().startsWith('bonus:')) return;
      const name = submission.category.trim();
      const key = name.toLowerCase();
      if (!key || officialCategories.has(key)) return;
      const entry = categories.get(key) || { name, submissions: 0, approvedHours: 0 };
      entry.submissions++;
      if (submission.status === 'Approved') entry.approvedHours += submission.hours || 0;
      categories.set(key, entry);
    });
    return [...categories.values()].sort((a, b) => b.submissions - a.submissions || a.name.localeCompare(b.name));
  }, [events, submissions]);

  // Derived datasets
  const pendingSubs = useMemo(() => submissions.filter(s => s.status === 'Pending'), [submissions]);
  const pendingApprovalCounts = useMemo(() => {
    const counts = { beta: 0, nonBeta: 0, unclassified: 0 };
    pendingSubs.forEach(submission => {
      const activityType = resolveServiceActivityType(submission, events);
      if (activityType === 'BETA') counts.beta += 1;
      else if (activityType === 'NONBETA') counts.nonBeta += 1;
      else counts.unclassified += 1;
    });
    return counts;
  }, [pendingSubs, events]);
  const activeApprovedSubs = useMemo(
    () => submissions.filter(s => s.status === 'Approved' && !s.isArchivedFromQueue),
    [submissions]
  );
  const archivedSubs = useMemo(
    () => submissions.filter(s => s.status === 'Approved' && s.isArchivedFromQueue),
    [submissions]
  );
  const commentSubs = useMemo(
    () => submissions.filter(s => (s.comments && s.comments.trim().length > 0) || !s.proofUrl),
    [submissions]
  );

  // Selected Student for the History Tab
  const selectedStudent = useMemo(() => {
    if (!selectedStudentMemberId && members.length > 0) {
      return members[0];
    }
    return members.find(member => member.id === selectedStudentMemberId) || members[0];
  }, [members, selectedStudentMemberId]);

  // Submissions for the selected student in History Tab
  const selectedStudentSubs = useMemo(() => {
    if (!selectedStudent) return [];
    let list = submissions.filter(submission => submissionBelongsToMember(submission, selectedStudent));
    if (historyStatusFilter !== 'ALL') {
      list = list.filter(s => s.status === historyStatusFilter);
    }
    return list;
  }, [submissions, selectedStudent, historyStatusFilter]);
  const selectedStudentApprovedPoints = submissions
    .filter(submission => submission.status === 'Approved' && selectedStudent && submissionBelongsToMember(submission, selectedStudent))
    .reduce((sum, submission) => sum + (submission.points || 0), 0);
  const selectedStudentMeetingAwards = useMemo(
    () => meetingPointAwards.filter(award => award.memberId === selectedStudent?.id),
    [meetingPointAwards, selectedStudent?.id]
  );
  const selectedStudentMeetingPoints = selectedStudentMeetingAwards.reduce((sum, award) => sum + (award.points || 0), 0);
  const selectedStudentOtherAdjustment = (Number(selectedStudent?.manualPointAdjustment) || 0) - selectedStudentMeetingPoints;
  const unmatchedApprovedSubmissions = useMemo(
    () => submissions.filter(submission => submission.status === 'Approved' && !members.some(member => submissionBelongsToMember(submission, member))),
    [submissions, members]
  );

  // Student Selector Sidebar list - Apply deduplication for safety
  const displayMembers = useMemo(() => getUniqueMembers(members), [members]);

  // Filtered members list for Student Selector in History Tab
  const filteredStudentsList = useMemo(() => {
    if (!studentSearchQuery.trim()) return displayMembers;
    const q = studentSearchQuery.toLowerCase().trim();
    return displayMembers.filter(
      m =>
        m.name.toLowerCase().includes(q) ||
        m.email.toLowerCase().includes(q) ||
        (m.studentId && m.studentId.toLowerCase().includes(q)) ||
        String(m.gradeLevel || '').includes(q)
    );
  }, [displayMembers, studentSearchQuery]);

  // Filtered Inbox List
  const filteredInbox = useMemo(() => {
    let list: Submission[] = [];

    if (inboxFilter === 'pending') {
      list = pendingSubs;
    } else if (inboxFilter === 'comments') {
      list = commentSubs;
    } else if (inboxFilter === 'approved') {
      list = activeApprovedSubs;
    } else if (inboxFilter === 'archived') {
      list = archivedSubs;
    } else {
      list = [...submissions];
    }

    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase().trim();
      list = list.filter(
        s =>
          s.studentName.toLowerCase().includes(q) ||
          s.studentEmail.toLowerCase().includes(q) ||
          s.category.toLowerCase().includes(q) ||
          (s.comments && s.comments.toLowerCase().includes(q)) ||
          (s.officerNotes && s.officerNotes.toLowerCase().includes(q))
      );
    }

    return list;
  }, [submissions, inboxFilter, searchQuery, pendingSubs, commentSubs, activeApprovedSubs, archivedSubs]);

  // Actions
  const openReviewModal = (submission: Submission) => {
    setReviewSub(submission);
    setCustomPts(String(submission.points));
    setReviewNote(submission.officerNotes || '');
    setReviewActivityType(resolveServiceActivityType(submission, events) || '');
  };

  const handleQuickApprove = (sub: Submission) => {
    openReviewModal(sub);
  };

  const handleEditMemberSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingMember) return;
    const firstName = editMemFirstName.trim();
    const lastName = editMemLastName.trim();
    const email = editMemEmail.toLowerCase().trim();
    const points = Number(editMemPoints);
    if (!firstName || !lastName || !Number.isFinite(points) || points < 0) {
      showToast({ title: 'Invalid Member Details', message: 'Enter a name and a valid non-negative point total.', type: 'error' });
      return;
    }

    const pointsResult = await BetaStorage.setMemberTotalPoints(editingMember.id, points);
    if (!pointsResult.success) {
      showToast({ title: 'Points Not Saved', message: pointsResult.error || 'Unable to save point total.', type: 'error' });
      return;
    }
    const profileResult = await BetaStorage.updateProfile(editingMember.id, firstName, lastName, email, editMemGrade);
    if (!profileResult.success) {
      showToast({ title: 'Profile Not Saved', message: profileResult.error || 'Unable to save profile.', type: 'error' });
      return;
    }
    showToast({ title: 'Member Updated', message: `Profile and points updated for ${firstName} ${lastName}.`, type: 'success' });
    setEditingMember(null);
    onRefresh();
  };

  const handleRemoveSubmission = async (sub: Submission) => {
    const result = sub.status === 'Approved'
      ? await BetaStorage.archiveApprovedSubmissions([sub.id])
      : await BetaStorage.deleteSubmission(sub.id);
    if (!result.success) {
      showToast({
        title: 'Could Not Remove Submission',
        message: result.error || 'The submission was not changed. Please retry.',
        type: 'error'
      });
      return;
    }
    showToast({
      title: 'Removed',
      message: sub.status === 'Approved'
        ? 'Item archived and removed from queue. Points kept.'
        : 'Item permanently deleted from queue.',
      type: 'info'
    });
    onRefresh();
  };

  const handleToggleApproveAllMenu = async () => {
    if (isApproveAllMenuOpen) {
      setIsApproveAllMenuOpen(false);
      return;
    }
    if (areApprovalCatalogsLoaded) {
      setIsApproveAllMenuOpen(true);
      return;
    }

    setIsLoadingApprovalCatalogs(true);
    try {
      await onLoadOfficerCatalogs();
      setAreApprovalCatalogsLoaded(true);
      setIsApproveAllMenuOpen(true);
    } catch (error) {
      showToast({
        title: 'Could Not Load Approval Categories',
        message: error instanceof Error ? error.message : 'The Beta and Non-Beta categories could not be loaded. No submissions were changed.',
        type: 'error'
      });
    } finally {
      setIsLoadingApprovalCatalogs(false);
    }
  };

  const handleApproveAllPending = async (activityType: ServiceActivityType) => {
    const count = activityType === 'BETA' ? pendingApprovalCounts.beta : pendingApprovalCounts.nonBeta;
    const typeLabel = activityType === 'BETA' ? 'Beta-specific' : 'Non-Beta';
    if (count === 0) {
      showToast({ title: 'Nothing to Approve', message: `There are no pending ${typeLabel} submissions in the loaded queue.`, type: 'info' });
      return;
    }
    const confirmed = window.confirm(
      `Approve all ${count} pending ${typeLabel} submissions? Other types and unclassified submissions will remain pending. The batch will stop before using the 50-read safety reserve.`
    );
    if (!confirmed) return;

    setIsBatchApproving(true);
    try {
      const res = await BetaStorage.batchApproveAllPending(activityType);
      if (!res.success) {
        showToast({
          title: res.error?.includes('read budget') ? 'Approval Paused to Protect Read Budget' : 'Batch Approval Failed',
          message: res.error || 'No submissions were approved.',
          type: 'error'
        });
        return;
      }
      showToast({
        title: 'Batch Approval Complete',
        message: `Approved ${res.count} ${typeLabel} submissions${res.capped ? `; ${res.capped} had points capped` : ''}${res.skipped ? `; ${res.skipped} unmatched or changed submissions remain pending` : ''}. Other activity types were not touched.`,
        type: res.skipped || res.capped ? 'warning' : 'success'
      });
      setIsApproveAllMenuOpen(false);
      onRefresh();
    } finally {
      setIsBatchApproving(false);
    }
  };
  const handleRejectAllPending = async () => {
    if (pendingSubs.length === 0) {
      showToast({ title: 'Notice', message: 'No pending submissions in queue.', type: 'info' });
      return;
    }
    const note = window.prompt('Enter the feedback that should be sent with these rejections:');
    if (note === null) return;
    const res = await BetaStorage.batchRejectAllPending(note);
    if (!res.success) {
      showToast({ title: 'Bulk Rejection Failed', message: res.error || 'Pending submissions were not changed.', type: 'error' });
      return;
    }
    showToast({ title: 'Bulk Rejection Complete', message: `Rejected ${res.count} pending submissions with feedback.`, type: 'success' });
    onRefresh();
  };

  const handleClearApprovedQueue = async () => {
    if (activeApprovedSubs.length === 0) {
      showToast({ title: 'Notice', message: 'No active approved submissions to archive.', type: 'info' });
      return;
    }
    const res = await BetaStorage.archiveApprovedSubmissions();
    if (!res.success) {
      showToast({ title: 'Archive Failed', message: res.error || 'Approved submissions were not changed.', type: 'error' });
      return;
    }
    showToast({
      title: 'Queue Archived',
      message: `Moved ${res.count} approved submissions to archive. All points remain intact.`,
      type: 'success'
    });
    onRefresh();
  };

  const handleSaveInlineNote = async (subId: string) => {
    const note = inlineNotes[subId] || '';
    const result = await BetaStorage.updateSubmissionOfficerNotes(subId, note);
    if (!result.success) {
      showToast({ title: 'Feedback Note Not Saved', message: result.error || 'The note was not saved.', type: 'error' });
      return;
    }
    showToast({
      title: 'Feedback Note Saved',
      message: 'Officer review note saved and visible to student.',
      type: 'success'
    });
    onRefresh();
  };

  const handleSaveReviewModal = async () => {
    if (!reviewSub) return;
    const pts = parseFloat(customPts);
    const validPts = isNaN(pts) ? reviewSub.points : pts;
    const activityType = reviewActivityType || resolveServiceActivityType(reviewSub, events);
    if (reviewSub.hours > 0 && !activityType) {
      showToast({ title: 'Service Type Required', message: 'Choose whether these hours count as Beta-specific or Non-Beta before approving.', type: 'error' });
      return;
    }
    const res = await BetaStorage.approveSubmission(reviewSub.id, validPts, reviewNote, activityType || undefined);
    if (res.success) {
      showToast({
        title: 'Submission Approved',
        message: `Approved for ${res.actualPoints.toFixed(1)} points.${res.capMsg || ''}`,
        type: 'success'
      });
      setReviewSub(null);
      onRefresh();
    } else {
      showToast({ title: 'Approval Failed', message: res.error || 'The submission was not approved.', type: 'error' });
    }
  };

  const handleRejectReviewModal = async () => {
    if (!reviewSub) return;
    const res = await BetaStorage.rejectSubmission(reviewSub.id, reviewNote);
    if (res.success) {
      showToast({
        title: 'Submission Rejected',
        message: `Marked submission as rejected for ${reviewSub.studentName}.`,
        type: 'info'
      });
      setReviewSub(null);
      onRefresh();
    } else {
      showToast({ title: 'Rejection Failed', message: res.error || 'The submission was not rejected.', type: 'error' });
    }
  };

  const handleAwardBonus = async (e: React.FormEvent) => {
    e.preventDefault();
    const pts = parseFloat(bonusPts);
    if (isNaN(pts) || pts <= 0) {
      showToast({ title: 'Validation Error', message: 'Please enter a valid positive bonus amount.', type: 'error' });
      return;
    }
    if (!bonusMemberId) {
      showToast({ title: 'Validation Error', message: 'Please select a student.', type: 'error' });
      return;
    }

    const res = await BetaStorage.awardBonusPoints(
      bonusMemberId,
      pts,
      bonusReason || 'Officer Discretionary Bonus',
      bonusOverCap
    );

    if (res.success) {
      const mem = BetaStorage.getMemberById(bonusMemberId);
      showToast({
        title: 'Bonus Points Awarded',
        message: `Credited ${res.actualPoints.toFixed(1)} bonus pts to ${mem?.name || 'student'}.${res.capMsg || ''}`,
        type: 'success'
      });
      setBonusReason('');
      onRefresh();
    } else {
      showToast({ title: 'Bonus Award Failed', message: res.error || 'Could not award points.', type: 'error' });
    }
  };

  const handleBulkPoints = async () => {
    const parsed = parseBulkPointEntries(bulkPointsText);
    let added = 0;
    let skipped = 0;
    let duplicates = 0;
    const failedLines = [...parsed.invalidLines];
    const failureReasons: string[] = [];
    const memberById = new Map<string, Member[]>();
    members.forEach(member => {
      const studentId = (member.studentId || '').trim();
      if (studentId) memberById.set(studentId, [...(memberById.get(studentId) || []), member]);
    });
    const seenInBatch = new Set<string>();

    setIsSavingBulkPoints(true);
    for (const entry of parsed.entries) {
      const normalizedKey = `${entry.studentId}|${entry.eventName.trim().toLowerCase()}|${Number(entry.points).toFixed(1)}`;
      if (seenInBatch.has(normalizedKey)) {
        duplicates++;
        continue;
      }
      seenInBatch.add(normalizedKey);

      const alreadyExists = submissions.some(sub =>
        sub.studentId === entry.studentId &&
        sub.category.trim().toLowerCase() === entry.eventName.trim().toLowerCase() &&
        Number(sub.points || 0) === Number(entry.points) &&
        sub.status !== 'Rejected'
      );
      if (alreadyExists) {
        skipped++;
        continue;
      }

      const matchingMembers = memberById.get(entry.studentId) || [];
      const member = matchingMembers.length === 1 ? matchingMembers[0] : undefined;
      if (!member) {
        failedLines.push({ line: entry.line, raw: entry.raw });
        failureReasons.push(`Line ${entry.line}: student ID is missing or matches multiple roster members.`);
        continue;
      }
      try {
        const result = await BetaStorage.addOfficerPointsEntry(member.id, entry.eventName, entry.points, entry.notes);
        if (result.success) added++;
        else {
          failedLines.push({ line: entry.line, raw: entry.raw });
          failureReasons.push(`Line ${entry.line}: ${result.error || 'save failed.'}`);
        }
      } catch (error) {
        failedLines.push({ line: entry.line, raw: entry.raw });
        failureReasons.push(`Line ${entry.line}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    setIsSavingBulkPoints(false);
    const remainingLines = failedLines.map(item => item.raw).join('\n');
    setBulkPointsText(remainingLines);

    const totalSkipped = skipped + duplicates;
    const summary = `${added} new entries saved${totalSkipped ? `; ${totalSkipped} rows skipped as already matched or duplicates` : ''}${failedLines.length ? `; ${failedLines.length} invalid lines remain in the box.` : '.'}`;
    if (added > 0) onRefresh();
    showToast({
      title: failedLines.length || totalSkipped ? 'Bulk Points Saved with Review' : 'Bulk Points Saved',
      message: summary,
      type: failedLines.length || totalSkipped ? 'warning' : 'success'
    });
  };

  const handleBulkMeetingPointAward = async () => {
    if (!meetingPointLabel.trim() || selectedMeetingPointMembers.length === 0) return;
    const confirmed = window.confirm(`Award 1 point to the ${selectedMeetingPointMembers.length} selected students for "${meetingPointLabel.trim()}"? Students who already received this meeting point will be skipped. The points will count under the Beta-specific master category.`);
    if (!confirmed) return;

    setIsAwardingMeetingPoints(true);
    const result = await BetaStorage.awardBulkMeetingPoint(
      selectedMeetingPointMembers.map(member => member.id),
      meetingPointLabel
    );
    setIsAwardingMeetingPoints(false);

    if (!result.success) {
      showToast({ title: 'Point Award Failed', message: result.error || 'The point award could not be saved.', type: 'error' });
      return;
    }

    const skippedMessage = result.skipped ? ` ${result.skipped} already-awarded students were skipped.` : '';
    showToast({ title: 'Meeting Points Awarded', message: `Added 1 point to ${result.awarded} students.${skippedMessage}`, type: 'success' });
    setMeetingPointText('');
    setMeetingPointLabel('');
    setExcludedMeetingPointMemberIds(new Set());
    onRefresh();
  };

  const handleImportOldTranscript = async () => {
    if (!oldTranscriptText.trim()) {
      showToast({ title: 'Nothing to import', message: 'Paste the previous-year transcript rows before importing.', type: 'warning' });
      return;
    }

    setIsImportingOldTranscript(true);
    try {
      const result = await BetaStorage.importOldTranscriptEntries(oldTranscriptText, oldTranscriptYear);

      if (!result.success) {
        showToast({ title: 'Import Failed', message: result.error || 'Old transcript rows could not be saved.', type: 'error' });
        return;
      }

      if (result.saved === 0 && result.review === 0 && result.duplicate === 0) {
        showToast({ title: 'No new records saved', message: 'The pasted data did not contain any importable transcript rows.', type: 'warning' });
        return;
      }

      const reviewMsg = result.review > 0 ? ` ${result.review} rows are waiting for manual matching.` : '';
      const duplicateMsg = result.duplicate > 0 ? ` ${result.duplicate} duplicates or already-matched rows were skipped.` : '';
      showToast({
        title: 'Old Transcript Imported',
        message: `Saved ${result.saved} carryover records.${reviewMsg}${duplicateMsg}`,
        type: result.review > 0 || result.duplicate > 0 ? 'warning' : 'success'
      });

      if (result.saved > 0) {
        setOldTranscriptText('');
        onRefresh();
      }
    } catch (error) {
      showToast({
        title: 'Import Failed',
        message: error instanceof Error ? error.message : 'Old transcript rows could not be saved.',
        type: 'error'
      });
    } finally {
      setIsImportingOldTranscript(false);
    }
  };

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await BetaStorage.updateConfig({
        pointCap: 40,
        hoursRate: Number(editRate) || 1.0,
        betaHoursTarget: Math.max(0, Number(editBetaHoursTarget) || 0),
        nonBetaHoursTarget: Math.max(0, Number(editNonBetaHoursTarget) || 0),
        officerCode: editCode.trim() || 'beta4216',
        clubName: editClubName.trim() || 'National Beta Club',
        schoolName: editSchoolName.trim() || 'Grayson High School'
      });
      showToast({
        title: 'Configuration Saved',
        message: 'Chapter settings were saved successfully.',
        type: 'success'
      });
      onRefresh();
    } catch (error) {
      showToast({
        title: 'Configuration Not Saved',
        message: error instanceof Error ? error.message : 'Firebase did not confirm the settings update.',
        type: 'error'
      });
    }
  };

  const promoteSubmissionCategory = async (name: string, type: 'BETA' | 'NONBETA') => {
    const normalizedName = name.trim().toLowerCase();
    if (events.some(event => event.name.trim().toLowerCase() === normalizedName)) {
      showToast({ title: 'Category Already Listed', message: 'This category is already in the official event catalog.', type: 'warning' });
      return;
    }
    try {
      await BetaStorage.addEvent({ name: name.trim(), type, description: 'Promoted from student submission categories' });
      showToast({ title: 'Category Added', message: `${name} is now an official ${type === 'BETA' ? 'Beta-specific' : 'Non-Beta'} category. Existing submissions remain unchanged.`, type: 'success' });
      onRefresh();
    } catch (error) {
      showToast({
        title: 'Category Not Added',
        message: error instanceof Error ? error.message : 'Firebase did not confirm the category creation.',
        type: 'error'
      });
    }
  };

  const handleSaveEventCategory = async (event: EventItem) => {
    const result = await BetaStorage.updateEvent(event.id, editingEventType, editingEventDescription);
    if (!result.success) {
      showToast({ title: 'Category Not Updated', message: result.error || 'Unable to update this category.', type: 'error' });
      return;
    }
    showToast({ title: 'Category Updated', message: `Future submissions will use ${editingEventType === 'BETA' ? 'Beta-specific' : 'Non-Beta'}. ${result.preserved || 0} approved records kept their previous classification and points.`, type: 'success' });
    setEditingEventId(null);
    onRefresh();
  };

  const handleDownloadStudentTranscript = (student: Member) => {
    const studentSubs = submissions.filter(submission => submissionBelongsToMember(submission, student));
    const studentAwards = meetingPointAwards.filter(award => award.memberId === student.id);
    const headers = ['Record ID', 'Activity / Adjustment', 'Service Date', 'Hours Logged', 'Points', 'Status', 'Reviewer', 'Student Comment', 'Officer Notes'];
    const rows = studentSubs.map(s => [
      s.id,
      `"${s.category.replace(/"/g, '""')}"`,
      s.date,
      s.hours,
      s.points.toFixed(1),
      s.status,
      `"${(s.assignedTo || 'Officer').replace(/"/g, '""')}"`,
      `"${(s.comments || '').replace(/"/g, '""')}"`,
      `"${(s.officerNotes || '').replace(/"/g, '""')}"`
    ]);
    rows.push(...studentAwards.map(award => [
      award.id,
      `"Meeting credit: ${award.meetingName.replace(/"/g, '""')}"`,
      award.timestamp.slice(0, 10),
      0,
      award.points.toFixed(1),
      'Approved',
      `"${award.awardedBy.replace(/"/g, '""')}"`,
      '""',
      '"Awarded directly to this student"'
    ]));
    const otherManualAdjustment = (Number(student.manualPointAdjustment) || 0) - studentAwards.reduce((sum, award) => sum + (award.points || 0), 0);
    if (Math.abs(otherManualAdjustment) > 0.05) {
      rows.push([
        'manual-adjustment',
        'Other manual point adjustment',
        '',
        0,
        otherManualAdjustment.toFixed(1),
        'Adjusted',
        '"Chapter officer"',
        '""',
        '"Manual point adjustment; not a service submission"'
      ]);
    }

    const csvContent = 'data:text/csv;charset=utf-8,' + [headers.join(','), ...rows.map(e => e.join(','))].join('\n');
    const encodedUri = encodeURI(csvContent);
    const link = document.createElement('a');
    link.setAttribute('href', encodedUri);
    link.setAttribute('download', `${student.name.replace(/\s+/g, '_')}_Official_Transcript.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);

    showToast({
      title: 'Transcript Exported',
      message: `Downloaded official transcript CSV for ${student.name}.`,
      type: 'success'
    });
  };

  const handleExportAllSubmissionsCSV = () => {
    const headers = ['ID', 'Student Name', 'Student Email', 'Category', 'Hours', 'Points', 'Date', 'Status', 'Reviewer', 'Student Comments', 'Officer Notes', 'Timestamp'];
    const rows = submissions.map(s => [
      s.id,
      `"${s.studentName.replace(/"/g, '""')}"`,
      `"${s.studentEmail.replace(/"/g, '""')}"`,
      `"${s.category.replace(/"/g, '""')}"`,
      s.hours,
      s.points.toFixed(1),
      s.date,
      s.status,
      `"${(s.assignedTo || 'Officer').replace(/"/g, '""')}"`,
      `"${(s.comments || '').replace(/"/g, '""')}"`,
      `"${(s.officerNotes || '').replace(/"/g, '""')}"`,
      s.timestamp
    ]);

    const csvContent = 'data:text/csv;charset=utf-8,' + [headers.join(','), ...rows.map(e => e.join(','))].join('\n');
    const encodedUri = encodeURI(csvContent);
    const link = document.createElement('a');
    link.setAttribute('href', encodedUri);
    link.setAttribute('download', `BetaClub_All_Submissions_${new Date().toISOString().split('T')[0]}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);

    showToast({
      title: 'Submissions Exported',
      message: `Exported ${submissions.length} total submission records to CSV.`,
      type: 'success'
    });
  };

  const cap = config.pointCap || 40;

  return (
    <div className="space-y-5 animate-in fade-in duration-200">
      
      {/* Top Banner & Tab Navigation */}
      <div className="bg-white rounded-2xl p-5 sm:p-6 border border-zinc-200 shadow-xs flex flex-col gap-5">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <div className="flex items-center gap-2">
              <span className="px-2.5 py-0.5 rounded-md bg-zinc-900 text-white text-[11px] font-mono font-bold uppercase tracking-wider">
                Officer Portal
              </span>
              <span className="text-xs text-zinc-500 font-mono">
                {config.schoolName} &bull; {members.length} members
              </span>
            </div>
            <h1 className="text-xl sm:text-2xl font-bold tracking-tight mt-2 text-zinc-900">
              Service Hour Approvals & Chapter Management
            </h1>
            <p className="text-xs text-zinc-500 font-mono mt-1">Review submissions, maintain the roster, and keep chapter records current.</p>
          </div>
        </div>

        <div className="grid grid-cols-3 gap-2 max-w-lg">
          <div className="rounded-xl bg-zinc-50 border border-zinc-200 px-3 py-2">
            <div className="text-[10px] uppercase tracking-wide text-zinc-500">Needs review</div>
            <div className="text-lg font-bold text-zinc-900 font-mono">{pendingSubs.length}</div>
          </div>
          <div className="rounded-xl bg-zinc-50 border border-zinc-200 px-3 py-2">
            <div className="text-[10px] uppercase tracking-wide text-zinc-500">Approved</div>
            <div className="text-lg font-bold text-zinc-900 font-mono">{activeApprovedSubs.length}</div>
          </div>
          <div className="rounded-xl bg-zinc-50 border border-zinc-200 px-3 py-2">
            <div className="text-[10px] uppercase tracking-wide text-zinc-500">Events</div>
            <div className="text-lg font-bold text-zinc-900 font-mono">{events.length}</div>
          </div>
        </div>

        <p className="text-xs text-zinc-500">Counts show loaded records. The event catalog loads at most 25 categories.</p>
        {/* Main Tabs */}
        <div className="flex w-full bg-zinc-100 p-1 rounded-xl border border-zinc-200 text-xs font-semibold overflow-x-auto shrink-0">
          <button
            type="button"
            onClick={() => setActiveTab('inbox')}
            className={`px-3.5 py-1.5 rounded-lg transition-all flex items-center gap-1.5 whitespace-nowrap ${
              activeTab === 'inbox'
                ? 'bg-white text-zinc-900 shadow-xs font-bold border border-zinc-200'
                : 'text-zinc-600 hover:text-zinc-900'
            }`}
          >
            <Clock className="w-3.5 h-3.5" />
            <span>Review Queue</span>
            {pendingSubs.length > 0 && (
              <span className="ml-1 px-1.5 py-0.2 bg-zinc-200 text-zinc-900 rounded-full text-[10px] font-mono font-bold">
                {pendingSubs.length}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('history')}
            className={`px-3.5 py-1.5 rounded-lg transition-all flex items-center gap-1.5 whitespace-nowrap ${
              activeTab === 'history'
                ? 'bg-white text-zinc-900 shadow-xs font-bold border border-zinc-200'
                : 'text-zinc-600 hover:text-zinc-900'
            }`}
          >
            <History className="w-3.5 h-3.5" />
            <span>Student History & Transcripts</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('students')}
            className={`px-3.5 py-1.5 rounded-lg transition-all flex items-center gap-1.5 whitespace-nowrap ${
              activeTab === 'students'
                ? 'bg-white text-zinc-900 shadow-xs font-bold border border-zinc-200'
                : 'text-zinc-600 hover:text-zinc-900'
            }`}
          >
            <User className="w-3.5 h-3.5" />
            <span>All Students & Points</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('roster')}
            className={`px-3.5 py-1.5 rounded-lg transition-all flex items-center gap-1.5 whitespace-nowrap ${
              activeTab === 'roster' ? 'bg-white text-zinc-900 shadow-xs font-bold border border-zinc-200' : 'text-zinc-600 hover:text-zinc-900'
            }`}
          >
            <UserCheck className="w-3.5 h-3.5" />
            <span>Roster Management</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('deleted')}
            className={`px-3.5 py-1.5 rounded-lg transition-all flex items-center gap-1.5 whitespace-nowrap ${
              activeTab === 'deleted' ? 'bg-white text-zinc-900 shadow-xs font-bold border border-zinc-200' : 'text-zinc-600 hover:text-zinc-900'
            }`}
          >
            <Archive className="w-3.5 h-3.5" />
            <span>Deleted Members ({BetaStorage.getDeletedMembers().length})</span>
          </button>

          <button type="button" onClick={() => setActiveTab('audit')} className={`px-3.5 py-1.5 rounded-lg transition-all flex items-center gap-1.5 whitespace-nowrap ${activeTab === 'audit' ? 'bg-white text-zinc-900 shadow-xs font-bold border border-zinc-200' : 'text-zinc-600 hover:text-zinc-900'}`}>
            <History className="w-3.5 h-3.5" />
            <span>Audit Log ({BetaStorage.getAuditLogs().length})</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('tools')}
            className={`px-3.5 py-1.5 rounded-lg transition-all flex items-center gap-1.5 whitespace-nowrap ${
              activeTab === 'tools'
                ? 'bg-white text-zinc-900 shadow-xs font-bold border border-zinc-200'
                : 'text-zinc-600 hover:text-zinc-900'
            }`}
          >
            <Sparkles className="w-3.5 h-3.5" />
            <span>Bonus & Events</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('settings')}
            className={`px-3.5 py-1.5 rounded-lg transition-all flex items-center gap-1.5 whitespace-nowrap ${
              activeTab === 'settings'
                ? 'bg-white text-zinc-900 shadow-xs font-bold border border-zinc-200'
                : 'text-zinc-600 hover:text-zinc-900'
            }`}
          >
            <Settings className="w-3.5 h-3.5" />
            <span>Settings & Database</span>
          </button>
        </div>
      </div>

      {activeTab === 'inbox' && (
        <div className="flex flex-wrap justify-center gap-2 text-xs">
          <button type="button" onClick={() => { void runReadAction(() => loadPendingPage(true)); }} className="px-4 py-2 rounded-xl border border-zinc-300 bg-white font-semibold">Refresh pending approvals</button>
          {pendingHasMore && <button type="button" onClick={() => { void runReadAction(() => loadPendingPage()); }} className="px-4 py-2 rounded-xl border border-zinc-300 bg-white font-semibold">Load more pending</button>}
          {historyHasMore && <button type="button" onClick={() => { void runReadAction(loadHistoryPage); }} className="px-4 py-2 rounded-xl border border-zinc-300 bg-white font-semibold">Load more approved history</button>}
          {(pendingHasMore || historyHasMore) && <p className="w-full text-center text-amber-800">Counts and lists show loaded records only. More pages may be available.</p>}
        </div>
      )}
      {activeTab === 'tools' && (
        <div className="flex justify-center gap-2">
          <button type="button" onClick={() => { void runReadAction(onLoadOfficerCatalogs); }} className="px-4 py-2 rounded-xl border border-zinc-300 bg-white text-xs font-semibold text-zinc-800 hover:bg-zinc-50">
            Load event and officer catalogs
          </button>
          <button type="button" onClick={() => { void runReadAction(() => onLoadOfficerAdminPage('meetingPointAwards')); }} className="px-4 py-2 rounded-xl border border-zinc-300 bg-white text-xs font-semibold text-zinc-800 hover:bg-zinc-50">
            Load recent meeting awards
          </button>
        </div>
      )}
      {activeTab === 'inbox' && isInitialDashboardLoading && (
        <p role="status" className="text-center text-xs text-zinc-500">Loading pending approvals…</p>
      )}
      {readError && (
        <div role="alert" className="flex flex-col items-center gap-2 text-center text-xs text-red-700">
          <p>{readError}</p>
          {readError.toLowerCase().includes('budget')
            && (readError.toLowerCase().includes('reached')
              || readError.toLowerCase().includes('exhausted')
              || readError.toLowerCase().includes('does not have room')) && (
            <button
              type="button"
              onClick={() => {
                resetSessionReadBudget();
                setReadError(null);
              }}
              className="px-3 py-1.5 rounded-lg border border-red-300 bg-white font-semibold hover:bg-red-50"
            >
              Reset tab read budget and continue ({getSessionReadBudget().limit}-read officer limit)
            </button>
          )}
        </div>
      )}

      {/* TAB X: ALL STUDENTS MATRIX */}
      {activeTab === 'students' && (
        <div className="bg-white rounded-2xl p-6 border border-zinc-200 shadow-xs space-y-5">
          <div>
            <h2 className="text-lg font-bold text-zinc-900">All Students — Points by Event</h2>
            <p className="text-xs text-zinc-500 font-mono">Events shown as columns; approved points per event listed per student.</p>
          </div>

          <AllStudentsMatrix members={members} submissions={submissions} events={events} meetingPointAwards={meetingPointAwards} isOfficer />
        </div>
      )}

      {activeTab === 'roster' && (
        <MemberRoster
          members={members}
          config={config}
          isOfficer
          onRefresh={onRefresh}
          onLoadMore={onLoadOfficerRosterPage}
          onViewHistory={onViewMemberHistory}
        />
      )}

      {activeTab === 'deleted' && (
        <div className="bg-white rounded-2xl p-6 border border-zinc-200 shadow-xs space-y-4">
          <div>
            <h2 className="text-lg font-bold text-zinc-900">Deleted Member Archive</h2>
            <p className="text-xs text-zinc-500 font-mono">Online backups available to every authorized officer.</p>
          </div>
          {BetaStorage.getDeletedMembers().length === 0 ? (
            <p className="p-8 text-center text-xs text-zinc-500 font-mono border border-dashed border-zinc-200 rounded-xl">No deleted member backups.</p>
          ) : (
            <div className="space-y-2">
              {BetaStorage.getDeletedMembers().map(archive => (
                <div key={`${archive.id}-${archive.deletedAt}`} className="flex flex-wrap items-center justify-between gap-3 p-3 bg-zinc-50 rounded-xl border border-zinc-200">
                  <div className="min-w-0">
                    <div className="font-semibold text-sm text-zinc-900 truncate">{archive.name}</div>
                    <div className="text-[11px] text-zinc-500 font-mono">ID: {archive.studentId || 'No ID'} | Deleted {formatFriendlyTimestamp(archive.deletedAt)}</div>
                  </div>
                  <button
                    type="button"
                    onClick={async () => {
                      const result = await BetaStorage.restoreMember(`${archive.id}-${archive.deletedAt}`);
                      showToast({ title: result.success ? 'Member Restored' : 'Restore Failed', message: result.success ? `${archive.name} returned to the active roster.` : result.error || 'Could not restore member.', type: result.success ? 'success' : 'error' });
                      onRefresh();
                    }}
                    className="px-3 py-1.5 bg-zinc-900 text-white rounded-lg text-xs font-semibold shrink-0"
                  >Restore
                  </button>
                  <button
                    type="button"
                    onClick={async () => {
                      if (!window.confirm(`Permanently delete ${archive.name}? This removes the backup and any remaining submissions or comments. This cannot be undone.`)) return;
                      const result = await BetaStorage.permanentlyDeleteArchivedMember(`${archive.id}-${archive.deletedAt}`);
                      showToast({ title: result.success ? 'Member Permanently Deleted' : 'Delete Failed', message: result.success ? `${archive.name}'s backup and records were removed.` : result.error || 'Could not permanently delete member.', type: result.success ? 'success' : 'error' });
                      if (result.success) onRefresh();
                    }}
                    className="px-3 py-1.5 bg-red-50 text-red-700 border border-red-200 rounded-lg text-xs font-semibold shrink-0"
                  >Permanently Delete
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {activeTab === 'audit' && (
        <div className="bg-white rounded-2xl p-6 border border-zinc-200 shadow-xs space-y-4">
          <div>
            <h2 className="text-lg font-bold text-zinc-900">Officer Audit Log</h2>
            <p className="text-xs text-zinc-500 font-mono">Shared online history of roster, points, and review changes.</p>
          </div>
          <div className="space-y-2 max-h-[560px] overflow-y-auto">
            {BetaStorage.getAuditLogs().length === 0 ? <p className="p-8 text-center text-xs text-zinc-500 font-mono border border-dashed border-zinc-200 rounded-xl">No officer actions recorded yet.</p> : BetaStorage.getAuditLogs().map(log => (
              <div key={log.id} className="p-3 bg-zinc-50 border border-zinc-200 rounded-xl">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-sm text-zinc-900">{log.action}</span>
                  <span className="text-[10px] text-zinc-500 font-mono">{formatFriendlyTimestamp(log.timestamp)}</span>
                </div>
                <div className="text-xs text-zinc-700 mt-1">{log.target}</div>
                <div className="text-[11px] text-zinc-500 font-mono mt-1">{log.details}</div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* TAB 1: REVIEW QUEUE & INBOX */}
      {activeTab === 'inbox' && (
        <div className="space-y-4">
          
          {/* Action Bar: Filters + Search + Batch Approvals */}
          <div className="bg-white rounded-2xl p-4 border border-zinc-200 shadow-xs flex flex-col lg:flex-row lg:items-center justify-between gap-4">
            
            {/* Filter Pills */}
            <div className="flex items-center gap-1.5 overflow-x-auto text-xs font-medium pb-1 lg:pb-0">
              <button
                type="button"
                onClick={() => setInboxFilter('pending')}
                className={`px-3 py-1.5 rounded-xl border transition-colors flex items-center gap-1.5 whitespace-nowrap ${
                  inboxFilter === 'pending'
                    ? 'bg-zinc-900 text-white border-zinc-900 font-bold'
                    : 'bg-zinc-50 text-zinc-600 border-zinc-200 hover:bg-zinc-100'
                }`}
              >
                <span>Pending Reviews</span>
                <span className={`px-1.5 py-0.2 rounded-full text-[10px] font-mono font-bold ${
                  inboxFilter === 'pending' ? 'bg-amber-400 text-zinc-950' : 'bg-zinc-200 text-zinc-800'
                }`}>
                  {pendingSubs.length}
                </span>
              </button>

              <button
                type="button"
                onClick={() => setInboxFilter('comments')}
                className={`px-3 py-1.5 rounded-xl border transition-colors flex items-center gap-1.5 whitespace-nowrap ${
                  inboxFilter === 'comments'
                    ? 'bg-zinc-900 text-white border-zinc-900 font-bold'
                    : 'bg-zinc-50 text-zinc-600 border-zinc-200 hover:bg-zinc-100'
                }`}
              >
                <MessageSquare className="w-3 h-3" />
                <span>Comments / Inquiries</span>
                <span className="px-1.5 py-0.2 rounded-full text-[10px] font-mono font-bold bg-zinc-200 text-zinc-800">
                  {commentSubs.length}
                </span>
              </button>

              <button
                type="button"
                onClick={() => setInboxFilter('approved')}
                className={`px-3 py-1.5 rounded-xl border transition-colors flex items-center gap-1.5 whitespace-nowrap ${
                  inboxFilter === 'approved'
                    ? 'bg-zinc-900 text-white border-zinc-900 font-bold'
                    : 'bg-zinc-50 text-zinc-600 border-zinc-200 hover:bg-zinc-100'
                }`}
              >
                <span>Active Approved</span>
                <span className="px-1.5 py-0.2 rounded-full text-[10px] font-mono font-bold bg-zinc-200 text-zinc-800">
                  {activeApprovedSubs.length}
                </span>
              </button>

              <button
                type="button"
                onClick={() => setInboxFilter('archived')}
                className={`px-3 py-1.5 rounded-xl border transition-colors flex items-center gap-1.5 whitespace-nowrap ${
                  inboxFilter === 'archived'
                    ? 'bg-zinc-900 text-white border-zinc-900 font-bold'
                    : 'bg-zinc-50 text-zinc-600 border-zinc-200 hover:bg-zinc-100'
                }`}
              >
                <Archive className="w-3 h-3" />
                <span>Archived</span>
                <span className="px-1.5 py-0.2 rounded-full text-[10px] font-mono font-bold bg-zinc-200 text-zinc-800">
                  {archivedSubs.length}
                </span>
              </button>
            </div>

            {/* Right: Search & Bulk Controls */}
            <div className="flex items-center gap-2 flex-wrap sm:flex-nowrap">
              <div className="relative flex-1 sm:w-60">
                <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-zinc-400" />
                <input
                  type="text"
                  placeholder="Search name, category, note..."
                  value={searchQuery}
                  onChange={e => setSearchQuery(e.target.value)}
                  className="w-full pl-8 pr-3 py-1.5 bg-zinc-50 border border-zinc-200 rounded-xl text-xs font-mono text-zinc-900 focus:outline-hidden focus:border-zinc-500"
                />
              </div>

              {inboxFilter === 'pending' && (
                <>
                  <div className="relative">
                    <button
                      type="button"
                      onClick={() => void handleToggleApproveAllMenu()}
                      disabled={pendingSubs.length === 0 || isBatchApproving || isInitialDashboardLoading || isLoadingApprovalCatalogs}
                      aria-expanded={isApproveAllMenuOpen}
                      aria-haspopup="menu"
                      className="px-3.5 py-1.5 bg-zinc-900 hover:bg-zinc-800 disabled:opacity-40 text-white rounded-xl text-xs font-semibold whitespace-nowrap flex items-center gap-1.5 shadow-xs transition-colors"
                    >
                      <CheckCheck className="w-3.5 h-3.5 text-emerald-400" />
                      <span>{isBatchApproving ? 'Approving…' : isLoadingApprovalCatalogs ? 'Loading types…' : `Approve All (${pendingSubs.length})`}</span>
                      <ChevronDown className="w-3 h-3" />
                    </button>
                    {isApproveAllMenuOpen && (
                      <div role="menu" className="absolute right-0 top-full z-30 mt-2 w-72 rounded-xl border border-zinc-200 bg-white p-3 shadow-xl">
                        <p className="mb-2 text-[11px] font-semibold text-zinc-700">Choose which service type to approve</p>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => void handleApproveAllPending('BETA')}
                          disabled={pendingApprovalCounts.beta === 0 || isBatchApproving}
                          className="mb-2 flex w-full items-center justify-between rounded-lg bg-emerald-50 px-3 py-2 text-left text-xs font-semibold text-emerald-900 hover:bg-emerald-100 disabled:opacity-40"
                        >
                          <span>Approve all Beta-specific</span>
                          <span>{pendingApprovalCounts.beta}</span>
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => void handleApproveAllPending('NONBETA')}
                          disabled={pendingApprovalCounts.nonBeta === 0 || isBatchApproving}
                          className="flex w-full items-center justify-between rounded-lg bg-blue-50 px-3 py-2 text-left text-xs font-semibold text-blue-900 hover:bg-blue-100 disabled:opacity-40"
                        >
                          <span>Approve all Non-Beta</span>
                          <span>{pendingApprovalCounts.nonBeta}</span>
                        </button>
                        {pendingApprovalCounts.unclassified > 0 && (
                          <p className="mt-2 text-[10px] leading-relaxed text-amber-800">
                            {pendingApprovalCounts.unclassified} unclassified submissions will remain pending until their service type is assigned.
                          </p>
                        )}
                        <p className="mt-2 border-t border-zinc-100 pt-2 text-[10px] text-zinc-500">
                          Read-budget protection keeps at least 50 local read units available. Only the selected type is processed.
                        </p>
                      </div>
                    )}
                  </div>
                  <button type="button" onClick={handleRejectAllPending} disabled={pendingSubs.length === 0} className="px-3.5 py-1.5 bg-red-50 hover:bg-red-100 disabled:opacity-40 text-red-800 border border-red-200 rounded-xl text-xs font-semibold whitespace-nowrap transition-colors">
                    Reject All
                  </button>
                </>
              )}

              {inboxFilter === 'approved' && (
                <button
                  type="button"
                  onClick={handleClearApprovedQueue}
                  disabled={activeApprovedSubs.length === 0}
                  className="px-3.5 py-1.5 bg-zinc-100 hover:bg-zinc-200 text-zinc-800 border border-zinc-200 rounded-xl text-xs font-mono font-semibold whitespace-nowrap flex items-center gap-1.5 transition-colors"
                  title="Archive approved items to clear active queue while keeping student points"
                >
                  <Archive className="w-3.5 h-3.5" />
                  <span>Archive Approved Queue</span>
                </button>
              )}

              <button
                type="button"
                onClick={handleExportAllSubmissionsCSV}
                className="p-2 bg-zinc-100 hover:bg-zinc-200 border border-zinc-200 rounded-xl text-zinc-700 transition-colors"
                title="Export all submissions to CSV"
              >
                <Download className="w-3.5 h-3.5" />
              </button>
            </div>

          </div>

          {/* Submissions List */}
          {filteredInbox.length === 0 ? (
            <div className="bg-white rounded-2xl p-12 border border-zinc-200 shadow-xs text-center space-y-2">
              <div className="w-12 h-12 rounded-full bg-zinc-100 flex items-center justify-center mx-auto text-zinc-400">
                <CheckCircle2 className="w-6 h-6 text-emerald-600" />
              </div>
              <h3 className="font-bold text-zinc-900 text-sm">Inbox Queue is Clear</h3>
              <p className="text-xs text-zinc-500 font-mono">
                No submissions matching the current filter.
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              {filteredInbox.map((sub) => {
                const member = sub.studentId
                  ? BetaStorage.getMemberByStudentId(sub.studentId)
                  : members.find(m => m.email.toLowerCase().trim() === sub.studentEmail.toLowerCase().trim());
                const currentPts = member ? member.totalPoints : 0;
                const pointsAfterApprove = Math.min(cap, currentPts + (sub.points || 0));

                return (
                  <div
                    key={sub.id}
                    className={`bg-white rounded-2xl border p-5 shadow-xs transition-all ${
                      sub.status === 'Pending'
                        ? 'border-zinc-300 hover:border-zinc-400'
                        : sub.status === 'Approved'
                        ? 'border-emerald-200 bg-white'
                        : 'border-red-200 bg-red-50/20'
                    }`}
                  >
                    <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-4">
                      
                      {/* Left: Student & Service Details */}
                      <div className="space-y-2.5 flex-1 min-w-0">
                        
                        {/* Student Bar */}
                        <div className="flex items-center gap-2 flex-wrap">
                          <button
                            type="button"
                            onClick={() => {
                              if (member && onViewMemberHistory) {
                                onViewMemberHistory(member);
                              } else if (member) {
                                setSelectedStudentMemberId(member.id);
                                setActiveTab('history');
                              } else {
                                showToast({ title: 'Student Profile Not Found', message: 'This submission could not be matched to one roster profile.', type: 'error' });
                              }
                            }}
                            className="font-bold text-base text-zinc-900 hover:text-zinc-600 hover:underline flex items-center gap-1.5"
                          >
                            <span>{sub.studentName}</span>
                            <span className="text-xs font-normal text-zinc-400 font-mono">
                              ({sub.studentEmail})
                            </span>
                          </button>

                          {/* Member Grade & Points Badge */}
                          <span className="px-2 py-0.5 rounded-md bg-zinc-100 text-zinc-800 text-[11px] font-mono font-semibold border border-zinc-200">
                            Grade {member?.gradeLevel || 11} &bull; Current: {currentPts.toFixed(1)} / {cap} pts
                            {sub.status === 'Pending' && (
                              <span className="text-emerald-700 font-bold ml-1">
                                &rarr; {pointsAfterApprove.toFixed(1)} pts after approval
                              </span>
                            )}
                          </span>
                        </div>

                        {/* Meta Tags */}
                        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs font-mono text-zinc-600">
                          <span>🎯 Category: <strong className="text-zinc-800">{sub.category}</strong></span>
                          <span>📅 Service Date: <strong className="text-zinc-800">{formatDate(sub.date)}</strong></span>
                          <span>⏱️ Hours: <strong className="text-zinc-800">{sub.hours} hrs</strong></span>
                          <span>🏆 Points: <strong className="text-zinc-800">{sub.points.toFixed(1)} pts</strong></span>
                          <span>👤 Reviewer: <strong className="text-zinc-800">Officer</strong></span>
                          {sub.timestamp && <span>🕒 Logged: <strong className="text-zinc-800">{formatFriendlyTimestamp(sub.timestamp)}</strong></span>}
                        </div>

                        {/* Student Comments or Notes */}
                        {sub.comments && (
                          <div className="p-3 bg-zinc-50 rounded-xl border border-zinc-200 text-xs font-mono text-zinc-800">
                            <span className="font-bold text-zinc-900 flex items-center gap-1 mb-0.5">
                              <MessageSquare className="w-3.5 h-3.5 text-zinc-700" />
                              <span>Student Note / Inquiries:</span>
                            </span>
                            <p>{sub.comments}</p>
                          </div>
                        )}

                        {/* Officer Notes or Quick Response Input */}
                        <div className="space-y-1 pt-1">
                          <label className="text-[11px] font-mono font-semibold text-zinc-500 flex items-center justify-between">
                            <span>Officer Review Notes (visible to student):</span>
                            {sub.officerNotes && (
                              <span className="text-emerald-700 font-bold">Saved</span>
                            )}
                          </label>
                          <div className="flex items-center gap-2">
                            <input
                              type="text"
                              placeholder="e.g., Verified supervisor signature. Excellent work!"
                              defaultValue={sub.officerNotes || ''}
                              onChange={e => setInlineNotes({ ...inlineNotes, [sub.id]: e.target.value })}
                              onKeyDown={e => {
                                if (e.key === 'Enter') handleSaveInlineNote(sub.id);
                              }}
                              className="flex-1 px-3 py-1.5 bg-zinc-50 border border-zinc-200 rounded-xl text-xs font-mono text-zinc-900 focus:outline-hidden focus:border-zinc-500"
                            />
                            <button
                              type="button"
                              onClick={() => handleSaveInlineNote(sub.id)}
                              className="px-3 py-1.5 bg-zinc-100 hover:bg-zinc-200 text-zinc-800 border border-zinc-200 rounded-xl text-xs font-mono font-semibold shrink-0 transition-colors"
                            >
                              Save Note
                            </button>
                          </div>
                        </div>

                      </div>

                      {/* Right: Slip Photo & Review Action Buttons */}
                      <div className="flex lg:flex-col items-center lg:items-end justify-between lg:justify-start gap-3 shrink-0 pt-2 lg:pt-0 border-t lg:border-t-0 border-zinc-100">
                        
                        {/* Photo Thumbnail */}
                        {sub.proofUrl ? (
                          <button
                            type="button"
                            onClick={() => onViewProof(sub)}
                            className="group relative rounded-xl overflow-hidden border border-zinc-200 hover:border-zinc-400 transition-colors w-28 h-18 bg-zinc-100 flex items-center justify-center shadow-2xs"
                            title="Click to view slip photo"
                          >
                            <img
                              src={sub.proofUrl}
                              alt="Proof slip"
                              className="w-full h-full object-cover group-hover:scale-105 transition-transform"
                            />
                            <div className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center text-white text-[10px] font-mono font-bold">
                              View Slip
                            </div>
                          </button>
                        ) : (
                          <span className="text-[11px] font-mono text-zinc-400 px-2.5 py-1.5 bg-zinc-100 rounded-lg">
                            No Photo Slip
                          </span>
                        )}

                        {/* Action Buttons */}
                        {sub.status === 'Pending' && (
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => handleQuickApprove(sub)}
                              className="px-3 py-1.5 bg-zinc-900 hover:bg-zinc-800 text-white rounded-xl text-xs font-semibold flex items-center gap-1 shadow-xs transition-colors"
                            >
                              <Check className="w-3.5 h-3.5 text-emerald-400" />
                              <span>Review &amp; Assign</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => openReviewModal(sub)}
                              className="px-2.5 py-1.5 bg-zinc-100 hover:bg-zinc-200 text-zinc-800 border border-zinc-200 rounded-xl text-xs font-mono transition-colors"
                              title="Adjust points or reject"
                            >
                              Edit / Reject
                            </button>
                          </div>
                        )}

                        {sub.status === 'Approved' && (
                          <div className="flex items-center gap-1.5">
                            <span className="px-2.5 py-1 bg-emerald-50 text-emerald-900 border border-emerald-200 rounded-xl text-xs font-mono font-bold flex items-center gap-1">
                              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-700" />
                              <span>Approved (+{sub.points.toFixed(1)} pts)</span>
                            </span>
                            <button
                              type="button"
                              onClick={() => handleRemoveSubmission(sub)}
                              className="px-2.5 py-1.5 bg-zinc-100 hover:bg-zinc-200 text-zinc-600 hover:text-zinc-900 border border-zinc-200 rounded-xl text-xs font-mono transition-colors"
                              title="Archive from queue"
                            >
                              Remove
                            </button>
                          </div>
                        )}

                        {sub.status === 'Rejected' && (
                          <span className="px-2.5 py-1 bg-red-50 text-red-900 border border-red-200 rounded-xl text-xs font-mono font-bold flex items-center gap-1">
                            <XCircle className="w-3.5 h-3.5 text-red-700" />
                            <span>Rejected</span>
                          </span>
                        )}

                      </div>

                    </div>
                  </div>
                );
              })}
            </div>
          )}

        </div>
      )}

      {/* TAB 2: STUDENT HISTORY & TRANSCRIPTS */}
      {activeTab === 'history' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          {(rosterHasMore || historyHasMore || pendingHasMore || awardsHaveMore) && (
            <div role="status" className="lg:col-span-12 rounded-xl border border-amber-300 bg-amber-50 p-4 text-xs text-amber-950 space-y-2">
              <p>History may be incomplete. Load each remaining page before exporting a transcript. Each click reads up to 25 records.</p>
              <div className="flex flex-wrap gap-2">
                {rosterHasMore && <button type="button" onClick={() => { void runReadAction(loadRosterPage); }} className="rounded border bg-white px-3 py-2">Load more students</button>}
                {historyHasMore && <button type="button" onClick={() => { void runReadAction(loadHistoryPage); }} className="rounded border bg-white px-3 py-2">Load more approved history</button>}
                {pendingHasMore && <button type="button" onClick={() => { void runReadAction(() => loadPendingPage()); }} className="rounded border bg-white px-3 py-2">Load more pending</button>}
                {awardsHaveMore && <button type="button" onClick={() => { void runReadAction(loadAwardsPage); }} className="rounded border bg-white px-3 py-2">Load more meeting awards</button>}
              </div>
            </div>
          )}
          {!rosterHasMore && unmatchedApprovedSubmissions.length > 0 && (
            <section role="alert" className="lg:col-span-12 space-y-3 rounded-xl border border-amber-300 bg-amber-50 p-4">
              <div>
                <h2 className="text-sm font-bold text-amber-950">Approved credits not linked to a roster profile ({unmatchedApprovedSubmissions.length})</h2>
                <p className="mt-1 text-xs text-amber-900">These points are excluded from student totals until the submission ID or email matches a roster profile. Review the record before assigning credit; no student has been credited automatically.</p>
              </div>
              <ul className="divide-y divide-amber-200 text-xs">
                {unmatchedApprovedSubmissions.map(submission => (
                  <li key={submission.id} className="flex flex-col gap-1 py-2 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
                    <span className="font-semibold text-amber-950">{submission.studentName || 'Name not provided'} · {submission.category}</span>
                    <span className="font-mono text-amber-900">ID: {submission.studentId || 'missing'} · Email: {submission.studentEmail || 'missing'} · {submission.points.toFixed(1)} pts · {formatDate(submission.date)}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}
          
          <p className="lg:col-span-12 text-xs text-zinc-600">Transcript export includes submissions and meeting awards; imported prior-year carryover entries are not included.</p>
          {/* Left Column: Student Selector Sidebar (4 Cols) */}
          <div className="lg:col-span-4 bg-white rounded-2xl p-5 border border-zinc-200 shadow-xs space-y-4">
            <div>
              <h2 className="text-base font-bold text-zinc-900">
                Chapter Member Directory
              </h2>
              <p className="text-xs text-zinc-500 font-mono">
                Select student to audit full history and export transcripts
              </p>
            </div>

            {/* Search Input */}
            <div className="relative">
              <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-zinc-400" />
              <input
                type="text"
                placeholder="Search member name or ID..."
                value={studentSearchQuery}
                onChange={e => setStudentSearchQuery(e.target.value)}
                className="w-full pl-8 pr-3 py-2 bg-zinc-50 border border-zinc-200 rounded-xl text-xs font-mono text-zinc-900 focus:outline-hidden focus:border-zinc-500"
              />
            </div>

            {/* Member List */}
            <div className="space-y-1.5 max-h-[600px] overflow-y-auto pr-1">
              {filteredStudentsList.map((m) => {
                const isSelected = selectedStudent?.id === m.id;
                const memSubs = submissions.filter(submission => submissionBelongsToMember(submission, m));
                const pendingCount = memSubs.filter(s => s.status === 'Pending').length;

                return (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => setSelectedStudentMemberId(m.id)}
                    className={`w-full text-left p-3 rounded-xl border transition-all flex items-center justify-between text-xs ${
                      isSelected
                        ? 'bg-zinc-900 text-white border-zinc-900 shadow-xs'
                        : 'bg-zinc-50 hover:bg-zinc-100 text-zinc-800 border-zinc-200'
                    }`}
                  >
                    <div className="min-w-0 pr-2">
                      <div className="font-bold truncate flex items-center gap-1.5">
                        <span>{m.name}</span>
                        {pendingCount > 0 && (
                          <span className={`px-1.5 py-0.2 rounded-full text-[9px] font-mono font-bold ${
                            isSelected ? 'bg-amber-400 text-zinc-950' : 'bg-amber-100 text-amber-900'
                          }`}>
                            {pendingCount} Pending
                          </span>
                        )}
                      </div>
                      <div className={`text-[11px] font-mono truncate ${isSelected ? 'text-zinc-300' : 'text-zinc-500'}`}>
                        {m.email} &bull; Gr {m.gradeLevel || 11}
                      </div>
                    </div>
                    <div className="text-right font-mono font-bold shrink-0">
                      <div>{(m.totalPoints || 0).toFixed(1)} / {cap}</div>
                      <div className={`text-[10px] font-normal ${isSelected ? 'text-zinc-300' : 'text-zinc-500'}`}>
                        {Math.round(((m.totalPoints || 0) / cap) * 100)}%
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Right Column: Selected Student History Detail (8 Cols) */}
          <div className="lg:col-span-8 space-y-4">
            {selectedStudent ? (
              <div className="bg-white rounded-2xl p-6 border border-zinc-200 shadow-xs space-y-5">
                
                {/* Student Header */}
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-zinc-100 pb-4">
                  <div>
                    <div className="flex items-center gap-2">
                      <h2 className="text-lg font-bold text-zinc-900">
                        {selectedStudent.name}
                      </h2>
                      <span className="px-2.5 py-0.5 rounded-md bg-zinc-100 text-zinc-800 text-[11px] font-mono font-semibold border border-zinc-200">
                        Grade {selectedStudent.gradeLevel || 11} &bull; {selectedStudent.studentId}
                      </span>
                    </div>
                    <p className="text-xs text-zinc-500 font-mono mt-0.5">
                      {selectedStudent.email} &bull; Registered: {formatDate(selectedStudent.createdAt || '')}
                    </p>
                  </div>

                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setEditingMember(selectedStudent);
                        const parts = selectedStudent.name.split(' ');
                        setEditMemFirstName(selectedStudent.firstName || parts[0]);
                        setEditMemLastName(selectedStudent.lastName || parts.slice(1).join(' '));
                        setEditMemEmail(selectedStudent.email);
                        setEditMemGrade(selectedStudent.gradeLevel || 11);
                        setEditMemPoints(String(selectedStudent.totalPoints || 0));
                      }}
                      className="px-3.5 py-1.5 bg-zinc-100 hover:bg-zinc-200 text-zinc-800 border border-zinc-200 rounded-xl text-xs font-semibold flex items-center gap-1.5 transition-colors"
                    >
                      <Settings className="w-3.5 h-3.5" />
                      <span>Edit Profile</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDownloadStudentTranscript(selectedStudent)}
                      disabled={rosterHasMore || historyHasMore || pendingHasMore || awardsHaveMore}
                      title={rosterHasMore || historyHasMore || pendingHasMore || awardsHaveMore ? 'Load all history pages before exporting' : undefined}
                      className="px-3.5 py-1.5 bg-zinc-900 hover:bg-zinc-800 text-white rounded-xl text-xs font-semibold flex items-center gap-1.5 shadow-xs transition-colors disabled:opacity-40"
                    >
                      <Download className="w-3.5 h-3.5" />
                      <span>Export Official Transcript</span>
                    </button>
                  </div>
                </div>

                {/* Points Progress */}
                <div className="p-4 bg-zinc-50 rounded-xl border border-zinc-200 space-y-2">
                  <div className="flex justify-between items-center text-xs font-mono">
                    <span className="font-semibold text-zinc-700">Annual Point Progress</span>
                    <span className="font-bold text-zinc-900">
                      {(selectedStudent.totalPoints || 0).toFixed(1)} / {cap} Points ({Math.min(100, Math.round(((selectedStudent.totalPoints || 0) / cap) * 100))}%)
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-zinc-600">
                    <span>Approved submissions: <strong>{selectedStudentApprovedPoints.toFixed(1)}</strong></span>
                    <span>Meeting credits: <strong>{selectedStudentMeetingPoints.toFixed(1)}</strong></span>
                    <span>Other manual adjustment: <strong>{selectedStudentOtherAdjustment.toFixed(1)}</strong></span>
                  </div>
                  <div className="h-2.5 w-full bg-zinc-200 rounded-full overflow-hidden">
                    <div
                      style={{ width: `${Math.min(100, ((selectedStudent.totalPoints || 0) / cap) * 100)}%` }}
                      className="h-full bg-zinc-900 rounded-full"
                    />
                  </div>
                </div>

                {selectedStudentMeetingAwards.length > 0 && (
                  <section className="space-y-2">
                    <h3 className="font-bold text-zinc-900 text-xs font-mono uppercase tracking-wider">Individual Meeting Credits ({selectedStudentMeetingAwards.length})</h3>
                    {selectedStudentMeetingAwards.map(award => (
                      <div key={award.id} className="flex items-center justify-between gap-3 rounded-xl border border-emerald-200 bg-emerald-50/60 px-4 py-3 text-xs">
                        <div>
                          <p className="font-semibold text-zinc-900">{award.meetingName}</p>
                          <p className="text-zinc-600">Awarded directly by a chapter officer on {formatDate(award.timestamp)}.</p>
                        </div>
                        <strong className="shrink-0 text-emerald-800">+{award.points.toFixed(1)} pts</strong>
                      </div>
                    ))}
                  </section>
                )}

                {/* Submissions List */}
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <h3 className="font-bold text-zinc-900 text-xs font-mono uppercase tracking-wider">
                      Itemized Service Logs ({selectedStudentSubs.length})
                    </h3>
                    <div className="flex gap-1 text-xs">
                      {(['ALL', 'Approved', 'Pending', 'Rejected'] as const).map(st => (
                        <button
                          key={st}
                          type="button"
                          onClick={() => setHistoryStatusFilter(st)}
                          className={`px-2 py-0.5 rounded font-mono text-[11px] ${
                            historyStatusFilter === st
                              ? 'bg-zinc-900 text-white font-bold'
                              : 'bg-zinc-100 text-zinc-600 hover:bg-zinc-200'
                          }`}
                        >
                          {st}
                        </button>
                      ))}
                    </div>
                  </div>

                  {selectedStudentSubs.length === 0 ? (
                    <div className="p-8 text-center bg-zinc-50 rounded-xl border border-zinc-200 text-zinc-400 text-xs font-mono">
                      No service logs recorded for this member under selected filter.
                    </div>
                  ) : (
                    <div className="space-y-2.5">
                      {selectedStudentSubs.map(sub => (
                        <div
                          key={sub.id}
                          className="p-3.5 bg-zinc-50 rounded-xl border border-zinc-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs"
                        >
                          <div className="space-y-1 flex-1">
                            <div className="flex items-center gap-2">
                              <span className="font-bold text-zinc-900 text-sm">{sub.category}</span>
                              <span className={`px-2 py-0.5 rounded text-[10px] font-mono font-bold uppercase ${
                                sub.status === 'Approved' ? 'bg-emerald-100 text-emerald-800 border border-emerald-200' :
                                sub.status === 'Pending' ? 'bg-amber-100 text-amber-800 border border-amber-200' :
                                'bg-red-100 text-red-800 border border-red-200'
                              }`}>
                                {sub.status} &bull; {sub.points.toFixed(1)} pts
                              </span>
                            </div>

                            <div className="text-[11px] text-zinc-500 font-mono">
                              Date of Service: <strong className="text-zinc-700">{formatDate(sub.date)}</strong> &bull; {sub.hours} hrs logged &bull; Reviewer: Officer
                            </div>

                            {sub.comments && (
                              <div className="p-2.5 bg-zinc-100 rounded-lg border border-zinc-200 text-[11px] font-mono text-zinc-800">
                                <span className="font-bold text-zinc-900">Student Comment:</span> {sub.comments}
                              </div>
                            )}

                            {sub.officerNotes && (
                              <div className="p-2.5 bg-white rounded-lg border border-zinc-200 text-[11px] font-mono text-zinc-700">
                                <span className="font-bold text-zinc-900">Officer Note:</span> {sub.officerNotes}
                              </div>
                            )}
                          </div>

                          <div className="flex sm:flex-col items-center sm:items-end justify-between sm:justify-start gap-2 shrink-0">
                            {sub.proofUrl && (
                              <button
                                type="button"
                                onClick={() => onViewProof(sub)}
                                className="px-2.5 py-1 bg-white hover:bg-zinc-200 border border-zinc-200 rounded-lg text-xs font-mono font-semibold text-zinc-800 flex items-center gap-1"
                              >
                                <Eye className="w-3 h-3" />
                                <span>Slip</span>
                              </button>
                            )}

                            <button
                              type="button"
                              onClick={() => openReviewModal(sub)}
                              className="px-2 py-1 bg-zinc-100 hover:bg-zinc-200 rounded-lg font-mono text-[11px] text-zinc-700"
                            >
                              Edit / Notes
                            </button>
                          </div>

                        </div>
                      ))}
                    </div>
                  )}

                </div>

              </div>
            ) : (
              <div className="bg-white rounded-2xl p-12 border border-zinc-200 text-center text-zinc-400 font-mono text-xs">
                Select a member from the directory.
              </div>
            )}
          </div>

        </div>
      )}

      {/* TAB 3: BONUS POINTS & CHAPTER EVENTS */}
      {activeTab === 'tools' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">

          <div className="lg:col-span-12 bg-white rounded-2xl p-6 border border-zinc-200 shadow-xs space-y-4">
            <div>
              <h2 className="text-base font-bold text-zinc-900">Bulk Meeting Point Award</h2>
              <p className="text-xs text-zinc-500 font-mono">1 point for each unique student ID matched to the roster.</p>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <div className="space-y-1">
                <label htmlFor="meeting-point-label" className="text-xs font-semibold text-zinc-700">Meeting Label</label>
                <input
                  id="meeting-point-label"
                  type="text"
                  value={meetingPointLabel}
                  onChange={e => {
                    setMeetingPointLabel(e.target.value);
                    setExcludedMeetingPointMemberIds(new Set());
                  }}
                  placeholder="e.g. October Club Meeting"
                  className="w-full p-2.5 bg-zinc-50 border border-zinc-200 rounded-xl text-xs text-zinc-900 focus:outline-hidden focus:border-zinc-500"
                />
              </div>
              <div className="space-y-1 md:col-span-2">
                <label htmlFor="meeting-student-ids" className="text-xs font-semibold text-zinc-700">Student IDs</label>
                <textarea
                  id="meeting-student-ids"
                  value={meetingPointText}
                  onChange={e => {
                    setMeetingPointText(e.target.value);
                    setExcludedMeetingPointMemberIds(new Set());
                  }}
                  placeholder="Paste student IDs from the form responses"
                  rows={3}
                  className="w-full p-2.5 bg-zinc-50 border border-zinc-200 rounded-xl text-xs font-mono text-zinc-900 focus:outline-hidden focus:border-zinc-500"
                />
              </div>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 text-xs font-mono">
              <div className="p-2.5 bg-emerald-50 text-emerald-800 rounded-lg">Matched: {meetingPointPreview.matched.length}</div>
              <div className="p-2.5 bg-amber-50 text-amber-800 rounded-lg">Not found: {meetingPointPreview.unmatched.length}</div>
              <div className="p-2.5 bg-rose-50 text-rose-800 rounded-lg">Ambiguous: {meetingPointPreview.ambiguous.length}</div>
              <div className="p-2.5 bg-zinc-100 text-zinc-700 rounded-lg">Invalid: {meetingPointPreview.invalid}</div>
              <div className="p-2.5 bg-zinc-100 text-zinc-700 rounded-lg">Duplicates ignored: {meetingPointPreview.duplicates}</div>
            </div>
            {(meetingPointPreview.matched.length > 0 || meetingPointPreview.unmatched.length > 0 || meetingPointPreview.ambiguous.length > 0) && (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                <div className="border border-zinc-200 rounded-xl p-3">
                  <div className="mb-2 flex items-center justify-between gap-3">
                    <h3 className="font-semibold text-zinc-700">Matched students</h3>
                    <label className="flex items-center gap-2 text-zinc-600">
                      <input
                        type="checkbox"
                        checked={meetingPointPreview.matched.length > 0 && selectedMeetingPointMembers.length === meetingPointPreview.matched.length}
                        onChange={event => setExcludedMeetingPointMemberIds(
                          event.target.checked
                            ? new Set()
                            : new Set(meetingPointPreview.matched.map(member => member.id))
                        )}
                        aria-label="Select all matched students"
                        className="rounded"
                      />
                      Select all
                    </label>
                  </div>
                  <ul className="max-h-36 overflow-y-auto divide-y divide-zinc-100">
                    {meetingPointPreview.matched.map(member => (
                      <li key={member.id} className="py-1.5 flex items-center justify-between gap-3">
                        <label className="flex min-w-0 items-center gap-2">
                          <input
                            type="checkbox"
                            checked={!excludedMeetingPointMemberIds.has(member.id)}
                            onChange={() => setExcludedMeetingPointMemberIds(previous => {
                              const next = new Set(previous);
                              if (next.has(member.id)) next.delete(member.id);
                              else next.add(member.id);
                              return next;
                            })}
                            aria-label={`Award one point to ${member.name}`}
                            className="rounded"
                          />
                          <span className="truncate text-zinc-800">{member.name}</span>
                        </label>
                        <span className="shrink-0 font-mono text-zinc-500">{member.studentId}</span>
                      </li>
                    ))}
                    {meetingPointPreview.matched.length === 0 && <li className="text-zinc-400">No roster matches yet.</li>}
                  </ul>
                </div>
                <div className="border border-zinc-200 rounded-xl p-3 space-y-2">
                  <h3 className="font-semibold text-zinc-700">IDs to review</h3>
                  <p className="text-amber-800 break-all">Not found: {meetingPointPreview.unmatched.join(', ') || 'None'}</p>
                  <p className="text-rose-800 break-all">Multiple roster matches: {meetingPointPreview.ambiguous.join(', ') || 'None'}</p>
                </div>
              </div>
            )}
            <button
              type="button"
              onClick={handleBulkMeetingPointAward}
              disabled={!meetingPointLabel.trim() || selectedMeetingPointMembers.length === 0 || isAwardingMeetingPoints}
              className="px-4 py-2.5 bg-zinc-900 hover:bg-zinc-800 disabled:opacity-40 text-white rounded-xl text-xs font-semibold"
            >{isAwardingMeetingPoints ? 'Saving...' : `Award 1 Point to ${selectedMeetingPointMembers.length} Selected`}</button>
          </div>

          <div className="lg:col-span-12 bg-white rounded-2xl p-6 border border-zinc-200 shadow-xs space-y-4">
            <div>
              <h2 className="text-base font-bold text-zinc-900">Old Transcript / Previous Year History Upload</h2>
              <p className="text-xs text-zinc-500 font-mono">These rows are stored as a separate carryover record and never treated as a live service submission. The website keeps the main spreadsheet or Google Sheet as a reporting export, not the source of truth.</p>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <div className="space-y-1 md:col-span-1">
                <label htmlFor="old-transcript-year" className="text-xs font-semibold text-zinc-700">Transcript Year</label>
                <input
                  id="old-transcript-year"
                  type="text"
                  value={oldTranscriptYear}
                  onChange={e => setOldTranscriptYear(e.target.value)}
                  placeholder="2024-2025"
                  className="w-full p-2.5 bg-zinc-50 border border-zinc-200 rounded-xl text-xs text-zinc-900 focus:outline-hidden focus:border-zinc-500"
                />
              </div>
              <div className="space-y-1 md:col-span-2">
                <label htmlFor="old-transcript-rows" className="text-xs font-semibold text-zinc-700">Previous Transcript Rows</label>
                <textarea
                  id="old-transcript-rows"
                  value={oldTranscriptText}
                  onChange={e => setOldTranscriptText(e.target.value)}
                  placeholder={'123456789\t4.5\tPrevious Year Carryover\t2024-2025\n987654321, 3.0, Summer Service Credit, 2024-2025'}
                  rows={4}
                  className="w-full p-3 bg-zinc-50 border border-zinc-200 rounded-xl text-xs font-mono text-zinc-900 focus:outline-hidden focus:border-zinc-500"
                />
              </div>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs font-mono">
              <div className="p-2.5 bg-emerald-50 text-emerald-800 rounded-lg">Saved: {oldTranscriptPreview.summary.saved}</div>
              <div className="p-2.5 bg-amber-50 text-amber-800 rounded-lg">Review: {oldTranscriptPreview.summary.review}</div>
              <div className="p-2.5 bg-zinc-100 text-zinc-700 rounded-lg">Duplicates: {oldTranscriptPreview.summary.duplicate}</div>
              <div className="p-2.5 bg-violet-50 text-violet-800 rounded-lg">Rows: {oldTranscriptPreview.summary.total}</div>
            </div>
            <button
              type="button"
              onClick={() => void handleImportOldTranscript()}
              disabled={!oldTranscriptText.trim() || isImportingOldTranscript}
              className="px-4 py-2 bg-violet-700 hover:bg-violet-600 disabled:opacity-40 text-white rounded-xl text-xs font-semibold"
            >{isImportingOldTranscript ? 'Importing...' : 'Import Carryover Records'}</button>
          </div>

          <div className="lg:col-span-12 bg-white rounded-2xl p-6 border border-zinc-200 shadow-xs space-y-4">
            <div>
              <h2 className="text-base font-bold text-zinc-900">Bulk Point Entries With Student History</h2>
              <p className="text-xs text-zinc-500 font-mono">Paste one entry per line: student ID, points, event, optional note. Tab-separated spreadsheet rows and quoted CSV event names are supported.</p>
            </div>
            <textarea
              value={bulkPointsText}
              onChange={e => setBulkPointsText(e.target.value)}
              placeholder={'123456789\t2.5\tCommunity Cleanup\tVerified attendance'}
              rows={4}
              className="w-full p-3 bg-zinc-50 border border-zinc-200 rounded-xl text-xs font-mono text-zinc-900 focus:outline-hidden focus:border-zinc-500"
            />
            <button
              type="button"
              onClick={() => void handleBulkPoints()}
              disabled={!bulkPointsText.trim() || isSavingBulkPoints}
              className="px-4 py-2 bg-zinc-900 hover:bg-zinc-800 disabled:opacity-40 text-white rounded-xl text-xs font-semibold"
            >{isSavingBulkPoints ? 'Saving Entries...' : 'Save Point Entries'}
            </button>
          </div>
          
          {/* Award Discretionary Bonus Points (6 Cols) */}
          <div className="lg:col-span-6 bg-white rounded-2xl p-6 border border-zinc-200 shadow-xs space-y-4">
            <div>
              <h2 className="text-base font-bold text-zinc-900">
                Award Discretionary Bonus Points
              </h2>
              <p className="text-xs text-zinc-500 font-mono">
                Credit extra points for convention leads, club officers, or special chapter awards
              </p>
            </div>

            <form onSubmit={handleAwardBonus} className="space-y-3.5 text-xs font-sans">
              <div className="space-y-1">
                <label className="font-semibold text-zinc-700">Select Member</label>
                <select
                  value={bonusMemberId}
                  onChange={e => setBonusMemberId(e.target.value)}
                  className="w-full p-2.5 bg-zinc-50 border border-zinc-200 rounded-xl font-mono text-zinc-900 focus:outline-hidden focus:border-zinc-500 text-xs"
                >
                  {members.map(m => (
                    <option key={m.id} value={m.id}>
                      {m.name} ({m.email}) - Current: {(m.totalPoints || 0).toFixed(1)} pts
                    </option>
                  ))}
                </select>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label className="font-semibold text-zinc-700">Bonus Points</label>
                  <input
                    type="number"
                    step="0.5"
                    min="0.5"
                    max="40"
                    required
                    value={bonusPts}
                    onChange={e => setBonusPts(e.target.value)}
                    className="w-full p-2.5 bg-zinc-50 border border-zinc-200 rounded-xl font-mono text-zinc-900 focus:outline-hidden focus:border-zinc-500 font-bold"
                  />
                </div>

                <div className="space-y-1">
                  <label className="font-semibold text-zinc-700">Cap Enforcement</label>
                  <label className="flex items-center gap-2 p-2.5 bg-zinc-50 border border-zinc-200 rounded-xl cursor-pointer">
                    <input
                      type="checkbox"
                      checked={bonusOverCap}
                      onChange={e => setBonusOverCap(e.target.checked)}
                      className="rounded"
                    />
                    <span className="text-[11px] font-mono text-zinc-700">Override 40pt Cap</span>
                  </label>
                </div>
              </div>

              <div className="space-y-1">
                <label className="font-semibold text-zinc-700">Reason / Description</label>
                <input
                  type="text"
                  required
                  value={bonusReason}
                  onChange={e => setBonusReason(e.target.value)}
                  placeholder="e.g., State Convention planning committee lead"
                  className="w-full p-2.5 bg-zinc-50 border border-zinc-200 rounded-xl text-zinc-900 focus:outline-hidden focus:border-zinc-500"
                />
              </div>

              <button
                type="submit"
                disabled={members.length === 0}
                className="w-full py-2.5 bg-zinc-900 hover:bg-zinc-800 disabled:opacity-40 text-white rounded-xl font-semibold text-xs transition-colors flex items-center justify-center gap-1.5 shadow-xs"
              >
                <Sparkles className="w-3.5 h-3.5 text-amber-400" />
                <span>Credit Bonus Points</span>
              </button>
            </form>
          </div>

          {/* Chapter Event Category Manager (6 Cols) */}
          <div className="lg:col-span-6 bg-white rounded-2xl p-6 border border-zinc-200 shadow-xs space-y-4">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-base font-bold text-zinc-900">
                  Chapter Event Categories ({events.length})
                </h2>
                <p className="text-xs text-zinc-500 font-mono">
                  Official categories for the 5-hour Beta and 35-hour Non-Beta requirements
                </p>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2 text-xs font-mono">
              <div className="rounded-lg border border-zinc-200 bg-zinc-50 p-2.5">
                <span className="text-zinc-500">Beta-specific</span>
                <strong className="ml-2 text-zinc-900">{events.filter(event => event.type === 'BETA').length} categories · {config.betaHoursTarget ?? 5} hrs required</strong>
              </div>
              <div className="rounded-lg border border-zinc-200 bg-zinc-50 p-2.5">
                <span className="text-zinc-500">Non-Beta</span>
                <strong className="ml-2 text-zinc-900">{events.filter(event => event.type === 'NONBETA').length} categories · {config.nonBetaHoursTarget ?? 35} hrs required</strong>
              </div>
            </div>
            <p className="text-[11px] text-zinc-500">Beta-specific includes Beta chapter meetings and activities. Non-Beta means volunteer service outside Beta, including opportunities shared by the chapter.</p>

            <section className="space-y-2 rounded-xl border border-amber-200 bg-amber-50/70 p-3.5">
              <div>
                <h3 className="text-sm font-bold text-amber-950">Submission categories not in the official catalog ({unlistedSubmissionCategories.length})</h3>
                <p className="mt-1 text-[11px] text-amber-900">Student submissions do not create shared events. Promote a category only if it should appear as an official choice for future submissions.</p>
              </div>
              {unlistedSubmissionCategories.length === 0 ? (
                <p className="text-xs text-amber-900">All submission categories are listed above.</p>
              ) : (
                <ul className="max-h-56 divide-y divide-amber-200 overflow-y-auto">
                  {unlistedSubmissionCategories.map(category => (
                    <li key={category.name.toLowerCase()} className="flex flex-col gap-2 py-2 sm:flex-row sm:items-center sm:justify-between">
                      <div className="min-w-0">
                        <p className="truncate text-xs font-semibold text-amber-950">{category.name}</p>
                        <p className="text-[11px] text-amber-900">{category.submissions} submissions · {category.approvedHours.toFixed(1)} approved hours</p>
                      </div>
                      <div className="flex shrink-0 gap-2">
                        <button type="button" onClick={() => promoteSubmissionCategory(category.name, 'BETA')} className="min-h-9 rounded-lg border border-zinc-300 bg-white px-2.5 text-[11px] font-semibold text-zinc-800 hover:bg-zinc-100">Add as Beta</button>
                        <button type="button" onClick={() => promoteSubmissionCategory(category.name, 'NONBETA')} className="min-h-9 rounded-lg border border-zinc-300 bg-white px-2.5 text-[11px] font-semibold text-zinc-800 hover:bg-zinc-100">Add as Non-Beta</button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <form
              onSubmit={async e => {
                e.preventDefault();
                const name = newEventName.trim();
                if (!name) return;
                try {
                  await BetaStorage.addEvent({
                    name,
                    type: newEventType,
                    description: newEventDesc.trim() || 'Official chapter service activity'
                  });
                  setNewEventName('');
                  setNewEventDesc('');
                  showToast({ title: 'Event Created', message: `Added category: ${name}`, type: 'success' });
                  onRefresh();
                } catch (error) {
                  showToast({
                    title: 'Event Not Created',
                    message: error instanceof Error ? error.message : 'Firebase did not confirm the category creation.',
                    type: 'error'
                  });
                }
              }}
              className="space-y-2.5 p-3.5 bg-zinc-50 rounded-xl border border-zinc-200 text-xs"
            >
              <div className="grid grid-cols-3 gap-2">
                <input
                  type="text"
                  required
                  placeholder="Event Category Name..."
                  value={newEventName}
                  onChange={e => setNewEventName(e.target.value)}
                  className="col-span-2 p-2 bg-white border border-zinc-200 rounded-lg text-xs"
                />
                <select
                  value={newEventType}
                  onChange={e => setNewEventType(e.target.value as 'BETA' | 'NONBETA')}
                  className="p-2 bg-white border border-zinc-200 rounded-lg text-xs font-mono font-bold"
                >
                  <option value="BETA">BETA</option>
                  <option value="NONBETA">NON-BETA</option>
                </select>
              </div>
              <div className="flex gap-2">
                <input
                  type="text"
                  placeholder="Short description..."
                  value={newEventDesc}
                  onChange={e => setNewEventDesc(e.target.value)}
                  className="flex-1 p-2 bg-white border border-zinc-200 rounded-lg text-xs"
                />
                <button
                  type="submit"
                  className="px-3 py-2 bg-zinc-900 text-white rounded-lg font-semibold text-xs flex items-center gap-1 shrink-0 shadow-xs"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Add</span>
                </button>
              </div>
            </form>

            <div className="space-y-2 max-h-56 overflow-y-auto pr-1 text-xs">
              {events.length === 0 && <p className="rounded-xl border border-dashed border-zinc-300 p-4 text-center text-xs text-zinc-500">No official categories yet. Add categories here or promote a student submission category above.</p>}
              {events.map(evt => (
                <div
                  key={evt.id}
                  className="p-2.5 bg-zinc-50 rounded-xl border border-zinc-100 flex items-center justify-between gap-2"
                >
                  <div className="min-w-0">
                    <span className="font-semibold text-zinc-900 truncate block">{evt.name}</span>
                    {editingEventId === evt.id ? (
                      <input
                        aria-label={`Description for ${evt.name}`}
                        value={editingEventDescription}
                        onChange={e => setEditingEventDescription(e.target.value)}
                        className="mt-1 min-h-9 w-full rounded-lg border border-zinc-200 bg-white px-2 text-xs text-zinc-800"
                      />
                    ) : (
                      <span className="text-[11px] text-zinc-400 font-mono truncate block">{evt.description}</span>
                    )}
                    <span className="text-[11px] text-zinc-500 font-mono">{submissions.filter(submission => submission.category.trim().toLowerCase() === evt.name.trim().toLowerCase()).length} linked submissions</span>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    {editingEventId === evt.id ? (
                      <select
                        aria-label={`Service type for ${evt.name}`}
                        value={editingEventType}
                        onChange={e => setEditingEventType(e.target.value as 'BETA' | 'NONBETA')}
                        className="min-h-9 rounded-lg border border-zinc-200 bg-white px-2 text-[10px] font-mono font-bold"
                      >
                        <option value="BETA">BETA</option>
                        <option value="NONBETA">NON-BETA</option>
                      </select>
                    ) : (
                      <span className={`px-2 py-0.5 rounded text-[10px] font-mono font-bold uppercase ${evt.type === 'BETA' ? 'bg-zinc-200 text-zinc-800' : 'bg-zinc-100 text-zinc-600'}`}>
                        {evt.type}
                      </span>
                    )}
                    {editingEventId === evt.id ? (
                      <>
                        <button type="button" onClick={() => handleSaveEventCategory(evt)} className="min-h-9 rounded-lg bg-zinc-900 px-2.5 text-[11px] font-semibold text-white">Save</button>
                        <button type="button" onClick={() => setEditingEventId(null)} className="min-h-9 rounded-lg bg-zinc-100 px-2 text-[11px] text-zinc-700">Cancel</button>
                      </>
                    ) : (
                      <button
                        type="button"
                        onClick={() => {
                          setEditingEventId(evt.id);
                          setEditingEventType(evt.type);
                          setEditingEventDescription(evt.description || '');
                        }}
                        className="min-h-9 rounded-lg bg-zinc-100 px-2.5 text-[11px] font-semibold text-zinc-700 hover:bg-zinc-200"
                      >Edit</button>
                    )}
                    <button
                      type="button"
                      onClick={async () => {
                        const linkedSubmissions = submissions.filter(submission => submission.category.trim().toLowerCase() === evt.name.trim().toLowerCase()).length;
                        if (linkedSubmissions > 0 && !window.confirm(`Remove "${evt.name}" from the official catalog? The ${linkedSubmissions} existing submissions will remain in student history and appear as unlisted until the category is added again.`)) return;
                        const result = await BetaStorage.deleteEvent(evt.id);
                        if (!result.success) {
                          showToast({ title: 'Category Not Deleted', message: result.error || 'Unable to remove the category.', type: 'error' });
                          return;
                        }
                        showToast({ title: 'Event Removed', message: `Removed ${evt.name}. Existing submissions and points remain; ${result.preserved || 0} approved records kept their classification.`, type: 'info' });
                        onRefresh();
                      }}
                      className="p-1 text-zinc-400 hover:text-red-600 rounded"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>

          </div>

        </div>
      )}

      {/* TAB 4: SETTINGS & DATABASE MANAGEMENT */}
      {activeTab === 'settings' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          
          {/* Chapter Rules & Passcode (7 Cols) */}
          <div className="lg:col-span-7 bg-white rounded-2xl p-6 border border-zinc-200 shadow-xs space-y-5">
            <div>
              <h2 className="text-base font-bold text-zinc-900">
                Chapter Configuration & Security
              </h2>
              <p className="text-xs text-zinc-500 font-mono">
                The annual point cap is fixed at 40. Configure Beta service-hour requirements and the officer passcode here.
              </p>
            </div>

            <form onSubmit={handleSaveSettings} className="space-y-4 text-xs">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-1">
                  <label className="font-semibold text-zinc-800">Annual Point Cap</label>
                  <div className="w-full rounded-xl border border-zinc-200 bg-zinc-100 p-2.5 font-mono font-bold text-zinc-700">
                    40 points (fixed)
                  </div>
                  <p className="text-[11px] text-zinc-400 font-mono">
                    All single logs and bulk approvals cap at 40 points.
                  </p>
                </div>

                <div className="space-y-1">
                  <label className="font-semibold text-zinc-800">
                    Hours-to-Points Multiplier
                  </label>
                  <input
                    type="number"
                    step="0.1"
                    min="0.1"
                    max="5.0"
                    required
                    value={editRate}
                    onChange={e => setEditRate(e.target.value)}
                    className="w-full p-2.5 bg-zinc-50 border border-zinc-200 rounded-xl font-mono text-zinc-900 font-bold focus:outline-hidden focus:border-zinc-500"
                  />
                  <p className="text-[11px] text-zinc-400 font-mono">
                    1.0 hr = {editRate} Beta Points
                  </p>
                </div>
              </div>

              <fieldset className="space-y-2 rounded-xl border border-zinc-200 bg-zinc-50 p-3.5">
                <legend className="px-1 text-xs font-bold text-zinc-900">Annual Service Hour Requirements</legend>
                <p className="text-[11px] text-zinc-500">These approved-hour targets are tracked separately from Beta points.</p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <label htmlFor="beta-hours-target" className="text-xs font-semibold text-zinc-700">Beta-specific hours</label>
                    <input id="beta-hours-target" type="number" min="0" step="0.5" value={editBetaHoursTarget} onChange={e => setEditBetaHoursTarget(e.target.value)} className="w-full min-h-11 rounded-lg border border-zinc-200 bg-white px-3 text-base sm:text-xs font-mono text-zinc-900" />
                  </div>
                  <div className="space-y-1">
                    <label htmlFor="nonbeta-hours-target" className="text-xs font-semibold text-zinc-700">Non-Beta hours</label>
                    <input id="nonbeta-hours-target" type="number" min="0" step="0.5" value={editNonBetaHoursTarget} onChange={e => setEditNonBetaHoursTarget(e.target.value)} className="w-full min-h-11 rounded-lg border border-zinc-200 bg-white px-3 text-base sm:text-xs font-mono text-zinc-900" />
                  </div>
                </div>
              </fieldset>

              <div className="space-y-1">
                <label className="font-semibold text-zinc-800">Officer Master Passcode</label>
                <input
                  type="text"
                  required
                  value={editCode}
                  onChange={e => setEditCode(e.target.value)}
                  className="w-full p-2.5 bg-zinc-50 border border-zinc-200 rounded-xl font-mono text-zinc-900 font-bold focus:outline-hidden focus:border-zinc-500"
                />
                <p className="text-[11px] text-zinc-400 font-mono">
                  Used by chapter sponsors and student officers to unlock this portal.
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-1">
                  <label className="font-semibold text-zinc-800">Chapter / Club Name</label>
                  <input
                    type="text"
                    required
                    value={editClubName}
                    onChange={e => setEditClubName(e.target.value)}
                    className="w-full p-2.5 bg-zinc-50 border border-zinc-200 rounded-xl text-zinc-900 focus:outline-hidden focus:border-zinc-500"
                  />
                </div>
                <div className="space-y-1">
                  <label className="font-semibold text-zinc-800">School / Organization</label>
                  <input
                    type="text"
                    required
                    value={editSchoolName}
                    onChange={e => setEditSchoolName(e.target.value)}
                    className="w-full p-2.5 bg-zinc-50 border border-zinc-200 rounded-xl text-zinc-900 focus:outline-hidden focus:border-zinc-500"
                  />
                </div>
              </div>

              <button
                type="submit"
                className="px-5 py-2.5 bg-zinc-900 hover:bg-zinc-800 text-white rounded-xl font-semibold text-xs transition-colors flex items-center gap-1.5 shadow-xs"
              >
                <Check className="w-4 h-4" />
                <span>Save Chapter Settings</span>
              </button>
            </form>
          </div>

          {/* Database Control & Longevity Health (5 Cols) */}
          <div className="lg:col-span-5 bg-white rounded-2xl p-6 border border-zinc-200 shadow-xs space-y-5">
            <div>
              <h2 className="text-base font-bold text-zinc-900">
                Storage & Database Longevity
              </h2>
              <p className="text-xs text-zinc-500 font-mono">
                Multi-year storage health status and database initialization
              </p>
            </div>

            {/* Storage Health Card */}
            <div className="p-4 bg-emerald-50/60 rounded-xl border border-emerald-200 text-xs space-y-2">
              <div className="flex items-center justify-between">
                <span className="font-bold text-emerald-950 flex items-center gap-1.5">
                  <HardDrive className="w-4 h-4 text-emerald-700" />
                  <span>Storage Engine Health</span>
                </span>
                <span className="font-mono text-[11px] font-bold text-emerald-800 bg-emerald-100 px-2 py-0.5 rounded">
                  Optimized
                </span>
              </div>
              <p className="text-emerald-900 text-[11px] font-mono leading-relaxed">
                Verification photo slips are compressed and archived into <strong>IndexedDB</strong>, preventing browser localStorage limits from exhausting over 2 weeks, 7 months, or multiple academic years.
              </p>
              <div className="flex items-center justify-between text-[11px] font-mono text-emerald-900 pt-1 border-t border-emerald-200/60">
                <span>IndexedDB Allocated: <strong>{storageEstimate.usageMB}</strong></span>
                <span>Storage Quota: <strong>{storageEstimate.quotaMB}</strong></span>
              </div>
            </div>

            {/* Option A: Start Fresh with 0 Members */}
            <div className="p-4 bg-zinc-50 rounded-xl border border-zinc-200 space-y-2">
              <h3 className="font-bold text-zinc-900 text-xs flex items-center gap-1.5">
                <Trash2 className="w-3.5 h-3.5 text-zinc-700" />
                <span>Start Fresh with 0 Members</span>
              </h3>
              <p className="text-[11px] text-zinc-500 font-mono">
                Clears all sample test submissions so you can launch for your official school chapter.
              </p>
              <button
                type="button"
                onClick={() => {
                  BetaStorage.clearToZeroState();
                  showToast({ title: 'Zero State Ready', message: 'Chapter initialized with 0 members for official launch.', type: 'warning' });
                  onRefresh();
                }}
                className="px-3.5 py-2 bg-zinc-900 hover:bg-zinc-800 text-white rounded-xl font-mono text-xs font-semibold shadow-xs transition-colors"
              >
                Clear All to 0 Members
              </button>
            </div>

            {/* Option B: Load Sample Members */}
            <div className="p-4 bg-zinc-50 rounded-xl border border-zinc-200 space-y-2">
              <h3 className="font-bold text-zinc-900 text-xs flex items-center gap-1.5">
                <Sparkles className="w-3.5 h-3.5 text-zinc-700" />
                <span>Load Sample Chapter Data</span>
              </h3>
              <p className="text-[11px] text-zinc-500 font-mono">
                Populate sample students, logs, and queue for evaluation or demonstration.
              </p>
              <button
                type="button"
                onClick={() => {
                  BetaStorage.resetToSeedData();
                  showToast({ title: 'Sample Data Loaded', message: 'Populated sample member roster and submissions.', type: 'info' });
                  onRefresh();
                }}
                className="px-3.5 py-2 bg-zinc-100 hover:bg-zinc-200 text-zinc-800 border border-zinc-300 rounded-xl font-mono text-xs font-semibold transition-colors cursor-pointer"
              >
                Load Sample Chapter Data
              </button>
            </div>

          </div>

        </div>
      )}

      {/* Point Adjustment & Review Modal */}
      {reviewSub && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="w-full max-w-md bg-white rounded-2xl border border-zinc-200 shadow-xl p-6 space-y-4 animate-in zoom-in-95">
            <div className="flex items-start justify-between">
              <div>
                <span className="px-2 py-0.5 rounded bg-zinc-100 text-zinc-800 text-[10px] font-mono font-bold uppercase">
                  Slip #{reviewSub.id}
                </span>
                <h3 className="text-base font-bold text-zinc-900 mt-1">
                  Adjust & Review Submission
                </h3>
                <p className="text-xs text-zinc-500 font-mono">
                  {reviewSub.studentName} &bull; {reviewSub.category}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setReviewSub(null)}
                className="text-zinc-400 hover:text-zinc-700 p-1 text-base font-bold"
              >
                &times;
              </button>
            </div>

            <div className="space-y-3 text-xs">
              <div className="p-3 bg-zinc-50 rounded-xl border border-zinc-200 font-mono space-y-1">
                <div>Date of Service: <strong>{formatDate(reviewSub.date)}</strong></div>
                <div>Hours Claimed: <strong>{reviewSub.hours} hrs</strong></div>
                {reviewSub.comments && <div>Student Note: <span className="text-zinc-600">{reviewSub.comments}</span></div>}
              </div>

              {reviewSub.hours > 0 && (
                <fieldset className="space-y-2">
                  <legend className="font-semibold text-zinc-700">Officer-assigned service type</legend>
                  <p className="text-[11px] text-zinc-500">This determines which chapter hour requirement these approved hours count toward.</p>
                  <div className="grid grid-cols-2 gap-2">
                    {([
                      ['BETA', 'Beta-specific'],
                      ['NONBETA', 'Non-Beta']
                    ] as const).map(([value, label]) => (
                      <button
                        key={value}
                        type="button"
                        aria-pressed={reviewActivityType === value}
                        onClick={() => setReviewActivityType(value)}
                        className={`min-h-11 rounded-xl border px-3 py-2 font-semibold transition-colors ${reviewActivityType === value ? 'border-zinc-900 bg-zinc-900 text-white' : 'border-zinc-200 bg-zinc-50 text-zinc-700 hover:bg-zinc-100'}`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </fieldset>
              )}

              <div className="space-y-1">
                <label className="font-semibold text-zinc-700">Points to Credit</label>
                <input
                  type="number"
                  step="0.1"
                  value={customPts}
                  onChange={e => setCustomPts(e.target.value)}
                  className="w-full p-2.5 bg-zinc-50 border border-zinc-200 rounded-xl font-mono text-zinc-900 font-bold focus:outline-hidden focus:border-zinc-500"
                />
              </div>

              <div className="space-y-1">
                <label className="font-semibold text-zinc-700">Officer Feedback / Note to Student</label>
                <textarea
                  rows={2}
                  value={reviewNote}
                  onChange={e => setReviewNote(e.target.value)}
                  placeholder="e.g., Verified supervisor contact. Excellent dedication!"
                  className="w-full p-2.5 bg-zinc-50 border border-zinc-200 rounded-xl text-zinc-900 focus:outline-hidden focus:border-zinc-500"
                />
              </div>
            </div>

            <div className="flex items-center justify-between gap-2 pt-2 border-t border-zinc-100">
              <button
                type="button"
                onClick={handleRejectReviewModal}
                className="px-3 py-2 bg-red-50 hover:bg-red-100 text-red-700 border border-red-200 rounded-xl text-xs font-mono font-semibold transition-colors"
              >
                Reject Slip
              </button>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setReviewSub(null)}
                  className="px-3 py-2 bg-zinc-100 hover:bg-zinc-200 text-zinc-700 rounded-xl text-xs"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleSaveReviewModal}
                  className="px-4 py-2 bg-zinc-900 hover:bg-zinc-800 text-white rounded-xl text-xs font-semibold shadow-xs"
                >
                  Save & Approve
                </button>
              </div>
            </div>

          </div>
        </div>
      )}


      {editingMember && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40 backdrop-blur-xs">
          <div className="bg-white rounded-2xl w-full max-w-md shadow-xl border border-zinc-200 overflow-hidden animate-in fade-in duration-150">
            <div className="p-4 bg-zinc-900 text-white flex justify-between items-center">
              <h3 className="font-bold text-sm flex items-center gap-1.5"><User className="w-4 h-4" /> Edit Roster Member</h3>
              <button onClick={() => setEditingMember(null)} className="text-zinc-400 hover:text-white">
                <XCircle className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={handleEditMemberSave} className="p-5 space-y-4">
              <div className="grid grid-cols-2 gap-3 text-xs">
                <div className="space-y-1">
                  <label className="font-semibold text-zinc-700">First Name</label>
                  <input type="text" value={editMemFirstName} onChange={e => setEditMemFirstName(e.target.value)} required className="w-full p-2.5 rounded-xl border border-zinc-200 bg-zinc-50 focus:border-zinc-500 focus:outline-hidden" />
                </div>
                <div className="space-y-1">
                  <label className="font-semibold text-zinc-700">Last Name</label>
                  <input type="text" value={editMemLastName} onChange={e => setEditMemLastName(e.target.value)} required className="w-full p-2.5 rounded-xl border border-zinc-200 bg-zinc-50 focus:border-zinc-500 focus:outline-hidden" />
                </div>
              </div>
              <div className="space-y-1 text-xs">
                <label className="font-semibold text-zinc-700">Email Address</label>
                <input type="email" value={editMemEmail} onChange={e => setEditMemEmail(e.target.value)} required className="w-full p-2.5 rounded-xl border border-zinc-200 bg-zinc-50 focus:border-zinc-500 focus:outline-hidden" />
              </div>
              <div className="grid grid-cols-2 gap-3 text-xs">
                <div className="space-y-1">
                  <label className="font-semibold text-zinc-700">Grade Level</label>
                  <select value={editMemGrade} onChange={e => setEditMemGrade(Number(e.target.value))} className="w-full p-2.5 rounded-xl border border-zinc-200 bg-zinc-50 focus:border-zinc-500 focus:outline-hidden">
                    <option value={9}>9th Grade</option>
                    <option value={10}>10th Grade</option>
                    <option value={11}>11th Grade</option>
                    <option value={12}>12th Grade</option>
                  </select>
                </div>
                <div className="space-y-1">
                  <label className="font-semibold text-zinc-700">Total Points Override</label>
                  <input type="number" step="0.1" value={editMemPoints} onChange={e => setEditMemPoints(e.target.value)} required className="w-full p-2.5 rounded-xl border border-zinc-200 bg-zinc-50 focus:border-zinc-500 focus:outline-hidden font-bold" />
                </div>
              </div>
              <div className="flex gap-2 pt-2">
                <button type="button" onClick={() => setEditingMember(null)} className="flex-1 px-4 py-2.5 bg-zinc-100 hover:bg-zinc-200 text-zinc-800 rounded-xl text-xs font-semibold transition-colors">Cancel</button>
                <button type="submit" className="flex-1 px-4 py-2.5 bg-zinc-900 hover:bg-zinc-800 text-white rounded-xl text-xs font-semibold shadow-xs transition-colors flex items-center justify-center gap-1.5"><Save className="w-3.5 h-3.5" /> Save Profile</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};