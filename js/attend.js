import { auth, db } from "./firebase-config.js";
import {
  haversineDistanceMeters,
  isValidMatric,
  sanitizeMatric
} from "./security.js";
import {
  captureFace,
  combineDescriptors,
  descriptorsMatch,
  loadFaceModels,
  verifyLiveness
} from "./face-engine.js";
import { onAuthStateChanged, signInAnonymously } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  collection,
  doc,
  getDoc,
  serverTimestamp,
  setDoc
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

const elements = {
  loading: document.querySelector("#loading-view"),
  unavailable: document.querySelector("#unavailable-view"),
  unavailableMessage: document.querySelector("#unavailable-message"),
  attendanceView: document.querySelector("#attendance-view"),
  courseCode: document.querySelector("#course-code"),
  sessionDetails: document.querySelector("#session-details"),
  matricForm: document.querySelector("#matric-form"),
  studentMatric: document.querySelector("#student-matric"),
  continueButton: document.querySelector("#continue-button"),
  attendanceMessage: document.querySelector("#attendance-message"),
  confirmation: document.querySelector("#attendance-confirmation"),
  checkInAnotherButton: document.querySelector("#check-in-another-button"),
  enrollmentPanel: document.querySelector("#enrollment-panel"),
  studentName: document.querySelector("#student-name"),
  startEnrollmentButton: document.querySelector("#start-enrollment-button"),
  captureAngleButton: document.querySelector("#capture-angle-button"),
  returningCheckinButton: document.querySelector("#returning-checkin-button"),
  cameraVideo: document.querySelector("#camera-video"),
  cameraPrompt: document.querySelector("#camera-prompt"),
  latePanel: document.querySelector("#late-request-panel"),
  lateForm: document.querySelector("#late-request-form"),
  lateButton: document.querySelector("#late-request-button"),
  lateMessage: document.querySelector("#late-message")
};

const sessionId = new URLSearchParams(window.location.search).get("session");
const enrollmentPrompts = [
  { label: "Capture center view", instruction: "Look straight at the camera." },
  { label: "Capture first side view", instruction: "Turn your head slightly to either side." },
  { label: "Capture opposite side view", instruction: "Turn your head slightly to the opposite side." }
];
let session = null;
let sessionAvailable = false;
let currentMatric = "";
let currentStudent = null;
let enrollmentSamples = [];
let cameraStream = null;
let busy = false;

function formatMatricInput(input) {
  const value = input.value;
  const digits = value.replace(/\D/g, "");
  if (!value.includes("/") && digits.length >= 9) {
    input.value = `${digits.slice(0, 4)}/${digits.slice(4, 10)}`;
  }
}

function setMessage(element, message, kind = "neutral") {
  element.textContent = message;
  element.classList.remove("text-rose-300", "text-emerald-300", "text-slate-400");
  element.classList.add(
    kind === "error" ? "text-rose-300" :
      kind === "success" ? "text-emerald-300" : "text-slate-400"
  );
}

function errorMessage(error) {
  const messages = {
    "permission-denied": "Firestore denied this action. Check the Lectra Firestore rules.",
    "unavailable": "The service is temporarily unavailable. Check your connection and try again.",
    "auth/operation-not-allowed": "Enable anonymous sign-in in Firebase Authentication to use student check-in."
  };
  return messages[error?.code] || error?.message || "Something went wrong. Please try again.";
}

function asDate(value) {
  if (typeof value?.toDate === "function") return value.toDate();
  if (value instanceof Date) return value;
  return null;
}

function showUnavailable(message) {
  elements.loading.classList.add("hidden");
  elements.attendanceView.classList.add("hidden");
  elements.unavailableMessage.textContent = message;
  elements.unavailable.classList.remove("hidden");
}

async function loadSession() {
  if (!sessionId || !/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) {
    showUnavailable("This link does not contain a valid session ID.");
    return;
  }

  try {
    const snapshot = await getDoc(doc(db, "sessions", sessionId));
    if (!snapshot.exists()) {
      showUnavailable("This session was not found or the link has expired.");
      return;
    }

    session = snapshot.data();
    const closesAt = asDate(session.attendanceClosesAt);
    const expiresAt = asDate(session.expiresAt);
    sessionAvailable = session.status === "active"
      && closesAt?.getTime() > Date.now()
      && (!expiresAt || expiresAt.getTime() > Date.now());

    elements.courseCode.textContent = session.courseCode || "Attendance";
    elements.sessionDetails.textContent = sessionAvailable
      ? `Check in before ${new Intl.DateTimeFormat(undefined, {
        dateStyle: "medium",
        timeStyle: "short"
      }).format(closesAt)}. Location must be within ${session.radiusMeters || 150} m.`
      : "This attendance window has closed. You can request a late exception below.";
    elements.continueButton.disabled = !sessionAvailable;
    elements.matricForm.querySelector("input").disabled = !sessionAvailable;
    elements.latePanel.classList.toggle("hidden", sessionAvailable);
    elements.loading.classList.add("hidden");
    elements.attendanceView.classList.remove("hidden");
  } catch (error) {
    showUnavailable(`Could not load this session: ${errorMessage(error)}`);
  }
}

