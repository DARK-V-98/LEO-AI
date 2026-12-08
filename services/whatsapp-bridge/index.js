import {
  makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  downloadMediaMessage,
} from "@whiskeysockets/baileys";
import { Boom } from "@hapi/boom";
import admin from "firebase-admin";
import pino from "pino";
import QRCode from "qrcode";
import fs from "fs";
import * as chrono from "chrono-node";
import ffmpegPath from "ffmpeg-static";
import { spawn } from "child_process";
import PDFDocument from "pdfkit";

// --- Firebase Admin ------------------------------------------------------
// Paste the full service account JSON (Firebase console -> Project
// settings -> Service accounts -> Generate new private key) into the
// FIREBASE_SERVICE_ACCOUNT env var as a single-line string. This process
// needs the Admin SDK (not the web client config) because it writes
// whatsapp/status directly, bypassing Firestore security rules — that's
// intentional: only this trusted worker should be able to set "connected".
const serviceAccountJson = process.env.FIREBASE_SERVICE_ACCOUNT;
if (!serviceAccountJson) {
  console.error(
    "Missing FIREBASE_SERVICE_ACCOUNT env var — paste the service account JSON (as one line) before starting."
  );
  process.exit(1);
}

admin.initializeApp({
  credential: admin.credential.cert(JSON.parse(serviceAccountJson)),
});
const db = admin.firestore();
const { FieldValue } = admin.firestore;

const STATUS_DOC = db.collection("whatsapp").doc("status");
const COMMANDS = db.collection("whatsappCommands");
const OUTBOX = db.collection("whatsappOutbox");
const SCHEDULED = db.collection("scheduledMessages");
const KNOWLEDGE = db.collection("companyKnowledge");
const PEOPLE = db.collection("people");
const LEADS = db.collection("leads");
const TASKS = db.collection("tasks");
const WHATSAPP_ADMINS = db.collection("whatsappAdmins");
const LMS_STATUS_DOC = db.collection("lms").doc("status");
const LMS_CHECK_REQUESTS = db.collection("lmsCheckRequests");
const CLASS_GROUPS = db.collection("classGroups");
const SCORING_RUBRICS = db.collection("scoringRubrics");
const ESSAY_SUBMISSIONS = db.collection("essaySubmissions");
const SPEAKING_SUBMISSIONS = db.collection("speakingSubmissions");
const DAILY_STATS = db.collection("dailyStats");

// Optional: a WhatsApp JID (a number like "94771234567@s.whatsapp.net") to
// send a once-a-day summary of new leads/tasks to. Unset by default — the
// digest is simply skipped until someone opts in by setting this.
const DAILY_DIGEST_JID = process.env.DAILY_DIGEST_JID || null;

// --- SmartLabs LMS integration -------------------------------------------
// A completely separate Firebase project/app (esystemlk/lms-smartlabs),
// reached only through its own protected /api/leo/* routes — never direct
// Firestore access from here. LMS_API_KEY is the shared secret those
// routes check (their LEO_API_KEY); LMS_BASE_URL is the LMS's own deployed
// URL. Both unset by default — LMS commands are simply disabled until set.
const LMS_BASE_URL = process.env.LMS_BASE_URL || null;
const LMS_API_KEY = process.env.LMS_API_KEY || null;

async function callLms(path, { method = "GET", body } = {}) {
  if (!LMS_BASE_URL || !LMS_API_KEY) {
    throw new Error("LMS integration isn't configured yet (LMS_BASE_URL/LMS_API_KEY).");
  }
  const res = await fetch(`${LMS_BASE_URL}${path}`, {
    method,
    headers: {
      "x-api-key": LMS_API_KEY,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(data?.error || `LMS request failed (HTTP ${res.status})`);
  }
  return data;
}

const lmsFindStudents = (q) => callLms(`/api/leo/students?q=${encodeURIComponent(q)}`).then((d) => d.students || []);
const lmsListCourses = () => callLms("/api/leo/courses").then((d) => d.courses || []);

// Cached course catalog, injected into every chat's context (see
// getCompanyContext) so ordinary questions like "do you have a Python
// course" are grounded in what's actually offered instead of the model
// guessing/inventing a course name. A short TTL since the catalog barely
// changes but we don't want every single message hitting the LMS.
const COURSE_CACHE_TTL_MS = 5 * 60 * 1000;
let courseCache = { fetchedAt: 0, courses: [] };

async function getLmsCoursesCached() {
  if (Date.now() - courseCache.fetchedAt < COURSE_CACHE_TTL_MS) return courseCache.courses;
  try {
    const courses = await lmsListCourses();
    courseCache = { fetchedAt: Date.now(), courses };
    return courses;
  } catch (err) {
    console.error("Failed to refresh LMS course cache:", err);
    return courseCache.courses; // stale (possibly empty) fallback rather than failing the whole reply
  }
}

function formatCourseContext(courses) {
  if (!courses.length) return "";
  const lines = courses.map((c) => {
    const batches = (c.batches || [])
      .map((b) => `${b.name} (${b.status}${b.maxStudents ? `, ${b.enrolledCount}/${b.maxStudents}` : ""})`)
      .join("; ");
    return `- ${c.title}${c.category ? ` [${c.category}]` : ""}: ${batches || "no open batches listed"}`;
  });
  return (
    "Real courses SmartLabs currently offers (from the LMS — this is the " +
    "complete, authoritative list; never mention or confirm a course that " +
    "isn't here, and if asked about one that isn't listed, say plainly " +
    "it's not currently offered rather than guessing):\n" +
    lines.join("\n")
  );
}
const lmsListPendingEnrollments = () =>
  callLms("/api/leo/enrollments/pending").then((d) => d.enrollments || []);
const lmsApprove = (enrollmentId, adminPhoneNumber) =>
  callLms("/api/leo/enrollments/approve", { method: "POST", body: { enrollmentId, adminPhoneNumber } });
const lmsReject = (enrollmentId, adminPhoneNumber, reason) =>
  callLms("/api/leo/enrollments/reject", { method: "POST", body: { enrollmentId, adminPhoneNumber, reason } });
const lmsGrant = (studentId, courseId, batchId, adminPhoneNumber) =>
  callLms("/api/leo/enrollments/grant", { method: "POST", body: { studentId, courseId, batchId, adminPhoneNumber } });
const lmsRemove = (enrollmentId, adminPhoneNumber, hard) =>
  callLms("/api/leo/enrollments/remove", { method: "POST", body: { enrollmentId, adminPhoneNumber, hard } });
// Full course roster (names/emails/contacts) and an atomic transfer (bans
// the old enrollment, grants the new one in one Firestore batch) — added
// to the LMS once the gaps documented in the "LEO ↔ SmartLabs LMS:
// Remaining API Changes" doc were fixed on that side.
const lmsCourseRoster = (courseId, opts = {}) => {
  const params = new URLSearchParams();
  if (opts.batchId) params.set("batchId", opts.batchId);
  if (opts.status) params.set("status", opts.status);
  if (opts.cursor) params.set("cursor", opts.cursor);
  const qs = params.toString();
  return callLms(`/api/leo/courses/${encodeURIComponent(courseId)}/students${qs ? `?${qs}` : ""}`);
};
const lmsTransfer = (studentId, fromCourseId, toCourseId, toBatchId, adminPhoneNumber) =>
  callLms("/api/leo/enrollments/transfer", {
    method: "POST",
    body: { studentId, fromCourseId, toCourseId, toBatchId, adminPhoneNumber },
  });

// Real connectivity check, triggered by the dashboard's "Check LMS
// connection" button (via lmsCheckRequests) — not just "is the env var
// set", but an actual authenticated call against the live LMS, the same
// as a human clicking around would confirm it works.
async function checkLmsConnection() {
  if (!LMS_BASE_URL || !LMS_API_KEY) {
    return { ok: false, message: "Not configured", detail: "LMS_BASE_URL/LMS_API_KEY aren't set on this service." };
  }
  try {
    const courses = await lmsListCourses();
    return { ok: true, message: "Connected", detail: `${courses.length} course${courses.length === 1 ? "" : "s"} visible.` };
  } catch (err) {
    return { ok: false, message: "Request failed", detail: String(err.message || err) };
  }
}

// Finds pending enrollments whose student name/email and (optionally)
// course title loosely match what was typed on WhatsApp. This is the only
// LMS lookup that can resolve a *specific* enrollment by name today — the
// student-search endpoint returns course/batch IDs a student is in, not
// enrollment IDs, so "remove"/"approve"/"reject" all key off this pending
// list. That means remove only ever finds a match for a still-pending
// enrollment; removing an already-active student's access by name isn't
// possible yet (the LMS would need to expose a lookup for those too).
async function findMatchingPendingEnrollments(studentQuery, courseQuery) {
  const pending = await lmsListPendingEnrollments();
  const sq = studentQuery.trim().toLowerCase();
  const cq = courseQuery?.trim().toLowerCase();
  return pending.filter((e) => {
    const nameMatch =
      e.userName?.toLowerCase().includes(sq) || e.userEmail?.toLowerCase().includes(sq);
    if (!nameMatch) return false;
    if (!cq) return true;
    return e.courseTitle?.toLowerCase().includes(cq);
  });
}

function describeAmbiguousMatches(matches) {
  return matches
    .map((e) => `${e.userName} (${e.userEmail}) — ${e.courseTitle}`)
    .join("\n");
}

// "check enrollments" — lists what's actually pending, formatted so each
// line has what approve/reject/remove need to resolve it unambiguously.
async function handleListPendingCommand() {
  const pending = await lmsListPendingEnrollments();
  if (pending.length === 0) {
    return "No pending enrollments right now.";
  }
  const lines = pending
    .slice(0, 20)
    .map((e) => `• ${e.userName} (${e.userEmail}) — ${e.courseTitle} (${e.batchName})`);
  const suffix = pending.length > 20 ? `\n…and ${pending.length - 20} more.` : "";
  return `${pending.length} pending enrollment${pending.length === 1 ? "" : "s"}:\n${lines.join("\n")}${suffix}`;
}

// "check student <name/email/phone>" — a direct lookup, not tied to a
// pending request. The students endpoint only returns course/batch IDs,
// not titles, so this reports counts rather than making extra round-trips
// to resolve names for what's meant to be a quick lookup.
async function handleFindStudentCommand(query) {
  if (!query) {
    return "Who should I look up? Give me a name, email, or phone number — e.g. \"check student nimal@email.com\".";
  }
  const students = await lmsFindStudents(query);
  if (students.length === 0) {
    return `Couldn't find a student matching "${query}".`;
  }
  if (students.length === 1) {
    const s = students[0];
    return `${s.name} (${s.email}${s.contact ? `, ${s.contact}` : ""}) — enrolled in ${s.enrolledCourses?.length || 0} course${s.enrolledCourses?.length === 1 ? "" : "s"}, ${s.enrolledBatches?.length || 0} batch${s.enrolledBatches?.length === 1 ? "" : "es"}.`;
  }
  const lines = students.map((s) => `• ${s.name} (${s.email})`);
  return `Found ${students.length} students matching "${query}":\n${lines.join("\n")}`;
}

// Matches a catalog course against whatever an admin actually typed —
// loose on purpose, since "the AI diploma course" or "AI diploma with
// their emails" are both plausible and neither is a clean substring of
// the real title "AI Diploma" (nor vice versa, in the first case).
function resolveCourseByName(courses, query) {
  const q = query.trim().toLowerCase();
  if (!q) return null;

  const exact = courses.find((c) => c.title.toLowerCase() === q);
  if (exact) return exact;

  const contains = courses.find((c) => {
    const title = c.title.toLowerCase();
    return q.includes(title) || title.includes(q);
  });
  if (contains) return contains;

  // Last resort: every meaningful word in what was typed shows up
  // somewhere in the title, so filler words ("the", "course") don't
  // block a match that's otherwise obvious.
  const stopwords = new Set(["the", "a", "an", "course", "courses", "program", "programme", "class"]);
  const qWords = q.split(/\s+/).filter((w) => w && !stopwords.has(w));
  if (qWords.length === 0) return null;
  return courses.find((c) => qWords.every((w) => c.title.toLowerCase().includes(w))) || null;
}

// Strips an "each/all/by/per batch" clause the admin worked into the
// course name itself ("each batch of AI diploma", "AI diploma by batch"),
// leaving just the course — the clause is what sets `byBatch`, handled
// separately in parseCourseRosterRequest.
function stripBatchPhrase(s) {
  return s
    .replace(/^(?:by|per|for|in|on)?\s*(?:each|all)?\s*batche?s?\s*(?:of\s+)?/i, "")
    .replace(/\s*(?:by|per|for|in|on)?\s*(?:each|all)?\s*batche?s?\s*$/i, "")
    .trim();
}

// Strips a trailing "with (their) emails/contacts/numbers/names" clause —
// admins often tack the fields they want onto the end of the course name
// itself ("AI diploma with their emails and contact numbers"), which isn't
// part of the course and would otherwise block the lookup.
function stripTrailingDetailsRequest(s) {
  let prev;
  let curr = s;
  do {
    prev = curr;
    curr = curr
      .replace(/\s+(?:with|and)\s+(?:their|the)?\s*(?:emails?|contacts?|phone\s*numbers?|contact\s*numbers?|numbers?|names?)\s*$/i, "")
      .trim();
  } while (curr !== prev);
  return curr;
}

// "list students in <course>" / "list students on each batch of <course>"
// — resolves the course by name against the cached catalog, then pulls the
// real roster (names/emails/contacts) from the LMS's course-roster
// endpoint, optionally grouped per batch.
async function handleCourseRosterCommand(courseQuery, byBatch) {
  const courses = await getLmsCoursesCached();
  if (!courseQuery) {
    const names = courses.slice(0, 8).map((c) => `"${c.title}"`).join(", ");
    return `Which course? ${names ? `We currently offer: ${names}.` : "I don't have a course list to check against right now."}`;
  }

  const course = resolveCourseByName(courses, courseQuery);
  if (!course) {
    return `Couldn't find a course matching "${courseQuery}" — ask me what courses we offer if you're not sure of the exact name.`;
  }

  const { students, count, nextCursor } = await lmsCourseRoster(course.id);
  if (count === 0) {
    return `No active students in "${course.title}" right now.`;
  }

  if (byBatch) {
    const byBatchMap = new Map();
    for (const s of students) {
      const key = s.batchName || "(no batch)";
      if (!byBatchMap.has(key)) byBatchMap.set(key, []);
      byBatchMap.get(key).push(s);
    }
    const sections = [...byBatchMap.entries()].map(([batchName, group]) => {
      const lines = group
        .slice(0, 40)
        .map((s) => `  • ${s.name || "(no name)"} — ${s.email || "no email"}${s.contact ? `, ${s.contact}` : ""}`);
      return `${batchName} (${group.length}):\n${lines.join("\n")}`;
    });
    const suffix = nextCursor
      ? "\n\n…more beyond this page — ask again narrowed to a specific batch if you need the rest."
      : "";
    return (
      `"${course.title}" — ${count} student${count === 1 ? "" : "s"} across ${byBatchMap.size} ` +
      `batch${byBatchMap.size === 1 ? "" : "es"}:\n\n${sections.join("\n\n")}${suffix}`
    );
  }

  const lines = students
    .slice(0, 40)
    .map(
      (s) =>
        `• ${s.name || "(no name)"} — ${s.email || "no email"}${s.contact ? `, ${s.contact}` : ""} (${s.batchName})`
    );
  const suffix =
    count > lines.length
      ? `\n…and ${count - lines.length} more.`
      : nextCursor
        ? "\n…more beyond this page — ask again narrowed to a specific batch if you need the rest."
        : "";
  return `${count} student${count === 1 ? "" : "s"} in "${course.title}":\n${lines.join("\n")}${suffix}`;
}

// --- Guided enroll / transfer flows -------------------------------------
// A multi-step, menu-driven version of "enroll"/"change batch" — pick a
// course, then a batch, then confirm — instead of needing the exact
// course/batch name typed in one line. State lives per-admin in memory
// (not Firestore: short-lived, fine to lose on a redeploy) with a timeout
// so an abandoned flow can't linger forever.
const ENROLL_FLOW_TTL_MS = 10 * 60 * 1000;
const enrollFlows = new Map(); // senderJid -> flow state

function clearFlow(jid) {
  enrollFlows.delete(jid);
}

function getActiveFlow(jid) {
  const flow = enrollFlows.get(jid);
  if (!flow) return null;
  if (Date.now() - flow.updatedAt > ENROLL_FLOW_TTL_MS) {
    enrollFlows.delete(jid);
    return null;
  }
  return flow;
}

function setFlow(jid, flow) {
  flow.updatedAt = Date.now();
  enrollFlows.set(jid, flow);
}

// Accepts a number ("2") against the shown menu, or a typed name as a
// case-insensitive partial match — whichever the admin actually sends.
function resolveMenuChoice(text, items, labelFn) {
  const trimmed = text.trim();
  const n = parseInt(trimmed, 10);
  if (!Number.isNaN(n) && n >= 1 && n <= items.length && /^\d+$/.test(trimmed)) {
    return items[n - 1];
  }
  const q = trimmed.toLowerCase();
  return items.find((it) => labelFn(it).toLowerCase().includes(q)) || null;
}

function renderCourseMenu(courses) {
  const lines = courses.map((c, i) => `${i + 1}. ${c.title}${c.category ? ` (${c.category})` : ""}`);
  return `Which course?\n${lines.join("\n")}\n\nReply with a number, or "cancel".`;
}

function renderBatchMenu(course, batches) {
  const lines = batches.map(
    (b, i) => `${i + 1}. ${b.name} (${b.status}${b.maxStudents ? `, ${b.enrolledCount}/${b.maxStudents}` : ""})`
  );
  return `"${course.title}" — which batch?\n${lines.join("\n")}\n\nReply with a number, or "cancel".`;
}

function renderConfirmation(flow) {
  const verb = flow.type === "transfer" ? "Move" : "Enroll";
  const prep = flow.type === "transfer" ? "to" : "in";
  const note =
    flow.type === "transfer"
      ? "\n\n(Their current enrollment in this course will be closed out as part of the move.)"
      : "";
  return `${verb} ${flow.studentName} (${flow.studentEmail}) ${prep} "${flow.selectedCourse.title}" — ${flow.selectedBatch.name}?${note}\n\nReply YES to confirm or NO to cancel.`;
}

const CANCEL_WORDS = /^(cancel|stop|nevermind|never mind)$/i;
const YES_WORDS = /^(yes|y|confirm|ok|okay|sure)$/i;
const NO_WORDS = /^(no|n)$/i;

async function advanceToConfirmationOrBatchMenu(activeSock, remoteJid, senderJid, flow, course) {
  const openBatches = (course.batches || []).filter((b) => b.status === "open" || b.status === "ongoing");
  if (openBatches.length === 0) {
    clearFlow(senderJid);
    const text = `"${course.title}" has no open batch right now. Cancelled.`;
    await activeSock.sendMessage(remoteJid, { text });
    remember(remoteJid, "assistant", text);
    return;
  }
  flow.selectedCourse = course;
  if (openBatches.length === 1) {
    flow.selectedBatch = openBatches[0];
    flow.step = "awaiting_confirmation";
    setFlow(senderJid, flow);
    const text = renderConfirmation(flow);
    await activeSock.sendMessage(remoteJid, { text });
    remember(remoteJid, "assistant", text);
    return;
  }
  flow.batches = openBatches;
  flow.step = "awaiting_batch";
  setFlow(senderJid, flow);
  const text = renderBatchMenu(course, openBatches);
  await activeSock.sendMessage(remoteJid, { text });
  remember(remoteJid, "assistant", text);
}

async function startEnrollFlow(activeSock, remoteJid, senderJid, email, adminPhoneNumber) {
  const students = await lmsFindStudents(email);
  if (students.length === 0) return `Couldn't find a student with email "${email}".`;
  if (students.length > 1) {
    return `Found ${students.length} matches for "${email}" — that shouldn't happen for an exact email. Try "check student ${email}" first.`;
  }
  const student = students[0];
  const courses = await getLmsCoursesCached();
  if (courses.length === 0) return "No courses are published right now.";

  const flow = {
    type: "enroll",
    step: "awaiting_course",
    studentId: student.id,
    studentEmail: student.email,
    studentName: student.name,
    courses,
    adminPhoneNumber,
  };
  setFlow(senderJid, flow);
  return renderCourseMenu(courses);
}

async function startTransferFlow(activeSock, remoteJid, senderJid, email, adminPhoneNumber) {
  const students = await lmsFindStudents(email);
  if (students.length === 0) return `Couldn't find a student with email "${email}".`;
  if (students.length > 1) {
    return `Found ${students.length} matches for "${email}" — that shouldn't happen for an exact email. Try "check student ${email}" first.`;
  }
  const student = students[0];
  const allCourses = await getLmsCoursesCached();
  const enrolledIds = new Set(student.enrolledCourses || []);
  const courses = allCourses.filter((c) => enrolledIds.has(c.id));
  if (courses.length === 0) {
    return `${student.name} isn't enrolled in any course yet — use "enroll this student ${email}" instead.`;
  }

  const flow = {
    type: "transfer",
    step: "awaiting_course",
    studentId: student.id,
    studentEmail: student.email,
    studentName: student.name,
    courses,
    adminPhoneNumber,
  };

  if (courses.length === 1) {
    setFlow(senderJid, flow);
    await advanceToConfirmationOrBatchMenu(activeSock, remoteJid, senderJid, flow, courses[0]);
    return null; // already sent its own message
  }

  setFlow(senderJid, flow);
  return renderCourseMenu(courses);
}

/** Intercepts a message from an admin who has an active guided flow —
 * returns true if it handled the message (so normal command dispatch is
 * skipped), false otherwise. A message that matches a *different* real
 * command abandons the stale flow instead of getting stuck waiting for a
 * menu reply that will never come. */
async function handleActiveFlowMessage(activeSock, remoteJid, senderJid, askText) {
  const flow = getActiveFlow(senderJid);
  if (!flow) return false;

  if (parseEnrollmentCommand(askText)) {
    clearFlow(senderJid);
    return false;
  }

  const trimmed = askText.trim();
  if (CANCEL_WORDS.test(trimmed)) {
    clearFlow(senderJid);
    const text = "Cancelled.";
    await activeSock.sendMessage(remoteJid, { text });
    remember(remoteJid, "assistant", text);
    return true;
  }

  if (flow.step === "awaiting_course") {
    const course = resolveMenuChoice(trimmed, flow.courses, (c) => c.title);
    if (!course) {
      const text = `Didn't catch that — reply with a number from the list, or "cancel".`;
      await activeSock.sendMessage(remoteJid, { text });
      return true;
    }
    await advanceToConfirmationOrBatchMenu(activeSock, remoteJid, senderJid, flow, course);
    return true;
  }

  if (flow.step === "awaiting_batch") {
    const batch = resolveMenuChoice(trimmed, flow.batches, (b) => b.name);
    if (!batch) {
      const text = `Didn't catch that — reply with a number from the list, or "cancel".`;
      await activeSock.sendMessage(remoteJid, { text });
      return true;
    }
    flow.selectedBatch = batch;
    flow.step = "awaiting_confirmation";
    setFlow(senderJid, flow);
    const text = renderConfirmation(flow);
    await activeSock.sendMessage(remoteJid, { text });
    remember(remoteJid, "assistant", text);
    return true;
  }

  if (flow.step === "awaiting_confirmation") {
    if (YES_WORDS.test(trimmed)) {
      clearFlow(senderJid);
      await sendWorkingNotice(activeSock, remoteJid, "🔎 Checking the LMS…");
      try {
        const { enrollment } =
          flow.type === "transfer"
            ? await lmsTransfer(
                flow.studentId,
                flow.selectedCourse.id,
                flow.selectedCourse.id,
                flow.selectedBatch.id,
                flow.adminPhoneNumber
              )
            : await lmsGrant(flow.studentId, flow.selectedCourse.id, flow.selectedBatch.id, flow.adminPhoneNumber);
        const verb = flow.type === "transfer" ? "Moved" : "Enrolled";
        const prep = flow.type === "transfer" ? "to" : "in";
        const text = `${verb}: ${enrollment?.userName || flow.studentName} is now ${prep} ${enrollment?.courseTitle || flow.selectedCourse.title} — ${enrollment?.batchName || flow.selectedBatch.name}.`;
        await activeSock.sendMessage(remoteJid, { text });
        remember(remoteJid, "assistant", text);
        await db
          .collection("activity")
          .add({
            title: `LMS ${flow.type === "transfer" ? "batch transfer" : "enrollment"} via WhatsApp`,
            detail: `${flow.studentEmail} → ${flow.selectedCourse.title} (${flow.selectedBatch.name})`,
            type: "ok",
            createdAt: Date.now(),
          })
          .catch(() => {});
      } catch (err) {
        console.error("Guided enroll/transfer failed:", err);
        const errText = `Couldn't finish that — ${err.message || "something went wrong"}.`;
        await activeSock.sendMessage(remoteJid, { text: errText }).catch(() => {});
        remember(remoteJid, "assistant", errText);
      }
      return true;
    }
    if (NO_WORDS.test(trimmed)) {
      clearFlow(senderJid);
      const text = "Cancelled.";
      await activeSock.sendMessage(remoteJid, { text });
      remember(remoteJid, "assistant", text);
      return true;
    }
    const text = "Reply YES to confirm or NO to cancel.";
    await activeSock.sendMessage(remoteJid, { text });
    return true;
  }

  return false;
}

// approve / reject / remove all key off the same pending-enrollment lookup
// (see findMatchingPendingEnrollments) — remove only resolves a *pending*
// request this way; removing an already-active student by name isn't
// possible from WhatsApp yet.
async function handlePendingEnrollmentCommand(cmd, adminPhoneNumber) {
  const courseQuery = cmd.action === "approve" || cmd.action === "remove" ? cmd.course : null;
  const matches = await findMatchingPendingEnrollments(cmd.student, courseQuery);

  if (matches.length === 0) {
    return cmd.action === "remove"
      ? `Couldn't find a pending request matching "${cmd.student}"${cmd.course ? ` for "${cmd.course}"` : ""} — removing an already-active student by name isn't supported from WhatsApp yet.`
      : `Couldn't find a pending enrollment request matching "${cmd.student}"${cmd.course ? ` for "${cmd.course}"` : ""}.`;
  }
  if (matches.length > 1) {
    return `Found ${matches.length} matching pending requests — which one?\n${describeAmbiguousMatches(matches)}`;
  }

  const match = matches[0];
  if (cmd.action === "approve") {
    const { enrollment } = await lmsApprove(match.id, adminPhoneNumber);
    return `Approved: ${enrollment?.userName || match.userName} for ${enrollment?.courseTitle || match.courseTitle} (${enrollment?.batchName || match.batchName}).`;
  }
  if (cmd.action === "reject") {
    const { enrollment } = await lmsReject(match.id, adminPhoneNumber, cmd.detail);
    return `Rejected: ${enrollment?.userName || match.userName} for ${enrollment?.courseTitle || match.courseTitle}${cmd.detail ? ` (${cmd.detail})` : ""}.`;
  }
  // remove
  await lmsRemove(match.id, adminPhoneNumber, false);
  return `Removed: ${match.userName}'s access to ${match.courseTitle} (${match.batchName}).`;
}

// "enroll <student> in <course>" — resolves a student and a course+batch,
// then grants immediate access (skips the pending step entirely).
async function handleEnrollCommand(cmd, adminPhoneNumber) {
  const students = await lmsFindStudents(cmd.student);
  if (students.length === 0) {
    return `Couldn't find a student matching "${cmd.student}".`;
  }
  if (students.length > 1) {
    const list = students.map((s) => `${s.name} (${s.email})`).join("\n");
    return `Found ${students.length} students matching "${cmd.student}" — which one? Try again with their email.\n${list}`;
  }
  const student = students[0];

  const courses = await lmsListCourses();
  const cq = cmd.course.trim().toLowerCase();
  const courseMatches = courses.filter((c) => c.title?.toLowerCase().includes(cq));
  if (courseMatches.length === 0) {
    return `Couldn't find a course matching "${cmd.course}".`;
  }
  if (courseMatches.length > 1) {
    return `Found ${courseMatches.length} courses matching "${cmd.course}" — which one?\n${courseMatches.map((c) => c.title).join("\n")}`;
  }
  const course = courseMatches[0];

  const openBatches = (course.batches || []).filter((b) => b.status === "open" || b.status === "ongoing");
  if (openBatches.length === 0) {
    return `"${course.title}" has no open batch to enroll into right now.`;
  }
  // If the course text also named a batch ("... January 2026 Intake"), prefer that match.
  const namedBatch = openBatches.find((b) => cq.includes(b.name.toLowerCase()));
  const batch = namedBatch || (openBatches.length === 1 ? openBatches[0] : null);
  if (!batch) {
    return `"${course.title}" has ${openBatches.length} open batches — which one?\n${openBatches.map((b) => b.name).join("\n")}`;
  }

  await lmsGrant(student.id, course.id, batch.id, adminPhoneNumber);
  return `Enrolled: ${student.name} in ${course.title} (${batch.name}).`;
}

// --- WhatsApp admin permissions -----------------------------------------
// A small, privileged set of numbers (managed only from the dashboard —
// see firestore.rules) allowed to run admin-only commands on WhatsApp,
// like approving a student's enrollment. Everything else LEO does on
// WhatsApp stays open to anyone who can message him; this is specifically
// for the subset of actions that shouldn't be, now that students are
// going to have access too. Kept in memory via a live listener rather than
// an expiring cache — the list is small and changes rarely, so there's no
// real cost to always being current.
const adminJids = new Set();
WHATSAPP_ADMINS.onSnapshot(
  (snap) => {
    adminJids.clear();
    // Reapply the same Sri Lankan leading-0 correction phoneToJid() does
    // for students (see normalizeLkPhoneDigits, defined further down but
    // hoisted) — whatsappAdmins bakes the full JID as its own doc id, so
    // an admin added before this fix stays silently unrecognized unless
    // this doc id is corrected here too, not just at add-time.
    snap.docs.forEach((d) => adminJids.add(`${normalizeLkPhoneDigits(d.id)}@s.whatsapp.net`));
  },
  (err) => console.error("Failed to watch whatsappAdmins:", err)
);

function isWhatsAppAdmin(jid) {
  return adminJids.has(jid);
}

// --- Class groups (essay/speaking scoring) -------------------------------
// Scoring only ever runs for a message that actually came from inside a
// group the developer marked as a class — never a DM, never an
// unmarked group. Since WhatsApp only delivers a group message from an
// actual member of that group, "came from a marked class group" already
// means "is a student in that class" — no separate membership check
// needed on top of this. Same live-listener pattern as adminJids.
const classGroupJids = new Map(); // jid -> {className, subject}
CLASS_GROUPS.onSnapshot(
  (snap) => {
    classGroupJids.clear();
    snap.docs.forEach((d) => classGroupJids.set(d.id, d.data()));
  },
  (err) => console.error("Failed to watch classGroups:", err)
);

function isClassGroup(jid) {
  return classGroupJids.has(jid);
}

function getClassGroup(jid) {
  return classGroupJids.get(jid) || null;
}

// --- Students (closed-classroom access gate) -----------------------------
// LEO only replies to: admins (always, anywhere), anyone inside a marked
// classGroups group, or a DM from a number in this list whose expiresAt
// (if set) hasn't passed yet. Every other sender — any other number, any
// other group — is silently ignored: no reply, no history saved, no
// activity logged. Same live-listener pattern as adminJids/classGroupJids.
const STUDENTS = db.collection("students");
const studentsByJid = new Map(); // jid -> {phoneNumber, name, expiresAt, expiryNoticeSent}
STUDENTS.onSnapshot(
  (snap) => {
    studentsByJid.clear();
    snap.docs.forEach((d) => studentsByJid.set(phoneToJid(d.id), { docId: d.id, ...d.data() }));
  },
  (err) => console.error("Failed to watch students:", err)
);

// --- PTE knowledge base (the dashboard's "Brain" page) -------------------
// Tag/keyword retrieval, not full-context stuffing — see
// docs/leo-pte-trainer-plan.md §3 for why. Cached in memory via the same
// live-listener pattern as everything else above; this collection is
// small enough (hand-authored entries, not a huge corpus) that holding it
// all in memory and scoring client-side per message is simpler and cheap
// enough, with no extra infra (no vector index, no embeddings calls).
const PTE_KNOWLEDGE = db.collection("pteKnowledge");
let pteKnowledgeCache = [];
PTE_KNOWLEDGE.onSnapshot(
  (snap) => {
    pteKnowledgeCache = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  },
  (err) => console.error("Failed to watch pteKnowledge:", err)
);

function wordsOf(text) {
  return new Set(
    (text || "")
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length > 2)
  );
}

/** Top-N pteKnowledge entries whose tags/topic actually overlap with the
 * student's message — keeps the prompt small and relevant regardless of
 * how large the knowledge base grows. Returns [] (not an error) if
 * nothing matches; the trainer persona already handles "I'm not sure,
 * I'll check" gracefully without this. */
function retrievePteKnowledge(askText, maxEntries = 4) {
  const words = wordsOf(askText);
  if (words.size === 0 || pteKnowledgeCache.length === 0) return [];

  const scored = pteKnowledgeCache
    .map((entry) => {
      let score = 0;
      for (const tag of entry.tags || []) {
        if (words.has(String(tag).toLowerCase())) score += 2;
      }
      for (const seg of String(entry.topic || "").split(".")) {
        if (words.has(seg.toLowerCase())) score += 1;
      }
      return { entry, score };
    })
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score || (b.entry.priority || 0) - (a.entry.priority || 0));

  return scored.slice(0, maxEntries).map((s) => s.entry);
}

