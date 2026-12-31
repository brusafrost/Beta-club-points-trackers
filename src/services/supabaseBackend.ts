import { getSupabaseClient, PROOF_BUCKET } from '../supabase';
import type {
  AppConfig,
  AuditLog,
  DeletedMember,
  EventItem,
  MeetingPointAward,
  Member,
  Officer,
  OldTranscriptEntry,
  ServiceActivityType,
  Submission
} from '../types';
import type { PublicDirectoryEntry } from './publicDirectory';
import { ProofImageStore } from './imageStore';

let activeOfficerToken = '';

export function setSupabaseOfficerToken(token: string): void {
  activeOfficerToken = token || '';
}

export function getSupabaseOfficerToken(): string {
  return activeOfficerToken;
}

async function callRpc<T>(fnName: string, params?: Record<string, unknown>): Promise<T> {
  const client = getSupabaseClient();
  const { data, error } = await client.rpc(fnName, params);
  if (error) {
    throw new Error(error.message || `Supabase RPC ${fnName} failed.`);
  }
  return data as T;
}

function parseDataUrl(dataUrl: string): { contentType: string; blob: Blob; ext: string } | null {
  const match = /^data:([^;]+);base64,(.+)$/s.exec(dataUrl.trim());
  if (!match) return null;
  const contentType = match[1].toLowerCase().trim();
  const binary = atob(match[2]);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  let ext = 'jpg';
  if (contentType.includes('png')) ext = 'png';
  else if (contentType.includes('webp')) ext = 'webp';
  else if (contentType.includes('gif')) ext = 'gif';
  else if (contentType.includes('pdf')) ext = 'pdf';
  return { contentType, blob: new Blob([bytes], { type: contentType }), ext };
}

