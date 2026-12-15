import { auth, db } from "./firebase-config.js";
import {
  createUserWithEmailAndPassword,
  deleteUser,
  onAuthStateChanged,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signOut
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  doc,
  getDoc,
  serverTimestamp,
  writeBatch
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

const elements = {
  title: document.querySelector("#auth-title"),
  description: document.querySelector("#auth-description"),
  loginTab: document.querySelector("#show-login-button"),
  signupTab: document.querySelector("#show-signup-button"),
  loginForm: document.querySelector("#login-form"),
  signupForm: document.querySelector("#signup-form"),
  loginButton: document.querySelector("#login-submit-button"),
  loginEmail: document.querySelector("#login-email"),
  resetButton: document.querySelector("#forgot-password-button"),
  signupButton: document.querySelector("#signup-submit-button"),
  timeoutNotice: document.querySelector("#timeout-notice"),
  message: document.querySelector("#auth-message"),
  pendingPanel: document.querySelector("#pending-approval-panel"),
  approvalStatusCopy: document.querySelector("#approval-status-copy"),
  pendingSignOutButton: document.querySelector("#pending-sign-out-button")
};

let signupInProgress = false;
let routingUid = null;
let routingPromise = null;
const timeoutRequested = new URLSearchParams(window.location.search).get("reason") === "timeout";

if (timeoutRequested) elements.timeoutNotice.classList.remove("hidden");

function setMessage(message, kind = "neutral") {
  elements.message.textContent = message;
  elements.message.classList.remove("text-rose-300", "text-emerald-300", "text-slate-400");
  elements.message.classList.add(kind === "error" ? "text-rose-300" : kind === "success" ? "text-emerald-300" : "text-slate-400");
}

function errorMessage(error) {
  const messages = {
    "auth/invalid-credential": "The email or password is incorrect.",
    "auth/email-already-in-use": "An account already exists for this email.",
    "auth/invalid-email": "Enter a valid email address.",
    "auth/weak-password": "Choose a password with at least 6 characters.",
    "auth/too-many-requests": "Too many attempts. Please wait a moment and try again.",
    "permission-denied": "Firestore denied this action. Check the Firebase security rules."
  };
  return messages[error?.code] || error?.message || "Something went wrong. Please try again.";
}

function showMode(mode) {
  const isSignup = mode === "signup";
  elements.pendingPanel.classList.add("hidden");
  elements.loginTab.parentElement.classList.remove("hidden");
  elements.loginButton.disabled = false;
  elements.signupButton.disabled = false;
  elements.title.textContent = isSignup ? "Create your account" : "Welcome back";
  elements.description.textContent = isSignup
    ? "Join Lectra as a lecturer or course representative."
    : "Sign in to manage your course attendance.";
  elements.loginForm.classList.toggle("hidden", isSignup);
  elements.signupForm.classList.toggle("hidden", !isSignup);
  elements.loginTab.setAttribute("aria-selected", String(!isSignup));
  elements.signupTab.setAttribute("aria-selected", String(isSignup));
  elements.loginTab.className = isSignup
    ? "rounded-lg px-3 py-2.5 text-sm font-semibold text-slate-400 transition hover:text-white"
    : "rounded-lg bg-indigo-500 px-3 py-2.5 text-sm font-semibold text-white";
  elements.signupTab.className = isSignup
    ? "rounded-lg bg-indigo-500 px-3 py-2.5 text-sm font-semibold text-white"
    : "rounded-lg px-3 py-2.5 text-sm font-semibold text-slate-400 transition hover:text-white";
  setMessage("");
}

async function handleLogin(event) {
  event.preventDefault();
  const values = new FormData(elements.loginForm);
  elements.loginButton.disabled = true;
  setMessage("Signing in…");
  try {
    const credential = await signInWithEmailAndPassword(
      auth,
      String(values.get("email") || "").trim(),
      String(values.get("password") || "")
    );
    await routeAuthenticatedUser(credential.user);
  } catch (error) {
    setMessage(errorMessage(error), "error");
    elements.loginButton.disabled = false;
  }
}

async function handlePasswordReset() {
  const email = elements.loginEmail.value.trim();
  if (!email) {
    setMessage("Enter your email address above to reset your password.", "error");
    elements.loginEmail.focus();
    return;
  }
  elements.loginEmail.value = email;
  if (!elements.loginEmail.checkValidity()) {
    setMessage("Enter a valid email address to reset your password.", "error");
    elements.loginEmail.focus();
    return;
  }

  elements.resetButton.disabled = true;
  setMessage("Sending password reset email…");
  try {
    await sendPasswordResetEmail(auth, email);
    setMessage(`Password reset email sent to ${email}. Check your inbox.`, "success");
  } catch (error) {
    setMessage(errorMessage(error), "error");
  } finally {
    elements.resetButton.disabled = false;
  }
}

function routeAuthenticatedUser(user) {
  if (routingUid === user.uid && routingPromise) return routingPromise;
  routingUid = user.uid;
  routingPromise = (async () => {
    try {
      const adminSnapshot = await getDoc(doc(db, "admins", user.uid));
      if (auth.currentUser?.uid !== user.uid) return;
      if (adminSnapshot.exists()) {
        window.location.replace("/admin");
        return;
      }

      const lecturerSnapshot = await getDoc(doc(db, "lecturers", user.uid));
      if (auth.currentUser?.uid !== user.uid) return;
      if (lecturerSnapshot.exists() && lecturerSnapshot.data().status === "active") {
        window.location.replace("/dashboard");
        return;
      }

      elements.loginForm.classList.add("hidden");
      elements.signupForm.classList.add("hidden");
      elements.loginTab.parentElement.classList.add("hidden");
      elements.title.textContent = "Account access";
      elements.description.textContent = "Your account cannot access the lecturer dashboard yet.";
      const status = lecturerSnapshot.exists() ? lecturerSnapshot.data().status : "not submitted";
      elements.approvalStatusCopy.textContent = status === "suspended"
        ? "Your lecturer account is suspended. Contact an administrator if you believe this is a mistake."
        : status === "pending"
          ? "Your account is waiting for an administrator to approve access."
          : "Your account is awaiting admin approval. Contact an administrator if you need help.";
      elements.pendingPanel.classList.remove("hidden");
      setMessage("");
    } catch (error) {
      if (auth.currentUser?.uid !== user.uid) return;
      setMessage(`Could not check your account access: ${errorMessage(error)}`, "error");
      elements.loginButton.disabled = false;
    } finally {
      routingUid = null;
      routingPromise = null;
    }
  })();
  return routingPromise;
}

async function handleSignup(event) {
  event.preventDefault();
  const values = new FormData(elements.signupForm);
  const fullName = String(values.get("fullName") || "").trim();
  const email = String(values.get("email") || "").trim();
  const password = String(values.get("password") || "");
  const role = String(values.get("role") || "");
  if (!fullName || fullName.length > 100 || !["lecturer", "courseRep"].includes(role)) {
    setMessage("Enter your full name and choose a valid account type.", "error");
    return;
  }

  elements.signupButton.disabled = true;
  signupInProgress = true;
  setMessage("Creating your account…");
  let credential;
  try {
    credential = await createUserWithEmailAndPassword(auth, email, password);
    const batch = writeBatch(db);
    batch.set(doc(db, "users", credential.user.uid), {
      fullName,
      email: credential.user.email,
      role,
      createdAt: serverTimestamp()
    });
    batch.set(doc(db, "lecturers", credential.user.uid), {
      uid: credential.user.uid,
      name: fullName,
      email: credential.user.email,
      status: "pending",
      createdAt: serverTimestamp()
    });
    await batch.commit();
    signupInProgress = false;
    elements.signupButton.disabled = false;
    await routeAuthenticatedUser(credential.user);
  } catch (error) {
    let message = errorMessage(error);
    if (credential?.user) {
      try {
        await deleteUser(credential.user);
      } catch (cleanupError) {
        message += ` Your account was created but could not be rolled back: ${errorMessage(cleanupError)}`;
      }
    }
    signupInProgress = false;
    setMessage(message, "error");
    elements.signupButton.disabled = false;
  }
}

elements.loginTab.addEventListener("click", () => showMode("login"));
elements.signupTab.addEventListener("click", () => showMode("signup"));
elements.loginForm.addEventListener("submit", handleLogin);
elements.resetButton.addEventListener("click", handlePasswordReset);
elements.signupForm.addEventListener("submit", handleSignup);
elements.pendingSignOutButton.addEventListener("click", async () => {
  elements.pendingSignOutButton.disabled = true;
  try {
    await signOut(auth);
    elements.pendingPanel.classList.add("hidden");
    elements.loginTab.parentElement.classList.remove("hidden");
    elements.loginForm.classList.remove("hidden");
    showMode("login");
  } catch (error) {
    setMessage(errorMessage(error), "error");
  } finally {
    elements.pendingSignOutButton.disabled = false;
  }
});

onAuthStateChanged(auth, (user) => {
  if (user && !user.isAnonymous && !signupInProgress && !timeoutRequested) {
    routeAuthenticatedUser(user);
  }
  if (!user) {
    routingUid = null;
    routingPromise = null;
  }
}, (error) => {
  setMessage(`Could not read sign-in state: ${errorMessage(error)}`, "error");
});