async function ensureCamera() {
  if (cameraStream) return;
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error("This browser does not support camera access. Open this page over HTTPS on a supported browser.");
  }

  cameraStream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { facingMode: "user" }
  });
  elements.cameraVideo.srcObject = cameraStream;
  elements.cameraVideo.classList.remove("hidden");
  await elements.cameraVideo.play();
  await loadFaceModels();
}

function stopCamera() {
  if (cameraStream) {
    cameraStream.getTracks().forEach((track) => track.stop());
    cameraStream = null;
  }
  elements.cameraVideo.srcObject = null;
}

async function handleMatricSubmit(event) {
  event.preventDefault();
  if (!sessionAvailable || busy) return;

  const matric = elements.studentMatric.value.trim();
  if (!isValidMatric(matric)) {
    setMessage(elements.attendanceMessage, "Enter a matric number with 4 digits, a slash, then 4–6 digits (for example 2024/45678).", "error");
    return;
  }

  busy = true;
  elements.continueButton.disabled = true;
  setMessage(elements.attendanceMessage, "Looking up your student record…");
  currentMatric = matric;
  enrollmentSamples = [];
  try {
    const studentSnapshot = await getDoc(doc(db, "students", sanitizeMatric(matric)));
    if (studentSnapshot.exists()) {
      currentStudent = studentSnapshot.data();
      if (!Array.isArray(currentStudent.descriptor) || currentStudent.descriptor.length !== 128) {
        throw new Error("Your saved face template is invalid. Ask the course rep to reset your student record.");
      }
      elements.enrollmentPanel.classList.remove("hidden");
      elements.studentName.closest("label").classList.add("hidden");
      elements.startEnrollmentButton.classList.remove("hidden");
      elements.captureAngleButton.classList.add("hidden");
      elements.returningCheckinButton.classList.remove("hidden");
      setMessage(elements.cameraPrompt, "Your student profile was found. Enable the camera to verify your face.");
      setMessage(elements.attendanceMessage, "Returning student. Continue with face verification.");
    } else {
      currentStudent = null;
      elements.enrollmentPanel.classList.remove("hidden");
      elements.studentName.closest("label").classList.remove("hidden");
      elements.studentName.required = true;
      elements.startEnrollmentButton.classList.remove("hidden");
      elements.captureAngleButton.classList.add("hidden");
      elements.returningCheckinButton.classList.add("hidden");
      setMessage(elements.cameraPrompt, "New student. Your name and three face angles are needed to create a template.");
      setMessage(elements.attendanceMessage, "No student profile found. Set up your face check-in.");
    }
  } catch (error) {
    setMessage(elements.attendanceMessage, `Could not check your student record: ${errorMessage(error)}`, "error");
  } finally {
    busy = false;
    elements.continueButton.disabled = !sessionAvailable;
  }
}

async function handleStartEnrollment() {
  if (busy) return;
  if (!currentStudent && (!elements.studentName.value.trim() || elements.studentName.value.trim().length > 100)) {
    setMessage(elements.cameraPrompt, "Enter your full name (up to 100 characters) before setting up face check-in.", "error");
    elements.studentName.focus();
    return;
  }
  busy = true;
  elements.startEnrollmentButton.disabled = true;
  setMessage(elements.cameraPrompt, "Opening camera and loading face models…");
  try {
    await ensureCamera();
    elements.startEnrollmentButton.classList.add("hidden");
    if (currentStudent) {
      elements.returningCheckinButton.classList.remove("hidden");
      setMessage(elements.cameraPrompt, "Camera ready. Start the liveness and face-match check.");
    } else {
      elements.captureAngleButton.classList.remove("hidden");
      elements.captureAngleButton.textContent = enrollmentPrompts[0].label;
      setMessage(elements.cameraPrompt, enrollmentPrompts[0].instruction);
    }
  } catch (error) {
    setMessage(elements.cameraPrompt, `Could not start the camera: ${errorMessage(error)}`, "error");
    elements.startEnrollmentButton.disabled = false;
  } finally {
    busy = false;
  }
}