function formatKnowledgeForPrompt(entries) {
  if (entries.length === 0) return "";
  const blocks = entries.map((e) => `[${e.topic}]\n${e.content}`).join("\n\n");
  return `Relevant PTE training notes for this message (use them, don't just repeat them verbatim):\n\n${blocks}`;
}

const EXPIRY_NOTICE_TEXT =
  "Hi — your access to LEO has expired. Please contact your trainer/admin to renew it.";

/** Decides whether `senderJid` gets any response at all, in this
 * `remoteJid` chat. Admins always do; inside a marked class group anyone
 * does; a DM needs an active (non-expired) students entry. An expired
 * student gets exactly one notice (tracked via expiryNoticeSent so it
 * never repeats), then silence. */
async function isAuthorizedSender(activeSock, senderJid, remoteJid, isGroup) {
  if (isWhatsAppAdmin(senderJid)) return true;
  if (isGroup) {
    const allowed = isClassGroup(remoteJid);
    if (!allowed) {
      // TEMPORARY diagnostic — see matching comment below for the DM case.
      console.log(
        `[auth] Ignored group message from senderJid="${senderJid}" in remoteJid="${remoteJid}" ` +
          `(not a recognized admin, and this group isn't in classGroups). ` +
          `Known admin JIDs: [${[...adminJids].join(", ")}]. Known classGroup JIDs: [${[...classGroupJids.keys()].join(", ")}].`
      );
    }
    return allowed;
  }

  const student = studentsByJid.get(senderJid);
  if (!student) {
    // TEMPORARY diagnostic — remove once the access-gate JID-format issue
    // is confirmed/resolved. Logs exactly what WhatsApp actually sent as
    // the sender's JID, and the known admin/student JIDs, so a mismatch
    // (e.g. @lid vs @s.whatsapp.net) is visible instead of silent.
    console.log(
      `[auth] Ignored DM from unrecognized senderJid="${senderJid}" (remoteJid="${remoteJid}"). ` +
        `Known admin JIDs: [${[...adminJids].join(", ")}]. Known student JIDs: [${[...studentsByJid.keys()].join(", ")}].`
    );
    return false;
  }
  if (!student.expiresAt || student.expiresAt > Date.now()) return true;

  if (!student.expiryNoticeSent) {
    await activeSock.sendMessage(remoteJid, { text: EXPIRY_NOTICE_TEXT }).catch(() => {});
    STUDENTS.doc(student.docId)
      .update({ expiryNoticeSent: true })
      .catch((err) => console.error("Failed to mark expiry notice sent:", err));
  }
  return false;
}

/** Essay/speaking scoring predates the students/DM access model (it was
 * originally class-groups-only) — now that individual students message
 * LEO one-on-one, scoring needs to work there too, not just inside a
 * marked class group. Mirrors the same two valid contexts
 * isAuthorizedSender() already allows (a student's active DM already
 * passed that gate by the time this runs, so this only needs to re-check
 * the group case; kept as one function so the two conditions can't drift
 * apart from each other). */
function isScoringAllowed(senderJid, remoteJid, isGroup) {
  const allowed = isGroup ? isClassGroup(remoteJid) : studentsByJid.has(senderJid);
  if (!allowed) {
    // TEMPORARY diagnostic — same pattern as the auth-gate ones above,
    // remove once confirmed. Reveals whether this is a JID-format
    // mismatch between what's stored in `students` and what WhatsApp
    // actually reports for this sender.
    console.log(
      `[scoring] Denied for senderJid="${senderJid}" in remoteJid="${remoteJid}" (isGroup=${isGroup}). ` +
        `Known student JIDs: [${[...studentsByJid.keys()].join(", ")}]. Known classGroup JIDs: [${[...classGroupJids.keys()].join(", ")}].`
    );
  }
  return allowed;
}

const AUTH_DIR = process.env.AUTH_DIR || "./auth_info";
const logger = pino({ level: process.env.LOG_LEVEL || "warn" });

// Where the LLM actually lives — the same /api/chat route the website's
// chat tab uses. This worker has no AI of its own, it just relays to it.
const WEB_BASE_URL = process.env.LEO_WEB_BASE_URL;
if (!WEB_BASE_URL) {
  console.warn(
    "LEO_WEB_BASE_URL is not set — incoming WhatsApp messages will be ignored until it is (should be your Vercel site's URL, e.g. https://leo-ai-leo-ui.vercel.app)."
  );
}

// Who gets a reply to *every* message vs. only when addressed by name.
// DMs: LEO is the only recipient, so anything sent to him is for him.
// Groups: only reply when "Leo" is actually said, same rule as voice —
// otherwise he'd answer every single message in the company group.
const MENTION_PATTERN = /\bleo\b/i;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Sends a quick "working on it" message before a genuinely slow operation
 * (image generation, a network round-trip to another service, voice
 * synthesis) so the chat doesn't just go silent for several seconds —
 * same reason a person says "hang on, checking" instead of leaving you on
 * read. Never awaited by the caller's own timing — fire-and-forget other
 * than the WhatsApp send itself. */
// Small randomized stagger between ANY two outbound WhatsApp sends, across
// different students/chats — not just within one reply's own multi-part
// chunks (sendAsMessages below already spaces those out locally). WhatsApp
// itself (not this code) can rate-limit or flag a linked number for
// sending many messages in a tight burst, which is a realistic pattern
// once dozens of students are all getting replies within the same few
// seconds. Chained rather than per-call-independent so concurrent sends
// (many students' replies going out around the same moment) still queue
// one after another with a gap, instead of racing to compute the same
// "last sent at" timestamp.
let outboundSendChain = Promise.resolve();
function pacedOutboundSend(sendFn) {
  const result = outboundSendChain.then(async () => {
    await delay(200 + Math.random() * 600);
    return sendFn();
  });
  // Keep the chain alive even if this particular send rejects, so one
  // failed send doesn't stall every send queued after it.
  outboundSendChain = result.then(
    () => undefined,
    () => undefined
  );
  return result;
}

async function sendWorkingNotice(activeSock, jid, text) {
  try {
    await activeSock.sendMessage(jid, { text });
    await activeSock.sendPresenceUpdate("composing", jid).catch(() => {});
  } catch (err) {
    console.error("Failed to send working notice:", err);
  }
}

/** Sends a reply as more than one WhatsApp message when it naturally reads
 * as separate thoughts (blank-line-separated paragraphs) — the way a
 * person continuing a conversation sends a couple of messages in a row
 * instead of one big block of text. Capped at 4 messages so a long reply
 * doesn't turn into a flood, and falls back to a single message outside
 * that range. */
async function sendAsMessages(activeSock, jid, text) {
  const parts = text
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);
  const chunks = parts.length > 1 && parts.length <= 4 ? parts : [text];

  for (let i = 0; i < chunks.length; i++) {
    if (i > 0) {
      await activeSock.sendPresenceUpdate("composing", jid).catch(() => {});
      await delay(500 + Math.random() * 500);
    }
    await activeSock.sendMessage(jid, { text: chunks[i] });
  }
}

let sock = null;
let starting = false;
// idle | connecting | open — guards against ever having two live sockets
// authenticated with the same session at once, which WhatsApp treats as a
// conflict and kicks both off repeatedly (error 440, "connectionReplaced"
// in a tight loop). That happens if startSock() gets called twice before
// the first connection finishes — e.g. the auto-reconnect-on-boot path and
// a leftover unprocessed "link" command both firing at startup.
let socketState = "idle";

// Every message either side sends is persisted — not just an in-memory
// cache that forgets on restart — and kept for CHAT_RETENTION_DAYS (see
// pruneOldChatMessages() below), not forever. Each chat (a DM's JID, or a
// group's JID) gets its own Firestore subcollection, so one person's DM
// history is never readable from, or mixed into, anyone else's chat — a
// group's history is naturally shared with that group already, same as
// WhatsApp itself.
function chatMessagesRef(jid) {
  return db.collection("whatsappChats").doc(jid).collection("messages");
}

const chatMemory = new Map();
const HISTORY_FOR_AI = 20; // how much recent context to actually send the model

// Lets the trainer persona genuinely refer back to a student's own recent
// scored work ("last time you practiced Describe Image...") instead of
// only ever seeing the last 20 raw chat messages. Reuses the scoring
// submissions already written to Firestore (essaySubmissions,
// speakingSubmissions) rather than a new denormalized profile doc, so
// there's nothing extra to keep in sync. Equality-only queries (no
// orderBy) deliberately — a where+orderBy pair needs a composite Firestore
// index that doesn't exist yet for these collections, so this sorts the
// (small, limited) result client-side instead of risking a runtime
// "needs an index" failure. Cached briefly per student so a burst of
// messages in one conversation doesn't re-read Firestore on every single
// message.
const recentProgressCache = new Map(); // senderJid -> { summary, fetchedAt }
const RECENT_PROGRESS_CACHE_MS = 10 * 60 * 1000;

