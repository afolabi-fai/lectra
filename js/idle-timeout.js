import { signOut } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";

const IDLE_TIMEOUT_MS = 20 * 60 * 1000;
const STORAGE_WRITE_INTERVAL_MS = 5000;
const ACTIVITY_EVENTS = ["mousemove", "keydown", "click", "touchstart", "scroll"];

export function startIdleTimeout(auth, user) {
  const storageKey = `lectra:lastActivity:${user.uid}`;
  let lastActivityAt = 0;
  let lastStoredAt = 0;
  let storageAvailable = true;
  let timeoutId = null;
  let stopped = false;

  function readStoredActivity() {
    if (!storageAvailable) return 0;
    try {
      const value = Number(localStorage.getItem(storageKey));
      return Number.isFinite(value) && value > 0 ? value : 0;
    } catch (error) {
      storageAvailable = false;
      console.error("Could not read the idle activity timestamp.", error);
      return 0;
    }
  }

  function storeActivity(timestamp) {
    if (!storageAvailable) return;
    try {
      localStorage.setItem(storageKey, String(timestamp));
    } catch (error) {
      storageAvailable = false;
      console.error("Could not save the idle activity timestamp.", error);
    }
  }

  function clearStoredActivity() {
    if (!storageAvailable) return;
    try {
      localStorage.removeItem(storageKey);
    } catch (error) {
      storageAvailable = false;
      console.error("Could not clear the idle activity timestamp.", error);
    }
  }

  function cleanup() {
    if (stopped) return;
    stopped = true;
    window.clearTimeout(timeoutId);
    ACTIVITY_EVENTS.forEach((eventName) => {
      window.removeEventListener(eventName, handleActivity);
    });
    window.removeEventListener("storage", handleStorage);
    clearStoredActivity();
  }

  async function expireSession() {
    if (stopped) return;
    lastActivityAt = Math.max(lastActivityAt, readStoredActivity());
    if (auth.currentUser?.uid !== user.uid) {
      cleanup();
      return;
    }

    const remaining = IDLE_TIMEOUT_MS - (Date.now() - lastActivityAt);
    if (remaining > 0) {
      timeoutId = window.setTimeout(expireSession, remaining);
      return;
    }

    stopped = true;
    window.clearTimeout(timeoutId);
    ACTIVITY_EVENTS.forEach((eventName) => {
      window.removeEventListener(eventName, handleActivity);
    });
    window.removeEventListener("storage", handleStorage);
    try {
      await signOut(auth);
    } catch (error) {
      console.error("Could not sign out after inactivity.", error);
    } finally {
      clearStoredActivity();
      window.location.replace("./index.html?reason=timeout");
    }
  }

  function scheduleTimeout() {
    if (stopped) return;
    lastActivityAt = Math.max(lastActivityAt, readStoredActivity());
    window.clearTimeout(timeoutId);
    timeoutId = window.setTimeout(
      expireSession,
      Math.max(0, IDLE_TIMEOUT_MS - (Date.now() - lastActivityAt))
    );
  }

  function handleActivity() {
    if (stopped || auth.currentUser?.uid !== user.uid) return;
    const now = Date.now();
    lastActivityAt = now;
    if (now - lastStoredAt >= STORAGE_WRITE_INTERVAL_MS) {
      lastStoredAt = now;
      storeActivity(now);
    }
  }

  function handleStorage(event) {
    if (event.key !== storageKey || stopped) return;
    const timestamp = Number(event.newValue);
    if (Number.isFinite(timestamp) && timestamp > lastActivityAt) {
      lastActivityAt = timestamp;
      lastStoredAt = timestamp;
      scheduleTimeout();
    }
  }

  const storedActivity = readStoredActivity();
  lastActivityAt = storedActivity || Date.now();
  lastStoredAt = storedActivity;
  if (!storedActivity) storeActivity(lastActivityAt);

  ACTIVITY_EVENTS.forEach((eventName) => {
    window.addEventListener(eventName, handleActivity, { passive: true });
  });
  window.addEventListener("storage", handleStorage);
  scheduleTimeout();
  return cleanup;
}