export const SupabaseBackend = {
  async getPublicConfig(): Promise<AppConfig> {
    const res = await callRpc<Partial<AppConfig>>('get_public_config');
    return {
      pointCap: Number(res?.pointCap ?? 40),
      hoursRate: Number(res?.hoursRate ?? 1),
      betaHoursTarget: Number(res?.betaHoursTarget ?? 5),
      nonBetaHoursTarget: Number(res?.nonBetaHoursTarget ?? 35),
      officerCode: '', // Never exposed to browsers.
      clubName: String(res?.clubName ?? 'High School Beta Club'),
      academicYear: String(res?.academicYear ?? '2026-2027'),
      schoolName: String(res?.schoolName ?? 'Grayson High School')
    };
  },

  async getStudentEvents(): Promise<EventItem[]> {
    const rows = await callRpc<EventItem[]>('get_student_events');
    return Array.isArray(rows) ? rows : [];
  },

  async getStudentDirectory(): Promise<PublicDirectoryEntry[]> {
    const rows = await callRpc<PublicDirectoryEntry[]>('get_student_directory');
    return Array.isArray(rows) ? rows : [];
  },

  async loginStudent(studentId: string): Promise<{ success: boolean; member?: Member; error?: string }> {
    return callRpc('login_student', { p_student_id: studentId });
  },

  async registerMember(
    firstName: string,
    lastName: string,
    studentId: string,
    email: string,
    gradeLevel: number
  ): Promise<{ success: boolean; member?: Member; error?: string }> {
    return callRpc('register_member', {
      p_first_name: firstName,
      p_last_name: lastName,
      p_student_id: studentId,
      p_email: email,
      p_grade_level: gradeLevel
    });
  },

  async updateStudentProfile(
    memberId: string,
    studentId: string,
    firstName: string,
    lastName: string,
    email: string,
    gradeLevel?: number
  ): Promise<{ success: boolean; error?: string }> {
    return callRpc('update_student_profile', {
      p_member_id: memberId,
      p_student_id: studentId,
      p_first_name: firstName,
      p_last_name: lastName,
      p_email: email,
      p_grade_level: gradeLevel ?? null
    });
  },

  async getStudentHistoryPage<T>(
    memberId: string,
    collection: 'submissions' | 'meetingPointAwards' | 'oldTranscriptEntries',
    limit = 10,
    offset = 0
  ): Promise<{ rows: T[]; hasMore: boolean }> {
    const res = await callRpc<{ rows?: T[]; hasMore?: boolean }>('get_student_history_page', {
      p_member_id: memberId,
      p_collection: collection,
      p_limit: limit,
      p_offset: offset
    });
    return {
      rows: Array.isArray(res?.rows) ? res.rows : [],
      hasMore: Boolean(res?.hasMore)
    };
  },

  async submitServiceHours(params: {
    id: string;
    studentName: string;
    studentId?: string;
    studentEmail: string;
    category: string;
    hours: number;
    date: string;
    assignedTo: string;
    proofUrl: string;
    comments?: string;
  }): Promise<{ success: boolean; submission?: Submission; error?: string }> {
    let proofPath = '';
    const trimmedProof = params.proofUrl?.trim() || '';
    if (trimmedProof) {
      const parsed = parseDataUrl(trimmedProof);
      if (parsed) {
        const safeId = params.id.replace(/[^a-zA-Z0-9_-]/g, '_');
        proofPath = `${safeId}.${parsed.ext}`;
        const client = getSupabaseClient();
        const { error: uploadError } = await client.storage
          .from(PROOF_BUCKET)
          .upload(proofPath, parsed.blob, { contentType: parsed.contentType, upsert: true });
        if (uploadError) {
          return {
            success: false,
            error: `Could not upload verification photo: ${uploadError.message}`
          };
        }
      } else {
        proofPath = trimmedProof;
      }
    }

    const res = await callRpc<{
      success: boolean;
      id?: string;
      timestamp?: string;
      memberMatchStatus?: string;
      error?: string;
    }>('submit_service_hours', {
      p_id: params.id,
      p_student_name: params.studentName,
      p_student_id: params.studentId ?? null,
      p_student_email: params.studentEmail,
      p_category: params.category,
      p_hours: params.hours,
      p_date: params.date,
      p_assigned_to: params.assignedTo,
      p_proof_path: proofPath,
      p_has_proof: Boolean(proofPath),
      p_comments: params.comments ?? null
    });

    if (!res?.success) return { success: false, error: res?.error || 'Submission failed.' };

    const submission: Submission = {
      id: params.id,
      studentName: params.studentName,
      studentId: params.studentId,
      studentEmail: params.studentEmail,
      category: params.category,
      hours: params.hours,
      points: 0,
      date: params.date,
      assignedTo: params.assignedTo,
      proofUrl: /^https?:\/\//i.test(proofPath) ? proofPath : '',
      proofPath,
      hasProof: Boolean(proofPath),
      status: 'Pending',
      timestamp: res.timestamp || new Date().toISOString(),
      comments: params.comments,
      memberMatchStatus: res.memberMatchStatus
    };
    if (trimmedProof) {
      await ProofImageStore.saveProofImageForSubmission(submission, trimmedProof);
    }
    return { success: true, submission };
  },

  async updateStudentSubmissionComment(
    subId: string,
    studentId: string,
    comments: string
  ): Promise<{ success: boolean; error?: string }> {
    return callRpc('update_student_submission_comment', {
      p_sub_id: subId,
      p_student_id: studentId,
      p_comments: comments
    });
  },

  async verifyOfficerCode(code: string): Promise<{ success: boolean; token?: string; error?: string }> {
    const res = await callRpc<{ success: boolean; token?: string; error?: string }>('verify_officer_code', {
      p_code: code,
      p_client_key: typeof window !== 'undefined' ? window.location.hostname : 'global'
    });
    if (res?.success && res.token) {
      setSupabaseOfficerToken(res.token);
    }
    return res;
  },

  async revokeOfficerSession(): Promise<void> {
    if (!activeOfficerToken) return;
    const token = activeOfficerToken;
    activeOfficerToken = '';
    try {
      await callRpc('revoke_officer_session', { p_token: token });
    } catch {
      // Best-effort cleanup on sign-out.
    }
  },

  async officerGetSubmissionsPage(
    status: 'Pending' | 'HISTORICAL' | 'ALL',
    limit = 25,
    offset = 0
  ): Promise<{ rows: Submission[]; hasMore: boolean }> {
    const res = await callRpc<{ rows?: Submission[]; hasMore?: boolean }>('officer_get_submissions_page', {
      p_token: activeOfficerToken,
      p_status: status,
      p_limit: limit,
      p_offset: offset
    });
    return { rows: Array.isArray(res?.rows) ? res.rows : [], hasMore: Boolean(res?.hasMore) };
  },

  async officerGetRosterPage(limit = 25, offset = 0): Promise<{ rows: Member[]; hasMore: boolean }> {
    const res = await callRpc<{ rows?: Member[]; hasMore?: boolean }>('officer_get_roster_page', {
      p_token: activeOfficerToken,
      p_limit: limit,
      p_offset: offset
    });
    return { rows: Array.isArray(res?.rows) ? res.rows : [], hasMore: Boolean(res?.hasMore) };
  },

  async officerGetAdminPage<T = DeletedMember | AuditLog | MeetingPointAward | OldTranscriptEntry | Officer>(
    collection: 'deletedMembers' | 'auditLogs' | 'meetingPointAwards' | 'oldTranscriptEntries' | 'officers',
    limit = 25,
    offset = 0
  ): Promise<{ rows: T[]; hasMore: boolean }> {
    const res = await callRpc<{ rows?: T[]; hasMore?: boolean }>('officer_get_admin_page', {
      p_token: activeOfficerToken,
      p_collection: collection,
      p_limit: limit,
      p_offset: offset
    });
    return { rows: Array.isArray(res?.rows) ? res.rows : [], hasMore: Boolean(res?.hasMore) };
  },

  // --- All 24 session-gated officer mutations ---
  officerUpdateConfig: (patch: Partial<AppConfig>) =>
    callRpc<AppConfig>('officer_update_config', { p_token: activeOfficerToken, p_patch: patch }),
  officerAddOfficer: (officer: Officer) =>
    callRpc<void>('officer_add_officer', {
      p_token: activeOfficerToken,
      p_email: officer.email,
      p_name: officer.name,
      p_title: officer.title ?? null
    }),
  officerRemoveOfficer: (email: string) =>
    callRpc<void>('officer_remove_officer', { p_token: activeOfficerToken, p_email: email }),
  officerAddEvent: (evt: EventItem) =>
    callRpc<EventItem>('officer_add_event', {
      p_token: activeOfficerToken,
      p_id: evt.id,
      p_name: evt.name,
      p_type: evt.type,
      p_description: evt.description,
      p_default_hours_rate: evt.defaultHoursRate ?? null
    }),
  officerUpdateEvent: (id: string, type: EventItem['type'], description: string) =>
    callRpc<{ success: boolean; error?: string }>('officer_update_event', {
      p_token: activeOfficerToken,
      p_id: id,
      p_type: type,
      p_description: description
    }),
  officerDeleteEvent: (id: string) =>
    callRpc<{ success: boolean; error?: string }>('officer_delete_event', {
      p_token: activeOfficerToken,
      p_id: id
    }),
  officerSetMemberTotalPoints: (memberId: string, desiredTotal: number) =>
    callRpc<{ success: boolean; error?: string }>('officer_set_member_total_points', {
      p_token: activeOfficerToken,
      p_member_id: memberId,
      p_desired_total: desiredTotal
    }),
  officerUpdateMemberInline: (memberId: string, field: string, value: string | number) =>
    callRpc<boolean>('officer_update_member_inline', {
      p_token: activeOfficerToken,
      p_member_id: memberId,
      p_field: field,
      p_value: String(value)
    }),
  officerRemoveMember: (memberId: string) =>
    callRpc<{ success: boolean; archiveId?: string; error?: string }>('officer_remove_member', {
      p_token: activeOfficerToken,
      p_member_id: memberId
    }),
  officerRestoreMember: (archiveId: string) =>
    callRpc<{ success: boolean; error?: string }>('officer_restore_member', {
      p_token: activeOfficerToken,
      p_archive_id: archiveId
    }),
  officerPermanentlyDeleteArchivedMember: (archiveId: string) =>
    callRpc<{ success: boolean; error?: string }>('officer_permanently_delete_archived_member', {
      p_token: activeOfficerToken,
      p_archive_id: archiveId
    }),
  officerBulkImportMembers: (rows: Array<Record<string, unknown>>) =>
    callRpc<{ added: number; updated: number; merged: number }>('officer_bulk_import_members', {
      p_token: activeOfficerToken,
      p_rows: rows
    }),
  officerApproveSubmission: (
    subId: string,
    customPoints?: number,
    notes?: string,
    activityType?: ServiceActivityType
  ) =>
    callRpc<{ success: boolean; actualPoints: number; capMsg?: string; error?: string }>(
      'officer_approve_submission',
      {
        p_token: activeOfficerToken,
        p_sub_id: subId,
        p_custom_points: customPoints ?? null,
        p_notes: notes ?? null,
        p_activity_type: activityType ?? null
      }
    ),
  officerRejectSubmission: (subId: string, notes?: string) =>
    callRpc<{ success: boolean; error?: string }>('officer_reject_submission', {
      p_token: activeOfficerToken,
      p_sub_id: subId,
      p_notes: notes ?? null
    }),
  officerBatchApprovePending: (activityType?: ServiceActivityType) =>
    callRpc<{ success: boolean; count: number; skipped: number; capped: number; error?: string }>(
      'officer_batch_approve_pending',
      { p_token: activeOfficerToken, p_activity_type: activityType ?? null }
    ),
  officerBatchRejectPending: (notes: string) =>
    callRpc<{ success: boolean; count: number; error?: string }>('officer_batch_reject_pending', {
      p_token: activeOfficerToken,
      p_notes: notes
    }),
  officerUpdateSubmissionNotes: (subId: string, notes: string) =>
    callRpc<{ success: boolean; error?: string }>('officer_update_submission_notes', {
      p_token: activeOfficerToken,
      p_sub_id: subId,
      p_notes: notes
    }),
  officerDeleteSubmission: (subId: string) =>
    callRpc<{ success: boolean; proofPath?: string; error?: string }>('officer_delete_submission', {
      p_token: activeOfficerToken,
      p_sub_id: subId
    }),
  officerArchiveSubmissions: (subIds?: string[]) =>
    callRpc<{ success: boolean; count: number; error?: string }>('officer_archive_submissions', {
      p_token: activeOfficerToken,
      p_sub_ids: subIds ?? null
    }),
  officerUnarchiveSubmissions: (subIds?: string[]) =>
    callRpc<{ success: boolean; count: number; error?: string }>('officer_unarchive_submissions', {
      p_token: activeOfficerToken,
      p_sub_ids: subIds ?? null
    }),
  officerAwardBulkMeetingPoint: (memberIds: string[], meetingName: string) =>
    callRpc<{ success: boolean; awarded?: number; skipped?: number; error?: string }>(
      'officer_award_bulk_meeting_point',
      { p_token: activeOfficerToken, p_member_ids: memberIds, p_meeting_name: meetingName }
    ),
  officerAwardBonusPoints: (
    memberId: string,
    points: number,
    reason: string,
    allowOverCap: boolean
  ) =>
    callRpc<{ success: boolean; actualPoints: number; capMsg?: string; error?: string }>(
      'officer_award_bonus_points',
      {
        p_token: activeOfficerToken,
        p_member_id: memberId,
        p_points: points,
        p_reason: reason,
        p_allow_over_cap: allowOverCap
      }
    ),
  officerAddPointsEntry: (memberId: string, category: string, points: number, notes: string) =>
    callRpc<{ success: boolean; error?: string }>('officer_add_points_entry', {
      p_token: activeOfficerToken,
      p_member_id: memberId,
      p_category: category,
      p_points: points,
      p_notes: notes
    }),
  officerImportOldTranscriptEntries: (entries: OldTranscriptEntry[]) =>
    callRpc<{ success: boolean; saved: number; review: number; duplicate: number; skipped: number; error?: string }>(
      'officer_import_old_transcript_entries',
      { p_token: activeOfficerToken, p_entries: entries }
    )
};
