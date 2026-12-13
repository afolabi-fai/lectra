const FACE_API_URL =
  "https://cdn.jsdelivr.net/npm/face-api.js@0.22.2/dist/face-api.min.js";
const MODEL_URL = "https://cdn.jsdelivr.net/gh/justadudewhohacks/face-api.js@0.22.2/weights";
const DESCRIPTOR_LENGTH = 128;
const MATCH_THRESHOLD = 0.56;
const DETECTOR_INPUT_SIZE = 224;
const DETECTOR_SCORE_THRESHOLD = 0.45;

let faceApiPromise;
let modelsPromise;

function loadFaceApi() {
  if (window.faceapi) return Promise.resolve(window.faceapi);
  if (faceApiPromise) return faceApiPromise;

  faceApiPromise = new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = FACE_API_URL;
    script.async = true;
    script.onload = () => {
      if (window.faceapi) resolve(window.faceapi);
      else reject(new Error("face-api.js loaded but did not initialize."));
    };
    script.onerror = () => reject(new Error("Could not load face-api.js."));
    document.head.append(script);
  }).catch((error) => {
    faceApiPromise = null;
    throw error;
  });

  return faceApiPromise;
}

export async function loadFaceModels() {
  if (!modelsPromise) {
    modelsPromise = loadFaceApi()
      .then(async (faceapi) => {
        await Promise.all([
          faceapi.nets.tinyFaceDetector.loadFromUri(MODEL_URL),
          faceapi.nets.faceLandmark68Net.loadFromUri(MODEL_URL),
          faceapi.nets.faceRecognitionNet.loadFromUri(MODEL_URL)
        ]);
        return faceapi;
      })
      .catch((error) => {
        modelsPromise = null;
        throw error;
      });
  }
  return modelsPromise;
}

function pointDistance(first, second) {
  return Math.hypot(first.x - second.x, first.y - second.y);
}

function estimateYaw(landmarks) {
  const points = landmarks.positions;
  const eyeMidpoint = (points[36].x + points[45].x) / 2;
  const eyeWidth = pointDistance(points[36], points[45]);
  if (eyeWidth === 0) throw new Error("Could not read the face landmarks.");
  return (points[30].x - eyeMidpoint) / eyeWidth;
}

function eyeAspectRatio(points) {
  const verticalOne = pointDistance(points[1], points[5]);
  const verticalTwo = pointDistance(points[2], points[4]);
  const horizontal = pointDistance(points[0], points[3]);
  return horizontal === 0 ? 1 : (verticalOne + verticalTwo) / (2 * horizontal);
}

function averageEyeAspectRatio(landmarks) {
  const points = landmarks.positions;
  const leftEye = points.slice(36, 42);
  const rightEye = points.slice(42, 48);
  return (eyeAspectRatio(leftEye) + eyeAspectRatio(rightEye)) / 2;
}

export async function captureFace(video) {
  const faceapi = await loadFaceModels();
  const result = await faceapi
    .detectSingleFace(
      video,
      new faceapi.TinyFaceDetectorOptions({
        inputSize: DETECTOR_INPUT_SIZE,
        scoreThreshold: DETECTOR_SCORE_THRESHOLD
      })
    )
    .withFaceLandmarks()
    .withFaceDescriptor();

  if (!result) {
    throw new Error("No clear face was found. Face the camera in good lighting and try again.");
  }
  if (result.descriptor.length !== DESCRIPTOR_LENGTH) {
    throw new Error("The face model returned an invalid descriptor.");
  }

  return {
    descriptor: Array.from(result.descriptor),
    yaw: estimateYaw(result.landmarks)
  };
}

export function combineDescriptors(descriptors) {
  if (!Array.isArray(descriptors) || descriptors.length === 0) {
    throw new TypeError("At least one face descriptor is required.");
  }
  if (descriptors.some((item) =>
    !Array.isArray(item) ||
    item.length !== DESCRIPTOR_LENGTH ||
    item.some((value) => !Number.isFinite(value))
  )) {
    throw new TypeError("Face descriptors must each contain 128 finite numbers.");
  }

  const average = Array.from({ length: DESCRIPTOR_LENGTH }, (_, index) =>
    descriptors.reduce((sum, item) => sum + item[index], 0) / descriptors.length
  );
  const magnitude = Math.hypot(...average);
  if (magnitude === 0) throw new Error("Could not create a usable face template.");
  return average.map((value) => value / magnitude);
}

export function descriptorDistance(first, second) {
  if (
    !Array.isArray(first) ||
    !Array.isArray(second) ||
    first.length !== DESCRIPTOR_LENGTH ||
    second.length !== DESCRIPTOR_LENGTH ||
    first.some((value) => !Number.isFinite(value)) ||
    second.some((value) => !Number.isFinite(value))
  ) {
    throw new TypeError("Both face descriptors must contain 128 finite numbers.");
  }

  return Math.sqrt(
    first.reduce((sum, value, index) => sum + (value - second[index]) ** 2, 0)
  );
}

export function descriptorsMatch(first, second) {
  return descriptorDistance(first, second) < MATCH_THRESHOLD;
}

export async function verifyLiveness(video, onProgress = () => {}) {
  const faceapi = await loadFaceModels();
  const timeoutMs = 20000;
  const startedAt = Date.now();
  let startingYaw = null;
  let blinkStarted = false;
  let lastDetectionAt = 0;

  return new Promise((resolve, reject) => {
    const check = async () => {
      if (Date.now() - startedAt >= timeoutMs) {
        reject(new Error("Liveness check timed out. Please try again."));
        return;
      }

      try {
        if (Date.now() - lastDetectionAt >= 180) {
          lastDetectionAt = Date.now();
          const result = await faceapi
            .detectSingleFace(
              video,
              new faceapi.TinyFaceDetectorOptions({
                inputSize: DETECTOR_INPUT_SIZE,
                scoreThreshold: DETECTOR_SCORE_THRESHOLD
              })
            )
            .withFaceLandmarks();

          if (result) {
            const yaw = estimateYaw(result.landmarks);
            if (startingYaw === null) startingYaw = yaw;
            if (Math.abs(yaw - startingYaw) >= 0.08) {
              resolve("head turn");
              return;
            }

            const eyeRatio = averageEyeAspectRatio(result.landmarks);
            if (eyeRatio < 0.19) {
              blinkStarted = true;
            } else if (eyeRatio > 0.23) {
              if (blinkStarted) {
                resolve("blink");
                return;
              }
            }
            onProgress("Hold still, then turn your head slightly or blink naturally. This usually takes 1–2 seconds.");
          } else {
            onProgress("Keep your face in view, then turn slightly or blink naturally.");
          }
        }
        window.setTimeout(check, 80);
      } catch (error) {
        reject(error);
      }
    };

    check();
  });
}
