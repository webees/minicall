let counter = 0n;
let highestReceived = -1n;
let received = 0n;
let decrypted = 0;
const boot = performance.now();
let importMs;

const TEST_HOOKS = import.meta.env.VITE_ENABLE_TEST_HOOKS === "1";
const MAX_COUNTER = 2n ** 64n - 1n;
const REPLAY_WINDOW = 256n;

const ready = new Promise((resolve, reject) => {
  self.onmessage = async (event) => {
    if (event.data?.type !== "key") {
      return;
    }
    self.onmessage = null;
    try {
      const { mode, direction } = event.data;
      if (
        !["encrypt", "decrypt"].includes(mode) ||
        ![1, 2].includes(direction)
      ) {
        throw new Error("invalid worker mode");
      }
      const rawKey =
        event.data.key instanceof Uint8Array
          ? event.data.key
          : new Uint8Array(event.data.key);
      let key;
      try {
        const started = performance.now();
        key = await crypto.subtle.importKey("raw", rawKey, "AES-GCM", false, [mode]);
        importMs = performance.now() - started;
      } finally {
        rawKey.fill(0);
      }
      resolve({ key, mode, direction });
    } catch (error) {
      reject(error);
    }
  };
});

function nextNonce(direction) {
  const nonce = new Uint8Array(12);
  const view = new DataView(nonce.buffer);
  view.setUint32(0, direction);
  view.setBigUint64(4, counter);
  if (counter === MAX_COUNTER) {
    throw new Error("nonce exhausted");
  }
  counter += 1n;
  return nonce;
}

function acceptCounter(value) {
  if (value > highestReceived) {
    const advance = value - highestReceived;
    received = advance >= REPLAY_WINDOW
      ? 1n
      : ((received << advance) | 1n) & ((1n << REPLAY_WINDOW) - 1n);
    highestReceived = value;
    return true;
  }
  const age = highestReceived - value;
  if (age >= REPLAY_WINDOW) {
    return false;
  }
  const bit = 1n << age;
  if (received & bit) {
    return false;
  }
  received |= bit;
  return true;
}

self.onrtctransform = event => transformAudio(event.transformer);
self.addEventListener("message", event => {
  if (event.data?.type === "streams") transformAudio(event.data);
});

function transformAudio(transformer) {
  let failures = 0;
  const diagnostic = transformer.options?.measure === true;
  let first = true, lastFrame = 0, maxFrameGapMs = 0;
  const attached = performance.now();
  ready.then(() => {
    self.postMessage({ type: "workerReady", importMs: Math.round(importMs * 100) / 100,
      attachMs: Math.round(attached - boot), readyMs: Math.round(performance.now() - boot) });
  }, () => self.postMessage({ type: "failed" }));
  let count = 0, total = 0, maximum = 0, errors = 0, over20ms = 0;
  const reportDebug = TEST_HOOKS && transformer.options?.debug === true;
  transformer.readable
    .pipeThrough(
      new TransformStream({
        async transform(frame, controller) {
          try {
            const arrival = diagnostic || first ? performance.now() : 0;
            if (diagnostic && lastFrame) maxFrameGapMs = Math.max(maxFrameGapMs, Math.round(arrival - lastFrame));
            lastFrame = arrival;
            if (first && !failures) {
              self.postMessage({ type: "firstInput", afterAttachMs: Math.round(arrival - attached) });
            }
            const { key, mode, direction } = await ready;
            const start = diagnostic || first ? performance.now() : 0;
            const input = new Uint8Array(frame.data);
            if (mode === "encrypt") {
              const nonce = nextNonce(direction);
              const ciphertext = new Uint8Array(
                await crypto.subtle.encrypt(
                  { name: "AES-GCM", iv: nonce, tagLength: 128 },
                  key,
                  input
                )
              );
              const output = new Uint8Array(nonce.length + ciphertext.length);
              output.set(nonce, 0);
              output.set(ciphertext, nonce.length);
              frame.data = output.buffer;
            } else {
              if (
                input.length < 28 ||
                new DataView(input.buffer, input.byteOffset, 4).getUint32(0) !==
                  direction
              ) {
                return;
              }
              const nonce = input.subarray(0, 12);
              const nonceCounter = new DataView(nonce.buffer).getBigUint64(4);
              const plaintext = await crypto.subtle.decrypt(
                { name: "AES-GCM", iv: nonce, tagLength: 128 },
                key,
                input.subarray(12)
              );
              if (!acceptCounter(nonceCounter)) {
                return;
              }
              frame.data = plaintext;
              decrypted += 1;
              if (reportDebug && decrypted % 10 === 0) {
                self.postMessage({ type: "decrypted", count: decrypted });
              }
            }
            failures = 0;
            controller.enqueue(frame);
            if (first && mode === "decrypt") self.postMessage({ type: "audio_ready" });
            if (diagnostic || first) {
              const duration = performance.now() - start;
              if (first) {
                first = false;
                self.postMessage({ type: "firstOutput", firstMs: Math.round(duration * 100) / 100 });
              }
              if (!diagnostic) return;
              total += duration;
              maximum = Math.max(maximum, duration);
              if (duration > 20) over20ms++;
              if (++count % 10 === 0) self.postMessage({ type: "timing", count, errors, over20ms, maxFrameGapMs,
                meanMs: Math.round(100 * total / count) / 100, maxMs: Math.round(100 * maximum) / 100 });
            }
          } catch (error) {
            if (diagnostic) errors++;
            if (++failures >= 50) throw error;
          }
        }
      })
    )
    .pipeTo(transformer.writable)
    .catch(() => self.postMessage({ type: "failed" }));
}
