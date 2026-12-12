import { auth, db } from "./firebase-config.js";
import {
  createUserWithEmailAndPassword,
  deleteUser,
  onAuthStateChanged,
  signInWithEmailAndPassword
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  doc,
  serverTimestamp,
  setDoc
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

const elements = {
  title: document.querySelector("#auth-title"),
  description: document.querySelector("#auth-description"),
  loginTab: document.querySelector("#show-login-button"),
  signupTab: document.querySelector("#show-signup-button"),
  loginForm: document.querySelector("#login-form"),
  signupForm: document.querySelector("#signup-form"),
  loginButton: document.querySelector("#login-submit-button"),
  signupButton: document.querySelector("#signup-submit-button"),
  message: document.querySelector("#auth-message")
};

let signupInProgress = false;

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
    await signInWithEmailAndPassword(
      auth,
      String(values.get("email") || "").trim(),
      String(values.get("password") || "")
    );
    window.location.assign("./dashboard.html");
  } catch (error) {
    setMessage(errorMessage(error), "error");
    elements.loginButton.disabled = false;
  }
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
    await setDoc(doc(db, "users", credential.user.uid), {
      fullName,
      email: credential.user.email,
      role,
      createdAt: serverTimestamp()
    });
    signupInProgress = false;
    window.location.assign("./dashboard.html");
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
elements.signupForm.addEventListener("submit", handleSignup);

onAuthStateChanged(auth, (user) => {
  if (user && !signupInProgress) window.location.replace("./dashboard.html");
}, (error) => {
  setMessage(`Could not read sign-in state: ${errorMessage(error)}`, "error");
});
