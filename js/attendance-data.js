import {
  collection,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  query,
  where
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

function mergeAttendanceRecords(legacySnapshot, sessionSnapshot) {
  const records = new Map();
  for (const entry of legacySnapshot.docs) {
    const record = { id: entry.id, data: entry.data() };
    records.set(record.data.matric || record.id, record);
  }
  for (const entry of sessionSnapshot.docs) {
    const record = { id: entry.id, data: entry.data() };
    records.set(record.data.matric || record.id, record);
  }
  return [...records.values()];
}

export async function getSessionAttendance(db, sessionId) {
  const [legacySnapshot, sessionSnapshot] = await Promise.all([
    getDocs(query(collection(db, "attendance"), where("sessionId", "==", sessionId))),
    getDocs(collection(db, "sessions", sessionId, "attendance"))
  ]);
  return mergeAttendanceRecords(legacySnapshot, sessionSnapshot);
}

export function subscribeToSessionAttendance(db, sessionId, onRecords, onError) {
  let legacySnapshot = null;
  let sessionSnapshot = null;
  let failed = false;
  const emit = () => {
    if (!failed && legacySnapshot && sessionSnapshot) {
      onRecords(mergeAttendanceRecords(legacySnapshot, sessionSnapshot));
    }
  };
  const reportError = (error) => {
    failed = true;
    onError(error);
  };
  const stopLegacy = onSnapshot(
    query(collection(db, "attendance"), where("sessionId", "==", sessionId)),
    (snapshot) => {
      legacySnapshot = snapshot;
      emit();
    },
    reportError
  );
  const stopSession = onSnapshot(
    collection(db, "sessions", sessionId, "attendance"),
    (snapshot) => {
      sessionSnapshot = snapshot;
      emit();
    },
    reportError
  );
  return () => {
    stopLegacy();
    stopSession();
  };
}

export async function resolveAttendeeNames(db, records) {
  return Promise.all(records.map(async (record) => {
    const fullName = record.data.fullName;
    if (typeof fullName === "string" && fullName.trim()) return record;

    const matric = record.data.matric;
    if (typeof matric !== "string" || !/^[0-9]{4}\/[0-9]{5}$/.test(matric)) {
      return { ...record, data: { ...record.data, fullName: "" } };
    }

    const studentSnapshot = await getDoc(doc(db, "students", matric.replace("/", "-")));
    const studentName = studentSnapshot.exists() ? studentSnapshot.data().fullName : "";
    return {
      ...record,
      data: { ...record.data, fullName: typeof studentName === "string" ? studentName : "" }
    };
  }));
}