async function getRecentProgressSummary(senderJid) {
  const cached = recentProgressCache.get(senderJid);
  if (cached && Date.now() - cached.fetchedAt < RECENT_PROGRESS_CACHE_MS) return cached.summary;

  try {
    const [essaySnap, speakingSnap] = await Promise.all([
      ESSAY_SUBMISSIONS.where("studentJid", "==", senderJid).limit(10).get(),
      SPEAKING_SUBMISSIONS.where("studentJid", "==", senderJid).limit(10).get(),
    ]);
    const entries = [
      ...essaySnap.docs.map((d) => {
        const data = d.data();
        return {
          createdAt: data.createdAt || 0,
          label: `Essay — ${data.overallScore}/90 (${data.band})`,
        };
      }),
      ...speakingSnap.docs.map((d) => {
        const data = d.data();
        const label = SPEAKING_TASK_DISPLAY_LABELS[data.taskType] || data.taskType;
        return { createdAt: data.createdAt || 0, label: `${label} — ${Math.round(data.overallScore)}/90` };
      }),
    ]
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 3);

    const summary = entries.length
      ? "This student's recent scored practice (for your own context — refer back to it " +
        "naturally if relevant, don't just recite the list): " +
        entries
          .map((e) => `${e.label} on ${new Date(e.createdAt).toISOString().slice(0, 10)}`)
          .join("; ") +
        "."
      : "";
    recentProgressCache.set(senderJid, { summary, fetchedAt: Date.now() });
    return summary;
  } catch (err) {
    console.error("Failed to load recent progress summary:", err);
    return "";
  }
}

// Lightweight daily analytics for the dashboard — one Firestore doc per
// Sri-Lanka-local day (dailyStats/{YYYY-MM-DD}), updated with atomic
// increments so concurrent messages never race each other. Real numbers
// only: nothing here is backfilled or estimated, every column just starts
// at zero the day this shipped. LOCAL_TZ_OFFSET_MINUTES is defined further
// down this file but already initialized by the time any message is
// processed, since nothing calls these functions during module load.
function dailyStatsDateKey(date = new Date()) {
  const shifted = new Date(date.getTime() + LOCAL_TZ_OFFSET_MINUTES * 60_000);
  return shifted.toISOString().slice(0, 10); // YYYY-MM-DD, in local time
}

function recordMessageStat() {
  DAILY_STATS.doc(dailyStatsDateKey())
    .set({ messageCount: FieldValue.increment(1) }, { merge: true })
    .catch((err) => console.error("Failed to record message stat:", err));
}

/** Records how long one inbound message took to get a reply, from the end
 * of the turn-debounce window to the reply actually being ready — not
 * from when WhatsApp delivered the message, since the debounce delay is a
 * deliberate UX grouping wait, not processing time. */
function recordResponseTimeStat(ms) {
  if (!Number.isFinite(ms) || ms < 0) return;
  DAILY_STATS.doc(dailyStatsDateKey())
    .set(
      {
        responseTimeMsSum: FieldValue.increment(ms),
        responseTimeMsCount: FieldValue.increment(1),
      },
      { merge: true }
    )
    .catch((err) => console.error("Failed to record response-time stat:", err));
}

function remember(jid, role, content) {
  const history = chatMemory.get(jid) ?? [];
  history.push({ role, content });
  while (history.length > HISTORY_FOR_AI) history.shift();
  chatMemory.set(jid, history);

  recordMessageStat();

  chatMessagesRef(jid)
    .add({ role, content, createdAt: Date.now() })
    .catch((err) => console.error(`Failed to persist message for ${jid}:`, err));

  // Keeps a lightweight, queryable list of "which chats exist" for the
  // admin dashboard — without this, whatsappChats/{jid} documents would
  // only exist as a path implied by their messages subcollection, which
  // Firestore can't list directly.
  db.collection("whatsappChats")
    .doc(jid)
    .set(
      {
        jid,
        isGroup: jid.endsWith("@g.us"),
        lastMessageAt: Date.now(),
        lastMessageText: content.slice(0, 120),
        lastMessageRole: role,
      },
      { merge: true }
    )
    .catch((err) => console.error(`Failed to update chat summary for ${jid}:`, err));
}

/** On the first message from a JID since this process started, pull its
 * recent history back from Firestore so context survives a restart. */
async function ensureHistoryLoaded(jid) {
  if (chatMemory.has(jid)) return;
  try {
    const snap = await chatMessagesRef(jid)
      .orderBy("createdAt", "desc")
      .limit(HISTORY_FOR_AI)
      .get();
    const history = snap.docs
      .map((d) => {
        const data = d.data();
        return { role: data.role, content: data.content };
      })
      .reverse();
    chatMemory.set(jid, history);
  } catch (err) {
    console.error(`Failed to load history for ${jid}:`, err);
    chatMemory.set(jid, []);
  }
}

// Chat history is kept for CHAT_RETENTION_DAYS, not forever — every
// student's (and everyone else's) WhatsApp messages age out automatically.
// Sweeps each whatsappChats/{jid}/messages subcollection for docs older
// than the cutoff and deletes them in batches. Iterates chats individually
// (not a collectionGroup query) so it needs no extra Firestore index —
// a plain per-collection inequality query on createdAt already has one
// by default.
const CHAT_RETENTION_DAYS = 30;
const CHAT_RETENTION_MS = CHAT_RETENTION_DAYS * 24 * 60 * 60 * 1000;

async function pruneOldChatMessages() {
  const cutoff = Date.now() - CHAT_RETENTION_MS;
  try {
    const chatsSnap = await db.collection("whatsappChats").select().get();
    let deleted = 0;
    for (const chatDoc of chatsSnap.docs) {
      const ref = chatMessagesRef(chatDoc.id);
      for (;;) {
        const snap = await ref.where("createdAt", "<", cutoff).limit(400).get();
        if (snap.empty) break;
        const batch = db.batch();
        snap.docs.forEach((d) => batch.delete(d.ref));
        await batch.commit();
        deleted += snap.docs.length;
        if (snap.docs.length < 400) break;
      }
    }
    if (deleted > 0) {
      console.log(
        `Pruned ${deleted} chat message(s) older than ${CHAT_RETENTION_DAYS} days across ${chatsSnap.size} chat(s).`
      );
    }
  } catch (err) {
    console.error("Failed to prune old chat messages:", err);
  }
}

// --- Company knowledge & people memory -------------------------------------
// Deliberately conservative about what gets remembered: only (a) facts
// someone explicitly asks LEO to remember, and (b) a person's own name/role
// when they introduce themselves — never arbitrary message content from a
// private chat. Company facts are shared across every chat (they're not
// private); a person's name/role is only ever surfaced back to that same
// person, never mentioned to anyone else.

const SEED_KNOWLEDGE = [
  "SmartLabs is an educational institute.",
  "Ms. Lahiruka is the Managing Director and owner of SmartLabs.",
  "Vishwa is the software engineer and developer who built SmartLabs' AI (LEO himself), websites, and systems.",
];

async function seedKnowledgeIfEmpty() {
  try {
    const snap = await KNOWLEDGE.limit(1).get();
    if (!snap.empty) return;
    const batch = db.batch();
    for (const fact of SEED_KNOWLEDGE) {
      batch.set(KNOWLEDGE.doc(), { fact, addedBy: "system", source: "seed", createdAt: Date.now() });
    }
    await batch.commit();
    console.log("Seeded initial company knowledge.");
  } catch (err) {
    console.error("Failed to seed company knowledge:", err);
  }
}

/** Looks up how to address a JID — their saved name/role if they've ever
 * introduced themselves, or null if not. Used both for the "who's
 * talking" context line and for labeling individual messages in a
 * group's shared history. */
async function lookupPerson(jid) {
  try {
    const doc = await PEOPLE.doc(jid).get();
    return doc.exists ? doc.data() : null;
  } catch {
    return null;
  }
}

/** A short display label for a JID in group history/logs — their saved
 * name if known, otherwise their bare phone number (never the raw JID
 * suffix). */
async function personLabel(jid) {
  const p = await lookupPerson(jid);
  return p?.name || jid.split("@")[0];
}

async function getCompanyContext(senderJid, isGroup) {
  const lines = [];
  try {
    const knowledgeSnap = await KNOWLEDGE.get();
    const facts = knowledgeSnap.docs.map((d) => d.data().fact).filter(Boolean);
    if (facts.length > 0) {
      lines.push("Company facts you already know (don't ask to be told these again):");
      for (const f of facts) lines.push(`- ${f}`);
    }

    const person = await lookupPerson(senderJid);
    if (isGroup) {
      // Several different people share this one conversation — the
      // message that triggered this reply is specifically the one from
      // whoever's named below, not "the group" as a single person. Lines
      // in the recent history are labeled "Name: message" for exactly
      // this reason — never assume two differently-labeled lines are the
      // same person, and never attribute one person's message, request,
      // or detail (a lead, a name, a number) to someone else in the group.
      lines.push(
        `\nThis is a group chat with several different people. The message you're ` +
          `replying to right now was sent by ${person ? `${person.name}${person.role ? `, ${person.role}` : ""}` : "someone who hasn't introduced themselves yet"} ` +
          `— address your reply to them specifically, not the group as a whole, and don't assume ` +
          `anyone else in the group is the same person. In the recent history below, each line from ` +
          `a person is labeled with their name (or phone number if they haven't introduced ` +
          `themselves), and most of your own earlier replies are labeled "LEO (to <name>): ..." — that ` +
          `label tells you exactly who that specific reply was for (an unlabeled reply was addressed ` +
          `to whoever's labeled message directly precedes it). Never say "as I mentioned" or "like I ` +
          `said" to someone unless a reply addressed to THEM is what you're referring to; a reply ` +
          `addressed to a different person was never said to the person you're replying to now. That ` +
          `"Name:" / "LEO (to Name):" labeling is only there so you can tell who's who in the history ` +
          `— never include it yourself in what you actually say back.`
      );
    } else if (person) {
      lines.push(
        `\nYou're talking to ${person.name}${person.role ? `, ${person.role}` : ""}. Address them by name naturally, don't re-ask who they are.`
      );
    }

    if (LMS_BASE_URL && LMS_API_KEY) {
      const courses = await getLmsCoursesCached();
      const courseContext = formatCourseContext(courses);
      if (courseContext) lines.push(`\n${courseContext}`);
    }
  } catch (err) {
    console.error("Failed to load company context:", err);
  }
  return lines.join("\n");
}

// "remember [that] <fact>" / "remember: <fact>" — an explicit, deliberate
// way to teach LEO something, rather than guessing at what's worth keeping.
const REMEMBER_PATTERN = /^\s*remember\s*(?:that)?\s*[:\-]?\s*(.+)/i;

async function rememberFact(fact, addedBy, source) {
  await KNOWLEDGE.add({ fact, addedBy, source, createdAt: Date.now() });
}

// Makes the memory system feel safe to rely on instead of a black box —
// someone can check what's stored about them, and have it removed.
const WHAT_REMEMBER_PATTERN =
  /^\s*what do you (?:remember|know) about me\b|\bwhat have i told you\b/i;
const FORGET_ME_PATTERN = /^\s*forget (?:about )?me\b|\bforget (?:what you know|everything) about me\b/i;

async function describeWhatIsRemembered(jid) {
  const personDoc = await PEOPLE.doc(jid).get();
  if (!personDoc.exists) {
    return "I don't have anything saved about you yet — introduce yourself (\"I'm <name>, <role>\") and I will.";
  }
  const p = personDoc.data();
  return `I have you saved as ${p.name}${p.role ? `, ${p.role}` : ""}. That's only ever shown back to you, never mentioned to anyone else's chat. Say "forget about me" to clear it.`;
}

async function forgetPerson(jid) {
  await PEOPLE.doc(jid).delete();
}

