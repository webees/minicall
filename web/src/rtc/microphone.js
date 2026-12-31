export const audioConstraints = {
  audio: {
    echoCancellation: { ideal: true },
    noiseSuppression: { ideal: true },
    autoGainControl: { ideal: true },
    channelCount: { ideal: 1 }
  }
};

const MICROPHONE_RETRY_ERRORS = new Set([
  "OverconstrainedError",
  "ConstraintNotSatisfiedError",
  "NotSupportedError",
  "TypeError",
  "NotReadableError",
  "AbortError"
]);

export function reserveMicrophone(isCurrent) {
  return new Promise((resolve, reject) => {
    navigator.locks.request("mimiim-media", { ifAvailable: true }, lock => {
      if (!lock || !isCurrent()) return resolve(null);
      return new Promise(release => resolve(release));
    }).catch(reject);
  }).catch(error => {
    if (error.name === "SecurityError" || error.name === "NotSupportedError") return () => {};
    throw error;
  });
}

export async function openMicrophone(isCurrent, wechat) {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error("浏览器不支持麦克风");
  for (let attempt = 0; attempt < 3 && isCurrent(); attempt++) {
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia(attempt ? { audio: true } : audioConstraints);
    } catch (error) {
      if (!isCurrent()) return null;
      if (error.name === "NotAllowedError") throw new Error(wechat ? "请允许微信和网页使用麦克风" : "请允许浏览器使用麦克风");
      if (error.name === "NotFoundError") throw new Error("未找到麦克风");
      if (attempt === 2 || !MICROPHONE_RETRY_ERRORS.has(error.name)) {
        throw new Error("麦克风不可用，请检查设备后重试");
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
      continue;
    }
    const [track] = stream.getAudioTracks();
    if (!isCurrent() || !track || track.readyState === "ended") {
      stream.getTracks().forEach((item) => item.stop());
      if (!isCurrent()) return null;
      throw new Error("麦克风不可用");
    }
    track.enabled = false;
    return { stream, track };
  }
  return null;
}
