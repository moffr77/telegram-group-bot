// owner.js
// The one way an owner-only route checks its key.
//
// The key travels in a header and never in a URL: a credential in a query
// string lands in access logs, browser history and any link somebody shares.
// The compare is constant-time so a wrong key cannot be recovered one byte at a
// time from response timing.

export function ownerKeyOk(env, request) {
  const expected = String((env && env.TTS_CHECK_KEY) || "");
  const given = String((request && request.headers.get("x-tts-key")) || "");
  if (!expected || !given) return false;
  const width = Math.max(expected.length, given.length);
  let diff = expected.length ^ given.length;
  for (let i = 0; i < width; i++) {
    diff |= (expected.charCodeAt(i) || 0) ^ (given.charCodeAt(i) || 0);
  }
  return diff === 0;
}

// A probe that can run a real bot command is a staging tool. Production leaves
// SIM_ENABLED unset, so the route answers 404 there.
export function simEnabled(env) {
  return String((env && env.SIM_ENABLED) || "") === "1";
}