// Self-introduction — "I'm Vishwa, the software engineer", "my name is
// Lahiruka", etc. Stored per-JID, only ever shown back to that same person.
const INTRO_PATTERN = /\b(?:i'?m|i am|my name is|this is)\s+([A-Z][a-zA-Z]{1,30})\b[,:]?\s*(.*)/i;

async function maybeLearnIntroduction(jid, text) {
  const m = text.match(INTRO_PATTERN);
  if (!m) return;
  const name = m[1].trim();
  const role = m[2].trim().replace(/^(the|and|,)\s*/i, "").slice(0, 150) || null;
  try {
    await PEOPLE.doc(jid).set(
      { name, ...(role ? { role } : {}), jid, updatedAt: Date.now() },
      { merge: true }
    );
  } catch (err) {
    console.error("Failed to save person info:", err);
  }
}

// Anchored/specific on purpose — a bare "help" inside a normal sentence
// ("can you help me write an email") should go to the AI, not this menu.
const HELP_PATTERN =
  /^(?:help|commands)[.!?]?$|\bwhat (?:can you do|are your commands|commands do you have)\b|\blist (?:your )?commands\b/i;

const BASE_HELP_LINES = [
  "Here's what I can do here on WhatsApp:",
  "",
  "• Just talk to me normally — ask questions, request a task, etc. Mention a new lead or something to track and I'll log it automatically.",
  '• "poster: <description>" or "flyer of <description>" — I’ll generate an image (attach or reply to a photo to use it as a style reference).',
  '• "remind me in 20 minutes to <note>" or "remind me tomorrow at 9am to <note>" — I’ll DM you back at that time.',
  '• "what do I have scheduled" / "cancel reminder <number>" or "cancel my reminder about <text>" — check or cancel your own pending reminders.',
  '• "tell group <name>: <message>" — sends to that group now, or schedules it if you include a time.',
  '• "poll: <question>? <option>, <option>, ..." — sends a poll to this chat.',
  '• "write a document about <topic>" / "document: <topic>" / "report on <topic>" — I\'ll research it (live web search when I can) and send back a properly designed PDF. Then "update the document to also include..." / "add X to that document" revises and re-sends it.',
  '• "remember that <fact>" — teaches me something to keep in mind going forward.',
  '• "what do you remember about me" / "forget about me" — check or clear what I know about you.',
  "• Send a voice note, photo, or document (PDF) and I'll read/listen and respond — works as a reply to earlier media too. Send a voice note and I'll reply with one too; say \"reply with voice\" anytime to get a voice note back.",
];

const ADMIN_HELP_LINES = [
  "",
  "Admin-only (your number has this — LMS actions):",
  '• "check enrollments" — lists what\'s actually pending right now.',
  '• "check student <name/email/phone>" — looks up a student directly.',
  '• "approve <student> [for <course>]" / "reject <student>[: <reason>]" — decides a pending enrollment request.',
  '• "enroll <student> in <course>" — grants immediate course/batch access, skipping the pending step.',
  '• "remove <student> from <course>" — bans their pending request (doesn\'t touch an already-active student yet).',
  '• "enroll this student <email>" — guided flow: pick a course, pick a batch, confirm, done.',
  '• "change/move/transfer <email>\'s batch" — guided flow to move them to a different batch, closing out the old enrollment as part of the same move.',
  '• "list students in <course>" — full roster with names, emails, and contacts; add "by batch"/"each batch" to break it down per batch instead of one flat list.',
  '• "remind <number>, <number>, ... <when> to <note>" — e.g. "remind 94771234567, 94779876543 tomorrow at 9am to submit their assignments" — schedules the same reminder DM to every number listed.',
];

// Admin commands only show up in the help text for admins — a student
// seeing a list of things they can't actually use would just be
// confusing (or an invitation to try anyway). The essay-scoring line only
// shows up inside a group actually marked as a class, same reasoning.
function helpTextFor(jid, remoteJid) {
  const lines = [...BASE_HELP_LINES];
  if (isWhatsAppAdmin(jid)) lines.push(...ADMIN_HELP_LINES);
  if (remoteJid && isClassGroup(remoteJid)) {
    lines.push(
      "",
      'This group is a class:',
      '• "score this essay: <text>", a photo of a handwritten essay captioned "score this essay", or replying "score this essay" to one you already sent — scored and DMed to you.',
      '• "score this read aloud/repeat sentence/retell lecture/respond to a situation/summarize discussion/describe image: <text if needed>" — I\'ll ask for a voice note next, then score it and DM you.',
      '• "score this answer question: <question> | <expected answer>" — same, for Answer Short Question.',
      '• "check my voice" (or "check my recording"/"check my pronunciation") — send a voice note with no fixed task, and I\'ll tell you how it actually sounds: pronunciation, pacing, whether it\'s natural or flat/robotic.'
    );
  }
  lines.push("", "In the company group, say “Leo” so I know you're talking to me.");
  return lines.join("\n");
}

// Executes whatever structured actions Gemini's tool-calling decided to
// take (log_lead, create_task) — writing to the same Firestore collections
// the dashboard's Overview/To-Do/Leads tabs already read, via companyData.ts's
// ListItem shape ({title, subtitle, meta?, accent?, createdAt}), so these
// show up there immediately, not just as a WhatsApp confirmation message.
async function executeActions(actions, byJid) {
  for (const action of actions || []) {
    try {
      if (action.type === "log_lead") {
        await LEADS.add({
          title: action.name,
          subtitle: [action.course, action.contact].filter(Boolean).join(" · ") || "New lead from WhatsApp",
          meta: "WhatsApp",
          accent: "violet",
          contact: action.contact || null,
          course: action.course || null,
          notes: action.notes || null,
          source: "whatsapp",
          loggedBy: byJid,
          createdAt: Date.now(),
        });
        await db
          .collection("activity")
          .add({
            title: "Logged a lead from WhatsApp",
            detail: action.name,
            type: "ok",
            createdAt: Date.now(),
          })
          .catch(() => {});
      } else if (action.type === "create_task") {
        await TASKS.add({
          title: action.title,
          subtitle: [action.assignee, action.dueDate].filter(Boolean).join(" · ") || "From WhatsApp",
          meta: "WhatsApp",
          accent: "cyan",
          assignee: action.assignee || null,
          dueDateRaw: action.dueDate || null,
          notes: action.notes || null,
          source: "whatsapp",
          createdBy: byJid,
          createdAt: Date.now(),
        });
        await db
          .collection("activity")
          .add({
            title: "Created a task from WhatsApp",
            detail: action.title,
            type: "ok",
            createdAt: Date.now(),
          })
          .catch(() => {});
      }
    } catch (err) {
      console.error(`Failed to execute action ${action?.type}:`, err);
    }
  }
}

// jid is the chat whose shared history/reply this is (a DM's own JID, or
// a group's JID — the group's transcript is one shared conversation,
// same as WhatsApp itself shows it); senderJid is specifically whoever
// sent the message being replied to right now, which in a group is NOT
// the same as jid — getCompanyContext and action attribution (a lead/task
// logged from this message) both need the actual person, not the group.
async function askLeo(jid, senderJid, isGroup, attachment) {
  if (!WEB_BASE_URL) {
    return "I'm not fully set up to chat here yet — ask the team to finish the WhatsApp setup (LEO_WEB_BASE_URL).";
  }
  try {
    // Trainer persona applies to the conversation, not the sender — a
    // marked class group is a PTE class regardless of who's typing in it;
    // a student's own DM is always trainer mode. Everything else (an
    // admin's personal DM/company group doing ops work) stays "operator".
    const mode = isGroup ? (isClassGroup(jid) ? "trainer" : "operator") : studentsByJid.has(senderJid) ? "trainer" : "operator";

    let context = await getCompanyContext(senderJid, isGroup);
    if (mode === "trainer") {
      const lastUserMessage = [...(chatMemory.get(jid) || [])].reverse().find((m) => m.role === "user");
      const knowledge = retrievePteKnowledge(lastUserMessage?.content || "");
      const knowledgeBlock = formatKnowledgeForPrompt(knowledge);
      if (knowledgeBlock) context = context ? `${context}\n\n${knowledgeBlock}` : knowledgeBlock;

      const progressSummary = await getRecentProgressSummary(senderJid);
      if (progressSummary) context = context ? `${context}\n\n${progressSummary}` : progressSummary;
    }

    const res = await fetch(`${WEB_BASE_URL}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        history: chatMemory.get(jid),
        context,
        mode,
        attachments: attachment ? [{ data: attachment.data, mimeType: attachment.mimeType }] : undefined,
      }),
    });
    const data = await res.json();
    const reply = data?.reply || "Sorry, I didn't catch that — could you say it again?";
    // In a group, label which person this specific reply was actually
    // addressed to — otherwise a later reader of this same shared history
    // (including the model itself, on the next turn) has no way to tell
    // an earlier reply was for someone else, and can end up saying "as I
    // mentioned earlier" to the wrong person. The text actually sent to
    // WhatsApp (`reply`, returned below) stays unlabeled either way.
    const storedReply = isGroup ? `LEO (to ${await personLabel(senderJid)}): ${reply}` : reply;
    remember(jid, "assistant", storedReply);
    if (Array.isArray(data?.actions) && data.actions.length > 0) {
      await executeActions(data.actions, senderJid);
    }
    return reply;
  } catch (err) {
    console.error("AI reply failed:", err);
    return "I couldn't reach my systems just now — try again shortly.";
  }
}

function extractText(message) {
  return (
    message?.conversation ||
    message?.extendedTextMessage?.text ||
    message?.imageMessage?.caption ||
    message?.videoMessage?.caption ||
    ""
  ).trim();
}

// "poll: <question>? <option>, <option>, ..." — a quick way to get a group
// decision without someone manually tallying replies.
const POLL_PATTERN = /^\s*poll\s*[:\-]\s*(.+?)\?\s*(.+)/i;

function parsePoll(text) {
  const m = text.match(POLL_PATTERN);
  if (!m) return null;
  const question = m[1].trim();
  const options = m[2]
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean)
    .slice(0, 12); // WhatsApp's own poll option limit
  if (!question || options.length < 2) return null;
  return { question, options };
}

// --- Admin-only: LMS enrollment commands -------------------------------
// Gated on isWhatsAppAdmin at dispatch time, not just by who happens to
// know the phrasing. Each wraps a real /api/leo/* route in the LMS —
// see the "LEO <-> SmartLabs LMS" integration doc for the full contract.
const APPROVE_PATTERN = /^\s*approve\s+(.+?)(?:\s+for\s+(.+))?\s*$/i;
const REJECT_PATTERN = /^\s*reject\s+(.+?)(?:\s*[:\-]\s*(.+))?\s*$/i;
const ENROLL_PATTERN = /^\s*(?:enroll|grant)\s+(.+?)\s+(?:in|into|for|access to)\s+(.+?)\s*$/i;
const REMOVE_PATTERN = /^\s*remove\s+(.+?)\s+from\s+(.+?)\s*$/i;
// "check enrollments" / "list pending enrollments" / "show enrollments" —
// lists what's actually waiting for a decision. Checked first since it
// takes no student/course argument and the other patterns wouldn't match
// this phrasing anyway.
const CHECK_ENROLLMENTS_PATTERN = /^\s*(?:check|list|show)\s+(?:the\s+)?(?:pending\s+)?enrollments?\b/i;
// "check student <name/email/phone>" / "find student ..." / "look up
// student's email ..." — a direct student lookup, independent of
// enrollments. The capture group is whatever's left after "student(s)",
// which may be empty ("check students") if no identifier was given.
const CHECK_STUDENT_PATTERN = /^\s*(?:check|find|look\s*up|search(?:\s+for)?)\s+(?:the\s+)?student('s)?s?\s*(.*)$/i;
// "enroll this student <email>" / "enroll student: <email>" — the guided
// menu flow, as opposed to ENROLL_PATTERN's one-line "enroll X in Y" form.
// Checked only after ENROLL_PATTERN fails, so a course-specifying command
// is never mistaken for this one.
const GUIDED_ENROLL_PATTERN = /^\s*enroll\s+(?:this\s+)?student\s*[:\-]?\s*(\S+@\S+\.\S+)\s*$/i;
// "change <email> batch" / "move <email> to another batch" / "transfer
// student <email>" — the guided batch-change flow. Requires the word
// "batch" to be present so it doesn't fire on unrelated sentences.
const TRANSFER_PATTERN = /^\s*(?:change|move|transfer)\b(?=.*\bbatch\b).*?(\S+@\S+\.\S+)/i;
// "list/show/get/give/send (me) (the) students (list) in/of/for/on
// <course>" — a full roster request, resolved via the LMS's course-roster
// endpoint (see handleCourseRosterCommand). Not fussy about the exact
// verb, since admins ask for this many different ways — but it does
// require the plural "students" (a singular "student" is
// CHECK_STUDENT_PATTERN's territory, a single lookup).
//
// MUST be anchored to the start (^\s*) — it originally wasn't, on the
// theory that admins phrase this request loosely. In practice that let
// it match anywhere inside a long message, including students' own PTE
// essays (which very often say "students" near "in/of/for/on" somewhere
// in a sentence about education) — misrouting the whole essay into this
// admin-only LMS lookup instead of essay scoring, with no indication why.
const COURSE_ROSTER_PATTERN = /^\s*(?:\S+\s+){0,4}students\b[\s\w]{0,25}?\b(?:in|of|for|on)\s+(.+?)\s*$/i;
// Any mention of "batch"/"batches" in a roster request means "break this
// down per batch" rather than one flat list.
const BY_BATCH_HINT_PATTERN = /\bbatch(?:es)?\b/i;

function parseCourseRosterRequest(text) {
  const match = text.match(COURSE_ROSTER_PATTERN);
  if (!match) return null;
  const byBatch = BY_BATCH_HINT_PATTERN.test(text);
  const course = stripTrailingDetailsRequest(stripBatchPhrase(match[1].trim()));
  return { course: course || null, byBatch };
}

function parseEnrollmentCommand(text) {
  if (CHECK_ENROLLMENTS_PATTERN.test(text)) {
    return { action: "list" };
  }
  const rosterMatch = parseCourseRosterRequest(text);
  if (rosterMatch) {
    return { action: "course_roster", course: rosterMatch.course, byBatch: rosterMatch.byBatch };
  }
  const studentMatch = text.match(CHECK_STUDENT_PATTERN);
  if (studentMatch) {
    return { action: "find_student", query: studentMatch[2].replace(/^(?:email|contact|phone)\s*/i, "").trim() };
  }
  const approveMatch = text.match(APPROVE_PATTERN);
  if (approveMatch) {
    return { action: "approve", student: approveMatch[1].trim(), course: approveMatch[2]?.trim() || null };
  }
  const rejectMatch = text.match(REJECT_PATTERN);
  if (rejectMatch) {
    return { action: "reject", student: rejectMatch[1].trim(), detail: rejectMatch[2]?.trim() || null };
  }
  const enrollMatch = text.match(ENROLL_PATTERN);
  if (enrollMatch) {
    return { action: "enroll", student: enrollMatch[1].trim(), course: enrollMatch[2].trim() };
  }
  const removeMatch = text.match(REMOVE_PATTERN);
  if (removeMatch) {
    return { action: "remove", student: removeMatch[1].trim(), course: removeMatch[2].trim() };
  }
  const transferMatch = text.match(TRANSFER_PATTERN);
  if (transferMatch) {
    return { action: "start_transfer", email: transferMatch[1] };
  }
  const guidedEnrollMatch = text.match(GUIDED_ENROLL_PATTERN);
  if (guidedEnrollMatch) {
    return { action: "start_enroll", email: guidedEnrollMatch[1] };
  }
  return null;
}

const NOT_ADMIN_TEXT =
  "You don't have admin access for that — ask the developer to grant it to your number from the dashboard.";

// "poster: <description>" / "poster <description>" / "make a poster of..."
const POSTER_PATTERN = /\b(?:posters?|flyers?)\b\s*(?:of|for|about)?\s*[:\-]?\s*(.+)/i;

async function generatePoster(prompt, referenceImage) {
  if (!WEB_BASE_URL) {
    throw new Error("LEO_WEB_BASE_URL is not set");
  }
  const res = await fetch(`${WEB_BASE_URL}/api/generate-image`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt, referenceImage: referenceImage || undefined }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.error || `Image generation failed (HTTP ${res.status})`);
  }
  return res.json(); // { image: base64, mimeType, model }
}

// --- Document generation -------------------------------------------------
// Anyone (not just admins) can ask LEO to research a topic — from whatever
// was said in this chat/group, or anything else — and get back an actual
// document, instead of just a chat reply. The research itself happens on
// the website side (generateDocument in llmRouter.ts, grounded with Google
// Search when the model supports it); this worker's job is turning the
// Markdown that comes back into a real PDF file to send.

// "document: <topic>" / "report: <topic>" / "pdf: <topic>" shorthand, same
// style as poster: — optionally with an "on/about/for" lead-in before the
// colon too ("report on: Q3 numbers").
const DOCUMENT_SHORTHAND_PATTERN =
  /\b(?:documents?|reports?|pdfs?|write-?ups?|articles?)\b\s*(?:on|about|for|regarding)?\s*[:\-]\s*(.+)/i;
// "document/report/pdf about/on/for <topic>" — the most natural phrasing,
// with or without a leading verb ("write a document about X", "give me a
// report on X", or just "document about X" / "I need a document about X").
const DOCUMENT_TOPIC_PATTERN =
  /\b(?:documents?|reports?|pdfs?|write-?ups?|articles?)\b\s+(?:on|about|for|regarding)\s+(.+)/i;
// "write/make/create/prepare/draft/generate/give (me)/send (me) a
// document/report/pdf <topic>" — no preposition needed, as long as a real
// creation verb actually led into it (so a bare mention of "the document"
// in ordinary conversation never matches).
const DOCUMENT_VERBOSE_PATTERN =
  /\b(?:write|make|create|prepare|draft|generate|give|send)\s+(?:me\s+)?(?:a\s+|an\s+)?(?:documents?|reports?|pdfs?|write-?ups?|articles?)\b\s*(?:on|about|for|regarding)?\s*[:\-]?\s*(.+)/i;
// "research <topic> and write/make a document/report" — the topic comes
// BEFORE the keyword here, not after, so it needs its own capture rather
// than falling through to the patterns above (which would find nothing
// after "report" and fail to match at all).
const DOCUMENT_RESEARCH_PREFIX_PATTERN =
  /\bresearch\s+(.+?)\s+and\s+(?:write|make|create|prepare|draft|generate)\s+(?:me\s+)?(?:a\s+|an\s+)?(?:documents?|reports?|pdfs?|write-?ups?|articles?)\b/i;

function parseDocumentRequest(text) {
  const researchMatch = text.match(DOCUMENT_RESEARCH_PREFIX_PATTERN);
  if (researchMatch && researchMatch[1].trim()) return researchMatch[1].trim();
  for (const pattern of [DOCUMENT_SHORTHAND_PATTERN, DOCUMENT_TOPIC_PATTERN, DOCUMENT_VERBOSE_PATTERN]) {
    const match = text.match(pattern);
    if (match && match[1].trim()) return match[1].trim();
  }
  return null;
}

// "add/include/remove/change/update X to/from/in that/this/the document" —
// the instruction comes BEFORE the keyword here, so it needs its own
// capture (same reasoning as DOCUMENT_RESEARCH_PREFIX_PATTERN above).
const DOCUMENT_UPDATE_PREFIX_PATTERN =
  /\b(?:add|include|remove|change|update)\s+(.+?)\s+(?:to|from|in)\s+(?:that|this|the)\s+(?:documents?|reports?|pdfs?|write-?ups?|articles?)\b/i;
// "update/edit/revise/modify/redo/regenerate/change (that/this/the)
// document/report/pdf (to/with/and/:) <instruction>" — only fires on a
// real revision verb aimed at the document itself, so an unrelated
// mention ("update the drive link for the document") never matches.
const DOCUMENT_UPDATE_PATTERN =
  /\b(?:update|edit|revise|modify|redo|regenerate|change)\b.{0,20}?\b(?:that|this|the)?\s*(?:documents?|reports?|pdfs?|write-?ups?|articles?)\b\s*(?:to|with|and|[:\-])?\s*(.+)/i;

function parseDocumentUpdateRequest(text) {
  const prefixMatch = text.match(DOCUMENT_UPDATE_PREFIX_PATTERN);
  if (prefixMatch && prefixMatch[1].trim()) return prefixMatch[1].trim();
  const match = text.match(DOCUMENT_UPDATE_PATTERN);
  if (match && match[1].trim()) {
    const cleaned = match[1].trim().replace(/^[,\s:\-]+/, "").trim();
    return cleaned || null;
  }
  return null;
}

// The last document LEO generated or revised in each chat, so "update
// that document to also include X" has something to work from instead of
// starting over. Short-lived, in-memory, same pattern as enrollFlows —
// fine to lose on a redeploy, not worth persisting to Firestore.
const LAST_DOCUMENT_TTL_MS = 60 * 60 * 1000;
const lastDocumentByChat = new Map(); // remoteJid -> { title, markdown, sources, updatedAt }

function getLastDocument(remoteJid) {
  const doc = lastDocumentByChat.get(remoteJid);
  if (!doc) return null;
  if (Date.now() - doc.updatedAt > LAST_DOCUMENT_TTL_MS) {
    lastDocumentByChat.delete(remoteJid);
    return null;
  }
  return doc;
}

function setLastDocument(remoteJid, { title, markdown, sources }) {
  lastDocumentByChat.set(remoteJid, { title, markdown, sources: sources || [], updatedAt: Date.now() });
}

async function generateDocumentOnTopic(topic, context) {
  if (!WEB_BASE_URL) {
    throw new Error("LEO_WEB_BASE_URL is not set");
  }
  const res = await fetch(`${WEB_BASE_URL}/api/document`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ topic, context: context || undefined }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.error || `Document generation failed (HTTP ${res.status})`);
  }
  return res.json(); // { title, markdown, sources: [{title, url}] }
}

async function reviseDocumentOnTopic(previousMarkdown, instruction, context) {
  if (!WEB_BASE_URL) {
    throw new Error("LEO_WEB_BASE_URL is not set");
  }
  const res = await fetch(`${WEB_BASE_URL}/api/document`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ previousMarkdown, instruction, context: context || undefined }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.error || `Document revision failed (HTTP ${res.status})`);
  }
  return res.json(); // { title, markdown, sources: [{title, url}] }
}

// --- Essay scoring (PTE-style, class groups only) ------------------------
// "score this essay[: <text>]" / "score my essay" — essay keyword is
// optional so "score this" works as a bare photo caption too. Only ever
// dispatched inside a group the developer marked as a class (see
// isClassGroup) — gating is enforced where this is handled, not here,
// since the pattern itself should still match in a DM so the admin gets a
// clear "not available here" message instead of silently falling through
// to normal chat.
const ESSAY_SCORE_PATTERN = /^\s*score\s+(?:this|my)(?:\s+essay)?\b\s*[:\-]?\s*([\s\S]*)$/i;

// "predictions list" / "essay predictions" / "give me the predictions
// list" / "send me essay predictions" etc. — sent verbatim from the
// pteKnowledge entry below, never through the LLM, so the exact prediction
// wording a student gets can never drift or be paraphrased. Anchored to
// the start (allowing a handful of leading request words) rather than
// searching the whole message — same lesson as COURSE_ROSTER_PATTERN:
// an unanchored "predictions" match could otherwise fire from inside an
// essay that happens to mention "predictions" mid-paragraph.
const ESSAY_PREDICTIONS_PATTERN = /^\s*(?:\S+\s+){0,5}predictions?\b(?:\s+(?:list|topics?))?/i;
const ESSAY_PREDICTIONS_TOPIC = "writing.essay.predictions-2026";

// Matches anywhere in the message (not anchored) since a student typically
// just pastes the link, often with a short note before/after it — unlike
// COURSE_ROSTER_PATTERN/ESSAY_PREDICTIONS_PATTERN this has no plausible
// false-positive inside unrelated text, since the exact host+path+query
// shape basically only occurs in a real APEUni link.
const APEUNI_LINK_PATTERN =
  /https?:\/\/(?:www\.)?(?:apeuni|ptexj)\.com\/\S*practice\/answer_item\?\S*model=describe_images\S*/i;

function parseEssayScoreRequest(text) {
  const m = text.match(ESSAY_SCORE_PATTERN);
  if (!m) return null;
  return { inlineEssay: m[1].trim() || null };
}

// A reply quoting an earlier plain-text message (not media — getAttachment
// already resolves a quoted photo/voice/document) — covers "paste the
// essay, then later reply 'score this essay' to it."
function getQuotedText(msg) {
  const quoted = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
  if (!quoted) return null;
  return quoted.conversation || quoted.extendedTextMessage?.text || null;
}

async function scoreEssayViaWebsite(payload) {
  if (!WEB_BASE_URL) {
    throw new Error("LEO_WEB_BASE_URL is not set");
  }
  const res = await fetch(`${WEB_BASE_URL}/api/essay-score`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.error || `Essay scoring failed (HTTP ${res.status})`);
  }
  return res.json(); // { contentScore, formScore, structureScore, grammarScore, vocabularyScore, spellingScore, overallScore, feedback, transcript? }
}

// --- Speaking task scoring (PTE-style, class groups only) ----------------
// WhatsApp voice/audio messages have no caption field at all — unlike a
// photo, there's no way for a command and the voice response to arrive in
// one message. So this is a two-step flow: "score this <task>[: <ref>]"
// (SPEAKING_TASK_PATTERN) sets a short-lived pending state for that
// student in that chat and asks for the voice note; the next bare voice
// note from that same student in that same chat is treated as the
// response (see the early intercept in processTurn) — matched entirely
// in-memory, same pattern as enrollFlows/pendingTurns elsewhere here.
const SPEAKING_TASK_PATTERN =
  /^\s*score\s+(?:this|my)\s+(read\s+aloud|repeat\s+(?:the\s+)?sentence|retell\s+(?:the\s+)?lecture|respond\s+to\s+(?:a\s+|the\s+)?situation|summarize\s+(?:the\s+)?(?:group\s+)?discussion|answer\s+(?:the\s+)?(?:short\s+)?question|describe\s+(?:the\s+)?image)\s*[:\-]?\s*([\s\S]*)$/i;

const SPEAKING_TASK_ALIASES = {
  "read aloud": "read_aloud",
  "repeat sentence": "repeat_sentence",
  "repeat the sentence": "repeat_sentence",
  "retell lecture": "retell_lecture",
  "retell the lecture": "retell_lecture",
  "respond to a situation": "respond_to_situation",
  "respond to the situation": "respond_to_situation",
  "respond to situation": "respond_to_situation",
  "summarize discussion": "summarize_group_discussion",
  "summarize the discussion": "summarize_group_discussion",
  "summarize group discussion": "summarize_group_discussion",
  "summarize the group discussion": "summarize_group_discussion",
  "answer question": "answer_short_question",
  "answer the question": "answer_short_question",
  "answer short question": "answer_short_question",
  "answer the short question": "answer_short_question",
  "describe image": "describe_image",
  "describe the image": "describe_image",
};

const SPEAKING_TASK_COMMAND_LABELS = {
  read_aloud: "read aloud",
  repeat_sentence: "repeat sentence",
  retell_lecture: "retell lecture",
  respond_to_situation: "respond to a situation",
  summarize_group_discussion: "summarize discussion",
  answer_short_question: "answer question",
  describe_image: "describe image",
};

const SPEAKING_TASK_DISPLAY_LABELS = {
  read_aloud: "Read Aloud",
  repeat_sentence: "Repeat Sentence",
  retell_lecture: "Retell Lecture",
  respond_to_situation: "Respond to a Situation",
  summarize_group_discussion: "Summarize Group Discussion",
  answer_short_question: "Answer Short Question",
  describe_image: "Describe Image",
};

// "check my voice" — unlike every other speaking command above, this
// has no task type or reference text attached at all: a student just
// wants to know how their spoken English sounds right now, not have a
// specific PTE task scored. Kept as its own simple trigger rather than
// folded into parseSpeakingTaskRequest, since there's nothing to parse
// out of it beyond "yes, this is that command."
const CHECK_VOICE_PATTERN = /^\s*check\s+my\s+(?:voice|recording|pronunciation)\b.*$/i;

function parseSpeakingTaskRequest(text) {
  const m = text.match(SPEAKING_TASK_PATTERN);
  if (!m) return null;
  const phrase = m[1].trim().toLowerCase().replace(/\s+/g, " ");
  const taskType = SPEAKING_TASK_ALIASES[phrase];
  if (!taskType) return null;
  return { taskType, referenceText: m[2].trim() || null };
}

const SPEAKING_PENDING_TTL_MS = 10 * 60 * 1000;
const pendingSpeaking = new Map(); // "remoteJid:senderJid" -> { taskType, referenceText?, expectedAnswer?, image?, updatedAt }

function speakingPendingKey(remoteJid, senderJid) {
  return `${remoteJid}:${senderJid}`;
}

function setPendingSpeaking(remoteJid, senderJid, state) {
  state.updatedAt = Date.now();
  pendingSpeaking.set(speakingPendingKey(remoteJid, senderJid), state);
}

function getPendingSpeaking(remoteJid, senderJid) {
  const key = speakingPendingKey(remoteJid, senderJid);
  const state = pendingSpeaking.get(key);
  if (!state) return null;
  if (Date.now() - state.updatedAt > SPEAKING_PENDING_TTL_MS) {
    pendingSpeaking.delete(key);
    return null;
  }
  return state;
}

function clearPendingSpeaking(remoteJid, senderJid) {
  pendingSpeaking.delete(speakingPendingKey(remoteJid, senderJid));
}

async function scoreSpeakingViaWebsite(payload) {
  if (!WEB_BASE_URL) {
    throw new Error("LEO_WEB_BASE_URL is not set");
  }
  const res = await fetch(`${WEB_BASE_URL}/api/score-speaking`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.error || `Speaking scoring failed (HTTP ${res.status})`);
  }
  return res.json(); // { transcript, contentScore?, isCorrect?, pronunciationScore, fluencyScore, overallScore, feedback }
}

/** "check my voice" — a student sends a voice note with no fixed task
 * behind it at all, just to know how their spoken English sounds right
 * now. No content/reference to score against, so this is a pure
 * delivery assessment (pronunciation, pacing, natural vs. robotic
 * intonation) rather than a numbered score. */
async function assessVoiceRecordingViaWebsite(audioBase64, audioMimeType) {
  if (!WEB_BASE_URL) {
    throw new Error("LEO_WEB_BASE_URL is not set");
  }
  const res = await fetch(`${WEB_BASE_URL}/api/voice-check`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ audioBase64, audioMimeType }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.error || `Voice assessment failed (HTTP ${res.status})`);
  }
  const data = await res.json();
  return data.review; // string
}

/** APEUni's answer pages are a client-side-rendered app whose own API
 * returns an encrypted blob — only the page's own JS can decrypt it, so
 * getting the real audio/image needs a real headless browser, which is
 * exactly what the website's /api/apeuni-fetch route does (kept there,
 * not here, so this bridge process doesn't carry a Chromium install
 * alongside the WhatsApp connection it already has to keep alive). */
async function fetchApeuniMedia(apeuniUrl) {
  if (!WEB_BASE_URL) {
    throw new Error("LEO_WEB_BASE_URL is not set");
  }
  const res = await fetch(`${WEB_BASE_URL}/api/apeuni-fetch`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url: apeuniUrl }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.error || `Couldn't read that APEUni link (HTTP ${res.status})`);
  }
  return res.json(); // { audioBase64, audioMimeType, imageBase64, imageMimeType, score }
}

/** Step 1 of the speaking-scoring flow: resolves whatever reference
 * material the task needs (text, an image, or a question+expected
 * answer), stores the pending state if everything's there, and returns
 * the message to send back either way (the "send your voice note now"
 * prompt, or what's still missing). Never throws — a bad/incomplete
 * command is a normal reply, not an error. */
async function handleSpeakingTaskTrigger(remoteJid, senderJid, attachment, taskType, referenceText) {
  const pendingState = { taskType };

  if (taskType === "describe_image") {
    const img = attachment?.kind === "image" ? attachment : null;
    if (!img) {
      return 'Send the image (or reply "score this describe image" to the image you want described) and I\'ll ask for your voice response.';
    }
    pendingState.image = { data: img.data, mimeType: img.mimeType };
  } else if (taskType === "answer_short_question") {
    const [questionRaw, answerRaw] = (referenceText || "").split("|");
    const question = questionRaw?.trim();
    const expectedAnswer = answerRaw?.trim();
    if (!question || !expectedAnswer) {
      return 'Give me the question and the expected answer, separated by "|" — e.g. "score this answer question: What color is the sky? | blue".';
    }
    pendingState.referenceText = question;
    pendingState.expectedAnswer = expectedAnswer;
  } else if (!referenceText) {
    return `Include the text — e.g. "score this ${SPEAKING_TASK_COMMAND_LABELS[taskType]}: <text>".`;
  } else {
    pendingState.referenceText = referenceText;
  }

  setPendingSpeaking(remoteJid, senderJid, pendingState);
  return "Got it — now send a voice note with your response (within 10 minutes).";
}

/** Step 2: a bare voice note arriving while there's a pending speaking
 * task for this student in this chat. Always returns true (handled) once
 * a pending state exists — even the "I don't know you yet" case, since
 * it needs its own reply instead of falling through to normal chat. */
async function handleSpeakingResponse(activeSock, remoteJid, senderJid, pending, attachment) {
  const person = await lookupPerson(senderJid);
  if (!person) {
    const text =
      "Haven't met you yet — what's your name, so I can keep your scores under it? Introduce yourself, then send that voice note again.";
    await activeSock.sendMessage(remoteJid, { text });
    remember(remoteJid, "assistant", text);
    return true;
  }

  clearPendingSpeaking(remoteJid, senderJid);

  if (pending.taskType === "voice_check") {
    await sendWorkingNotice(activeSock, remoteJid, "🎤 Listening to that — this can take a minute…");
    try {
      const review = await assessVoiceRecordingViaWebsite(attachment.data, attachment.mimeType);
      const ogg = await synthesizeVoiceReply(review).catch((err) => {
        console.error("Voice-check reply synthesis failed:", err);
        return null;
      });
      if (ogg) {
        await activeSock.sendMessage(remoteJid, { audio: ogg, mimetype: "audio/ogg; codecs=opus", ptt: true });
      } else {
        await activeSock.sendMessage(remoteJid, { text: review });
      }
      remember(remoteJid, "assistant", review);
      await db
        .collection("activity")
        .add({
          title: "Checked a student's voice recording",
          detail: person.name,
          type: "ok",
          createdAt: Date.now(),
        })
        .catch(() => {});
    } catch (err) {
      console.error("Voice check failed:", err);
      const errText = `Couldn't check that recording — ${err.message || "try again shortly"}.`;
      await activeSock.sendMessage(remoteJid, { text: errText }).catch(() => {});
      remember(remoteJid, "assistant", errText);
    }
    return true;
  }

  await sendWorkingNotice(activeSock, remoteJid, "🎤 Listening and scoring that — this can take a minute…");
  try {
    const result = await scoreSpeakingViaWebsite({
      taskType: pending.taskType,
      audioBase64: attachment.data,
      audioMimeType: attachment.mimeType,
      referenceText: pending.referenceText || undefined,
      expectedAnswer: pending.expectedAnswer || undefined,
      imageBase64: pending.image?.data,
      imageMimeType: pending.image?.mimeType,
    });

    await SPEAKING_SUBMISSIONS.add({
      studentJid: senderJid,
      studentName: person.name,
      groupJid: remoteJid,
      taskType: pending.taskType,
      transcript: result.transcript,
      contentScore: result.contentScore ?? null,
      isCorrect: result.isCorrect ?? null,
      pronunciationScore: result.pronunciationScore,
      fluencyScore: result.fluencyScore,
      overallScore: result.overallScore,
      feedback: result.feedback,
      createdAt: Date.now(),
    });
    recentProgressCache.delete(senderJid);

    const label = SPEAKING_TASK_DISPLAY_LABELS[pending.taskType] || pending.taskType;
    await scheduleMessage({
      type: "checkin",
      targetJid: senderJid,
      targetLabel: person.name,
      message:
        `Hey — checking in on that ${label} task you did (scored ${Math.round(result.overallScore)}/90). ` +
        `Did you get a chance to practice it again, or want to try a different one?`,
      dueAt: Date.now() + CHECKIN_DELAY_MS,
      createdBy: "leo",
    }).catch((err) => console.error("Failed to schedule speaking check-in:", err));
    const contentLine =
      pending.taskType === "answer_short_question"
        ? `Correct: ${result.isCorrect ? "Yes" : "No"}`
        : `Content: ${Math.round(result.contentScore)}/90`;
    const dmText =
      `${label} score: ${Math.round(result.overallScore)}/90\n\n` +
      `${contentLine}\n` +
      `Pronunciation: ${Math.round(result.pronunciationScore)}/90\n` +
      `Fluency: ${Math.round(result.fluencyScore)}/90\n\n` +
      `Transcript: "${result.transcript}"\n\n` +
      `${result.feedback}`;
    await ensureHistoryLoaded(senderJid);
    await activeSock.sendMessage(senderJid, { text: dmText });
    remember(senderJid, "assistant", dmText);

    const ackText = `Scored — sent ${person.name} the feedback privately.`;
    await activeSock.sendMessage(remoteJid, { text: ackText });
    remember(remoteJid, "assistant", `LEO (to ${person.name}): ${ackText}`);

    await db
      .collection("activity")
      .add({
        title: "Scored a speaking task on WhatsApp",
        detail: `${person.name} — ${label} — ${Math.round(result.overallScore)}/90`,
        type: "ok",
        createdAt: Date.now(),
      })
      .catch(() => {});
  } catch (err) {
    console.error("Speaking scoring failed:", err);
    const errText = `Couldn't score that — ${err.message || "try again shortly"}.`;
    await activeSock.sendMessage(remoteJid, { text: errText }).catch(() => {});
    remember(remoteJid, "assistant", errText);
  }
  return true;
}

function slugifyFileName(text) {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "document"
  );
}

const PDF_ACCENT = "#1a56db";
const PDF_ACCENT_LIGHT = "#dbeafe";
const PDF_TEXT_DARK = "#111827";
const PDF_TEXT_GRAY = "#6b7280";
const PDF_RULE_GRAY = "#e5e7eb";
const PDF_MARGIN = 56;

/** Turns LEO's researched Markdown into an actual designed PDF — a colored
 * cover band with the title, accent-colored section headings with a rule
 * under each, real hanging-indent bullets (a drawn dot, not a "• " text
 * prefix), a slim continuation header on any page after the first, and a
 * page-numbered footer. Not a full Markdown engine — a light hand-rolled
 * renderer, which is all a one-off research doc going out over WhatsApp
 * actually needs — but one that reads like someone laid it out on purpose
 * instead of pasting text onto a blank page. */
function renderDocumentPdf(title, markdown, sources) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: PDF_MARGIN, bufferPages: true, info: { Title: title } });
    const chunks = [];
    doc.on("data", (c) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    const contentWidth = doc.page.width - PDF_MARGIN * 2;
    const today = new Date().toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });

    // A slim continuation header on every page after the first — the cover
    // band below is deliberately only drawn once. "pageAdded" doesn't fire
    // for the very first page (pdfkit creates it inside the constructor,
    // before this listener is attached), so this only catches real overflow.
    doc.on("pageAdded", () => {
      doc.font("Helvetica").fontSize(9).fillColor(PDF_TEXT_GRAY);
      doc.text(title, PDF_MARGIN, 28, { width: contentWidth, lineBreak: false, ellipsis: true });
      doc
        .moveTo(PDF_MARGIN, 44)
        .lineTo(doc.page.width - PDF_MARGIN, 44)
        .strokeColor(PDF_RULE_GRAY)
        .lineWidth(0.5)
        .stroke();
      doc.x = PDF_MARGIN;
      doc.y = 60;
      doc.fillColor(PDF_TEXT_DARK);
    });

    // Cover band — first page only.
    doc.rect(0, 0, doc.page.width, 110).fill(PDF_ACCENT);
    doc.fillColor("white").font("Helvetica-Bold").fontSize(21).text(title, PDF_MARGIN, 36, { width: contentWidth });
    doc
      .font("Helvetica")
      .fontSize(10)
      .fillColor(PDF_ACCENT_LIGHT)
      .text(`SmartLabs • Prepared by LEO • ${today}`, PDF_MARGIN, doc.y + 6);
    doc.fillColor(PDF_TEXT_DARK);
    doc.x = PDF_MARGIN;
    doc.y = 132;

    function drawBullet(text) {
      const textIndent = 14;
      const dotY = doc.y + 5.5;
      doc.save();
      doc.circle(PDF_MARGIN + 2.5, dotY, 2).fill(PDF_ACCENT);
      doc.restore();
      doc
        .font("Helvetica")
        .fontSize(11)
        .fillColor(PDF_TEXT_DARK)
        .text(text, PDF_MARGIN + textIndent, doc.y, { width: contentWidth - textIndent, lineGap: 2 });
    }

    for (const rawLine of markdown.split("\n")) {
      const line = rawLine.trimEnd();
      if (/^#\s+/.test(line)) continue; // already rendered in the cover band above
      const clean = (s) => s.replace(/\*\*/g, "");
      if (/^##\s+/.test(line)) {
        doc.moveDown(0.7);
        const headingText = clean(line.replace(/^##\s+/, ""));
        doc.font("Helvetica-Bold").fontSize(14).fillColor(PDF_ACCENT).text(headingText, { width: contentWidth });
        const underlineY = doc.y + 1;
        doc
          .moveTo(PDF_MARGIN, underlineY)
          .lineTo(PDF_MARGIN + Math.min(doc.widthOfString(headingText) + 4, contentWidth), underlineY)
          .strokeColor(PDF_ACCENT)
          .lineWidth(1)
          .stroke();
        doc.moveDown(0.5);
        doc.fillColor(PDF_TEXT_DARK);
      } else if (/^#{3,}\s+/.test(line)) {
        doc.moveDown(0.3);
        doc.font("Helvetica-Bold").fontSize(12).fillColor(PDF_TEXT_DARK).text(clean(line.replace(/^#{3,}\s+/, "")), {
          width: contentWidth,
        });
        doc.moveDown(0.2);
      } else if (/^[-*]\s+/.test(line)) {
        drawBullet(clean(line.replace(/^[-*]\s+/, "")));
      } else if (!line.trim()) {
        doc.moveDown(0.45);
      } else {
        doc
          .font("Helvetica")
          .fontSize(11)
          .fillColor(PDF_TEXT_DARK)
          .text(clean(line), { width: contentWidth, lineGap: 2 });
      }
    }

    if (sources && sources.length > 0) {
      doc.moveDown(1);
      doc.font("Helvetica-Bold").fontSize(13).fillColor(PDF_ACCENT).text("Sources", { width: contentWidth });
      doc.moveDown(0.3);
      for (const s of sources) {
        doc
          .font("Helvetica")
          .fontSize(9.5)
          .fillColor(PDF_ACCENT)
          .text(s.title || s.url, { link: s.url, underline: true, width: contentWidth });
      }
      doc.fillColor(PDF_TEXT_DARK);
    }

    // Page-numbered footer on every page, added last via bufferPages so the
    // total page count is already known. Writing this low on the page sits
    // below pdfkit's own bottom-margin boundary, which would otherwise read
    // it as an overflow and silently add a trailing blank page — dropping
    // the bottom margin to 0 for just these calls avoids that.
    const range = doc.bufferedPageRange();
    const savedBottomMargin = doc.page.margins.bottom;
    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i);
      doc.page.margins.bottom = 0;
      const bottom = doc.page.height - 36;
      doc.font("Helvetica").fontSize(8).fillColor(PDF_TEXT_GRAY);
      doc.text("SmartLabs • Generated by LEO", PDF_MARGIN, bottom, { width: 220, lineBreak: false });
      doc.text(`Page ${i - range.start + 1} of ${range.count}`, doc.page.width - PDF_MARGIN - 150, bottom, {
        width: 150,
        align: "right",
        lineBreak: false,
      });
      doc.page.margins.bottom = savedBottomMargin;
    }

    doc.end();
  });
}

