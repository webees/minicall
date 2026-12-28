import { CROCKFORD, bytesToBase64 } from "../rtc/e2ee.js";

const algorithm = { name: "ECDSA", namedCurve: "P-256" };
const signing = { name: "ECDSA", hash: "SHA-256" };
const encode = text => new TextEncoder().encode(text);
const decode = text => Uint8Array.from(atob(text), char => char.charCodeAt(0));
export const group = value => value?.match(/.{1,4}/g)?.join(" ") || "";
export const normalize = value => value.toUpperCase().replace(/[\s-]/g, "");
export const isFingerprint = value => /^[0-9A-HJKMNP-TV-Z]{51}[0G]$/.test(value);
export const duration = seconds => [Math.floor(seconds / 60), seconds % 60].map(part => String(part).padStart(2, "0")).join(":");

export async function identify(key) {
  const bytes = decode(key);
  const publicKey = await crypto.subtle.importKey("spki", bytes, algorithm, false, ["verify"]);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const bits = [...hash].map(byte => byte.toString(2).padStart(8, "0")).join("") + "0000";
  const fingerprint = bits.match(/.{5}/g).map(chunk => CROCKFORD[parseInt(chunk, 2)]).join("");
  return { key, publicKey, fingerprint, number: fingerprint.slice(0, 16) };
}

export async function generateDevice() {
  const pair = await crypto.subtle.generateKey(algorithm, false, ["sign", "verify"]);
  const key = bytesToBase64(new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey)));
  return { ...await identify(key), privateKey: pair.privateKey };
}

export async function sign(device, text, der = false) {
  const raw = new Uint8Array(await crypto.subtle.sign(signing, device.privateKey, encode(text)));
  if (!der) return bytesToBase64(raw);
  function integer(bytes) {
    const value = bytes.slice(bytes.findIndex(byte => byte !== 0));
    const prefix = value[0] >= 128 ? [0] : [];
    return [2, value.length + prefix.length, ...prefix, ...value];
  }
  const body = [...integer(raw.slice(0, 32)), ...integer(raw.slice(32))];
  return bytesToBase64([48, body.length, ...body]);
}

export function verify(device, text, signature) {
  return crypto.subtle.verify(signing, device.publicKey, decode(signature), encode(text));
}
