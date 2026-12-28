import assert from "node:assert/strict";
import test from "node:test";
import { generateDevice, identify, isFingerprint, sign, verify } from "../../web/src/phone/device.js";

import {
  buildTranscript,
  constantTimeEqual,
  createEcdhKeyPair,
  deriveSessionMaterial,
  exportPublicJwk,
  fingerprintFromSdp,
  generateNonce,
  generateSecret,
  hmacBase64,
  packInvite,
  passwordVerifier,
  sanitizePublicJwk,
  unpackInvite
} from "../../web/src/rtc/e2ee.js";

const SECRET = "A".repeat(26);

test("device identity is non-exportable and verifies only its own exact session", async () => {
  const owner = await generateDevice();
  const peer = await generateDevice();
  assert.equal(owner.privateKey.extractable, false);
  await assert.rejects(crypto.subtle.exportKey("pkcs8", owner.privateKey));
  assert.ok(isFingerprint(owner.fingerprint));
  assert.equal(owner.number.length, 16);
  assert.equal((await identify(owner.key)).fingerprint, owner.fingerprint);
  const text = "example session, caller";
  const signature = await sign(owner, text);
  assert.ok(await verify(owner, text, signature));
  assert.equal(await verify(peer, text, signature), false);
  assert.equal(await verify(owner, "example session, callee", signature), false);
});

test("generated secret uses the expected Crockford Base32 length", () => {
  for (let i = 0; i < 20; i += 1) {
    assert.match(generateSecret(), /^[0-9A-HJKMNP-TV-Z]{26}$/);
  }
});

test("invite packs room and secret into one 30-character Base58 token", () => {
  assert.equal(
    packInvite("00000000", "00000000000000000000000000"),
    "1".repeat(30)
  );
  const room = "ABCDEFGH";
  const secret = SECRET;
  const token = packInvite(room, secret);
  assert.match(token, /^[1-9A-HJ-NP-Za-km-z]{30}$/);
  assert.deepEqual(unpackInvite(token), { room, secret });
  assert.deepEqual(
    unpackInvite(packInvite("ZZZZZZZZ", "Z".repeat(26))),
    { room: "ZZZZZZZZ", secret: "Z".repeat(26) }
  );
});

test("invite rejects invalid or non-canonical tokens", () => {
  assert.throws(() => packInvite("1234567", SECRET));
  assert.throws(() => packInvite("I2345678", SECRET));
  assert.throws(() => packInvite("12345678", `I${SECRET.slice(1)}`));
  assert.throws(() => packInvite("12345678", SECRET.slice(1)));
  assert.throws(() => packInvite("1234567O", SECRET));
  assert.equal(unpackInvite("1".repeat(29)), null);
  assert.equal(unpackInvite("1".repeat(31)), null);
  assert.equal(unpackInvite(`0${"1".repeat(29)}`), null);
  assert.equal(unpackInvite(`I${"1".repeat(29)}`), null);
  assert.equal(unpackInvite("z".repeat(30)), null);
  assert.equal(unpackInvite(`${"1".repeat(29)}!`), null);
});

test("public JWK input is strict and strips undeclared fields", async () => {
  const keyPair = await createEcdhKeyPair();
  assert.equal(keyPair.privateKey.extractable, false);
  const jwk = await exportPublicJwk(keyPair);
  assert.deepEqual(sanitizePublicJwk({ ...jwk, d: "private" }), {
    crv: "P-256",
    kty: "EC",
    x: jwk.x,
    y: jwk.y
  });
  assert.throws(() => sanitizePublicJwk({ ...jwk, crv: "P-384" }));
  assert.throws(() => sanitizePublicJwk({ ...jwk, x: "short" }));
});