async function handleCaptureAngle() {
  if (busy) return;
  busy = true;
  elements.captureAngleButton.disabled = true;
  try {
    if (enrollmentSamples.length < enrollmentPrompts.length) {
      const capture = await captureFace(elements.cameraVideo);
      if (enrollmentSamples.length === 0 && Math.abs(capture.yaw) > 0.18) {
        throw new Error("For the first capture, look straight at the camera.");
      }
      if (enrollmentSamples.length > 0) {
        const previousYaw = enrollmentSamples[enrollmentSamples.length - 1].yaw;
        const difference = capture.yaw - previousYaw;
        const expectedDirection = enrollmentSamples.length === 1
          ? Math.sign(difference)
          : -Math.sign(enrollmentSamples[1].yaw - enrollmentSamples[0].yaw);
        if (Math.abs(difference) < 0.08 || Math.sign(difference) !== expectedDirection) {
          throw new Error("The view needs to be a different angle. Follow the prompt and try again.");
        }
      }

      enrollmentSamples.push(capture);
      if (enrollmentSamples.length < enrollmentPrompts.length) {
        const next = enrollmentPrompts[enrollmentSamples.length];
        elements.captureAngleButton.textContent = next.label;
        setMessage(elements.cameraPrompt, `${enrollmentSamples.length} of 3 captured. ${next.instruction}`, "success");
        return;
      }
    }

    await saveNewStudentAndCheckIn();
  } catch (error) {
    setMessage(elements.cameraPrompt, errorMessage(error), "error");
  } finally {
    elements.captureAngleButton.disabled = false;
    busy = false;
  }
}

async function getCurrentPosition() {
  if (!navigator.geolocation) {
    throw new Error("This browser does not support GPS location.");
  }
  return new Promise((resolve, reject) => {
    navigator.geolocation.getCurrentPosition(resolve, reject, {
      enableHighAccuracy: true,
      timeout: 15000,
      maximumAge: 0
    });
  });
}

async function recordAttendance(descriptor, requireFaceMatch) {
  if (requireFaceMatch && !descriptorsMatch(descriptor, currentStudent.descriptor)) {
    throw new Error("The face did not match the saved student template. Try again in good lighting.");
  }

  setMessage(elements.cameraPrompt, "Checking your current location…");
  const position = await getCurrentPosition();
  const point = {
    latitude: position.coords.latitude,
    longitude: position.coords.longitude
  };
  const distance = haversineDistanceMeters(session.location, point);
  const radius = Number.isFinite(session.radiusMeters) ? session.radiusMeters : 150;
  if (distance > radius) {
    throw new Error(`Your location is about ${Math.round(distance)} m away; check-in is limited to ${radius} m.`);
  }

  const attendanceRef = doc(db, "sessions", sessionId, "attendance", sanitizeMatric(currentMatric));
  try {
    await setDoc(attendanceRef, {
      sessionId,
      matric: currentMatric,
      fullName: currentStudent?.fullName || "",
      latitude: point.latitude,
      longitude: point.longitude,
      createdAt: serverTimestamp()
    });
  } catch (error) {
    if (error?.code === "permission-denied") {
      throw new Error("Check-in was rejected. It may already be recorded, or the session may have just closed.");
    }
    throw error;
  }
  stopCamera();
  setMessage(elements.cameraPrompt, `${Math.round(distance)} m from the classroom.`, "success");
  setMessage(elements.attendanceMessage, "Check-in recorded successfully.", "success");
  elements.enrollmentPanel.classList.add("hidden");
  elements.matricForm.classList.add("hidden");
  elements.confirmation.classList.remove("hidden");
}

function resetForAnotherStudent() {
  stopCamera();
  currentMatric = "";
  currentStudent = null;
  enrollmentSamples = [];
  elements.matricForm.reset();
  elements.studentName.value = "";
  elements.studentName.required = false;
  elements.studentName.closest("label").classList.remove("hidden");
  elements.matricForm.classList.remove("hidden");
  elements.confirmation.classList.add("hidden");
  elements.enrollmentPanel.classList.add("hidden");
  elements.startEnrollmentButton.classList.remove("hidden");
  elements.startEnrollmentButton.disabled = false;
  elements.captureAngleButton.classList.add("hidden");
  elements.captureAngleButton.disabled = false;
  elements.returningCheckinButton.classList.add("hidden");
  elements.returningCheckinButton.disabled = false;
  elements.cameraVideo.classList.add("hidden");
  setMessage(elements.attendanceMessage, "");
  setMessage(elements.cameraPrompt, "");
  elements.studentMatric.disabled = !sessionAvailable;
  elements.continueButton.disabled = !sessionAvailable;
}