// --- Voice replies ----------------------------------------------------
// Gemini's TTS returns raw 16-bit PCM, not something WhatsApp can play as
// a voice note directly — WhatsApp's "ptt" voice bubble specifically wants
// OGG/Opus. ffmpeg-static bundles its own ffmpeg binary, so this works on
// Railway without needing a system package. Verified end-to-end (the real
// Gemini TTS call, the PCM, and this exact ffmpeg conversion) before
// shipping; the one thing that couldn't be verified from here is how it
// actually plays back on a phone, same caveat as the rest of this bridge.
function pcmToOggOpus(pcmBuffer, sampleRate) {
  return new Promise((resolve, reject) => {
    const args = [
      "-f", "s16le", "-ar", String(sampleRate), "-ac", "1", "-i", "pipe:0",
      // Gemini TTS's raw output plays back noticeably quiet on a phone
      // speaker — loudnorm brings every voice note up to a consistent,
      // actually-audible loudness (EBU R128 target) instead of whatever
      // level the model happened to generate that call.
      "-af", "loudnorm=I=-16:TP=-1.5:LRA=11",
      "-c:a", "libopus", "-ar", "16000", "-ac", "1", "-application", "voip",
      "-f", "ogg", "pipe:1",
    ];
    const proc = spawn(ffmpegPath, args);
    const chunks = [];
    proc.stdout.on("data", (c) => chunks.push(c));
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code === 0) resolve(Buffer.concat(chunks));
      else reject(new Error(`ffmpeg exited with code ${code}`));
    });
    proc.stdin.write(pcmBuffer);
    proc.stdin.end();
  });
}

