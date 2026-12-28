export const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const INVITE_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const enc = new TextEncoder();
const ROOM_PATTERN = /^[0-9A-HJKMNP-TV-Z]{8}$/;
const SECRET_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/;

export function opusCodecs() {
  const codecs = window.RTCRtpSender?.getCapabilities?.("audio")?.codecs || [];
  return codecs.filter((codec) => codec.mimeType.toLowerCase() === "audio/opus");
}

export function addOpusTrack(peer, stream, attach) {
  const sender = peer.addTrack(stream.getAudioTracks()[0], stream);
  const audio = peer.getTransceivers().find(entry => entry.sender === sender);
  const codecs = opusCodecs();
  if (!audio || !codecs.length) throw new Error("浏览器不支持 Opus 通话");
  audio.setCodecPreferences(codecs);
  if (attach) {
    attach(audio.receiver, "decrypt");
    attach(sender, "encrypt");
  }
  return audio.receiver;
}

export function usesEncodedStreams() {
  return typeof window.RTCRtpScriptTransform !== "function" ||
    !("transform" in RTCRtpSender.prototype && "transform" in RTCRtpReceiver.prototype);
}

export function installTransform(target, worker, legacy, options = { debug: import.meta.env?.VITE_ENABLE_TEST_HOOKS === "1" }) {
  if (legacy) {
    const { readable, writable } = target.createEncodedStreams();
    worker.postMessage({ type: "streams", readable, writable, options }, [readable, writable]);
  } else {
    target.transform = new RTCRtpScriptTransform(worker, options);
  }
}

export function canUseE2ee() {
  try {
    return (
      typeof window !== "undefined" &&
      window.isSecureContext === true &&
      typeof Worker === "function" &&
      (!usesEncodedStreams() || (
        typeof window.RTCRtpSender?.prototype.createEncodedStreams === "function" &&
        typeof window.RTCRtpReceiver?.prototype.createEncodedStreams === "function"
      )) &&
      typeof window.RTCPeerConnection?.prototype.getTransceivers === "function" &&
      typeof window.RTCRtpTransceiver?.prototype.setCodecPreferences === "function" &&
      opusCodecs().length > 0 &&
      Boolean(window.crypto?.subtle)
    );
  } catch {
    return false;
  }
}

export function generateSecret(length = 26) {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => CROCKFORD[byte & 31]).join("");
}

export function generateNonce() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return bytesToBase64(bytes).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function packInvite(room, secret) {
  if (
    typeof room !== "string" || !ROOM_PATTERN.test(room) ||
    typeof secret !== "string" || !SECRET_PATTERN.test(secret)
  ) {
    throw new Error("无效的邀请信息");
  }
  const roomBits = [...room].reduce((bits, character) =>
    (bits << 5n) | BigInt(CROCKFORD.indexOf(character)), 0n);
  const secretBits = [...secret].reduce((bits, character) =>
    (bits << 5n) | BigInt(CROCKFORD.indexOf(character)), 0n);
  let packed = (roomBits << 130n) | secretBits;
  let token = "";
  for (let digit = 0; digit < 30; digit += 1) {
    token = INVITE_ALPHABET[Number(packed % 58n)] + token;
    packed /= 58n;
  }
  return token;
}

export function unpackInvite(token) {
  if (typeof token !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{30}$/.test(token)) {
    return null;
  }
  try {
    const packed = [...token].reduce(
      (value, character) =>
        value * 58n + BigInt(INVITE_ALPHABET.indexOf(character)),
      0n
    );
    if (packed >> 170n) return null;
    const roomBits = (packed >> 130n) & ((1n << 40n) - 1n);
    let room = "";
    for (let shift = 35n; shift >= 0n; shift -= 5n) {
      room += CROCKFORD[Number((roomBits >> shift) & 31n)];
    }
    const secretBits = packed & ((1n << 130n) - 1n);
    let secret = "";
    for (let shift = 125n; shift >= 0n; shift -= 5n) {
      secret += CROCKFORD[Number((secretBits >> shift) & 31n)];
    }
    return packInvite(room, secret) === token ? { room, secret } : null;
  } catch {
    return null;
  }
}

export async function sha256Hex(text) {
  const input = enc.encode(text);
  try {
    const digest = await crypto.subtle.digest("SHA-256", input);
    return [...new Uint8Array(digest)]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
  } finally {
    input.fill(0);
  }
}

export async function passwordVerifier(secret) {
  return sha256Hex(`mimiim-room-v1|${secret}`);
}

