import { auth, db } from "./firebase-config.js";
import { startIdleTimeout } from "./idle-timeout.js";
import {
  createUserWithEmailAndPassword,
  deleteUser,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  signOut
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  collectionGroup,
  doc,
  getDoc,
  onSnapshot,
  runTransaction,
  serverTimestamp,
  Timestamp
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
  dashboardMessage: document.querySelector("#dashboard-message")
};

const inviteToken = new URLSearchParams(window.location.search).get("invite");
let activeSessionSubscription = null;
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
  const url = new URL(window.location.href);
  url.search = "";
  url.hash = "";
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
  if (["active", "in_progress", "in-progress", "ongoing", "live"].includes(explicit)) return "Active";
  if (["past", "ended", "completed", "complete", "closed", "finished"].includes(explicit)) return "Past";
  return data.endedAt || data.endTime || data.completedAt ? "Past" : "Active";
}

function participantCount(data) {
  for (const key of ["participantCount", "attendeeCount", "learnerCount", "enrolledCount"]) {
    if (Number.isFinite(data[key])) return String(data[key]);
  }
  for (const key of ["participants", "attendees", "learners"]) {
    if (Array.isArray(data[key])) return String(data[key].length);
  }
  return "—";
}

function appendCell(row, value, className = "") {
  const cell = document.createElement("td");
  cell.className = `py-4 pr-4 align-middle text-slate-300 ${className}`.trim();
  cell.textContent = value;
  row.append(cell);
  return cell;
}

function renderSessions(snapshot) {
  const sessions = snapshot.docs.map((sessionDoc) => ({
    id: sessionDoc.id,
    path: sessionDoc.ref.path,
    courseId: sessionDoc.ref.parent.parent?.id || "—",
    data: sessionDoc.data()
  }));
  sessions.sort((left, right) => {
    const leftDate = asDate(left.data.startedAt || left.data.startTime || left.data.createdAt)?.getTime() || 0;
    const rightDate = asDate(right.data.startedAt || right.data.startTime || right.data.createdAt)?.getTime() || 0;
    return rightDate - leftDate;
  });

  elements.sessionsTableBody.replaceChildren();
  for (const session of sessions) {
    const data = session.data;
    const row = document.createElement("tr");
    const course = data.courseName || data.courseTitle || session.courseId;
    const title = data.sessionName || data.title || data.name || session.id;
    const status = sessionStatus(data);

    appendCell(row, String(course));
    appendCell(row, String(title), "max-w-56 truncate");
    appendCell(row, participantCount(data));
    appendCell(row, formatDate(data.startedAt || data.startTime || data.createdAt));
    appendCell(row, formatDate(data.endedAt || data.endTime || data.completedAt));
    const statusCell = appendCell(row, status);
    const badge = document.createElement("span");
    badge.className = status === "Active"
      ? "rounded-full bg-emerald-500/10 px-2.5 py-1 text-xs font-medium text-emerald-300"
      : "rounded-full bg-slate-700/70 px-2.5 py-1 text-xs font-medium text-slate-300";
    badge.textContent = status;
    statusCell.replaceChildren(badge);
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
}

function subscribeToSessions() {
  if (activeSessionSubscription) activeSessionSubscription();
  elements.sessionsTableBody.replaceChildren();
  elements.sessionCount.textContent = "Loading…";
  setMessage(elements.sessionsMessage, "Loading sessions…");
  show(elements.sessionsMessage);
  hide(elements.sessionsTableWrap);

  activeSessionSubscription = onSnapshot(collectionGroup(db, "sessions"), renderSessions, (error) => {
    elements.sessionCount.textContent = "Unavailable";
    setMessage(elements.sessionsMessage, `Could not load sessions: ${getErrorMessage(error)}`, "error");
    show(elements.sessionsMessage);
    hide(elements.sessionsTableWrap);
  });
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
  elements.signOutButton.addEventListener("click", async () => {
    try {
      await signOut(auth);
    } catch (error) {
      setMessage(elements.dashboardMessage, `Could not sign out: ${getErrorMessage(error)}`, "error");
    }
  });
}
