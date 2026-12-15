import { auth, db } from "./firebase-config.js";
import { startIdleTimeout } from "./idle-timeout.js";
import { resolveAttendeeNames, subscribeToSessionAttendance } from "./attendance-data.js";
import { downloadCsv } from "./csv.js";
import {
  createUserWithEmailAndPassword,
  deleteUser,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  signOut
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  collection,
  collectionGroup,
  deleteDoc,
  doc,
  getDoc,
  onSnapshot,
  query,
  runTransaction,
  serverTimestamp,
  Timestamp,
  updateDoc,
  where
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

const EMAILJS_SERVICE_ID = "YOUR_EMAILJS_SERVICE_ID";
const EMAILJS_TEMPLATE_ID = "YOUR_EMAILJS_TEMPLATE_ID";
const EMAILJS_PUBLIC_KEY = "YOUR_EMAILJS_PUBLIC_KEY";
const INVITE_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

const elements = {
  loginView: document.querySelector("#admin-login-view"),
  dashboard: document.querySelector("#admin-dashboard"),
  inviteView: document.querySelector("#invite-view"),
  inviteInvalidView: document.querySelector("#invite-invalid-view"),
  inviteInvalidMessage: document.querySelector("#invite-invalid-message"),
  loginForm: document.querySelector("#admin-login-form"),
  loginMessage: document.querySelector("#login-message"),
  lecturerDashboardLink: document.querySelector("#lecturer-dashboard-link"),
  signOutButton: document.querySelector("#sign-out-button"),
  inviteSignupForm: document.querySelector("#invite-signup-form"),
  inviteSubmitButton: document.querySelector("#invite-submit-button"),
  inviteEmail: document.querySelector("#invite-email"),
  inviteMessage: document.querySelector("#invite-message"),
  createInviteForm: document.querySelector("#invite-admin-form"),
  createInviteButton: document.querySelector("#create-invite-button"),
  createInviteMessage: document.querySelector("#create-invite-message"),
  inviteLinkPanel: document.querySelector("#invite-link-panel"),
  inviteLink: document.querySelector("#invite-link"),
  copyInviteButton: document.querySelector("#copy-invite-button"),
  sessionsMessage: document.querySelector("#sessions-message"),
  sessionsTableWrap: document.querySelector("#sessions-table-wrap"),
  sessionsTableBody: document.querySelector("#sessions-table-body"),
  sessionCount: document.querySelector("#session-count"),
  lecturersMessage: document.querySelector("#lecturers-message"),
  lecturersTableWrap: document.querySelector("#lecturers-table-wrap"),
  lecturersTableBody: document.querySelector("#lecturers-table-body"),
  lecturerCount: document.querySelector("#lecturer-count"),
  dashboardMessage: document.querySelector("#dashboard-message"),
  sessionDetailDialog: document.querySelector("#session-detail-dialog"),
  closeSessionDetailButton: document.querySelector("#close-session-detail-button"),
  sessionDetailTitle: document.querySelector("#session-detail-title"),
  sessionDetailMeta: document.querySelector("#session-detail-meta"),
  sessionDetailMessage: document.querySelector("#session-detail-message"),
  sessionDetailTableWrap: document.querySelector("#session-detail-table-wrap"),
  sessionDetailTableBody: document.querySelector("#session-detail-table-body"),
  downloadSessionCsvButton: document.querySelector("#download-session-csv-button")
};

const inviteToken = new URLSearchParams(window.location.search).get("invite");
let activeSessionSubscription = null;
let lecturerSubscription = null;
let sessionCountSubscriptions = new Map();
let sessionRecords = [];
let attendeeCounts = new Map();
let detailSubscription = null;
let detailSession = null;
let detailAttendees = [];
let detailSnapshotVersion = 0;
let sessionStatusTimer = null;
let currentAdminEmail = "";
let inviteDetails = null;
let authCheckVersion = 0;
let stopIdleTimeout = null;
let idleTimeoutUid = null;

function show(element) {
  element.classList.remove("hidden");
}

function hide(element) {
  element.classList.add("hidden");
}

function setMessage(element, message, kind = "neutral") {
  element.textContent = message;
  element.classList.remove("text-rose-300", "text-emerald-300", "text-slate-400");
  const colorClass = kind === "error" ? "text-rose-300" : kind === "success" ? "text-emerald-300" : "text-slate-400";
  element.classList.add(colorClass);
}

function getErrorMessage(error) {
  const messages = {
    "auth/invalid-credential": "The email or password is incorrect.",
    "auth/email-already-in-use": "An account already exists for this email. Sign in with that account, or ask the inviter to check the address.",
    "auth/invalid-email": "Enter a valid email address.",
    "auth/weak-password": "Choose a password with at least 6 characters.",
    "auth/too-many-requests": "Too many attempts. Please wait a moment and try again.",
    "permission-denied": "Firestore denied this action. Check your Firebase security rules.",
    "firestore/permission-denied": "Firestore denied this action. Check your Firebase security rules."
  };
  return messages[error?.code] || error?.message || "Something went wrong. Please try again.";
}

function asDate(value) {
  if (!value) return null;
  if (typeof value.toDate === "function") return value.toDate();
  if (value instanceof Date) return value;
  if (typeof value === "number" || typeof value === "string") {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  return null;
}

function isInviteUsable(data) {
  if (!data || data.used === true || typeof data.email !== "string" || !data.email.trim()) return false;
  const expiry = asDate(data.expiresAt);
  return Boolean(expiry && expiry.getTime() > Date.now());
}

function makeInviteToken() {
  if (!window.crypto?.getRandomValues) {
    throw new Error("Secure random token generation is unavailable in this browser.");
  }
  const bytes = new Uint8Array(32);
  window.crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function inviteUrl(token) {
  const url = new URL("/admin", window.location.origin);
  url.searchParams.set("invite", token);
  return url.toString();
}

function isEmailJsConfigured() {
  return window.emailjs
    && EMAILJS_SERVICE_ID !== "YOUR_EMAILJS_SERVICE_ID"
    && EMAILJS_TEMPLATE_ID !== "YOUR_EMAILJS_TEMPLATE_ID"
    && EMAILJS_PUBLIC_KEY !== "YOUR_EMAILJS_PUBLIC_KEY";
}

function formatDate(value) {
  const date = asDate(value);
  if (!date) return "—";
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short"
  }).format(date);
}

function sessionStatus(data) {
  const explicit = String(data.status || "").toLowerCase();
  const closesAt = asDate(data.attendanceClosesAt)?.getTime();
  if (["ended", "past", "completed", "complete", "closed", "finished"].includes(explicit)
    || data.endedAt || data.endTime || data.completedAt
    || (closesAt !== undefined && closesAt <= Date.now())) {
    return "Ended";
  }
  return "Active";
}

function appendCell(row, value, className = "") {
  const cell = document.createElement("td");
  cell.className = `px-3 py-3 align-middle text-slate-300 sm:px-4 sm:py-4 ${className}`.trim();
  cell.textContent = value;
  row.append(cell);
  return cell;
}

function renderSessions() {
  if (sessionStatusTimer) window.clearTimeout(sessionStatusTimer);
  const sessions = [...sessionRecords].sort((left, right) => {
    const leftDate = asDate(left.data.createdAt || left.data.startedAt || left.data.startTime)?.getTime() || 0;
    const rightDate = asDate(right.data.createdAt || right.data.startedAt || right.data.startTime)?.getTime() || 0;
    return rightDate - leftDate;
  });

  elements.sessionsTableBody.replaceChildren();
  for (const session of sessions) {
    const data = session.data;
    const row = document.createElement("tr");
    row.className = "cursor-pointer transition hover:bg-slate-800/60 focus-within:bg-slate-800/60";
    row.tabIndex = 0;
    row.setAttribute("aria-label", `View attendance for ${data.courseCode || session.id}`);
    const status = sessionStatus(data);
    appendCell(row, String(data.courseCode || data.courseName || data.courseTitle || session.courseId));
    appendCell(row, String(data.ownerName || "—"), "max-w-40 truncate");
    appendCell(row, attendeeCounts.get(session.id) || "Loading…");
    appendCell(row, formatDate(data.createdAt || data.startedAt || data.startTime));
    appendCell(row, formatDate(data.endedAt || data.endTime || data.completedAt));
    const statusCell = appendCell(row, "");
    const badge = document.createElement("span");
    badge.className = status === "Active"
      ? "whitespace-nowrap rounded-full bg-emerald-500/10 px-2.5 py-1 text-xs font-medium text-emerald-300"
      : "whitespace-nowrap rounded-full bg-slate-700/70 px-2.5 py-1 text-xs font-medium text-slate-300";
    badge.textContent = status;
    statusCell.append(badge);
    const actionCell = document.createElement("td");
    actionCell.className = "py-3 align-middle";
    const viewButton = document.createElement("button");
    viewButton.type = "button";
    viewButton.className = "whitespace-nowrap rounded-lg border border-slate-700 px-3 py-2 text-sm font-semibold text-slate-200 transition hover:border-indigo-400 hover:text-white";
    viewButton.textContent = "View / CSV";
    viewButton.addEventListener("click", (event) => {
      event.stopPropagation();
      openSessionDetails(session);
    });
    actionCell.append(viewButton);
    row.append(actionCell);
    row.addEventListener("click", (event) => {
      if (!event.target.closest("button")) openSessionDetails(session);
    });
    row.addEventListener("keydown", (event) => {
      if (event.target === row && (event.key === "Enter" || event.key === " ")) {
        event.preventDefault();
        openSessionDetails(session);
      }
    });
    elements.sessionsTableBody.append(row);
  }

  elements.sessionCount.textContent = `${sessions.length} ${sessions.length === 1 ? "session" : "sessions"}`;
  if (sessions.length === 0) {
    hide(elements.sessionsTableWrap);
    setMessage(elements.sessionsMessage, "No course sessions found yet.");
    show(elements.sessionsMessage);
    return;
  }
  hide(elements.sessionsMessage);
  show(elements.sessionsTableWrap);
  const nextClosingTime = sessions
    .map(({ data }) => asDate(data.attendanceClosesAt)?.getTime())
    .filter((timestamp) => Number.isFinite(timestamp) && timestamp > Date.now())
    .sort((left, right) => left - right)[0];
  if (nextClosingTime) {
    sessionStatusTimer = window.setTimeout(
      renderSessions,
      Math.max(0, nextClosingTime - Date.now() + 50)
    );
  }
}

function lecturerStatus(data) {
  return ["pending", "active", "suspended"].includes(data.status) ? data.status : "pending";
}

function renderLecturers(snapshot) {
  const lecturers = snapshot.docs.map((entry) => ({
    id: entry.id,
    data: entry.data()
  })).sort((left, right) => {
    const statusOrder = Number(lecturerStatus(left.data) !== "pending")
      - Number(lecturerStatus(right.data) !== "pending");
    if (statusOrder !== 0) return statusOrder;
    return (asDate(right.data.createdAt)?.getTime() || 0)
      - (asDate(left.data.createdAt)?.getTime() || 0);
  });

  elements.lecturersTableBody.replaceChildren();
  for (const lecturer of lecturers) {
    const { id, data } = lecturer;
    const status = lecturerStatus(data);
    const row = document.createElement("tr");
    appendCell(row, String(data.name || "—"));
    appendCell(row, String(data.email || "—"));
    const statusCell = appendCell(row, "");
    const badge = document.createElement("span");
    badge.className = status === "active"
      ? "whitespace-nowrap rounded-full bg-emerald-500/10 px-2.5 py-1 text-xs font-medium text-emerald-300"
      : status === "pending"
        ? "whitespace-nowrap rounded-full bg-amber-500/10 px-2.5 py-1 text-xs font-medium text-amber-200"
        : "whitespace-nowrap rounded-full bg-rose-500/10 px-2.5 py-1 text-xs font-medium text-rose-300";
    badge.textContent = status[0].toUpperCase() + status.slice(1);
    statusCell.append(badge);

    const actions = document.createElement("td");
    actions.className = "py-3 align-middle";
    const actionGroup = document.createElement("div");
    actionGroup.className = "flex flex-wrap gap-2";
    const statusButton = document.createElement("button");
    statusButton.type = "button";
    statusButton.className = status === "active"
      ? "whitespace-nowrap rounded-lg border border-amber-800/70 px-3 py-2 text-sm font-semibold text-amber-200 transition hover:bg-amber-950/40"
      : "whitespace-nowrap rounded-lg bg-emerald-600 px-3 py-2 text-sm font-semibold text-white transition hover:bg-emerald-500";
    statusButton.textContent = status === "active" ? "Deactivate" : status === "pending" ? "Approve" : "Activate";
    statusButton.addEventListener("click", async () => {
      statusButton.disabled = true;
      try {
        const changes = status === "active"
          ? { status: "suspended" }
          : { status: "active", approvedBy: auth.currentUser.uid, approvedAt: serverTimestamp() };
        await updateDoc(doc(db, "lecturers", id), changes);
      } catch (error) {
        setMessage(elements.dashboardMessage, `Could not update lecturer access: ${getErrorMessage(error)}`, "error");
      } finally {
        statusButton.disabled = false;
      }
    });
    const deleteButton = document.createElement("button");
    deleteButton.type = "button";
    deleteButton.className = "whitespace-nowrap rounded-lg border border-rose-900/70 px-3 py-2 text-sm font-semibold text-rose-300 transition hover:bg-rose-500/10";
    deleteButton.textContent = "Delete";
    deleteButton.addEventListener("click", async () => {
      if (!window.confirm(`Delete the lecturer profile for ${data.name || data.email || id}?`)) return;
      deleteButton.disabled = true;
      try {
        await deleteDoc(doc(db, "lecturers", id));
      } catch (error) {
        setMessage(elements.dashboardMessage, `Could not delete lecturer profile: ${getErrorMessage(error)}`, "error");
      } finally {
        deleteButton.disabled = false;
      }
    });
    actionGroup.append(statusButton, deleteButton);
    actions.append(actionGroup);
    row.append(actions);
    elements.lecturersTableBody.append(row);
  }

  elements.lecturerCount.textContent = `${lecturers.length} ${lecturers.length === 1 ? "account" : "accounts"}`;
  if (lecturers.length === 0) {
    hide(elements.lecturersTableWrap);
    setMessage(elements.lecturersMessage, "No lecturer accounts or access requests found.");
    show(elements.lecturersMessage);
    return;
  }
  hide(elements.lecturersMessage);
  show(elements.lecturersTableWrap);
}

function subscribeToLecturers() {
  if (lecturerSubscription) lecturerSubscription();
  elements.lecturerCount.textContent = "Loading…";
  setMessage(elements.lecturersMessage, "Loading lecturer accounts…");
  show(elements.lecturersMessage);
  hide(elements.lecturersTableWrap);
  lecturerSubscription = onSnapshot(collection(db, "lecturers"), renderLecturers, (error) => {
    elements.lecturerCount.textContent = "Unavailable";
    setMessage(elements.lecturersMessage, `Could not load lecturer accounts: ${getErrorMessage(error)}`, "error");
    show(elements.lecturersMessage);
    hide(elements.lecturersTableWrap);
  });
}

function stopSessionCountSubscriptions() {
  sessionCountSubscriptions.forEach((unsubscribe) => unsubscribe());
  sessionCountSubscriptions.clear();
  attendeeCounts.clear();
}

function subscribeToSessionCount(session) {
  if (sessionCountSubscriptions.has(session.id)) return;
  const unsubscribe = subscribeToSessionAttendance(db, session.id, (records) => {
      attendeeCounts.set(session.id, String(records.length));
      renderSessions();
    },
    (error) => {
      attendeeCounts.set(session.id, "Unavailable");
      renderSessions();
      setMessage(elements.sessionsMessage, `Could not load student count: ${getErrorMessage(error)}`, "error");
      show(elements.sessionsMessage);
    });
  sessionCountSubscriptions.set(session.id, unsubscribe);
}

function subscribeToSessions() {
  if (activeSessionSubscription) activeSessionSubscription();
  stopSessionCountSubscriptions();
  sessionRecords = [];
  elements.sessionsTableBody.replaceChildren();
  elements.sessionCount.textContent = "Loading…";
  setMessage(elements.sessionsMessage, "Loading sessions…");
  show(elements.sessionsMessage);
  hide(elements.sessionsTableWrap);

  activeSessionSubscription = onSnapshot(collectionGroup(db, "sessions"), (snapshot) => {
    sessionRecords = snapshot.docs.map((sessionDoc) => ({
      id: sessionDoc.id,
      path: sessionDoc.ref.path,
      courseId: sessionDoc.ref.parent.parent?.id || "—",
      data: sessionDoc.data()
    }));
    const sessionIds = new Set(sessionRecords.map((session) => session.id));
    for (const [sessionId, unsubscribe] of sessionCountSubscriptions) {
      if (!sessionIds.has(sessionId)) {
        unsubscribe();
        sessionCountSubscriptions.delete(sessionId);
        attendeeCounts.delete(sessionId);
      }
    }
    sessionRecords.forEach(subscribeToSessionCount);
    renderSessions();
  }, (error) => {
    elements.sessionCount.textContent = "Unavailable";
    setMessage(elements.sessionsMessage, `Could not load sessions: ${getErrorMessage(error)}`, "error");
    show(elements.sessionsMessage);
    hide(elements.sessionsTableWrap);
  });
}

function stopSessionDetails() {
  detailSnapshotVersion += 1;
  if (detailSubscription) detailSubscription();
  detailSubscription = null;
  detailSession = null;
  detailAttendees = [];
  elements.sessionDetailTableBody.replaceChildren();
}

function openSessionDetails(session) {
  stopSessionDetails();
  detailSession = session;
  elements.sessionDetailTitle.textContent = `${session.data.courseCode || "Course session"} students`;
  elements.sessionDetailMeta.textContent = `Started ${formatDate(session.data.createdAt || session.data.startedAt || session.data.startTime)} · ${sessionStatus(session.data)}`;
  setMessage(elements.sessionDetailMessage, "Loading students…");
  show(elements.sessionDetailMessage);
  hide(elements.sessionDetailTableWrap);
  elements.downloadSessionCsvButton.disabled = true;
  elements.sessionDetailDialog.showModal();

  detailSubscription = subscribeToSessionAttendance(
    db,
    session.id,
    async (records) => {
      const snapshotVersion = ++detailSnapshotVersion;
      try {
        const resolvedRecords = await resolveAttendeeNames(db, records);
        if (detailSession?.id !== session.id || snapshotVersion !== detailSnapshotVersion) return;
        detailAttendees = resolvedRecords;
        elements.sessionDetailTableBody.replaceChildren();
        elements.downloadSessionCsvButton.disabled = false;
        if (resolvedRecords.length === 0) {
          hide(elements.sessionDetailTableWrap);
          show(elements.sessionDetailMessage);
          setMessage(elements.sessionDetailMessage, "No students have checked in yet.");
          return;
        }

        resolvedRecords.sort((left, right) => (
          (asDate(right.data.createdAt)?.getTime() || 0)
          - (asDate(left.data.createdAt)?.getTime() || 0)
        ));
        resolvedRecords.forEach(({ data }) => {
          const row = document.createElement("tr");
          appendCell(row, String(data.fullName || "—"));
          appendCell(row, String(data.matric || "—"));
          appendCell(row, formatDate(data.createdAt));
          elements.sessionDetailTableBody.append(row);
        });
        hide(elements.sessionDetailMessage);
        show(elements.sessionDetailTableWrap);
      } catch (error) {
        if (detailSession?.id !== session.id || snapshotVersion !== detailSnapshotVersion) return;
        elements.downloadSessionCsvButton.disabled = true;
        hide(elements.sessionDetailTableWrap);
        show(elements.sessionDetailMessage);
        setMessage(elements.sessionDetailMessage, `Could not load student details: ${getErrorMessage(error)}`, "error");
      }
    },
    (error) => {
      if (detailSession?.id !== session.id) return;
      elements.downloadSessionCsvButton.disabled = true;
      hide(elements.sessionDetailTableWrap);
      show(elements.sessionDetailMessage);
      setMessage(elements.sessionDetailMessage, `Could not load students: ${getErrorMessage(error)}`, "error");
    }
  );
}

function downloadDetailCsv() {
  if (!detailSession) return;
  const course = String(detailSession.data.courseCode || "attendance").replace(/[^A-Z0-9_-]+/gi, "_");
  downloadCsv(
    `${course}-attendance.csv`,
    ["Full name", "Matric number", "Timestamp"],
    detailAttendees.map(({ data }) => [
      data.fullName || "",
      data.matric || "",
      formatDate(data.createdAt)
    ])
  );
}

async function validateInvite(token) {
  if (!token || token.length > 200) return null;
  const inviteSnapshot = await getDoc(doc(db, "invites", token));
  if (!inviteSnapshot.exists()) return null;
  const data = inviteSnapshot.data();
  return isInviteUsable(data) ? data : null;
}

function showInviteError(message) {
  hide(elements.inviteView);
  show(elements.inviteInvalidView);
  elements.inviteInvalidMessage.textContent = message;
}

async function setupInvitePage() {
  try {
    inviteDetails = await validateInvite(inviteToken);
    if (!inviteDetails) {
      showInviteError("This invitation is invalid, expired, or has already been used. Ask a Lectra administrator for a new invite.");
      return;
    }
    elements.inviteEmail.textContent = inviteDetails.email;
    show(elements.inviteView);
  } catch (error) {
    showInviteError(`We couldn’t verify this invitation: ${getErrorMessage(error)}`);
  }
}

async function handleInviteSignup(event) {
  event.preventDefault();
  const formData = new FormData(elements.inviteSignupForm);
  const name = String(formData.get("name") || "").trim();
  const password = String(formData.get("password") || "");
  const email = String(inviteDetails?.email || "").trim();
  if (!inviteDetails || !email || !name) {
    setMessage(elements.inviteMessage, "The invitation details are incomplete. Request a new invite.", "error");
    return;
  }

  elements.inviteSubmitButton.disabled = true;
  setMessage(elements.inviteMessage, "Creating your account…");
  let credential;
  try {
    credential = await createUserWithEmailAndPassword(auth, email, password);
    const inviteRef = doc(db, "invites", inviteToken);
    await runTransaction(db, async (transaction) => {
      const currentInvite = await transaction.get(inviteRef);
      if (!currentInvite.exists() || !isInviteUsable(currentInvite.data())) {
        throw new Error("This invitation was used, revoked, or expired before account setup finished. Request a new invite.");
      }
      if (currentInvite.data().email.toLowerCase() !== credential.user.email.toLowerCase()) {
        throw new Error("The signed-in email does not match the invited address.");
      }
      transaction.set(doc(db, "admins", credential.user.uid), {
        role: "admin",
        inviteToken,
        createdAt: serverTimestamp()
      });
      transaction.update(inviteRef, {
        used: true,
        usedAt: serverTimestamp(),
        usedBy: credential.user.uid
      });
    });
    elements.inviteSignupForm.reset();
    setMessage(elements.inviteMessage, "Your admin account is ready. You can now sign in from the admin page.", "success");
  } catch (error) {
    let message = getErrorMessage(error);
    if (credential?.user) {
      try {
        await deleteUser(credential.user);
      } catch (cleanupError) {
        message += ` Your account was created but could not be rolled back: ${getErrorMessage(cleanupError)}`;
      }
    }
    setMessage(elements.inviteMessage, message, "error");
    elements.inviteSubmitButton.disabled = false;
  }
}

async function sendInviteEmail(email, url) {
  if (!isEmailJsConfigured()) return "Invite created. Copy the link to share it; EmailJS is not configured yet.";
  window.emailjs.init({ publicKey: EMAILJS_PUBLIC_KEY });
  await window.emailjs.send(EMAILJS_SERVICE_ID, EMAILJS_TEMPLATE_ID, {
    to_email: email,
    invite_url: url,
    invited_by: currentAdminEmail
  });
  return "Invite created and email sent.";
}

async function handleCreateInvite(event) {
  event.preventDefault();
  const email = String(new FormData(elements.createInviteForm).get("email") || "").trim();
  const user = auth.currentUser;
  if (!user || !email) {
    setMessage(elements.createInviteMessage, "Enter a valid email address and try again.", "error");
    return;
  }

  elements.createInviteButton.disabled = true;
  hide(elements.inviteLinkPanel);
  setMessage(elements.createInviteMessage, "Generating invite…");
  try {
    const token = makeInviteToken();
    const now = new Date();
    const inviteRef = doc(db, "invites", token);
    await runTransaction(db, async (transaction) => {
      const existing = await transaction.get(inviteRef);
      if (existing.exists()) throw new Error("A token collision occurred. Please generate the invite again.");
      transaction.set(inviteRef, {
        email,
        invitedBy: user.uid,
        createdAt: serverTimestamp(),
        expiresAt: Timestamp.fromDate(new Date(now.getTime() + INVITE_LIFETIME_MS)),
        used: false
      });
    });

    const url = inviteUrl(token);
    elements.inviteLink.value = url;
    show(elements.inviteLinkPanel);
    try {
      setMessage(elements.createInviteMessage, await sendInviteEmail(email, url), "success");
    } catch (emailError) {
      setMessage(elements.createInviteMessage, `Invite link is ready, but the email could not be sent: ${getErrorMessage(emailError)} Copy and share the link below.`, "error");
    }
    elements.createInviteForm.reset();
  } catch (error) {
    setMessage(elements.createInviteMessage, `Could not create invite: ${getErrorMessage(error)}`, "error");
  } finally {
    elements.createInviteButton.disabled = false;
  }
}

async function copyInviteLink() {
  try {
    await navigator.clipboard.writeText(elements.inviteLink.value);
    elements.copyInviteButton.textContent = "Copied";
    window.setTimeout(() => { elements.copyInviteButton.textContent = "Copy"; }, 1800);
  } catch (error) {
    elements.inviteLink.focus();
    elements.inviteLink.select();
    setMessage(elements.createInviteMessage, "Clipboard access was blocked. The invite URL is selected; copy it manually.", "error");
  }
}

async function handleAdminLogin(event) {
  event.preventDefault();
  const formData = new FormData(elements.loginForm);
  const email = String(formData.get("email") || "").trim();
  const password = String(formData.get("password") || "");
  const submitButton = elements.loginForm.querySelector('button[type="submit"]');
  submitButton.disabled = true;
  setMessage(elements.loginMessage, "Signing in…");
  try {
    await signInWithEmailAndPassword(auth, email, password);
  } catch (error) {
    setMessage(elements.loginMessage, getErrorMessage(error), "error");
    submitButton.disabled = false;
  }
}

async function checkAdmin(user) {
  const checkVersion = ++authCheckVersion;
  if (sessionStatusTimer) {
    window.clearTimeout(sessionStatusTimer);
    sessionStatusTimer = null;
  }
  stopSessionCountSubscriptions();
  if (lecturerSubscription) {
    lecturerSubscription();
    lecturerSubscription = null;
  }
  sessionRecords = [];
  if (elements.sessionDetailDialog.open) {
    elements.sessionDetailDialog.close();
  } else {
    stopSessionDetails();
  }
  if (idleTimeoutUid && (!user || idleTimeoutUid !== user.uid)) {
    if (stopIdleTimeout) stopIdleTimeout();
    stopIdleTimeout = null;
    idleTimeoutUid = null;
  }
  if (activeSessionSubscription) {
    activeSessionSubscription();
    activeSessionSubscription = null;
  }
  if (!user) {
    if (stopIdleTimeout) {
      stopIdleTimeout();
      stopIdleTimeout = null;
    }
    idleTimeoutUid = null;
    currentAdminEmail = "";
    hide(elements.dashboard);
    hide(elements.lecturerDashboardLink);
    hide(elements.signOutButton);
    show(elements.loginView);
    return;
  }

  hide(elements.loginView);
  hide(elements.lecturerDashboardLink);
  hide(elements.signOutButton);
  setMessage(elements.dashboardMessage, "Verifying administrator access…");
  show(elements.dashboard);
  try {
    const adminSnapshot = await getDoc(doc(db, "admins", user.uid));
    if (checkVersion !== authCheckVersion || auth.currentUser?.uid !== user.uid) return;
    if (!adminSnapshot.exists()) {
      setMessage(elements.loginMessage, "This account is not listed as a Lectra administrator.", "error");
      show(elements.loginView);
      hide(elements.dashboard);
      hide(elements.lecturerDashboardLink);
      hide(elements.signOutButton);
      await signOut(auth);
      return;
    }
    currentAdminEmail = user.email || adminSnapshot.data().email || "";
    if (idleTimeoutUid !== user.uid) {
      if (stopIdleTimeout) stopIdleTimeout();
      stopIdleTimeout = startIdleTimeout(auth, user);
      idleTimeoutUid = user.uid;
    }
    show(elements.lecturerDashboardLink);
    hide(elements.dashboardMessage);
    show(elements.signOutButton);
    subscribeToLecturers();
    subscribeToSessions();
  } catch (error) {
    if (checkVersion !== authCheckVersion || auth.currentUser?.uid !== user.uid) return;
    setMessage(elements.loginMessage, `Could not verify admin access: ${getErrorMessage(error)}`, "error");
    hide(elements.dashboardMessage);
    hide(elements.dashboard);
    hide(elements.lecturerDashboardLink);
    show(elements.loginView);
  }
}

if (inviteToken) {
  setupInvitePage();
  elements.inviteSignupForm.addEventListener("submit", handleInviteSignup);
} else {
  onAuthStateChanged(auth, checkAdmin, (error) => {
    authCheckVersion += 1;
    if (stopIdleTimeout) {
      stopIdleTimeout();
      stopIdleTimeout = null;
    }
    idleTimeoutUid = null;
    hide(elements.dashboard);
    hide(elements.lecturerDashboardLink);
    show(elements.loginView);
    setMessage(elements.loginMessage, `Could not read sign-in state: ${getErrorMessage(error)}`, "error");
  });
  elements.loginForm.addEventListener("submit", handleAdminLogin);
  elements.createInviteForm.addEventListener("submit", handleCreateInvite);
  elements.copyInviteButton.addEventListener("click", copyInviteLink);
  elements.closeSessionDetailButton.addEventListener("click", () => elements.sessionDetailDialog.close());
  elements.sessionDetailDialog.addEventListener("close", stopSessionDetails);
  elements.sessionDetailDialog.addEventListener("click", (event) => {
    if (event.target === elements.sessionDetailDialog) elements.sessionDetailDialog.close();
  });
  elements.downloadSessionCsvButton.addEventListener("click", downloadDetailCsv);
  elements.signOutButton.addEventListener("click", async () => {
    try {
      await signOut(auth);
    } catch (error) {
      setMessage(elements.dashboardMessage, `Could not sign out: ${getErrorMessage(error)}`, "error");
    }
  });
}