async function synthesizeVoiceReply(text) {
  if (!WEB_BASE_URL) return null;
  try {
    const res = await fetch(`${WEB_BASE_URL}/api/tts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data?.audio) return null;
    const pcm = Buffer.from(data.audio, "base64");
    return await pcmToOggOpus(pcm, data.sampleRate || 24000);
  } catch (err) {
    console.error("Voice reply synthesis failed:", err);
    return null;
  }
}

// Asking for a voice reply explicitly, in either language's phrasing.
const VOICE_REQUEST_PATTERN =
  /\b(voice reply|reply (?:with|in) (?:a )?voice|say (?:that|it) (?:as a voice|out loud)|send (?:that|it)? ?as (?:a )?voice (?:note|message))\b/i;

/** Looks for an image to use as a style/content reference: either the
 * incoming message itself is a photo with a "poster: ..." caption, or it's
 * a text reply quoting an earlier photo ("poster: use this logo" as a
 * reply to a logo image). Returns { data: base64, mimeType } or null. */
/** Finds an image, voice/audio, or document (PDF) message to work with,
 * whether it's the message itself (a photo with a "poster: ..." caption, a
 * voice note sent directly, a forwarded PDF) or it's a text reply quoting
 * an earlier one ("Leo, what does this say" as a reply to a photo, voice
 * note, or document someone sent earlier). Gemini accepts PDFs the same
 * way as images — as an inlineData part — so no separate parsing needed.
 * Returns { data: base64, mimeType, kind: 'image' | 'audio' | 'document' }
 * or null. */
async function getAttachment(activeSock, msg) {
  let mediaMessage = null;
  let kind = null;
  let key = msg.key;

  if (msg.message?.imageMessage) {
    mediaMessage = { imageMessage: msg.message.imageMessage };
    kind = "image";
  } else if (msg.message?.audioMessage) {
    mediaMessage = { audioMessage: msg.message.audioMessage };
    kind = "audio";
  } else if (msg.message?.documentMessage) {
    mediaMessage = { documentMessage: msg.message.documentMessage };
    kind = "document";
  } else {
    const ctx = msg.message?.extendedTextMessage?.contextInfo;
    const quotedKey = {
      remoteJid: msg.key.remoteJid,
      id: ctx?.stanzaId,
      participant: ctx?.participant,
      fromMe: false,
    };
    if (ctx?.quotedMessage?.imageMessage) {
      mediaMessage = { imageMessage: ctx.quotedMessage.imageMessage };
      kind = "image";
      key = quotedKey;
    } else if (ctx?.quotedMessage?.audioMessage) {
      mediaMessage = { audioMessage: ctx.quotedMessage.audioMessage };
      kind = "audio";
      key = quotedKey;
    } else if (ctx?.quotedMessage?.documentMessage) {
      mediaMessage = { documentMessage: ctx.quotedMessage.documentMessage };
      kind = "document";
      key = quotedKey;
    }
  }

  if (!mediaMessage) return null;

  try {
    const buffer = await downloadMediaMessage(
      { key, message: mediaMessage },
      "buffer",
      {},
      { logger, reuploadRequest: activeSock.updateMediaMessage }
    );
    const inner = mediaMessage.imageMessage || mediaMessage.audioMessage || mediaMessage.documentMessage;
    const defaultMime = kind === "image" ? "image/jpeg" : kind === "audio" ? "audio/ogg" : "application/pdf";
    return {
      data: buffer.toString("base64"),
      mimeType: inner.mimetype || defaultMime,
      kind,
    };
  } catch (err) {
    console.error(`Failed to download ${kind ?? "media"}:`, err);
    return null;
  }
}

// Times said in chat ("at 5pm", "tomorrow at 9am") mean local Sri Lanka
// time, not the server's — this worker runs in UTC on Railway, and without
// this, "5pm" would get scheduled for 5pm UTC (10:30pm in Colombo), which
// is exactly why reminders looked broken/wrong before this fix.
const LOCAL_TZ_OFFSET_MINUTES = Number(process.env.REMINDER_TZ_OFFSET_MINUTES ?? 330); // UTC+5:30
function chronoRef() {
  return { instant: new Date(), timezone: LOCAL_TZ_OFFSET_MINUTES };
}

// --- Reminders ("remind me ... at/in ...") ---------------------------------
function parseReminder(text) {
  if (!/\bremind me\b/i.test(text)) return null;

  const results = chrono.parse(text, chronoRef(), { forwardDate: true });
  if (results.length === 0) return null; // no time found — caller asks for one

  const match = results[0];
  const due = match.start.date();
  let note = (text.slice(0, match.index) + text.slice(match.index + match.text.length)).trim();
  note = note
    .replace(/\bremind me\b/i, "")
    .replace(/^(to|that|about)\b\s*/i, "")
    .replace(/^[,:\-]\s*/, "")
    .replace(/[,:\-]\s*$/, "")
    .trim();
  return { due, note: note || "this" };
}

// --- Admin bulk reminders ("remind <number>, <number>, ... <when> to ...") -
// Admin-only: schedules the same reminder to a list of phone numbers at
// once, e.g. "remind 94771234567, 94779876543 tomorrow at 9am to submit
// their assignments". Deliberately a different trigger than "remind me"
// (no "me" — a literal comma-separated number list right after "remind")
// so the two never collide.
const NUMBERS_REMINDER_PATTERN = /^\s*remind\s+((?:\+?\d[\d\s-]{6,}\d)(?:\s*,\s*\+?\d[\d\s-]{6,}\d)*)\s+(.*)$/i;

// The one real, recurring mistake that silently makes an added student
// or admin never actually get recognized: a Sri Lankan number typed the
// way you'd naturally dial it locally — a leading 0 (e.g.
// "0766914650") — instead of the international format WhatsApp's own
// JID always carries (e.g. "94766914650"). These are genuinely
// different digit strings, not just different formatting of the same
// number, so stripping spaces/dashes/+ alone (all phoneToJid used to
// do) never closed this gap. Re-applied here (not just where a number
// is first added in the dashboard) so an already-stored bad entry
// self-heals the moment this deploys, with no data migration needed —
// only `students` benefits from that self-healing, since its doc id is
// the raw digits re-converted to a JID on every read; `whatsappAdmins`
// bakes the full (possibly already-wrong) JID directly as its doc id,
// so isWhatsAppAdmin() below reapplies this same correction to those
// doc ids too, for the same self-healing effect.
function normalizeLkPhoneDigits(raw) {
  const digits = raw.replace(/[^0-9]/g, "");
  if (digits.length === 10 && digits.startsWith("0")) {
    return "94" + digits.slice(1);
  }
  return digits;
}

function phoneToJid(phone) {
  return `${normalizeLkPhoneDigits(phone)}@s.whatsapp.net`;
}

function parseNumbersReminder(text) {
  const m = text.match(NUMBERS_REMINDER_PATTERN);
  if (!m) return null;
  const numbers = m[1]
    .split(",")
    .map((n) => n.replace(/[^\d+]/g, ""))
    .filter(Boolean);
  if (numbers.length === 0) return null;

  const rest = m[2];
  const results = chrono.parse(rest, chronoRef(), { forwardDate: true });
  if (results.length === 0) return null; // no time found — caller asks for one

  const match = results[0];
  const due = match.start.date();
  let note = (rest.slice(0, match.index) + rest.slice(match.index + match.text.length)).trim();
  note = note
    .replace(/^(to|that|about)\b\s*/i, "")
    .replace(/^[,:\-]\s*/, "")
    .replace(/[,:\-]\s*$/, "")
    .trim();
  return { numbers, due, note: note || "this" };
}

// --- Named-group messages ("tell/message/send group <name>: <message>") ---
const GROUP_SEND_PATTERN =
  /\b(?:tell|message|send(?:\s+to)?|notify)\s+(?:the\s+)?group\s+([^:,]+?)\s*(?:that\s+)?[:,]\s*(.+)/i;

function parseGroupSend(text) {
  const m = text.match(GROUP_SEND_PATTERN);
  if (!m) return null;

  const groupNameRaw = m[1].trim();
  let message = m[2].trim();
  let due = null;

  const timeResults = chrono.parse(message, chronoRef(), { forwardDate: true });
  if (timeResults.length > 0) {
    const tm = timeResults[0];
    due = tm.start.date();
    message = (message.slice(0, tm.index) + message.slice(tm.index + tm.text.length)).trim();
    message = message
      .replace(/^(at|on)\b\s*/i, "")
      .replace(/^[,:\-]\s*/, "")
      .replace(/[,:\-]\s*$/, "")
      .trim();
  }

  return { groupNameRaw, message: message || groupNameRaw, due };
}

// Cache of group name <-> jid, since listing groups is a real WhatsApp call.
let groupCache = { fetchedAt: 0, byName: new Map(), byJid: new Map() };
const GROUP_CACHE_TTL_MS = 5 * 60 * 1000;

async function getGroupsByName(activeSock) {
  if (Date.now() - groupCache.fetchedAt < GROUP_CACHE_TTL_MS && groupCache.byName.size > 0) {
    return groupCache.byName;
  }
  const groups = await activeSock.groupFetchAllParticipating();
  const byName = new Map();
  const byJid = new Map();
  for (const jid of Object.keys(groups)) {
    const subject = groups[jid]?.subject;
    if (subject) {
      byName.set(subject.toLowerCase(), jid);
      byJid.set(jid, subject);
    }
  }
  groupCache = { fetchedAt: Date.now(), byName, byJid };
  return byName;
}

async function resolveGroup(activeSock, nameQuery) {
  const byName = await getGroupsByName(activeSock);
  const q = nameQuery.trim().toLowerCase();
  if (byName.has(q)) return { jid: byName.get(q), name: nameQuery.trim() };
  for (const [name, jid] of byName.entries()) {
    if (name.includes(q) || q.includes(name)) return { jid, name };
  }
  return null;
}

// Best-effort display name for a group, for the dashboard's "Class groups"
// picker — whatsappChats only ever had the bare jid before this, which
// isn't something a developer can pick a class out of.
async function getGroupName(activeSock, jid) {
  await getGroupsByName(activeSock);
  return groupCache.byJid.get(jid) || null;
}

// Post-score follow-up check-ins — the one proactive-messaging behavior
// LEO does on his own (everything else only ever replies to a message),
// explicitly approved for this one case only: a short, personal follow-up
// a couple of days after a student's essay or speaking task was scored,
// asking if they worked on the feedback. Reuses the same scheduledMessages
// infrastructure as user-requested reminders — sent by runScheduler()
// below like any other scheduled message, just with createdBy: "leo"
// instead of a real sender JID, so it doesn't show up in a person's own
// "what do I have scheduled" list.
const CHECKIN_DELAY_MS = 2 * 24 * 60 * 60 * 1000;

async function scheduleMessage({ type, targetJid, targetLabel, message, dueAt, createdBy }) {
  await SCHEDULED.add({
    type,
    targetJid,
    targetLabel,
    message,
    dueAt,
    createdBy,
    sent: false,
    createdAt: Date.now(),
  });
}

function formatDue(date) {
  return date.toLocaleString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: "Asia/Colombo",
  });
}

// --- Listing / cancelling your own scheduled reminders ---------------------
const LIST_SCHEDULED_PATTERN =
  /^\s*(?:what do i have scheduled|my reminders|list my reminders|show my reminders)\s*[?.!]?\s*$/i;
const CANCEL_SCHEDULED_INDEX_PATTERN = /^\s*cancel\s+reminder\s+(\d+)\s*$/i;
const CANCEL_SCHEDULED_TEXT_PATTERN = /^\s*cancel\s+(?:my\s+)?reminder\s+(?:about|for)\s+(.+)$/i;

/** Pulls this person's own pending (not sent/cancelled/failed) scheduled
 * messages, ordered soonest-first — the same order used both when listing
 * them and when resolving "cancel reminder <N>" against that list, so the
 * numbers in a fresh listing always line up. */
async function getOwnPendingScheduled(senderJid) {
  const snap = await SCHEDULED.where("createdBy", "==", senderJid).where("sent", "==", false).get();
  return snap.docs
    .map((d) => ({ id: d.id, ref: d.ref, ...d.data() }))
    .filter((d) => !d.cancelled && !d.failed)
    .sort((a, b) => a.dueAt - b.dueAt);
}

async function handleListScheduledCommand(senderJid) {
  const pending = await getOwnPendingScheduled(senderJid);
  if (pending.length === 0) return "You don't have anything scheduled right now.";
  const lines = pending.map((p, i) => `${i + 1}. ${formatDue(new Date(p.dueAt))} — ${p.message}`);
  return `Your scheduled reminders:\n${lines.join("\n")}\n\nSay "cancel reminder <number>" to cancel one.`;
}

async function handleCancelScheduledByIndex(senderJid, index) {
  const pending = await getOwnPendingScheduled(senderJid);
  const target = pending[index - 1];
  if (!target) {
    return `I don't have a reminder #${index} — say "what do I have scheduled" to see the current list.`;
  }
  await target.ref.update({ cancelled: true, cancelledAt: Date.now() });
  return `Cancelled: "${target.message}" (was due ${formatDue(new Date(target.dueAt))}).`;
}

async function handleCancelScheduledByText(senderJid, queryText) {
  const pending = await getOwnPendingScheduled(senderJid);
  const q = queryText.trim().toLowerCase();
  const matches = pending.filter((p) => p.message?.toLowerCase().includes(q));
  if (matches.length === 0) return `Couldn't find a scheduled reminder matching "${queryText}".`;
  if (matches.length > 1) {
    const lines = matches.map((p) => `- ${p.message} (due ${formatDue(new Date(p.dueAt))})`);
    return `Found more than one match — be more specific:\n${lines.join("\n")}`;
  }
  const target = matches[0];
  await target.ref.update({ cancelled: true, cancelledAt: Date.now() });
  return `Cancelled: "${target.message}" (was due ${formatDue(new Date(target.dueAt))}).`;
}

// After this many failed attempts, stop retrying a scheduled message and
// flag it loudly instead of silently looping forever on every 20-second
// tick — a transient blip gets a few retries for free, but a message
// that's genuinely stuck gets surfaced instead of just never arriving.
const SCHEDULED_MAX_ATTEMPTS = 5;

/** Runs on an interval: sends anything in scheduledMessages whose time has
 * come. Deliberately checks `sent` only and filters due time/cancellation/
 * failure in JS rather than in the Firestore query, to avoid needing a
 * composite index. */
async function runScheduler() {
  if (!sock || socketState !== "open") return;
  const now = Date.now();
  try {
    const snap = await SCHEDULED.where("sent", "==", false).get();
    for (const doc of snap.docs) {
      const data = doc.data();
      if (data.cancelled || data.failed) continue;
      if (!data.dueAt || data.dueAt > now) continue;
      try {
        const prefix = data.type === "reminder" ? "⏰ Reminder: " : "";
        await sock.sendMessage(data.targetJid, { text: `${prefix}${data.message}` });
        await doc.ref.update({ sent: true, sentAt: Date.now() });
        await db
          .collection("activity")
          .add({
            title:
              data.type === "reminder"
                ? "Sent a reminder"
                : data.type === "checkin"
                  ? "Sent a student progress check-in"
                  : "Sent a scheduled group message",
            detail: `${data.targetLabel}: "${data.message.slice(0, 60)}"`,
            type: "ok",
            createdAt: Date.now(),
          })
          .catch(() => {});
      } catch (err) {
        console.error("Failed to send a scheduled message:", err);
        const attempts = (data.attempts || 0) + 1;
        if (attempts >= SCHEDULED_MAX_ATTEMPTS) {
          await doc.ref
            .update({ attempts, failed: true, failedAt: Date.now(), lastError: String(err?.message || err) })
            .catch(() => {});
          await db
            .collection("activity")
            .add({
              title: "A scheduled message failed to send",
              detail: `${data.targetLabel}: "${data.message.slice(0, 60)}" — gave up after ${attempts} attempts`,
              type: "warn",
              createdAt: Date.now(),
            })
            .catch(() => {});
          if (DAILY_DIGEST_JID) {
            await sock
              .sendMessage(DAILY_DIGEST_JID, {
                text:
                  `⚠️ A scheduled message to ${data.targetLabel} failed ${attempts} times and I've ` +
                  `given up on it: "${data.message.slice(0, 80)}"`,
              })
              .catch(() => {});
          }
        } else {
          await doc.ref.update({ attempts }).catch(() => {});
        }
      }
    }
  } catch (err) {
    console.error("Scheduler check failed:", err);
  }
}

// --- Daily ops digest (opt-in) ---------------------------------------------
// Off by default — set DAILY_DIGEST_JID (e.g. Ms. Lahiruka's own WhatsApp
// number as a JID) to get a once-a-day morning summary of new leads/tasks
// logged through WhatsApp in the last 24h, instead of needing to check the
// dashboard. Checked periodically rather than on a precise cron, so "once a
// day" means "once per local calendar day, the first time this check runs
// at/after 8am Colombo time" — close enough for a digest, not exact-to-the-
// minute like a reminder needs to be.
const DIGEST_META_REF = db.collection("meta").doc("dailyDigest");

async function maybeSendDailyDigest() {
  if (!DAILY_DIGEST_JID || !sock || socketState !== "open") return;

  const now = new Date();
  const localDateStr = now.toLocaleDateString("en-CA", { timeZone: "Asia/Colombo" }); // YYYY-MM-DD
  const localHour = Number(
    now.toLocaleString("en-US", { timeZone: "Asia/Colombo", hour: "2-digit", hour12: false })
  );
  if (localHour < 8) return;

  try {
    const metaDoc = await DIGEST_META_REF.get();
    if (metaDoc.exists && metaDoc.data()?.lastSentDate === localDateStr) return;

    const since = Date.now() - 24 * 60 * 60 * 1000;
    const [leadsSnap, tasksSnap] = await Promise.all([
      LEADS.where("createdAt", ">=", since).get(),
      TASKS.where("createdAt", ">=", since).get(),
    ]);

    if (leadsSnap.empty && tasksSnap.empty) {
      await DIGEST_META_REF.set({ lastSentDate: localDateStr }, { merge: true });
      return; // nothing to report — stay quiet rather than a pointless "0 and 0" ping
    }

    const lines = [
      "Morning digest — last 24h:",
      `• ${leadsSnap.size} new lead${leadsSnap.size === 1 ? "" : "s"}`,
      `• ${tasksSnap.size} new task${tasksSnap.size === 1 ? "" : "s"}`,
    ];
    if (!leadsSnap.empty) {
      lines.push("", "Leads:");
      leadsSnap.docs.slice(0, 10).forEach((d) => lines.push(`- ${d.data().title}`));
    }
    if (!tasksSnap.empty) {
      lines.push("", "Tasks:");
      tasksSnap.docs.slice(0, 10).forEach((d) => lines.push(`- ${d.data().title}`));
    }

    await sock.sendMessage(DAILY_DIGEST_JID, { text: lines.join("\n") });
    await DIGEST_META_REF.set({ lastSentDate: localDateStr }, { merge: true });
  } catch (err) {
    console.error("Daily digest failed:", err);
  }
}

// How long to wait after the last message in a chat before actually
// processing it. Without this, someone typing a thought across several
// quick messages ("remind me" / "in 10 minutes" / "to call the vendor")
// got handled as three separate, disconnected turns — exactly the
// "confused, answers the wrong thing" symptom this fixes. Each buffered
// message is joined with a newline and treated as one combined turn, run
// through the same dispatch logic (and the same last-20-messages
// context) as a single message would be.
const TURN_DEBOUNCE_MS = 3000;
// Keyed by remoteJid+senderJid, not remoteJid alone — in a group, two
// different people can easily both message within the same 3-second
// window, and combining them under one key would merge person B's
// message into person A's turn (wrong sender, wrong admin check, wrong
// "who's talking" context — the exact "LEO thinks everyone's the same
// person" bug). Each person's own rapid-fire burst still combines
// correctly; different people's messages never do.
const pendingTurns = new Map(); // "remoteJid:senderJid" -> { parts, senderJid, isGroup, representativeMsg, timer }

async function processTurn(activeSock, { remoteJid, senderJid, isGroup, askText, msg }) {
  try {
    // The closed-classroom gate — checked before anything else touches
    // Firestore or the model, so an unauthorized sender leaves no trace
    // at all (no history saved, no activity logged), same as a real
    // trainer simply never noticing a stranger's message.
    if (!(await isAuthorizedSender(activeSock, senderJid, remoteJid, isGroup))) {
      return;
    }

    const attachment = msg ? await getAttachment(activeSock, msg) : null;

    // Every message gets permanently saved here, once, regardless of
    // which branch below ends up handling it — not just AI replies. A
    // bare photo/voice note with no text gets a readable placeholder
    // instead of an empty history entry.
    await ensureHistoryLoaded(remoteJid);
    const attachmentPlaceholder =
      attachment?.kind === "image"
        ? "[image]"
        : attachment?.kind === "audio"
          ? "[voice message]"
          : attachment?.kind === "document"
            ? "[document]"
            : "";
    const historyText = askText || attachmentPlaceholder;
    // A group's history is one shared transcript with several different
    // people in it — label each line with who actually said it, so the
    // model (and anyone reading whatsappChats on the dashboard) can tell
    // them apart instead of seeing one undifferentiated stream of "user"
    // messages. A DM only ever has one other person, so no label needed.
    const storedHistoryText = isGroup ? `${await personLabel(senderJid)}: ${historyText}` : historyText;
    remember(remoteJid, "user", storedHistoryText);

    // Learn who's speaking, silently — never changes what gets replied.
    maybeLearnIntroduction(senderJid, askText).catch(() => {});

    // An admin mid guided-enroll/transfer flow gets intercepted here, before
    // any of the regular command parsing below — their numbered replies
    // ("2", "yes", "cancel") aren't meant for the general dispatch chain.
    if (isWhatsAppAdmin(senderJid)) {
      const flowHandled = await handleActiveFlowMessage(activeSock, remoteJid, senderJid, askText);
      if (flowHandled) {
        await activeSock.sendPresenceUpdate("paused", remoteJid).catch(() => {});
        return;
      }
    }

    // A bare voice note arriving while this student has a pending speaking
    // task in this chat (step 2 of the "score this <task>" flow — see
    // handleSpeakingTaskTrigger/handleSpeakingResponse) is their response,
    // not something for the general dispatch chain below.
    const pendingSpeech = getPendingSpeaking(remoteJid, senderJid);
    if (pendingSpeech && attachment?.kind === "audio") {
      await handleSpeakingResponse(activeSock, remoteJid, senderJid, pendingSpeech, attachment);
      await activeSock.sendPresenceUpdate("paused", remoteJid).catch(() => {});
      return;
    }

        const rememberMatch = askText.match(REMEMBER_PATTERN);
        const whatRemember = !rememberMatch && WHAT_REMEMBER_PATTERN.test(askText);
        const forgetMe = !rememberMatch && !whatRemember && FORGET_ME_PATTERN.test(askText);
        const enrollmentCommand =
          !rememberMatch && !whatRemember && !forgetMe ? parseEnrollmentCommand(askText) : null;
        const pollMatch =
          !rememberMatch && !whatRemember && !forgetMe && !enrollmentCommand ? parsePoll(askText) : null;
        const posterMatch =
          !rememberMatch && !whatRemember && !forgetMe && !enrollmentCommand && !pollMatch
            ? askText.match(POSTER_PATTERN)
            : null;
        const essayScoreRequest =
          !rememberMatch && !whatRemember && !forgetMe && !enrollmentCommand && !pollMatch && !posterMatch
            ? parseEssayScoreRequest(askText)
            : null;
        const essayPredictionsMatch =
          !rememberMatch &&
          !whatRemember &&
          !forgetMe &&
          !enrollmentCommand &&
          !pollMatch &&
          !posterMatch &&
          !essayScoreRequest
            ? ESSAY_PREDICTIONS_PATTERN.test(askText)
            : false;
        const apeuniLinkMatch =
          !rememberMatch &&
          !whatRemember &&
          !forgetMe &&
          !enrollmentCommand &&
          !pollMatch &&
          !posterMatch &&
          !essayScoreRequest &&
          !essayPredictionsMatch
            ? askText.match(APEUNI_LINK_PATTERN)
            : null;
        const checkVoiceMatch =
          !rememberMatch &&
          !whatRemember &&
          !forgetMe &&
          !enrollmentCommand &&
          !pollMatch &&
          !posterMatch &&
          !essayScoreRequest &&
          !essayPredictionsMatch &&
          !apeuniLinkMatch
            ? CHECK_VOICE_PATTERN.test(askText)
            : false;

        // TEMPORARY broad diagnostic — logs the full dispatch state for
        // every message so a misrouted command can be identified directly
        // instead of guessing. Remove once the admin-access-message issue
        // is confirmed/resolved.
        console.log(
          `[dispatch] senderJid="${senderJid}" remoteJid="${remoteJid}" isGroup=${isGroup} ` +
            `isWhatsAppAdmin=${isWhatsAppAdmin(senderJid)} isClassGroup=${isClassGroup(remoteJid)} ` +
            `isStudent=${studentsByJid.has(senderJid)} askText=${JSON.stringify(askText.slice(0, 80))} ` +
            `enrollmentCommand=${JSON.stringify(enrollmentCommand)} essayScoreRequest=${JSON.stringify(essayScoreRequest)}`
        );
        const speakingTaskRequest =
          !rememberMatch &&
          !whatRemember &&
          !forgetMe &&
          !enrollmentCommand &&
          !pollMatch &&
          !posterMatch &&
          !essayScoreRequest &&
          !apeuniLinkMatch &&
          !checkVoiceMatch
            ? parseSpeakingTaskRequest(askText)
            : null;
        // Only treated as a revision request when there's actually a
        // document to revise in this chat — otherwise an unrelated
        // sentence that happens to say "update the document" just falls
        // through to normal chat instead of hijacking it.
        const documentUpdateInstruction =
          !rememberMatch &&
          !whatRemember &&
          !forgetMe &&
          !enrollmentCommand &&
          !pollMatch &&
          !posterMatch &&
          !essayScoreRequest &&
          !apeuniLinkMatch &&
          !checkVoiceMatch &&
          !speakingTaskRequest &&
          getLastDocument(remoteJid)
            ? parseDocumentUpdateRequest(askText)
            : null;
        const documentTopic =
          !rememberMatch &&
          !whatRemember &&
          !forgetMe &&
          !enrollmentCommand &&
          !pollMatch &&
          !posterMatch &&
          !essayScoreRequest &&
          !apeuniLinkMatch &&
          !checkVoiceMatch &&
          !speakingTaskRequest &&
          !documentUpdateInstruction
            ? parseDocumentRequest(askText)
            : null;
        const reminder =
          !rememberMatch &&
          !whatRemember &&
          !forgetMe &&
          !enrollmentCommand &&
          !pollMatch &&
          !essayScoreRequest &&
          !apeuniLinkMatch &&
          !checkVoiceMatch &&
          !speakingTaskRequest &&
          !documentUpdateInstruction &&
          !documentTopic
            ? parseReminder(askText)
            : null;
        const numbersReminder =
          !rememberMatch &&
          !whatRemember &&
          !forgetMe &&
          !enrollmentCommand &&
          !pollMatch &&
          !essayScoreRequest &&
          !apeuniLinkMatch &&
          !checkVoiceMatch &&
          !speakingTaskRequest &&
          !documentUpdateInstruction &&
          !documentTopic &&
          !reminder
            ? parseNumbersReminder(askText)
            : null;
        const listScheduledMatch =
          !rememberMatch &&
          !whatRemember &&
          !forgetMe &&
          !enrollmentCommand &&
          !pollMatch &&
          !essayScoreRequest &&
          !apeuniLinkMatch &&
          !checkVoiceMatch &&
          !speakingTaskRequest &&
          !documentUpdateInstruction &&
          !documentTopic &&
          !reminder &&
          !numbersReminder
            ? LIST_SCHEDULED_PATTERN.test(askText)
            : false;
        const cancelScheduledIndexMatch =
          !rememberMatch &&
          !whatRemember &&
          !forgetMe &&
          !enrollmentCommand &&
          !pollMatch &&
          !essayScoreRequest &&
          !apeuniLinkMatch &&
          !checkVoiceMatch &&
          !speakingTaskRequest &&
          !documentUpdateInstruction &&
          !documentTopic &&
          !reminder &&
          !numbersReminder &&
          !listScheduledMatch
            ? askText.match(CANCEL_SCHEDULED_INDEX_PATTERN)
            : null;
        const cancelScheduledTextMatch =
          !rememberMatch &&
          !whatRemember &&
          !forgetMe &&
          !enrollmentCommand &&
          !pollMatch &&
          !essayScoreRequest &&
          !apeuniLinkMatch &&
          !checkVoiceMatch &&
          !speakingTaskRequest &&
          !documentUpdateInstruction &&
          !documentTopic &&
          !reminder &&
          !numbersReminder &&
          !listScheduledMatch &&
          !cancelScheduledIndexMatch
            ? askText.match(CANCEL_SCHEDULED_TEXT_PATTERN)
            : null;
        const groupSend =
          !rememberMatch &&
          !whatRemember &&
          !forgetMe &&
          !enrollmentCommand &&
          !pollMatch &&
          !essayScoreRequest &&
          !apeuniLinkMatch &&
          !checkVoiceMatch &&
          !speakingTaskRequest &&
          !documentUpdateInstruction &&
          !documentTopic &&
          !reminder &&
          !numbersReminder &&
          !listScheduledMatch &&
          !cancelScheduledIndexMatch &&
          !cancelScheduledTextMatch
            ? parseGroupSend(askText)
            : null;

        if (HELP_PATTERN.test(askText)) {
          const helpText = helpTextFor(senderJid, remoteJid);
          await activeSock.sendMessage(remoteJid, { text: helpText });
          remember(remoteJid, "assistant", helpText);
        } else if (whatRemember) {
          const text = await describeWhatIsRemembered(senderJid);
          await activeSock.sendMessage(remoteJid, { text });
          remember(remoteJid, "assistant", text);
        } else if (forgetMe) {
          await forgetPerson(senderJid);
          const text =
            "Done — I've forgotten your name/role. (Your message history in this chat stays, same as any WhatsApp chat — this only clears what I knew about who you are.)";
          await activeSock.sendMessage(remoteJid, { text });
          remember(remoteJid, "assistant", text);
        } else if (rememberMatch) {
          const fact = rememberMatch[1].trim();
          await rememberFact(fact, senderJid, isGroup ? "group" : "dm");
          const confirmText = `Got it — I'll remember that: "${fact}".`;
          await activeSock.sendMessage(remoteJid, { text: confirmText });
          remember(remoteJid, "assistant", confirmText);
          await db
            .collection("activity")
            .add({
              title: "Learned a new fact",
              detail: fact.slice(0, 60),
              type: "ok",
              createdAt: Date.now(),
            })
            .catch(() => {});
        } else if (enrollmentCommand) {
          if (!isWhatsAppAdmin(senderJid)) {
            await activeSock.sendMessage(remoteJid, { text: NOT_ADMIN_TEXT });
            remember(remoteJid, "assistant", NOT_ADMIN_TEXT);
          } else {
            const adminPhoneNumber = senderJid.split("@")[0];
            // One or more round-trips to the LMS — worth a quick heads-up
            // rather than going quiet, especially for "enroll" which can
            // make several calls (find student, list courses, grant).
            await sendWorkingNotice(activeSock, remoteJid, "🔎 Checking the LMS…");
            try {
              let resultText;
              let flowStarted = false;
              if (enrollmentCommand.action === "list") {
                resultText = await handleListPendingCommand();
              } else if (enrollmentCommand.action === "find_student") {
                resultText = await handleFindStudentCommand(enrollmentCommand.query);
              } else if (enrollmentCommand.action === "course_roster") {
                resultText = await handleCourseRosterCommand(enrollmentCommand.course, enrollmentCommand.byBatch);
              } else if (enrollmentCommand.action === "enroll") {
                resultText = await handleEnrollCommand(enrollmentCommand, adminPhoneNumber);
              } else if (enrollmentCommand.action === "start_enroll") {
                resultText = await startEnrollFlow(activeSock, remoteJid, senderJid, enrollmentCommand.email, adminPhoneNumber);
                flowStarted = true;
              } else if (enrollmentCommand.action === "start_transfer") {
                resultText = await startTransferFlow(activeSock, remoteJid, senderJid, enrollmentCommand.email, adminPhoneNumber);
                flowStarted = true;
              } else {
                resultText = await handlePendingEnrollmentCommand(enrollmentCommand, adminPhoneNumber);
              }
              // startTransferFlow can send its own message directly (when it
              // skips straight to the batch menu) and returns null instead
              // of text in that case — nothing left to send here.
              if (resultText) {
                await activeSock.sendMessage(remoteJid, { text: resultText });
                remember(remoteJid, "assistant", resultText);
              }
              await db
                .collection("activity")
                .add({
                  title: `LMS action via WhatsApp: ${enrollmentCommand.action}`,
                  detail:
                    enrollmentCommand.action === "list"
                      ? "Checked pending enrollments"
                      : enrollmentCommand.action === "find_student"
                        ? `Looked up: ${enrollmentCommand.query || "(no query)"}`
                        : enrollmentCommand.action === "course_roster"
                          ? `Roster: ${enrollmentCommand.course || "(no course given)"}${enrollmentCommand.byBatch ? " (by batch)" : ""}`
                          : flowStarted
                            ? `${enrollmentCommand.action}: ${enrollmentCommand.email}`
                            : `${enrollmentCommand.student} — ${enrollmentCommand.course || enrollmentCommand.detail || ""}`.trim(),
                  type: "ok",
                  createdAt: Date.now(),
                })
                .catch(() => {});
            } catch (err) {
              console.error("LMS command failed:", err);
              const errText = `Couldn't do that — ${err.message || "something went wrong"}.`;
              await activeSock.sendMessage(remoteJid, { text: errText }).catch(() => {});
              remember(remoteJid, "assistant", errText);
            }
          }
        } else if (pollMatch) {
          try {
            await activeSock.sendMessage(remoteJid, {
              poll: { name: pollMatch.question, values: pollMatch.options, selectableCount: 1 },
            });
            const confirmText = `Poll sent: "${pollMatch.question}"`;
            remember(remoteJid, "assistant", confirmText);
            await db
              .collection("activity")
              .add({
                title: "Sent a poll on WhatsApp",
                detail: pollMatch.question.slice(0, 60),
                type: "ok",
                createdAt: Date.now(),
              })
              .catch(() => {});
          } catch (err) {
            console.error("Failed to send poll:", err);
            const errText = "Couldn't send that poll — try again shortly.";
            await activeSock.sendMessage(remoteJid, { text: errText }).catch(() => {});
            remember(remoteJid, "assistant", errText);
          }
        } else if (posterMatch) {
          const prompt = posterMatch[1].trim();
          try {
            const referenceImage = attachment?.kind === "image" ? attachment : null;
            // Image generation genuinely takes several seconds — say so
            // up front instead of leaving the chat silent that whole time.
            await sendWorkingNotice(
              activeSock,
              remoteJid,
              referenceImage ? "🎨 Working on your poster using that reference image…" : "🎨 Working on your poster…"
            );
            const { image, mimeType } = await generatePoster(prompt, referenceImage);
            const caption = referenceImage
              ? `Here's your poster (using your reference image): "${prompt}"`
              : `Here's your poster: "${prompt}"`;
            await activeSock.sendMessage(remoteJid, {
              image: Buffer.from(image, "base64"),
              mimetype: mimeType,
              caption,
            });
            remember(remoteJid, "assistant", caption);
            await db
              .collection("activity")
              .add({
                title: "Generated a poster on WhatsApp",
                detail: `${prompt.slice(0, 60)}${referenceImage ? " (with reference image)" : ""}`,
                type: "ok",
                createdAt: Date.now(),
              })
              .catch(() => {});
          } catch (err) {
            const errText = `Couldn't generate that poster — ${err.message || "try again shortly"}.`;
            await activeSock.sendMessage(remoteJid, { text: errText });
            remember(remoteJid, "assistant", errText);
          }
        } else if (essayScoreRequest) {
          try {
            if (!isScoringAllowed(senderJid, remoteJid, isGroup)) {
              const text = isGroup
                ? "Essay scoring is only available inside a group marked as a class — ask the developer to turn it on for this group if it should be one."
                : "Essay scoring isn't set up for your number yet — ask the developer to add you as a student from the dashboard.";
              await activeSock.sendMessage(remoteJid, { text });
              remember(remoteJid, "assistant", text);
            } else {
              // Resolve the essay itself: inline text in the command > a
              // photo (this message's own, or a quoted one — getAttachment
              // already resolves both) > a quoted plain-text message.
              let essayText = essayScoreRequest.inlineEssay;
              const photoAttachment = !essayText && attachment?.kind === "image" ? attachment : null;
              if (!essayText && !photoAttachment) {
                const quotedText = getQuotedText(msg);
                if (quotedText) essayText = quotedText.trim();
              }

              if (!essayText && !photoAttachment) {
                const text =
                  'Paste the essay text, send a photo of it, or reply "score this essay" to the essay you already sent.';
                await activeSock.sendMessage(remoteJid, { text });
                remember(remoteJid, "assistant", text);
              } else {
                const person = await lookupPerson(senderJid);
                if (!person) {
                  const text =
                    "Haven't met you yet — what's your name, so I can keep your scores under it? Reply with your name, then send \"score this essay\" again.";
                  await activeSock.sendMessage(remoteJid, { text });
                  remember(remoteJid, "assistant", text);
                } else {
                  await sendWorkingNotice(
                    activeSock,
                    remoteJid,
                    "📝 Reading and scoring that essay — this can take a minute…"
                  );
                  const result = await scoreEssayViaWebsite(
                    photoAttachment
                      ? { image: { data: photoAttachment.data, mimeType: photoAttachment.mimeType } }
                      : { essay: essayText }
                  );
                  const finalEssayText = result.transcript || essayText;

                  await ESSAY_SUBMISSIONS.add({
                    studentJid: senderJid,
                    studentName: person.name,
                    groupJid: remoteJid,
                    essayText: finalEssayText,
                    source: photoAttachment ? "photo" : "text",
                    contentScore: result.contentScore,
                    formScore: result.formScore,
                    structureScore: result.structureScore,
                    linguisticRangeScore: result.linguisticRangeScore,
                    vocabularyScore: result.vocabularyScore,
                    grammarScore: result.grammarScore,
                    spellingScore: result.spellingScore,
                    rawScore: result.rawScore,
                    overallScore: result.overallScore,
                    band: result.band,
                    feedback: result.feedback,
                    createdAt: Date.now(),
                  });
                  recentProgressCache.delete(senderJid);
                  await scheduleMessage({
                    type: "checkin",
                    targetJid: senderJid,
                    targetLabel: person.name,
                    message:
                      `Hey — following up on that essay you sent in (scored ${result.overallScore}/90, ${result.band}). ` +
                      `Did you get a chance to work on anything from the feedback? How'd a redo go, if you tried one?`,
                    dueAt: Date.now() + CHECKIN_DELAY_MS,
                    createdBy: "leo",
                  }).catch((err) => console.error("Failed to schedule essay check-in:", err));

                  const dmText =
                    `Essay score: ${result.overallScore}/90 (${result.band})\n\n` +
                    `Content: ${result.contentScore}/6\n` +
                    `Form (word count + structure): ${result.formScore}/2\n` +
                    `Development, Structure & Coherence: ${result.structureScore}/6\n` +
                    `General Linguistic Range: ${result.linguisticRangeScore}/6\n` +
                    `Vocabulary: ${result.vocabularyScore}/2\n` +
                    `Grammar: ${result.grammarScore}/2\n` +
                    `Spelling: ${result.spellingScore}/2\n\n` +
                    `${result.feedback}`;
                  await ensureHistoryLoaded(senderJid);
                  await activeSock.sendMessage(senderJid, { text: dmText });
                  remember(senderJid, "assistant", dmText);

                  const ackText = `Scored — sent ${person.name} the feedback privately.`;
                  await activeSock.sendMessage(remoteJid, { text: ackText });
                  remember(remoteJid, "assistant", isGroup ? `LEO (to ${person.name}): ${ackText}` : ackText);

                  await db
                    .collection("activity")
                    .add({
                      title: "Scored an essay on WhatsApp",
                      detail: `${person.name} — ${result.overallScore}/90 (${result.band})`,
                      type: "ok",
                      createdAt: Date.now(),
                    })
                    .catch(() => {});
                }
              }
            }
          } catch (err) {
            console.error("Essay scoring failed:", err);
            const errText = `Couldn't score that essay — ${err.message || "try again shortly"}.`;
            await activeSock.sendMessage(remoteJid, { text: errText }).catch(() => {});
            remember(remoteJid, "assistant", errText);
          }
        } else if (essayPredictionsMatch) {
          const entry = pteKnowledgeCache.find((e) => e.topic === ESSAY_PREDICTIONS_TOPIC);
          const text = entry
            ? entry.content
            : "I don't have the predictions list saved yet — ask the developer to add it from the Brain page.";
          await sendAsMessages(activeSock, remoteJid, text);
          remember(remoteJid, "assistant", text);
        } else if (apeuniLinkMatch) {
          try {
            if (!isScoringAllowed(senderJid, remoteJid, isGroup)) {
              const text = isGroup
                ? "Speaking practice scoring is only available inside a group marked as a class — ask the developer to turn it on for this group if it should be one."
                : "Speaking practice scoring isn't set up for your number yet — ask the developer to add you as a student from the dashboard.";
              await activeSock.sendMessage(remoteJid, { text });
              remember(remoteJid, "assistant", text);
            } else {
              const person = await lookupPerson(senderJid);
              if (!person) {
                const text =
                  "Haven't met you yet — what's your name, so I can keep your scores under it? Reply with your name, then send that link again.";
                await activeSock.sendMessage(remoteJid, { text });
                remember(remoteJid, "assistant", text);
              } else {
                await sendWorkingNotice(
                  activeSock,
                  remoteJid,
                  "👀 Pulling up that Describe Image attempt — this can take a minute…"
                );
                const media = await fetchApeuniMedia(apeuniLinkMatch[0]);
                // APEUni's own page already shows a real AI score for this
                // attempt ("DI S-ASIA V3") — using that directly, rather
                // than independently re-scoring the raw audio through our
                // own engine, is the whole fix here: the two engines don't
                // agree, and the one the student (and their real lecturer)
                // already sees on screen is the one that has to win.
                const score = media.score;

                const contentNormalized = (score.contentScore / score.contentMax) * 90;
                const components = [
                  { name: "content", value: contentNormalized },
                  { name: "pronunciation", value: score.pronunciationScore },
                  { name: "fluency", value: score.fluencyScore },
                ];
                const weakest = components.reduce((a, b) => (b.value < a.value ? b : a));
                const COACHING_LINE = {
                  content:
                    "Try covering a couple more specific details from the image next time — numbers, comparisons, that kind of thing.",
                  pronunciation:
                    "A few words weren't landing clearly — slow down slightly on the harder ones and over-enunciate them in practice.",
                  fluency:
                    "Work on keeping a steadier pace without long pauses between ideas — that's what's holding fluency back right now.",
                }[weakest.name];
                // The real commentary: what was actually wrong/right about
                // THIS attempt, generated from the actual audio+image with
                // the real score given as fixed context (see
                // generateApeuniReview in llmRouter.ts) — not just the
                // deterministic one-liner above, which only ever names
                // the single weakest component and never references the
                // actual content. Falls back to that one-liner if the
                // review call failed server-side.
                const commentary = media.review || COACHING_LINE;

                await SPEAKING_SUBMISSIONS.add({
                  studentJid: senderJid,
                  studentName: person.name,
                  groupJid: remoteJid,
                  taskType: "describe_image",
                  source: "apeuni",
                  sourceUrl: apeuniLinkMatch[0],
                  transcript: score.transcript,
                  contentScore: score.contentScore,
                  contentMax: score.contentMax,
                  pronunciationScore: score.pronunciationScore,
                  fluencyScore: score.fluencyScore,
                  overallScore: score.overallScore,
                  feedback: commentary,
                  createdAt: Date.now(),
                });
                recentProgressCache.delete(senderJid);
                await scheduleMessage({
                  type: "checkin",
                  targetJid: senderJid,
                  targetLabel: person.name,
                  message:
                    `Hey — checking in on that Describe Image attempt from APEUni (scored ${score.overallScore}/90). ` +
                    `Did you get a chance to practice it again, or want to try a different one?`,
                  dueAt: Date.now() + CHECKIN_DELAY_MS,
                  createdBy: "leo",
                }).catch((err) => console.error("Failed to schedule APEUni check-in:", err));

                // One flowing spoken paragraph, not a numbered list —
                // "1. 2. 3." reads badly aloud even though it's fine in a
                // written reply.
                const spokenText =
                  `Hey — just went through your Describe Image attempt on APEUni. ` +
                  `Your content was ${score.contentScore} out of ${score.contentMax}, pronunciation came in at ` +
                  `${score.pronunciationScore} out of 90, and fluency was ${score.fluencyScore} out of 90 — that puts ` +
                  `your overall score at ${score.overallScore} out of 90. ${commentary}`;
                const ogg = await synthesizeVoiceReply(spokenText).catch((err) => {
                  console.error("APEUni voice feedback synthesis failed:", err);
                  return null;
                });
                if (ogg) {
                  await activeSock.sendMessage(senderJid, {
                    audio: ogg,
                    mimetype: "audio/ogg; codecs=opus",
                    ptt: true,
                  });
                } else {
                  await activeSock.sendMessage(senderJid, { text: spokenText });
                }
                remember(senderJid, "assistant", spokenText);

                const ackText = `Scored — sent ${person.name} the feedback privately.`;
                await activeSock.sendMessage(remoteJid, { text: ackText });
                remember(remoteJid, "assistant", isGroup ? `LEO (to ${person.name}): ${ackText}` : ackText);

                await db
                  .collection("activity")
                  .add({
                    title: "Scored an APEUni Describe Image attempt",
                    detail: `${person.name} — ${score.overallScore}/90`,
                    type: "ok",
                    createdAt: Date.now(),
                  })
                  .catch(() => {});
              }
            }
          } catch (err) {
            console.error("APEUni scoring failed:", err);
            const errText = `Couldn't score that APEUni link — ${err.message || "try again shortly"}.`;
            await activeSock.sendMessage(remoteJid, { text: errText }).catch(() => {});
            remember(remoteJid, "assistant", errText);
          }
        } else if (checkVoiceMatch) {
          if (!isScoringAllowed(senderJid, remoteJid, isGroup)) {
            const text = isGroup
              ? "Speaking practice scoring is only available inside a group marked as a class — ask the developer to turn it on for this group if it should be one."
              : "Speaking practice scoring isn't set up for your number yet — ask the developer to add you as a student from the dashboard.";
            await activeSock.sendMessage(remoteJid, { text });
            remember(remoteJid, "assistant", text);
          } else {
            setPendingSpeaking(remoteJid, senderJid, { taskType: "voice_check" });
            const text = "Got it — now send a voice note and I'll tell you how it sounds (within 10 minutes).";
            await activeSock.sendMessage(remoteJid, { text });
            remember(remoteJid, "assistant", text);
          }
        } else if (speakingTaskRequest) {
          try {
            if (!isScoringAllowed(senderJid, remoteJid, isGroup)) {
              const text = isGroup
                ? "Speaking practice scoring is only available inside a group marked as a class — ask the developer to turn it on for this group if it should be one."
                : "Speaking practice scoring isn't set up for your number yet — ask the developer to add you as a student from the dashboard.";
              await activeSock.sendMessage(remoteJid, { text });
              remember(remoteJid, "assistant", text);
            } else {
              const replyText = await handleSpeakingTaskTrigger(
                remoteJid,
                senderJid,
                attachment,
                speakingTaskRequest.taskType,
                speakingTaskRequest.referenceText
              );
              await activeSock.sendMessage(remoteJid, { text: replyText });
              remember(remoteJid, "assistant", replyText);
            }
          } catch (err) {
            console.error("Speaking task setup failed:", err);
            const errText = `Couldn't set that up — ${err.message || "try again shortly"}.`;
            await activeSock.sendMessage(remoteJid, { text: errText }).catch(() => {});
            remember(remoteJid, "assistant", errText);
          }
        } else if (documentUpdateInstruction) {
          try {
            const previousDoc = getLastDocument(remoteJid);
            await sendWorkingNotice(activeSock, remoteJid, "📝 Updating that document — this can take a minute…");
            const context = await getCompanyContext(senderJid, isGroup);
            const result = await reviseDocumentOnTopic(previousDoc.markdown, documentUpdateInstruction, context);
            const pdfBuffer = await renderDocumentPdf(result.title, result.markdown, result.sources);
            setLastDocument(remoteJid, result);
            const sourceNote = result.sources?.length
              ? ` (${result.sources.length} source${result.sources.length === 1 ? "" : "s"})`
              : "";
            const caption = `Updated: "${result.title}"${sourceNote}.`;
            await activeSock.sendMessage(remoteJid, {
              document: pdfBuffer,
              fileName: `${slugifyFileName(result.title)}.pdf`,
              mimetype: "application/pdf",
              caption,
            });
            remember(remoteJid, "assistant", caption);
            await db
              .collection("activity")
              .add({
                title: "Revised a document on WhatsApp",
                detail: `${result.title.slice(0, 60)} — ${documentUpdateInstruction.slice(0, 60)}`,
                type: "ok",
                createdAt: Date.now(),
              })
              .catch(() => {});
          } catch (err) {
            console.error("Document revision failed:", err);
            const errText = `Couldn't update that document — ${err.message || "try again shortly"}.`;
            await activeSock.sendMessage(remoteJid, { text: errText }).catch(() => {});
            remember(remoteJid, "assistant", errText);
          }
        } else if (documentTopic) {
          try {
            // Research + a real PDF genuinely takes a while — say so up
            // front rather than leaving the chat silent.
            await sendWorkingNotice(
              activeSock,
              remoteJid,
              "📝 Researching that and writing it up — this can take a minute…"
            );
            const context = await getCompanyContext(senderJid, isGroup);
            const result = await generateDocumentOnTopic(documentTopic, context);
            const pdfBuffer = await renderDocumentPdf(result.title, result.markdown, result.sources);
            setLastDocument(remoteJid, result);
            const sourceNote = result.sources?.length
              ? ` (${result.sources.length} source${result.sources.length === 1 ? "" : "s"})`
              : "";
            const caption = `Here's your document: "${result.title}"${sourceNote}. Ask me to update it anytime — e.g. "update the document to also include...".`;
            await activeSock.sendMessage(remoteJid, {
              document: pdfBuffer,
              fileName: `${slugifyFileName(result.title)}.pdf`,
              mimetype: "application/pdf",
              caption,
            });
            remember(remoteJid, "assistant", caption);
            await db
              .collection("activity")
              .add({
                title: "Generated a document on WhatsApp",
                detail: result.title.slice(0, 60),
                type: "ok",
                createdAt: Date.now(),
              })
              .catch(() => {});
          } catch (err) {
            console.error("Document generation failed:", err);
            const errText = `Couldn't put that document together — ${err.message || "try again shortly"}.`;
            await activeSock.sendMessage(remoteJid, { text: errText }).catch(() => {});
            remember(remoteJid, "assistant", errText);
          }
        } else if (/\bremind me\b/i.test(askText) && !reminder) {
          // They said "remind me" but no time was understood.
          const askTimeText =
            'What time should I remind you? e.g. "remind me in 20 minutes to call the vendor" or "remind me tomorrow at 9am to send the report".';
          await activeSock.sendMessage(remoteJid, { text: askTimeText });
          remember(remoteJid, "assistant", askTimeText);
        } else if (reminder) {
          try {
            const dueAt = reminder.due.getTime();
            console.log(
              `[reminder] scheduling for ${senderJid}: "${reminder.note}" at ${new Date(dueAt).toISOString()} (in ${Math.round((dueAt - Date.now()) / 1000)}s)`
            );
            await scheduleMessage({
              type: "reminder",
              targetJid: senderJid,
              targetLabel: "you",
              message: reminder.note,
              dueAt,
              createdBy: senderJid,
            });
            const confirmText = `Got it — I'll remind you about "${reminder.note}" on ${formatDue(reminder.due)}.`;
            await activeSock.sendMessage(remoteJid, { text: confirmText });
            remember(remoteJid, "assistant", confirmText);
          } catch (err) {
            console.error("Failed to schedule reminder:", err);
            const errText = "Something went wrong setting that reminder — please try again.";
            await activeSock.sendMessage(remoteJid, { text: errText }).catch(() => {});
            remember(remoteJid, "assistant", errText);
          }
        } else if (numbersReminder) {
          if (!isWhatsAppAdmin(senderJid)) {
            await activeSock.sendMessage(remoteJid, { text: NOT_ADMIN_TEXT });
            remember(remoteJid, "assistant", NOT_ADMIN_TEXT);
          } else {
            try {
              const dueAt = numbersReminder.due.getTime();
              for (const number of numbersReminder.numbers) {
                await scheduleMessage({
                  type: "reminder",
                  targetJid: phoneToJid(number),
                  targetLabel: `+${number.replace(/^\+/, "")}`,
                  message: numbersReminder.note,
                  dueAt,
                  createdBy: senderJid,
                });
              }
              const confirmText =
                `Got it — I'll remind ${numbersReminder.numbers.length} number${numbersReminder.numbers.length === 1 ? "" : "s"} ` +
                `about "${numbersReminder.note}" on ${formatDue(numbersReminder.due)}.`;
              await activeSock.sendMessage(remoteJid, { text: confirmText });
              remember(remoteJid, "assistant", confirmText);
              await db
                .collection("activity")
                .add({
                  title: "Scheduled a bulk reminder via WhatsApp",
                  detail: `${numbersReminder.numbers.length} number(s): "${numbersReminder.note.slice(0, 60)}"`,
                  type: "ok",
                  createdAt: Date.now(),
                })
                .catch(() => {});
            } catch (err) {
              console.error("Failed to schedule bulk reminder:", err);
              const errText = "Something went wrong setting that reminder — please try again.";
              await activeSock.sendMessage(remoteJid, { text: errText }).catch(() => {});
              remember(remoteJid, "assistant", errText);
            }
          }
        } else if (listScheduledMatch) {
          const text = await handleListScheduledCommand(senderJid);
          await activeSock.sendMessage(remoteJid, { text });
          remember(remoteJid, "assistant", text);
        } else if (cancelScheduledIndexMatch) {
          const text = await handleCancelScheduledByIndex(senderJid, Number(cancelScheduledIndexMatch[1]));
          await activeSock.sendMessage(remoteJid, { text });
          remember(remoteJid, "assistant", text);
        } else if (cancelScheduledTextMatch) {
          const text = await handleCancelScheduledByText(senderJid, cancelScheduledTextMatch[1]);
          await activeSock.sendMessage(remoteJid, { text });
          remember(remoteJid, "assistant", text);
        } else if (groupSend) {
          try {
            const group = await resolveGroup(activeSock, groupSend.groupNameRaw).catch((err) => {
              console.error("Failed to resolve group list:", err);
              return null;
            });
            if (!group) {
              const notFoundText = `I couldn't find a group called "${groupSend.groupNameRaw}" that I'm a member of.`;
              await activeSock.sendMessage(remoteJid, { text: notFoundText });
              remember(remoteJid, "assistant", notFoundText);
            } else if (groupSend.due) {
              const dueAt = groupSend.due.getTime();
              console.log(
                `[group-send] scheduling for ${group.name} (${group.jid}) at ${new Date(dueAt).toISOString()} (in ${Math.round((dueAt - Date.now()) / 1000)}s)`
              );
              await scheduleMessage({
                type: "group",
                targetJid: group.jid,
                targetLabel: group.name,
                message: groupSend.message,
                dueAt,
                createdBy: senderJid,
              });
              const scheduledText = `Scheduled — I'll message "${group.name}" on ${formatDue(groupSend.due)}.`;
              await activeSock.sendMessage(remoteJid, { text: scheduledText });
              remember(remoteJid, "assistant", scheduledText);
            } else {
              await activeSock.sendMessage(group.jid, { text: groupSend.message });
              await ensureHistoryLoaded(group.jid);
              remember(group.jid, "assistant", groupSend.message);
              const sentText = `Sent to "${group.name}".`;
              await activeSock.sendMessage(remoteJid, { text: sentText });
              remember(remoteJid, "assistant", sentText);
              await db
                .collection("activity")
                .add({
                  title: "Sent a message to a group",
                  detail: `${group.name}: "${groupSend.message.slice(0, 60)}"`,
                  type: "ok",
                  createdAt: Date.now(),
                })
                .catch(() => {});
            }
          } catch (err) {
            console.error("Failed to handle group-send:", err);
            const errText = "Something went wrong sending that to the group — please try again.";
            await activeSock.sendMessage(remoteJid, { text: errText }).catch(() => {});
            remember(remoteJid, "assistant", errText);
          }
        } else {
          const reply = await askLeo(remoteJid, senderJid, isGroup, attachment);

          // Reply with a voice note instead of text when: the incoming
          // message was itself a voice note (hands-free, symmetric — you
          // spoke, he speaks back), or it was explicitly asked for.
          const wantsVoice = attachment?.kind === "audio" || VOICE_REQUEST_PATTERN.test(askText);
          let sentVoice = false;
          if (wantsVoice) {
            // TTS + ffmpeg conversion take a few seconds — say so rather
            // than leaving the chat silent while that happens.
            await sendWorkingNotice(activeSock, remoteJid, "🎤 Recording a voice reply…");
            const ogg = await synthesizeVoiceReply(reply).catch((err) => {
              console.error("Voice reply failed:", err);
              return null;
            });
            if (ogg) {
              await activeSock.sendMessage(remoteJid, { audio: ogg, mimetype: "audio/ogg; codecs=opus", ptt: true });
              sentVoice = true;
            }
          }
          if (!sentVoice) {
            await sendAsMessages(activeSock, remoteJid, reply);
          }

          await db
            .collection("activity")
            .add({
              title: attachment
                ? `Read a${attachment.kind === "image" ? "n image" : attachment.kind === "document" ? " document" : " voice message"} on WhatsApp`
                : sentVoice
                  ? "Replied on WhatsApp with a voice note"
                  : "Replied on WhatsApp",
              detail: isGroup ? `Group message: "${historyText.slice(0, 60)}"` : `DM: "${historyText.slice(0, 60)}"`,
              type: "ok",
              createdAt: Date.now(),
            })
            .catch(() => {});
        }

    await activeSock.sendPresenceUpdate("paused", remoteJid).catch(() => {});
  } catch (err) {
    console.error("Failed to handle an incoming WhatsApp message:", err);
  }
}

function attachMessageHandler(activeSock) {
  activeSock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;

    for (const msg of messages) {
      try {
        const remoteJid = msg.key.remoteJid;
        if (!remoteJid || remoteJid === "status@broadcast") continue;
        if (msg.key.fromMe) continue; // don't reply to LEO's own messages

        const text = extractText(msg.message);
        const hasImage = Boolean(msg.message?.imageMessage);
        const hasAudio = Boolean(msg.message?.audioMessage);
        const hasDocument = Boolean(msg.message?.documentMessage);
        const hasMedia = hasImage || hasAudio || hasDocument;
        if (!text && !hasMedia) continue;

        const isGroup = remoteJid.endsWith("@g.us");
        // Reminders are personal — if said inside a group, reply to the
        // person who asked, not the whole group.
        // WhatsApp increasingly identifies a group participant by an opaque
        // "@lid" (privacy) identity rather than their real phone-number JID
        // — msg.key.participant can be either. When WhatsApp also supplies
        // the phone-number form (participantPn/senderPn — it does whenever
        // it has one), prefer that, since every allowlist here
        // (whatsappAdmins/students/classGroups) is keyed by phone-number
        // JIDs, not lids. Falls back to the lid form only if no phone-number
        // mapping was given.
        const senderJid = isGroup
          ? msg.key.participantPn || msg.key.participant || remoteJid
          : msg.key.senderPn || remoteJid;

        // In a group, a bare photo/voice note with no mention at all isn't
        // meant for LEO — he only joins in when actually addressed, either
        // as this message's own caption or (resolved later, via the quoted
        // message) as a reply to a piece of media: "Leo, what does this say".
        // The one exception: a bare voice note is exactly what's expected
        // as step 2 of "score this <speaking task>" — that student already
        // addressed LEO explicitly to start the flow, so a silent voice
        // note right after it is unambiguous, not a stray group message.
        const isPendingSpeechReply = isGroup && hasAudio && !text && Boolean(getPendingSpeaking(remoteJid, senderJid));
        if (isGroup && !MENTION_PATTERN.test(text || "") && !isPendingSpeechReply) continue;

        // Best-effort: cache this group's display name so it shows up as
        // something a developer can recognize in the dashboard's "Class
        // groups" picker, instead of a bare JID. Never blocks the turn.
        if (isGroup) {
          getGroupName(activeSock, remoteJid)
            .then((name) => {
              if (name) {
                db.collection("whatsappChats").doc(remoteJid).set({ groupName: name }, { merge: true }).catch(() => {});
              }
            })
            .catch(() => {});
        }

        const askText = isGroup && text ? text.replace(MENTION_PATTERN, "").trim() || text : text;

        await activeSock.sendPresenceUpdate("composing", remoteJid).catch(() => {});

        const turnKey = `${remoteJid}:${senderJid}`;
        let entry = pendingTurns.get(turnKey);
        if (!entry) {
          entry = { parts: [], senderJid, isGroup, representativeMsg: msg, timer: null };
          pendingTurns.set(turnKey, entry);
        }
        if (askText) entry.parts.push(askText);
        // Prefer a message that actually carries (or quotes) media over a
        // plain text one, so poster/vision/voice lookups find it.
        const quotedCtx = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
        if (hasMedia || quotedCtx?.imageMessage || quotedCtx?.audioMessage || quotedCtx?.documentMessage) {
          entry.representativeMsg = msg;
        }

        if (entry.timer) clearTimeout(entry.timer);
        entry.timer = setTimeout(() => {
          pendingTurns.delete(turnKey);
          const combinedText = entry.parts.join("\n").trim();
          if (!combinedText && !entry.representativeMsg) return;
          const turnStartedAt = Date.now();
          processTurn(activeSock, {
            remoteJid,
            senderJid: entry.senderJid,
            isGroup: entry.isGroup,
            askText: combinedText,
            msg: entry.representativeMsg,
          })
            .then(() => recordResponseTimeStat(Date.now() - turnStartedAt))
            .catch((err) => console.error("Failed to process a WhatsApp turn:", err));
        }, TURN_DEBOUNCE_MS);
      } catch (err) {
        console.error("Failed to buffer an incoming WhatsApp message:", err);
      }
    }
  });
}

