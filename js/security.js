const MATRIC_PATTERN = /^\d{4}\/\d{4,6}$/;
const EARTH_RADIUS_METERS = 6_371_000;

export function isValidMatric(matric) {
  return typeof matric === "string" && MATRIC_PATTERN.test(matric);
}

export function sanitizeMatric(matric) {
  if (!isValidMatric(matric)) {
    throw new TypeError("Matric number must use the format 2024/45678.");
  }

  return matric.replace("/", "-");
}

export function haversineDistanceMeters(pointA, pointB) {
  const coordinates = [pointA, pointB];

  for (const point of coordinates) {
    if (
      point === null ||
      typeof point !== "object" ||
      !Number.isFinite(point.latitude) ||
      !Number.isFinite(point.longitude) ||
      point.latitude < -90 ||
      point.latitude > 90 ||
      point.longitude < -180 ||
      point.longitude > 180
    ) {
      throw new TypeError(
        "Each GPS point must have valid numeric latitude and longitude values."
      );
    }
  }

  const toRadians = (degrees) => (degrees * Math.PI) / 180;
  const latitudeDifference = toRadians(pointB.latitude - pointA.latitude);
  const longitudeDifference = toRadians(pointB.longitude - pointA.longitude);
  const latitudeA = toRadians(pointA.latitude);
  const latitudeB = toRadians(pointB.latitude);

  const haversine =
    Math.sin(latitudeDifference / 2) ** 2 +
    Math.cos(latitudeA) *
      Math.cos(latitudeB) *
      Math.sin(longitudeDifference / 2) ** 2;
  const boundedHaversine = Math.min(1, Math.max(0, haversine));

  return (
    2 *
    EARTH_RADIUS_METERS *
    Math.atan2(
      Math.sqrt(boundedHaversine),
      Math.sqrt(1 - boundedHaversine)
    )
  );
}

export function claimDeviceForSession(sessionId, matric) {
  if (typeof sessionId !== "string" || sessionId.length === 0) {
    throw new TypeError("Session ID must be a non-empty string.");
  }

  const sanitizedMatric = sanitizeMatric(matric);
  const storageKey = `lectra:attendance-device-lock:${sessionId}`;
  const existingMatric = window.localStorage.getItem(storageKey);

  if (existingMatric !== null) {
    return existingMatric === sanitizedMatric;
  }

  window.localStorage.setItem(storageKey, sanitizedMatric);
  return true;
}
