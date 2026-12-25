#!/usr/bin/env node
/**
 * Local-only Supabase migration preflight.
 *
 * Reads a Firestore JSON export in the documented envelope format and emits
 * counts, validation findings, and a deterministic SHA-256 manifest. It never
 * connects to Firebase/Supabase, never uploads data, and never prints student
 * payloads. Run it twice against the same export and compare manifestSha256.
 *
 * Expected input: a directory containing one JSON file per collection:
 *   members.json, deletedMembers.json, submissions.json, ...
 * Each file is either an array of { id, data } / { documentId, data } objects,
 * or an object keyed by Firestore document ID whose values are document data.
 *
 * Usage:
 *   node scripts/supabase-migration-preflight.mjs ./private-firestore-export
 *   node scripts/supabase-migration-preflight.mjs --self-test
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const COLLECTIONS = [
  "members", "deletedMembers", "submissions", "meetingPointAwards",
  "oldTranscriptEntries", "events", "officers", "config",
  "auditLogs", "publicDirectory", "appMigrations"
];

const SECRET_KEY = /^(passwordData|hasPassword|password|salt|hash|officerCode|apiKey|accessToken|refreshToken|token|secret)$/i;
const REQUIRED_STATUS = new Set(["Pending", "Approved", "Rejected"]);

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}
function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map(k => [k, stable(value[k])]));
  }
  return value;
}
function readCollection(file) {
  const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  if (Array.isArray(parsed)) {
    return parsed.map((row, i) => {
      const id = row?.id ?? row?.documentId;
      if (typeof id !== "string" || !id) throw new Error(`${path.basename(file)} row ${i + 1} has no string id`);
      const data = row.data && typeof row.data === "object" ? row.data : Object.fromEntries(Object.entries(row).filter(([k]) => !["id", "documentId"].includes(k)));
      return { id, data };
    });
  }
  if (parsed && typeof parsed === "object") {
    return Object.entries(parsed).map(([id, data]) => ({ id, data }));
  }
  throw new Error(`${path.basename(file)} must contain an array or object`);
}
function countSecrets(value) {
  let count = 0;
  if (!value || typeof value !== "object") return count;
  for (const [key, child] of Object.entries(value)) {
    if (SECRET_KEY.test(key)) count++;
    else count += countSecrets(child);
  }
  return count;
}
function redactSecrets(value) {
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (!value || typeof value !== "object") return value;
  const safe = {};
  for (const [key, child] of Object.entries(value)) {
    if (!SECRET_KEY.test(key)) safe[key] = redactSecrets(child);
  }
  return safe;
}
function validate(input) {
  const findings = [];
  const summary = {};
  const fingerprints = [];
  const byCollection = {};
  let secretFieldsExcluded = 0;
  let pendingSubmissions = 0;
  let proofDataUrls = 0;
  let unmatchedReferences = 0;

  for (const collection of COLLECTIONS) {
    const file = path.join(input, collection + ".json");
    if (!fs.existsSync(file)) {
      findings.push({ severity: "error", code: "MISSING_COLLECTION_FILE", collection });
      summary[collection] = 0;
      continue;
    }
    const docs = readCollection(file);
    const seen = new Set();
    for (const doc of docs) {
      if (seen.has(doc.id)) findings.push({ severity: "error", code: "DUPLICATE_DOCUMENT_ID", collection });
      seen.add(doc.id);
      secretFieldsExcluded += countSecrets(doc.data);
      // Never include legacy credential material in the manifest hash. Even a
      // hash can leak low-entropy secrets through offline guessing.
      const normalized = stable(redactSecrets(doc.data));
      fingerprints.push({ collection, id: doc.id, sha256: sha256(JSON.stringify(normalized)) });
      if (collection === "submissions") {
        if (!REQUIRED_STATUS.has(doc.data?.status)) findings.push({ severity: "error", code: "INVALID_SUBMISSION_STATUS", collection });
        if (doc.data?.status === "Pending") pendingSubmissions++;
        if (typeof doc.data?.proofUrl === "string" && doc.data.proofUrl.startsWith("data:")) proofDataUrls++;
      }
      if (["meetingPointAwards", "oldTranscriptEntries"].includes(collection) &&
          doc.data?.memberId && typeof doc.data.memberId !== "string") {
        findings.push({ severity: "warning", code: "NON_STRING_MEMBER_REFERENCE", collection });
      }
    }
    byCollection[collection] = docs;
    summary[collection] = docs.length;
  }

  const activeIds = new Set((byCollection.members ?? []).map(x => x.id));
  const archivedIds = new Set((byCollection.deletedMembers ?? []).map(x => x.data?.memberId ?? x.id));
  for (const collection of ["submissions", "meetingPointAwards", "oldTranscriptEntries"]) {
    for (const doc of byCollection[collection] ?? []) {
      const memberId = doc.data?.memberId;
      if (memberId && !activeIds.has(memberId) && !archivedIds.has(memberId)) unmatchedReferences++;
    }
  }
  if (unmatchedReferences) findings.push({
    severity: "warning", code: "UNMATCHED_MEMBER_REFERENCES_PRESERVED",
    count: unmatchedReferences, note: "Review only; do not auto-link by name or discard."
  });
  if (secretFieldsExcluded) findings.push({
    severity: "warning", code: "LEGACY_CREDENTIAL_FIELDS_FOUND",
    count: secretFieldsExcluded, note: "These fields are excluded from application import; use fresh approved authentication enrollment."
  });

  fingerprints.sort((a, b) => a.collection.localeCompare(b.collection) || a.id.localeCompare(b.id));
  const manifestSha256 = sha256(JSON.stringify(fingerprints));
  const errors = findings.filter(x => x.severity === "error").length;
  return {
    generatedAt: new Date().toISOString(),
    mode: "LOCAL_PREFLIGHT_ONLY_NO_UPLOAD",
    collectionCounts: summary,
    totalDocuments: Object.values(summary).reduce((a, b) => a + b, 0),
    pendingSubmissions,
    submissionsWithEmbeddedProofDataUrls: proofDataUrls,
    unmatchedMemberReferences: unmatchedReferences,
    legacyCredentialFieldsExcluded: secretFieldsExcluded,
    manifestSha256,
    errorCount: errors,
    findings
  };
}

function selfTest() {
  const fixture = {
    members: [{ id: "fake-member-001", data: { firstName: "Test", lastName: "Student", studentId: "FAKE001", totalPoints: 12 } }],
    deletedMembers: [{ id: "fake-archive-001", data: { memberId: "fake-old-001", deletedAt: "2026-01-01" } }],
    submissions: [
      { id: "fake-pending-001", data: { studentName: "Synthetic Student", studentId: "FAKE001", status: "Pending", hours: 2, points: 2, proofUrl: "" } },
      { id: "fake-approved-unlinked", data: { studentName: "Unmatched Synthetic", studentId: "FAKE999", status: "Approved", hours: 0, points: 4, memberId: "missing-fake-id" } }
    ],
    meetingPointAwards: [{ id: "fake-award-001", data: { memberId: "fake-member-001", points: 1 } }],
    oldTranscriptEntries: [{ id: "fake-transcript-001", data: { memberId: "missing-fake-id", studentName: "Synthetic Student", status: "review" } }],
    events: [{ id: "fake-event-001", data: { name: "Synthetic Event", type: "BETA" } }],
    officers: [{ id: "fake-officer-001", data: { name: "Synthetic Officer", email: "officer@example.invalid" } }],
    config: [{ id: "main", data: { pointCap: 40, officerCode: "NEVER-IMPORT-THIS" } }],
    auditLogs: [{ id: "fake-audit-001", data: { action: "synthetic-test" } }],
    publicDirectory: [{ id: "grade-10", data: { count: 1 } }],
    appMigrations: [{ id: "fake-marker-001", data: { complete: true } }]
  };
  const temp = fs.mkdtempSync(path.join(process.cwd(), ".beta-preflight-test-"));
  try {
    for (const [name, rows] of Object.entries(fixture)) fs.writeFileSync(path.join(temp, name + ".json"), JSON.stringify(rows));
    const first = validate(temp);
    const second = validate(temp);
    if (first.manifestSha256 !== second.manifestSha256) throw new Error("Repeat-run manifest changed");
    if (first.pendingSubmissions !== 1) throw new Error("Pending submission was not counted");
    if (first.unmatchedMemberReferences !== 2) throw new Error("Unmatched references were not detected");
    if (first.legacyCredentialFieldsExcluded !== 1) throw new Error("Legacy credential exclusion failed");
    const configPath = path.join(temp, "config.json");
    const altered = JSON.parse(fs.readFileSync(configPath, "utf8"));
    altered[0].data.officerCode = "A-DIFFERENT-FAKE-SECRET";
    fs.writeFileSync(configPath, JSON.stringify(altered));
    const secretChanged = validate(temp);
    if (secretChanged.manifestSha256 !== first.manifestSha256) throw new Error("Secret value leaked into manifest fingerprint");
    if (first.errorCount !== 0) throw new Error("Synthetic fixture has validation errors");
    process.stdout.write(JSON.stringify({
      result: "PASS",
      testRuns: 2,
      deterministicManifest: true,
      pendingSubmissionPreservedInCounts: true,
      unmatchedReferencesFlagged: true,
      legacyCredentialExcluded: true,
      secretValuesExcludedFromManifestHash: true,
      manifestSha256: first.manifestSha256
    }, null, 2) + "\n");
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

const arg = process.argv[2];
if (arg === "--self-test") {
  selfTest();
} else if (!arg || arg.startsWith("--")) {
  process.stderr.write("Usage: node scripts/supabase-migration-preflight.mjs <export-directory> | --self-test\n");
  process.exitCode = 2;
} else {
  try {
    const report = validate(path.resolve(arg));
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    if (report.errorCount) process.exitCode = 1;
  } catch (error) {
    process.stderr.write("Preflight failed: " + error.message + "\n");
    process.exitCode = 1;
  }
}
