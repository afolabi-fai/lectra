import { doc, getDoc } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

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
