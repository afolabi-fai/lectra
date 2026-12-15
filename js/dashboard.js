import { auth, db } from "./firebase-config.js";
import { haversineDistanceMeters } from "./security.js";
import { startIdleTimeout } from "./idle-timeout.js";
import {
  getSessionAttendance,
  resolveAttendeeNames,
  subscribeToSessionAttendance
} from "./attendance-data.js";
import { downloadCsv } from "./csv.js";
import {
  onAuthStateChanged,
  signOut
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  collection,
  doc,
  getDocs,
  getDoc,
  onSnapshot,
  query,
  serverTimestamp,
  Timestamp,
  where,
  writeBatch
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

const elements = {
  loading: document.querySelector("#page-loading"),
  accessError: document.querySelector("#access-error"),
  accessErrorMessage: document.querySelector("#access-error-message"),
  content: document.querySelector("#dashboard-content"),
  headerContext: document.querySelector("#header-context"),
  userName: document.querySelector("#user-name"),
  adminLink: document.querySelector("#admin-panel-link"),
  signOutButton: document.querySelector("#sign-out-button"),
  welcomeCopy: document.querySelector("#welcome-copy"),
  createCard: document.querySelector("#create-session-card"),
  createForm: document.querySelector("#create-session-form"),
  courseCode: document.querySelector("#course-code"),
  duration: document.querySelector("#duration-minutes"),
  captureLocationButton: document.querySelector("#capture-location-button"),
  locationButtonLabel: document.querySelector("#location-button-label"),
  locationStatus: document.querySelector("#location-status"),
  createButton: document.querySelector("#create-session-button"),
  createMessage: document.querySelector("#create-session-message"),
  historyCard: document.querySelector("#session-history-card"),
  historyCount: document.querySelector("#session-history-count"),
  historyMessage: document.querySelector("#session-history-message"),
  historyTableWrap: document.querySelector("#session-history-table-wrap"),
  historyTableBody: document.querySelector("#session-history-table-body"),
  backToHistoryButton: document.querySelector("#back-to-history-button"),
  sessionPanel: document.querySelector("#session-panel"),
  courseLabel: document.querySelector("#session-course-code"),
  sessionStatus: document.querySelector("#session-status-badge"),
  sessionMeta: document.querySelector("#session-meta"),
  studentLink: document.querySelector("#student-link"),
  delegateLink: document.querySelector("#delegate-link"),
  delegateLinkPanel: document.querySelector("#delegate-link-panel"),
  copyStudentButton: document.querySelector("#copy-student-link-button"),
  copyDelegateButton: document.querySelector("#copy-delegate-link-button"),
  sessionMessage: document.querySelector("#session-message"),
  endSessionButton: document.querySelector("#end-session-button"),
  exportFormat: document.querySelector("#export-format"),
  downloadButton: document.querySelector("#download-attendance-button"),
  attendeeCount: document.querySelector("#attendee-count"),
  attendeesTab: document.querySelector("#attendees-tab"),
  lateTab: document.querySelector("#late-requests-tab"),
  attendeesView: document.querySelector("#attendees-view"),
  lateView: document.querySelector("#late-requests-view"),
  lateCount: document.querySelector("#late-request-count"),
  attendeesMessage: document.querySelector("#attendees-message"),
  attendeesTableWrap: document.querySelector("#attendees-table-wrap"),
  attendeesTableBody: document.querySelector("#attendees-table-body"),
  lateMessage: document.querySelector("#late-requests-message"),
  lateList: document.querySelector("#late-requests-list")
};

const delegateSessionId = new URLSearchParams(window.location.search).get("delegate");
const delegateToken = new URLSearchParams(window.location.search).get("key");
let currentUser = null;
let currentSessionId = null;
let currentSession = null;
let attendeeRecords = [];
let lateRequestRecords = [];
let capturedLocation = null;
let isDelegate = false;
let activeDelegateToken = null;
let unsubscribeSession = null;
let unsubscribeAttendees = null;
let unsubscribeLateRequests = null;
let unsubscribeSessionHistory = null;
const historyCountSubscriptions = new Map();
let historyStatusTimer = null;
let latestHistorySnapshot = null;
let attendeeSnapshotVersion = 0;
let sessionExpiryTimer = null;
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
  element.classList.add(kind === "error" ? "text-rose-300" : kind === "success" ? "text-emerald-300" : "text-slate-400");
}

function errorMessage(error) {
  const messages = {
    "permission-denied": "Firestore denied this action. Check the Firebase security rules.",
    "firestore/permission-denied": "Firestore denied this action. Check the Firebase security rules.",
    "unavailable": "The service is temporarily unavailable. Check your connection and try again."
  };
  return messages[error?.code] || error?.message || "Something went wrong. Please try again.";
}