async function setStatus(partial) {
  await STATUS_DOC.set({ ...partial, updatedAt: Date.now() }, { merge: true });
}

async function startSock() {
  if (socketState === "connecting" || socketState === "open") {
    console.log(`startSock() called while already ${socketState} — ignoring duplicate call.`);
    return;
  }
  if (starting) return;
  starting = true;
  socketState = "connecting";

  try {
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    const { version } = await fetchLatestBaileysVersion();

    sock = makeWASocket({
      version,
      auth: state,
      logger,
      printQRInTerminal: false,
    });

    // Every call site sends through sock.sendMessage (or an activeSock
    // parameter that's just this same instance) — patching it once here
    // applies the outbound pacing from pacedOutboundSend() everywhere,
    // with no per-call-site changes needed.
    const rawSendMessage = sock.sendMessage.bind(sock);
    sock.sendMessage = (...args) => pacedOutboundSend(() => rawSendMessage(...args));

    sock.ev.on("creds.update", saveCreds);
    attachMessageHandler(sock);

    sock.ev.on("connection.update", async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        const qrDataUrl = await QRCode.toDataURL(qr);
        await setStatus({ status: "qr", qr: qrDataUrl, error: FieldValue.delete() });
      }

      if (connection === "open") {
        socketState = "open";
        const phoneNumber = sock?.user?.id?.split(":")[0] ?? null;
        await setStatus({
          status: "connected",
          phoneNumber,
          connectedAt: Date.now(),
          qr: FieldValue.delete(),
          error: FieldValue.delete(),
        });
        console.log("WhatsApp connected as", phoneNumber);
      }

      if (connection === "close") {
        socketState = "idle";
        const statusCode =
          lastDisconnect?.error instanceof Boom
            ? lastDisconnect.error.output?.statusCode
            : undefined;
        const loggedOut = statusCode === DisconnectReason.loggedOut;

        if (loggedOut) {
          await setStatus({ status: "disconnected", qr: FieldValue.delete() });
          console.log("Logged out. Clear auth_info (or redeploy) and request a fresh link to relink.");
        } else {
          await setStatus({ status: "connecting" });
          console.log("Connection closed, reconnecting…", statusCode);
          starting = false;
          // Brief delay rather than an immediate retry — avoids hammering
          // WhatsApp's servers if something is still genuinely conflicting
          // (e.g. the session got linked again elsewhere).
          setTimeout(() => startSock(), 2000);
          return;
        }
      }
    });
  } catch (err) {
    console.error("Failed to start WhatsApp socket:", err);
    socketState = "idle";
    await setStatus({ status: "error", error: String(err?.message || err) });
  } finally {
    starting = false;
  }
}