export async function createEcdhKeyPair() {
  return crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"]
  );
}

export async function exportPublicJwk(keyPair) {
  return crypto.subtle.exportKey("jwk", keyPair.publicKey);
}

export function publicJwkString(jwk) {
  return JSON.stringify(sanitizePublicJwk(jwk));
}

export function sanitizePublicJwk(jwk) {
  const coordinate = /^[A-Za-z0-9_-]{43}$/;
  if (
    !jwk ||
    jwk.kty !== "EC" ||
    jwk.crv !== "P-256" ||
    !coordinate.test(jwk.x) ||
    !coordinate.test(jwk.y)
  ) {
    throw new Error("无效的公钥");
  }
  return { crv: "P-256", kty: "EC", x: jwk.x, y: jwk.y };
}

export function sanitizeNonce(nonce) {
  if (typeof nonce !== "string" || !/^[A-Za-z0-9_-]{22}$/.test(nonce)) {
    throw new Error("无效的认证随机数");
  }
  return nonce;
}

export async function deriveSessionMaterial({
  keyPair,
  peerJwk,
  room,
  secret,
  role
}) {
  const peerPublic = await crypto.subtle.importKey(
    "jwk",
    sanitizePublicJwk(peerJwk),
    { name: "ECDH", namedCurve: "P-256" },
    false,
    []
  );
  const secretBytes = enc.encode(secret);
  try {
    const shared = new Uint8Array(
      await crypto.subtle.deriveBits(
        { name: "ECDH", public: peerPublic },
        keyPair.privateKey,
        256
      )
    );
    try {
      const session = await hkdf(shared, room, "mimiim-e2ee-v1", 512);
      try {
        const auth = secret === null
          ? await hkdf(shared, room, "mimiim-direct-auth-v1", 512)
          : await hkdf(secretBytes, room, "mimiim-auth-v1", 512);
        try {
          const first = session.slice(0, 32);
          const second = session.slice(32, 64);
          const firstAuth = auth.slice(0, 32);
          const secondAuth = auth.slice(32, 64);
          return {
            outKey: role === "host" ? first : second,
            inKey: role === "host" ? second : first,
            sendAuthKey: role === "host" ? firstAuth : secondAuth,
            verifyAuthKey: role === "host" ? secondAuth : firstAuth
          };
        } finally {
          auth.fill(0);
        }
      } finally {
        session.fill(0);
      }
    } finally {
      shared.fill(0);
    }
  } finally {
    secretBytes.fill(0);
  }
}

async function hkdf(ikm, salt, info, bits) {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, [
    "deriveBits"
  ]);
  const output = await crypto.subtle.deriveBits(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: enc.encode(salt),
      info: enc.encode(info)
    },
    key,
    bits
  );
  return new Uint8Array(output);
}

export async function hmacBase64(rawKey, text) {
  const key = await crypto.subtle.importKey(
    "raw",
    rawKey,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign("HMAC", key, enc.encode(text));
  return bytesToBase64(new Uint8Array(signature));
}

export function buildTranscript({
  room,
  sender,
  hostJwk,
  guestJwk,
  hostNonce,
  guestNonce,
  hostFingerprint,
  guestFingerprint
}) {
  return [
    "mimiim-auth-v2",
    room,
    sender,
    publicJwkString(hostJwk),
    publicJwkString(guestJwk),
    hostNonce,
    guestNonce,
    hostFingerprint,
    guestFingerprint
  ].join("|");
}

export function fingerprintFromSdp(sdp) {
  const values = [];
  for (const line of String(sdp || "").split(/\r?\n/)) {
    if (!line.toLowerCase().startsWith("a=fingerprint:")) {
      continue;
    }
    const match = /^a=fingerprint:(\S+)\s+(\S+)$/i.exec(line.trim());
    if (!match || match[1].toLowerCase() !== "sha-256") {
      throw new Error("不支持的 DTLS 指纹算法");
    }
    const fingerprint = match[2].toLowerCase();
    if (!/^(?:[0-9a-f]{2}:){31}[0-9a-f]{2}$/.test(fingerprint)) {
      throw new Error("无效的 DTLS 指纹");
    }
    values.push(fingerprint);
  }
  if (!values.length) {
    throw new Error("找不到 DTLS 指纹");
  }
  if (values.some((value) => value !== values[0])) {
    throw new Error("DTLS 指纹不一致");
  }
  return values[0];
}

export function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function bytesToBase64(bytes) {
  let binary = "";
  for (const byte of bytes) { binary += String.fromCharCode(byte); }
  return btoa(binary);
}