function makeDelegateToken() {
  if (!window.crypto?.getRandomValues) {
    throw new Error("Secure random token generation is unavailable in this browser.");
  }
  const bytes = new Uint8Array(32);
  window.crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function asDate(value) {
  if (!value) return null;
  if (typeof value.toDate === "function") return value.toDate();
  if (value instanceof Date) return value;
  return null;
}

function formatDate(value) {
  const date = asDate(value);
  if (!date) return "—";
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(date);
}

function isSessionEnded(session) {
  const closesAt = asDate(session.attendanceClosesAt)?.getTime();
  return ["ended", "past", "completed", "complete", "closed", "finished"].includes(
    String(session.status || "").toLowerCase()
  ) || Boolean(session.endedAt || session.endTime || session.completedAt)
    || (closesAt !== undefined && closesAt <= Date.now());
}

function safeFilename(value) {
  return String(value || "attendance").replace(/[^A-Z0-9_-]+/gi, "_");
}

async function downloadSessionCsv(sessionId, courseCode) {
  const records = await getSessionAttendance(db, sessionId);
  const resolvedRecords = await resolveAttendeeNames(db, records);
  resolvedRecords.sort((left, right) => (
    (asDate(right.data.createdAt)?.getTime() || 0)
    - (asDate(left.data.createdAt)?.getTime() || 0)
  ));
  downloadCsv(
    `${safeFilename(courseCode)}-attendance.csv`,
    ["Full name", "Matric number", "Checked in"],
    resolvedRecords.map(({ data }) => [
      data.fullName || "",
      data.matric || "",
      formatDate(data.createdAt)
    ])
  );
}

function stopHistoryCountSubscriptions() {
  historyCountSubscriptions.forEach((unsubscribe) => unsubscribe());
  historyCountSubscriptions.clear();
}

function renderSessionHistory(snapshot) {
  latestHistorySnapshot = snapshot;
  if (historyStatusTimer) window.clearTimeout(historyStatusTimer);
  stopHistoryCountSubscriptions();
  elements.historyTableBody.replaceChildren();
  const sessions = snapshot.docs
    .map((entry) => ({ id: entry.id, data: entry.data() }))
    .sort((left, right) => (
      (asDate(right.data.createdAt || right.data.startedAt || right.data.startTime)?.getTime() || 0)
      - (asDate(left.data.createdAt || left.data.startedAt || left.data.startTime)?.getTime() || 0)
    ));
  elements.historyCount.textContent = `${sessions.length} ${sessions.length === 1 ? "session" : "sessions"}`;

  if (sessions.length === 0) {
    hide(elements.historyTableWrap);
    show(elements.historyMessage);
    setMessage(elements.historyMessage, "No course sessions found yet.");
    return;
  }

  hide(elements.historyMessage);
  show(elements.historyTableWrap);
  const nextClosingTime = sessions
    .map(({ data }) => asDate(data.attendanceClosesAt)?.getTime())
    .filter((timestamp) => Number.isFinite(timestamp) && timestamp > Date.now())
    .sort((left, right) => left - right)[0];
  if (nextClosingTime) {
    historyStatusTimer = window.setTimeout(
      () => latestHistorySnapshot && renderSessionHistory(latestHistorySnapshot),
      Math.max(0, nextClosingTime - Date.now() + 50)
    );
  }
  sessions.forEach((session) => {
    const row = document.createElement("tr");
    const data = session.data;
    const status = isSessionEnded(data) ? "Ended" : "Active";
    appendCell(row, String(data.courseCode || "Course session"));
    appendCell(row, formatDate(data.createdAt || data.startedAt || data.startTime));
    const statusCell = appendCell(row, "");
    const badge = document.createElement("span");
    badge.className = status === "Active"
      ? "whitespace-nowrap rounded-full bg-emerald-500/10 px-2.5 py-1 text-xs font-medium text-emerald-300"
      : "whitespace-nowrap rounded-full bg-slate-700/70 px-2.5 py-1 text-xs font-medium text-slate-300";
    badge.textContent = status;
    statusCell.append(badge);

    const countCell = appendCell(row, "Loading…");
    const actions = document.createElement("td");
    actions.className = "py-3 align-middle";
    const actionGroup = document.createElement("div");
    actionGroup.className = "flex flex-wrap gap-2";
    const viewButton = document.createElement("button");
    viewButton.type = "button";
    viewButton.className = "whitespace-nowrap rounded-lg border border-slate-700 px-3 py-2 text-sm font-semibold text-slate-200 transition hover:border-indigo-400 hover:text-white";
    viewButton.textContent = "View Students";
    viewButton.addEventListener("click", async () => {
      try {
        if (await loadSession(session.id)) {
          elements.sessionPanel.scrollIntoView({ behavior: "smooth", block: "start" });
        }
      } catch (error) {
        setMessage(elements.historyMessage, `Could not open session: ${errorMessage(error)}`, "error");
        show(elements.historyMessage);
      }
    });
    const downloadButton = document.createElement("button");
    downloadButton.type = "button";
    downloadButton.className = "whitespace-nowrap rounded-lg bg-slate-700 px-3 py-2 text-sm font-semibold text-white transition hover:bg-slate-600";
    downloadButton.textContent = "Download CSV";
    downloadButton.addEventListener("click", async () => {
      downloadButton.disabled = true;
      try {
        await downloadSessionCsv(session.id, data.courseCode);
      } catch (error) {
        setMessage(elements.historyMessage, `Could not download attendance: ${errorMessage(error)}`, "error");
        show(elements.historyMessage);
      } finally {
        downloadButton.disabled = false;
      }
    });
    actionGroup.append(viewButton, downloadButton);
    actions.append(actionGroup);
    row.append(actions);
    elements.historyTableBody.append(row);

    const subscription = subscribeToSessionAttendance(db, session.id, (records) => {
      countCell.textContent = String(records.length);
    }, (error) => {
      countCell.textContent = "Unavailable";
      setMessage(elements.historyMessage, `Could not load student count: ${errorMessage(error)}`, "error");
      show(elements.historyMessage);
    });
    historyCountSubscriptions.set(session.id, subscription);
  });
}

function subscribeToSessionHistory(user) {
  if (unsubscribeSessionHistory) unsubscribeSessionHistory();
  if (historyStatusTimer) window.clearTimeout(historyStatusTimer);
  latestHistorySnapshot = null;
  stopHistoryCountSubscriptions();
  elements.historyCount.textContent = "Loading…";
  setMessage(elements.historyMessage, "Loading session history…");
  show(elements.historyMessage);
  hide(elements.historyTableWrap);
  unsubscribeSessionHistory = onSnapshot(query(
    collection(db, "sessions"),
    where("ownerUid", "==", user.uid)
  ), renderSessionHistory, (error) => {
    elements.historyCount.textContent = "Unavailable";
    setMessage(elements.historyMessage, `Could not load session history: ${errorMessage(error)}`, "error");
    show(elements.historyMessage);
    hide(elements.historyTableWrap);
  });
}

function displayAccessError(message) {
  hide(elements.loading);
  hide(elements.content);
  setMessage(elements.accessErrorMessage, message, "error");
  show(elements.accessError);
}

function setTab(tab) {
  const showLate = tab === "late";
  elements.attendeesTab.setAttribute("aria-selected", String(!showLate));
  elements.lateTab.setAttribute("aria-selected", String(showLate));
  elements.attendeesTab.className = showLate
    ? "border-b-2 border-transparent px-3 py-2 text-sm font-semibold text-slate-400 transition hover:text-white"
    : "border-b-2 border-indigo-400 px-3 py-2 text-sm font-semibold text-white";
  elements.lateTab.className = showLate
    ? "border-b-2 border-indigo-400 px-3 py-2 text-sm font-semibold text-white"
    : "border-b-2 border-transparent px-3 py-2 text-sm font-semibold text-slate-400 transition hover:text-white";
  elements.attendeesView.classList.toggle("hidden", showLate);
  elements.lateView.classList.toggle("hidden", !showLate);
}

function appendCell(row, value, className = "") {
  const cell = document.createElement("td");
  cell.className = `px-3 py-3 align-middle text-slate-300 sm:px-4 sm:py-4 ${className}`.trim();
  cell.textContent = value;
  row.append(cell);
  return cell;
}

function gpsResult(attendee) {
  const location = currentSession?.location;
  if (
    !location ||
    !Number.isFinite(attendee.latitude) ||
    !Number.isFinite(attendee.longitude)
  ) {
    return { label: "Unavailable", distance: null, verified: false };
  }
  try {
    const distance = haversineDistanceMeters(location, {
      latitude: attendee.latitude,
      longitude: attendee.longitude
    });
    const verified = distance <= currentSession.radiusMeters;
    return {
      label: verified ? "Verified" : "Out of Range",
      distance,
      verified
    };
  } catch {
    return { label: "Unavailable", distance: null, verified: false };
  }
}

function renderAttendees() {
  elements.attendeesTableBody.replaceChildren();
  attendeeRecords.sort((left, right) => {
    return (asDate(right.data.createdAt)?.getTime() || 0) - (asDate(left.data.createdAt)?.getTime() || 0);
  });
  for (const record of attendeeRecords) {
    const row = document.createElement("tr");
    const data = record.data;
    const gps = gpsResult(data);
    appendCell(row, String(data.fullName || "—"));
    appendCell(row, String(data.matric || "—"));
    appendCell(row, formatDate(data.createdAt || data.startedAt || data.startTime));
    appendCell(row, gps.distance === null ? "—" : `${Math.round(gps.distance)} m`);
    const statusCell = appendCell(row, "");
    const badge = document.createElement("span");
    badge.className = gps.verified
      ? "whitespace-nowrap rounded-full bg-emerald-500/10 px-2.5 py-1 text-xs font-medium text-emerald-300"
      : gps.label === "Out of Range"
        ? "whitespace-nowrap rounded-full bg-rose-500/10 px-2.5 py-1 text-xs font-medium text-rose-300"
        : "whitespace-nowrap rounded-full bg-slate-700/70 px-2.5 py-1 text-xs font-medium text-slate-300";
    badge.textContent = gps.label;
    statusCell.append(badge);
    elements.attendeesTableBody.append(row);
  }
  elements.attendeeCount.textContent = `${attendeeRecords.length} ${attendeeRecords.length === 1 ? "attendee" : "attendees"}`;
  if (attendeeRecords.length === 0) {
    hide(elements.attendeesTableWrap);
    show(elements.attendeesMessage);
    setMessage(elements.attendeesMessage, "Waiting for attendees…");
  } else {
    hide(elements.attendeesMessage);
    show(elements.attendeesTableWrap);
  }
}

function renderLateRequests() {
  elements.lateList.replaceChildren();
  const pendingCount = lateRequestRecords.filter((record) => record.data.status === "pending").length;
  elements.lateCount.textContent = String(pendingCount);
  if (lateRequestRecords.length === 0) {
    show(elements.lateMessage);
    setMessage(elements.lateMessage, "No late exception requests.");
    return;
  }
  hide(elements.lateMessage);
  lateRequestRecords.sort((left, right) => {
    return (asDate(right.data.requestedAt)?.getTime() || 0) - (asDate(left.data.requestedAt)?.getTime() || 0);
  });

  for (const record of lateRequestRecords) {
    const card = document.createElement("article");
    card.className = "flex flex-col justify-between gap-4 rounded-2xl border border-slate-800 bg-slate-950/50 p-4 sm:flex-row sm:items-center";
    const details = document.createElement("div");
    details.className = "min-w-0";
    const name = document.createElement("h3");
    name.className = "font-semibold text-slate-100";
    name.textContent = `${record.data.fullName || "Student"} · ${record.data.matric || "No matric number"}`;
    const reason = document.createElement("p");
    reason.className = "mt-1 text-sm leading-6 text-slate-400";
    reason.textContent = record.data.reason || "No reason provided.";
    const requested = document.createElement("p");
    requested.className = "mt-1 text-xs text-slate-500";
    requested.textContent = `Requested ${formatDate(record.data.requestedAt)} · ${record.data.status || "pending"}`;
    details.append(name, reason, requested);
    card.append(details);

    if (record.data.status === "pending") {
      const actions = document.createElement("div");
      actions.className = "flex w-full flex-col gap-2 sm:w-auto sm:flex-row";
      const approve = document.createElement("button");
      approve.type = "button";
      approve.className = "w-full whitespace-nowrap rounded-lg bg-emerald-600/20 px-3 py-2 text-sm font-semibold text-emerald-300 transition hover:bg-emerald-600/30 disabled:opacity-50 sm:w-auto";
      approve.textContent = "Approve";
      approve.addEventListener("click", () => reviewLateRequest(record.id, "approved", approve, reject));
      const reject = document.createElement("button");
      reject.type = "button";
      reject.className = "w-full whitespace-nowrap rounded-lg bg-rose-600/15 px-3 py-2 text-sm font-semibold text-rose-300 transition hover:bg-rose-600/25 disabled:opacity-50 sm:w-auto";
      reject.textContent = "Reject";
      reject.addEventListener("click", () => reviewLateRequest(record.id, "rejected", approve, reject));
      actions.append(approve, reject);
      card.append(actions);
    }
    elements.lateList.append(card);
  }
}

async function reviewLateRequest(requestId, status, approveButton, rejectButton) {
  approveButton.disabled = true;
  rejectButton.disabled = true;
  setMessage(elements.sessionMessage, "Saving late exception decision…");
  try {
    const batch = writeBatch(db);
    batch.update(doc(db, "sessions", currentSessionId, "lateRequests", requestId), {
      status,
      reviewedAt: serverTimestamp()
    });
    if (activeDelegateToken) {
      batch.set(doc(db, "sessions", currentSessionId, "delegateActions", "current"), {
        sessionId: currentSessionId,
        delegateToken: activeDelegateToken,
        action: "reviewLateRequest",
        lateRequestId: requestId,
        status,
        createdAt: serverTimestamp()
      });
    }
    await batch.commit();
    setMessage(elements.sessionMessage, `Late request ${status}.`, "success");
  } catch (error) {
    setMessage(elements.sessionMessage, `Could not update the request: ${errorMessage(error)}`, "error");
    approveButton.disabled = false;
    rejectButton.disabled = false;
  }
}

function updateSessionHeader() {
  if (!currentSession) return;
  const attendanceClosed = asDate(currentSession.attendanceClosesAt)?.getTime() <= Date.now();
  const ended = currentSession.status === "ended" || attendanceClosed;
  elements.courseLabel.textContent = currentSession.courseCode || "Course session";
  elements.sessionStatus.textContent = ended ? "Ended" : "Active";
  elements.sessionStatus.className = ended
    ? "whitespace-nowrap rounded-full bg-slate-700/70 px-3 py-1 text-xs font-semibold text-slate-300"
    : "whitespace-nowrap rounded-full bg-emerald-500/10 px-3 py-1 text-xs font-semibold text-emerald-300";
  const closingTime = formatDate(currentSession.attendanceClosesAt);
  elements.sessionMeta.textContent = `Started ${formatDate(currentSession.createdAt)} · Attendance closes ${closingTime} · ${currentSession.radiusMeters} m GPS radius`;
  elements.endSessionButton.classList.toggle("hidden", ended);
  elements.endSessionButton.disabled = ended;
  if (sessionExpiryTimer) window.clearTimeout(sessionExpiryTimer);
  const closeAt = asDate(currentSession.attendanceClosesAt)?.getTime();
  if (!ended && closeAt) {
    sessionExpiryTimer = window.setTimeout(updateSessionHeader, Math.max(0, closeAt - Date.now() + 50));
  }
}

function startSessionListeners(sessionId) {
  if (currentSessionId === sessionId && unsubscribeAttendees) return;
  stopSessionListeners();
  currentSessionId = sessionId;
  attendeeRecords = [];
  attendeeSnapshotVersion += 1;
  lateRequestRecords = [];
  elements.attendeeCount.textContent = "Loading…";
  setMessage(elements.attendeesMessage, "Loading attendees…");
  setMessage(elements.lateMessage, "Loading requests…");
  show(elements.attendeesMessage);
  hide(elements.attendeesTableWrap);
  show(elements.lateMessage);

  unsubscribeSession = onSnapshot(doc(db, "sessions", sessionId), (snapshot) => {
    if (!snapshot.exists()) {
      displayAccessError("This session no longer exists.");
      return;
    }
    currentSession = snapshot.data();
    updateSessionHeader();
    renderAttendees();
    if (isDelegate && currentSession.status !== "ended") {
      setMessage(elements.sessionMessage, "You’re viewing with the course rep delegate link.");
    }
  }, (error) => {
    displayAccessError(`Could not load session: ${errorMessage(error)}`);
  });

  unsubscribeAttendees = subscribeToSessionAttendance(db, sessionId, async (records) => {
    const version = ++attendeeSnapshotVersion;
    elements.attendeeCount.textContent = `${records.length} ${records.length === 1 ? "attendee" : "attendees"}`;
    try {
      const resolvedRecords = await resolveAttendeeNames(db, records);
      if (currentSessionId !== sessionId || version !== attendeeSnapshotVersion) return;
      attendeeRecords = resolvedRecords;
      renderAttendees();
    } catch (error) {
      if (currentSessionId !== sessionId || version !== attendeeSnapshotVersion) return;
      setMessage(elements.attendeesMessage, `Could not load student details: ${errorMessage(error)}`, "error");
      show(elements.attendeesMessage);
      hide(elements.attendeesTableWrap);
    }
  }, (error) => {
    setMessage(elements.attendeesMessage, `Could not load attendees: ${errorMessage(error)}`, "error");
    show(elements.attendeesMessage);
    hide(elements.attendeesTableWrap);
  });

  unsubscribeLateRequests = onSnapshot(collection(db, "sessions", sessionId, "lateRequests"), (snapshot) => {
    lateRequestRecords = snapshot.docs.map((entry) => ({ id: entry.id, data: entry.data() }));
    renderLateRequests();
  }, (error) => {
    setMessage(elements.lateMessage, `Could not load late requests: ${errorMessage(error)}`, "error");
    show(elements.lateMessage);
  });
}

function stopSessionListeners() {
  attendeeSnapshotVersion += 1;
  if (unsubscribeSession) unsubscribeSession();
  if (unsubscribeAttendees) unsubscribeAttendees();
  if (unsubscribeLateRequests) unsubscribeLateRequests();
  if (sessionExpiryTimer) window.clearTimeout(sessionExpiryTimer);
  unsubscribeSession = null;
  unsubscribeAttendees = null;
  unsubscribeLateRequests = null;
  sessionExpiryTimer = null;
}

function buildLinks(sessionId, token) {
  const studentUrl = new URL("/attend", window.location.origin);
  studentUrl.searchParams.set("session", sessionId);
  const delegateUrl = new URL("/dashboard", window.location.origin);
  delegateUrl.searchParams.set("delegate", sessionId);
  if (token) delegateUrl.searchParams.set("key", token);
  elements.studentLink.value = studentUrl.toString();
  elements.delegateLink.value = token ? delegateUrl.toString() : "";
  elements.delegateLinkPanel.classList.toggle("hidden", !token);
}

async function loadSession(sessionId, token = null) {
  if (!sessionId || !/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) {
    displayAccessError("The session link is incomplete or invalid.");
    return false;
  }
  try {
    let hasValidDelegateToken = false;
    if (token) {
      if (!/^[A-Fa-f0-9]{64}$/.test(token)) {
        displayAccessError("This course rep link is invalid or incomplete.");
        return false;
      }
      const delegateSnapshot = await getDoc(doc(db, "sessions", sessionId, "delegateTokens", token));
      if (!delegateSnapshot.exists() || delegateSnapshot.data().sessionId !== sessionId) {
        displayAccessError("This course rep link is invalid or has expired.");
        return false;
      }
      hasValidDelegateToken = true;
    }

    const sessionSnapshot = await getDoc(doc(db, "sessions", sessionId));
    if (!sessionSnapshot.exists()) {
      displayAccessError("This session was not found or the link has expired.");
      return false;
    }
    const data = sessionSnapshot.data();
    if (!hasValidDelegateToken) {
      if (!currentUser) {
        displayAccessError("You must be the session owner, an administrator, or use its course rep delegate link.");
        return false;
      }
      const isOwner = data.ownerUid === currentUser.uid;
      const adminSnapshot = isOwner ? null : await getDoc(doc(db, "admins", currentUser.uid));
      if (!isOwner && !adminSnapshot?.exists()) {
        displayAccessError("You must be the session owner, an administrator, or use its course rep delegate link.");
        return false;
      }
    }
    isDelegate = hasValidDelegateToken;
    activeDelegateToken = hasValidDelegateToken ? token : null;
    currentSession = data;
    currentSessionId = sessionId;
    buildLinks(sessionId, activeDelegateToken);
    show(elements.sessionPanel);
    startSessionListeners(sessionId);
    return true;
  } catch (error) {
    displayAccessError(`Could not open session: ${errorMessage(error)}`);
    return false;
  }
}

function setLocationMessage(message, kind = "neutral") {
  setMessage(elements.locationStatus, message, kind);
}

function captureLocation() {
  if (!navigator.geolocation) {
    setLocationMessage("This browser does not support GPS location.", "error");
    return;
  }
  elements.captureLocationButton.disabled = true;
  elements.locationButtonLabel.textContent = "Finding location…";
  setLocationMessage("Allow location access in your browser when prompted.");
  navigator.geolocation.getCurrentPosition((position) => {
    capturedLocation = {
      latitude: position.coords.latitude,
      longitude: position.coords.longitude
    };
    elements.locationButtonLabel.textContent = "Location captured";
    setLocationMessage(
      `Coordinates captured (±${Math.round(position.coords.accuracy)} m accuracy).`,
      "success"
    );
    elements.captureLocationButton.disabled = false;
  }, (error) => {
    capturedLocation = null;
    elements.locationButtonLabel.textContent = "Capture current GPS";
    const message = error.code === error.PERMISSION_DENIED
      ? "Location permission was denied. Allow it in your browser settings."
      : error.code === error.POSITION_UNAVAILABLE
        ? "Your current location is unavailable. Try again outdoors."
        : "Location request timed out. Try again.";
    setLocationMessage(message, "error");
    elements.captureLocationButton.disabled = false;
  }, {
    enableHighAccuracy: true,
    timeout: 15000,
    maximumAge: 0
  });
}

async function createSession(event) {
  event.preventDefault();
  const courseCode = elements.courseCode.value.trim().toUpperCase();
  const durationMinutes = Number(elements.duration.value);
  if (!currentUser) {
    setMessage(elements.createMessage, "Sign in before starting a session.", "error");
    return;
  }
  if (!courseCode || courseCode.length > 30 || !Number.isInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > 240) {
    setMessage(elements.createMessage, "Enter a course code and a duration between 1 and 240 minutes.", "error");
    return;
  }
  if (!capturedLocation) {
    setMessage(elements.createMessage, "Capture the classroom GPS location before starting the session.", "error");
    return;
  }

  elements.createButton.disabled = true;
  setMessage(elements.createMessage, "Starting session…");
  const sessionRef = doc(collection(db, "sessions"));
  const now = new Date();
  const closesAt = new Date(now.getTime() + durationMinutes * 60 * 1000);
  const expiresAt = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
  try {
    const newDelegateToken = makeDelegateToken();
    const batch = writeBatch(db);
    batch.set(sessionRef, {
      courseCode,
      durationMinutes,
      location: capturedLocation,
      radiusMeters: 150,
      status: "active",
      ownerUid: currentUser.uid,
      ownerName: currentUser.displayName || currentUser.email || "Lectra user",
      createdAt: serverTimestamp(),
      attendanceClosesAt: Timestamp.fromDate(closesAt),
      expiresAt: Timestamp.fromDate(expiresAt)
    });
    batch.set(doc(db, "sessions", sessionRef.id, "delegateTokens", newDelegateToken), {
      sessionId: sessionRef.id,
      createdAt: serverTimestamp(),
      expiresAt: Timestamp.fromDate(expiresAt)
    });
    await batch.commit();
    setMessage(elements.createMessage, "Session started. Share the student check-in link or trusted delegate link.", "success");
    currentSession = {
      courseCode,
      durationMinutes,
      location: capturedLocation,
      radiusMeters: 150,
      status: "active",
      ownerUid: currentUser.uid,
      createdAt: Timestamp.fromDate(now),
      attendanceClosesAt: Timestamp.fromDate(closesAt),
      expiresAt: Timestamp.fromDate(expiresAt)
    };
    isDelegate = false;
    activeDelegateToken = null;
    buildLinks(sessionRef.id, newDelegateToken);
    show(elements.sessionPanel);
    updateSessionHeader();
    startSessionListeners(sessionRef.id);
    elements.sessionPanel.scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (error) {
    setMessage(elements.createMessage, `Could not start the session: ${errorMessage(error)}`, "error");
  } finally {
    elements.createButton.disabled = false;
  }
}

async function copyLink(input, button, statusElement) {
  try {
    await navigator.clipboard.writeText(input.value);
    button.textContent = "Copied";
    window.setTimeout(() => { button.textContent = "Copy"; }, 1800);
  } catch {
    input.focus();
    input.select();
    setMessage(statusElement, "Clipboard access was blocked. The link is selected; copy it manually.", "error");
  }
}

async function endSession() {
  if (!currentSessionId) return;
  elements.endSessionButton.disabled = true;
  setMessage(elements.sessionMessage, "Ending session…");
  try {
    const batch = writeBatch(db);
    batch.update(doc(db, "sessions", currentSessionId), {
      status: "ended",
      endedAt: serverTimestamp()
    });
    if (activeDelegateToken) {
      batch.set(doc(db, "sessions", currentSessionId, "delegateActions", "current"), {
        sessionId: currentSessionId,
        delegateToken: activeDelegateToken,
        action: "endSession",
        createdAt: serverTimestamp()
      });
    }
    await batch.commit();
    setMessage(elements.sessionMessage, "Session ended. Student check-ins are now closed.", "success");
  } catch (error) {
    setMessage(elements.sessionMessage, `Could not end the session: ${errorMessage(error)}`, "error");
    elements.endSessionButton.disabled = false;
  }
}

function exportAttendance() {
  if (!window.XLSX) {
    setMessage(elements.sessionMessage, "The spreadsheet library did not load. Check your connection and try again.", "error");
    return;
  }
  if (attendeeRecords.length === 0) {
    setMessage(elements.sessionMessage, "There are no attendance records to download yet.");
    return;
  }
  const rows = attendeeRecords.map(({ data }) => {
    const gps = gpsResult(data);
    return {
      "Full name": data.fullName || "",
      "Matric number": data.matric || "",
      "Checked in": formatDate(data.createdAt),
      "Latitude": data.latitude,
      "Longitude": data.longitude,
      "Distance (m)": gps.distance === null ? "" : Math.round(gps.distance),
      "GPS status": gps.label
    };
  });
  const course = (currentSession?.courseCode || "attendance").replace(/[^A-Z0-9_-]+/gi, "_");
  if (elements.exportFormat.value === "csv") {
    const worksheet = window.XLSX.utils.json_to_sheet(rows);
    window.XLSX.writeFile({ SheetNames: ["Attendance"], Sheets: { Attendance: worksheet } }, `${course}-attendance.csv`, { bookType: "csv" });
    return;
  }

  const workbook = window.XLSX.utils.book_new();
  window.XLSX.utils.book_append_sheet(workbook, window.XLSX.utils.json_to_sheet(rows), "Attendance");
  const requests = lateRequestRecords.map(({ data }) => ({
    "Full name": data.fullName || "",
    "Matric number": data.matric || "",
    "Reason": data.reason || "",
    "Requested": formatDate(data.requestedAt),
    "Status": data.status || "pending",
    "Reviewed": formatDate(data.reviewedAt)
  }));
  window.XLSX.utils.book_append_sheet(workbook, window.XLSX.utils.json_to_sheet(requests), "Late exceptions");
  window.XLSX.writeFile(workbook, `${course}-attendance.xlsx`);
}

async function setupSignedInDashboard(user) {
  let adminSnapshot;
  let lecturerSnapshot = null;
  try {
    adminSnapshot = await getDoc(doc(db, "admins", user.uid));
    if (!adminSnapshot.exists()) {
      lecturerSnapshot = await getDoc(doc(db, "lecturers", user.uid));
      if (!lecturerSnapshot.exists() || lecturerSnapshot.data().status !== "active") {
        if (auth.currentUser?.uid === user.uid) window.location.replace("/");
        return;
      }
    }
  } catch (error) {
    displayAccessError(`Could not verify lecturer access: ${errorMessage(error)}`);
    return;
  }

  currentUser = user;
  elements.userName.textContent = user.displayName || user.email || "";
  show(elements.userName);
  show(elements.signOutButton);
  hide(elements.loading);
  show(elements.content);
  show(elements.createCard);
  show(elements.historyCard);
  show(elements.backToHistoryButton);
  hide(elements.adminLink);
  elements.headerContext.textContent = "Attendance workspace";
  subscribeToSessionHistory(user);
  if (auth.currentUser?.uid === user.uid && adminSnapshot.exists()) show(elements.adminLink);
  else hide(elements.adminLink);

  try {
    const profile = await getDoc(doc(db, "users", user.uid));
    const fullName = profile.exists()
      ? profile.data().fullName
      : lecturerSnapshot?.data().name;
    if (fullName) {
      elements.userName.textContent = fullName;
      elements.welcomeCopy.textContent = `Welcome, ${fullName}. Create a location-aware session and follow check-ins live.`;
    }
  } catch (error) {
    setMessage(elements.createMessage, `Could not load your profile: ${errorMessage(error)}`, "error");
  }

  if (delegateSessionId) {
    isDelegate = false;
    elements.headerContext.textContent = "Course rep delegate access";
    elements.welcomeCopy.textContent = "You’re monitoring this attendance session using its course rep delegate link.";
    hide(elements.createCard);
    hide(elements.historyCard);
    hide(elements.backToHistoryButton);
    await loadSession(delegateSessionId, delegateToken);
  }
}

elements.captureLocationButton.addEventListener("click", captureLocation);
elements.createForm.addEventListener("submit", createSession);
elements.attendeesTab.addEventListener("click", () => setTab("attendees"));
elements.lateTab.addEventListener("click", () => setTab("late"));
elements.copyStudentButton.addEventListener("click", () => copyLink(elements.studentLink, elements.copyStudentButton, elements.sessionMessage));
elements.copyDelegateButton.addEventListener("click", () => copyLink(elements.delegateLink, elements.copyDelegateButton, elements.sessionMessage));
elements.endSessionButton.addEventListener("click", endSession);
elements.downloadButton.addEventListener("click", exportAttendance);
elements.backToHistoryButton.addEventListener("click", () => {
  stopSessionListeners();
  currentSessionId = null;
  currentSession = null;
  attendeeRecords = [];
  lateRequestRecords = [];
  hide(elements.sessionPanel);
  show(elements.historyCard);
});
elements.signOutButton.addEventListener("click", async () => {
  try {
    await signOut(auth);
    window.location.assign("/");
  } catch (error) {
    setMessage(elements.sessionMessage, `Could not sign out: ${errorMessage(error)}`, "error");
  }
});

onAuthStateChanged(auth, (user) => {
  if (!user) {
    if (stopIdleTimeout) stopIdleTimeout();
    stopIdleTimeout = null;
    idleTimeoutUid = null;
    if (unsubscribeSessionHistory) {
      unsubscribeSessionHistory();
      unsubscribeSessionHistory = null;
    }
    if (historyStatusTimer) {
      window.clearTimeout(historyStatusTimer);
      historyStatusTimer = null;
    }
    latestHistorySnapshot = null;
    stopHistoryCountSubscriptions();
  } else if (idleTimeoutUid !== user.uid) {
    if (stopIdleTimeout) stopIdleTimeout();
    stopIdleTimeout = startIdleTimeout(auth, user);
    idleTimeoutUid = user.uid;
  }
  if (delegateSessionId) {
    isDelegate = false;
    currentUser = user;
    hide(elements.loading);
    show(elements.content);
    hide(elements.createCard);
    hide(elements.historyCard);
    hide(elements.backToHistoryButton);
    elements.headerContext.textContent = "Course rep delegate access";
    elements.welcomeCopy.textContent = "You’re monitoring this attendance session using its course rep delegate link.";
    if (user) {
      elements.userName.textContent = user.displayName || user.email || "";
      show(elements.userName);
    }
    loadSession(delegateSessionId, delegateToken);
    return;
  }
  if (!user) {
    stopSessionListeners();
    hide(elements.adminLink);
    window.location.replace("/");
    return;
  }
  setupSignedInDashboard(user);
}, (error) => {
  displayAccessError(`Could not verify sign-in state: ${errorMessage(error)}`);
});

elements.attendeeCount.textContent = "0 attendees";