test("two peers derive opposite direction and role-separated auth keys", async () => {
  const hostKeys = await createEcdhKeyPair();
  const guestKeys = await createEcdhKeyPair();
  const hostJwk = await exportPublicJwk(hostKeys);
  const guestJwk = await exportPublicJwk(guestKeys);
  const host = await deriveSessionMaterial({
    keyPair: hostKeys,
    peerJwk: guestJwk,
    room: "ABCDEFGH",
    secret: SECRET,
    role: "host"
  });
  const guest = await deriveSessionMaterial({
    keyPair: guestKeys,
    peerJwk: hostJwk,
    room: "ABCDEFGH",
    secret: SECRET,
    role: "guest"
  });
  assert.deepEqual(host.outKey, guest.inKey);
  assert.deepEqual(host.inKey, guest.outKey);
  assert.deepEqual(host.sendAuthKey, guest.verifyAuthKey);
  assert.deepEqual(host.verifyAuthKey, guest.sendAuthKey);
  assert.notDeepEqual(host.sendAuthKey, host.verifyAuthKey);
  assert.notDeepEqual(host.outKey, host.inKey);
});

test("transcript and fingerprint reject malformed input", async () => {
  const keys = await createEcdhKeyPair();
  const jwk = await exportPublicJwk(keys);
  const fingerprint = Array(32).fill("ab").join(":");
  const nonce = generateNonce();
  const transcript = buildTranscript({
    room: "ABCDEFGH",
    sender: "host",
    hostJwk: jwk,
    guestJwk: jwk,
    hostNonce: nonce,
    guestNonce: nonce,
    hostFingerprint: fingerprint,
    guestFingerprint: fingerprint
  });
  assert.match(transcript, /^mimiim-auth-v2\|ABCDEFGH\|host\|/);
  assert.equal(
    fingerprintFromSdp(`a=fingerprint:sha-256 ${fingerprint}\r\n`),
    fingerprint
  );
  assert.equal(
    fingerprintFromSdp(
      `a=fingerprint:sha-256 ${fingerprint}\r\na=fingerprint:sha-256 ${fingerprint}\r\n`
    ),
    fingerprint
  );
  assert.throws(() => fingerprintFromSdp("a=fingerprint:sha-256 ab:cd"));
  assert.throws(() =>
    fingerprintFromSdp(
      `a=fingerprint:sha-256 ${fingerprint}\r\na=fingerprint:sha-256 ${"00:".repeat(31)}00\r\n`
    )
  );
  assert.throws(() =>
    fingerprintFromSdp(`a=fingerprint:sha-1 ${"AB:".repeat(19)}AB\r\n`)
  );
});

test("reflected auth tag does not verify as the peer role", async () => {
  const hostKeys = await createEcdhKeyPair();
  const guestKeys = await createEcdhKeyPair();
  const hostJwk = await exportPublicJwk(hostKeys);
  const guestJwk = await exportPublicJwk(guestKeys);
  const hostNonce = generateNonce();
  const guestNonce = generateNonce();
  const fingerprint = Array(32).fill("ab").join(":");
  const host = await deriveSessionMaterial({
    keyPair: hostKeys,
    peerJwk: guestJwk,
    room: "ABCDEFGH",
    secret: SECRET,
    role: "host"
  });
  const guest = await deriveSessionMaterial({
    keyPair: guestKeys,
    peerJwk: hostJwk,
    room: "ABCDEFGH",
    secret: SECRET,
    role: "guest"
  });
  const transcript = (sender) => buildTranscript({
    room: "ABCDEFGH",
    sender,
    hostJwk,
    guestJwk,
    hostNonce,
    guestNonce,
    hostFingerprint: fingerprint,
    guestFingerprint: fingerprint
  });
  const hostTag = await hmacBase64(host.sendAuthKey, transcript("host"));
  const guestTag = await hmacBase64(guest.sendAuthKey, transcript("guest"));
  const verifiedGuestTag = await hmacBase64(host.verifyAuthKey, transcript("guest"));
  const reflectedHostTag = await hmacBase64(host.verifyAuthKey, transcript("guest"));
  assert.equal(constantTimeEqual(verifiedGuestTag, guestTag), true);
  assert.equal(constantTimeEqual(reflectedHostTag, hostTag), false);
});

test("verifier and constant-time comparison are stable", async () => {
  assert.equal(await passwordVerifier(SECRET), await passwordVerifier(SECRET));
  assert.equal(constantTimeEqual("same", "same"), true);
  assert.equal(constantTimeEqual("same", "diff"), false);
});