async function saveNewStudentAndCheckIn() {
  const fullName = elements.studentName.value.trim();
  if (!fullName || fullName.length > 100) {
    throw new Error("Enter your full name (up to 100 characters) before capturing your face.");
  }

  const descriptor = combineDescriptors(enrollmentSamples.map((sample) => sample.descriptor));
  const studentRef = doc(db, "students", sanitizeMatric(currentMatric));
  await setDoc(studentRef, {
    fullName,
    matric: currentMatric,
    descriptor,
    createdAt: serverTimestamp()
  });
  currentStudent = { fullName, matric: currentMatric, descriptor };
  elements.studentName.required = false;
  elements.captureAngleButton.classList.add("hidden");
  elements.returningCheckinButton.classList.remove("hidden");
  setMessage(elements.cameraPrompt, "Face template saved. Checking GPS before recording attendance…", "success");
  await recordAttendance(descriptor, false);
}

async function handleReturningCheckIn() {
  if (busy || !currentStudent) return;
  busy = true;
  elements.returningCheckinButton.disabled = true;
  setMessage(elements.cameraPrompt, "Loading face models and starting the liveness check…");
  try {
    await ensureCamera();
    const livenessResult = await verifyLiveness(elements.cameraVideo, (message) => {
      setMessage(elements.cameraPrompt, message);
    });
    setMessage(elements.cameraPrompt, `Liveness confirmed by ${livenessResult}. Capturing face…`, "success");
    const capture = await captureFace(elements.cameraVideo);
    await recordAttendance(capture.descriptor, true);
  } catch (error) {
    const locationMessage = error.code === 1
      ? "Location permission was denied. Allow it in your browser settings."
      : error.code === 2
        ? "Your current location is unavailable. Try again outdoors."
        : error.code === 3
          ? "Location request timed out. Try again."
          : errorMessage(error);
    setMessage(elements.cameraPrompt, locationMessage, "error");
  } finally {
    elements.returningCheckinButton.disabled = false;
    busy = false;
  }
}

async function handleLateRequest(event) {
  event.preventDefault();
  if (!sessionId || !session) {
    setMessage(elements.lateMessage, "The session is not available.", "error");
    return;
  }
  const values = new FormData(elements.lateForm);
  const fullName = String(values.get("fullName") || "").trim();
  const matric = String(values.get("matric") || "").trim();
  const reason = String(values.get("reason") || "").trim();
  if (!fullName || fullName.length > 100 || !isValidMatric(matric) || !reason || reason.length > 500) {
    setMessage(elements.lateMessage, "Enter your full name, a valid matric number, and a reason.", "error");
    return;
  }

  elements.lateButton.disabled = true;
  setMessage(elements.lateMessage, "Submitting your request…");
  try {
    await setDoc(doc(collection(db, "sessions", sessionId, "lateRequests")), {
      fullName,
      matric,
      reason,
      requestedAt: serverTimestamp(),
      status: "pending"
    });
    elements.lateForm.reset();
    setMessage(elements.lateMessage, "Your late exception request was sent to the course rep.", "success");
  } catch (error) {
    setMessage(elements.lateMessage, `Could not submit the request: ${errorMessage(error)}`, "error");
  } finally {
    elements.lateButton.disabled = false;
  }
}

elements.matricForm.addEventListener("submit", handleMatricSubmit);
elements.studentMatric.addEventListener("input", () => formatMatricInput(elements.studentMatric));
document.querySelector("#late-matric").addEventListener("input", (event) => formatMatricInput(event.currentTarget));
elements.startEnrollmentButton.addEventListener("click", handleStartEnrollment);
elements.captureAngleButton.addEventListener("click", handleCaptureAngle);
elements.returningCheckinButton.addEventListener("click", handleReturningCheckIn);
elements.checkInAnotherButton.addEventListener("click", resetForAnotherStudent);
elements.lateForm.addEventListener("submit", handleLateRequest);

onAuthStateChanged(auth, async (user) => {
  if (!user) {
    try {
      await signInAnonymously(auth);
    } catch (error) {
      showUnavailable(`Could not start student access: ${errorMessage(error)}`);
    }
    return;
  }
  loadSession();
});

window.addEventListener("pagehide", stopCamera);