async function unlink() {
  try {
    if (sock) {
      await sock.logout().catch(() => {});
    }
  } finally {
    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
    sock = null;
    socketState = "idle";
    await setStatus({
      status: "disconnected",
      qr: FieldValue.delete(),
      phoneNumber: FieldValue.delete(),
    });
    console.log("Unlinked.");
  }
}

// --- Commands from the dashboard (link / unlink) --------------------------
COMMANDS.orderBy("createdAt", "asc").onSnapshot((snap) => {
  snap.docChanges().forEach(async (change) => {
    if (change.type !== "added") return;
    const data = change.doc.data();
    if (data.processed) return;
    await change.doc.ref.update({ processed: true, processedAt: Date.now() }).catch(() => {});

    try {
      if (data.type === "link") {
        await setStatus({ status: "connecting" });
        await startSock();
      } else if (data.type === "unlink") {
        await unlink();
      }
    } catch (err) {
      console.error("Command failed:", err);
    }
  });
});

// --- LMS connection check requests from the dashboard ----------------------
LMS_CHECK_REQUESTS.orderBy("createdAt", "asc").onSnapshot((snap) => {
  snap.docChanges().forEach(async (change) => {
    if (change.type !== "added") return;
    const data = change.doc.data();
    if (data.processed) return;
    await change.doc.ref.update({ processed: true, processedAt: Date.now() }).catch(() => {});

    const result = await checkLmsConnection();
    await LMS_STATUS_DOC.set({ ...result, checkedAt: Date.now() }, { merge: true }).catch((err) =>
      console.error("Failed to write LMS status:", err)
    );
  });
});

// --- Outbox: messages the dashboard/scheduler wants sent ------------------
// A doc looks like { to: "<jid>", text: "...", createdAt }. `to` is a
// WhatsApp JID: a group ("123...-456...@g.us") or a number
// ("94771234567@s.whatsapp.net").
OUTBOX.orderBy("createdAt", "asc").onSnapshot((snap) => {
  snap.docChanges().forEach(async (change) => {
    if (change.type !== "added") return;
    const data = change.doc.data();
    if (data.sent) return;

    try {
      if (sock && data.to && data.text) {
        await sock.sendMessage(data.to, { text: data.text });
        await change.doc.ref.update({ sent: true, sentAt: Date.now() });
      } else {
        await change.doc.ref.update({
          sent: false,
          error: "Not connected, or message is missing to/text.",
        });
      }
    } catch (err) {
      await change.doc.ref.update({ sent: false, error: String(err?.message || err) });
    }
  });
});

await setStatus({ status: "disconnected" });
await seedKnowledgeIfEmpty();
console.log("LEO WhatsApp bridge is up. Waiting for a link request from the dashboard…");

// If credentials already exist from a previous run (e.g. a restart, not a
// fresh deploy), reconnect automatically instead of waiting for a new
// "link" command.
if (fs.existsSync(AUTH_DIR) && fs.readdirSync(AUTH_DIR).length > 0) {
  startSock();
}

// Reminders and scheduled group messages — checked frequently enough that
// "remind me in 5 minutes" is actually useful, not just daily digests.
// Also run once immediately rather than waiting for the first 20-second
// tick — if the process was down for a while (a crash, a slow redeploy)
// and something came due in the meantime, it goes out right away on
// reconnect instead of sitting for up to another 20 seconds. Safe to call
// before the socket is even open — runScheduler no-ops until it is.
runScheduler();
setInterval(runScheduler, 20_000);

// The digest itself only needs to be checked a few times around the
// morning, not every 20s — every 10 minutes is plenty.
setInterval(maybeSendDailyDigest, 10 * 60_000);

// Chat retention doesn't need to be timely either — a 30-day cutoff is
// just as correct whether it's swept once an hour or once every six.
pruneOldChatMessages();
setInterval(pruneOldChatMessages, 6 * 60 * 60_000);

process.on("SIGTERM", () => process.exit(0));
