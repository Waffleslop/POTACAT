'use strict';
//
// ECHOCAT WebSocket Protocol — schemas of record.
//
// This module is the single source of truth for the message types that
// flow between POTACAT desktop (server) and an ECHOCAT client (browser
// today, native mobile app coming).
//
// Constraints:
//  - Pure JavaScript. No DOM. No Node-only built-ins. Must work in
//    React Native, in the desktop main process, and in a Node CLI.
//  - Tiny: no schema-validation dep. We hand-roll a small validator
//    so the bundle stays small and the wire format stays explicit.
//  - Backward compatible with the existing browser ECHOCAT, which
//    pre-dates this module and does not send a `hello`.
//
// See docs/echocat-protocol.md for the human-readable catalog.
//

/** Current protocol major version. Bump when the wire format breaks. */
const PROTOCOL_VERSION = 1;

/**
 * WebSocket close codes. Application range is 4000-4999.
 *  - 4001 unsupported version: peer is too far ahead/behind to talk.
 *  - 4002 bad handshake: malformed `hello`.
 *  - 4003 auth failed terminally: stop reconnecting (client decides).
 *  - 4004 auth revoked: the operator revoked this device's pairing while
 *    it was connected. Preceded by a `revoked` message. Don't reconnect —
 *    the device token is gone; a reconnect would only hit a terminal
 *    auth-fail (the server can no longer distinguish revoked from
 *    never-paired once the record is deleted).
 *  - 4005 pass ended: the Guest Pass this socket rode expired, was revoked
 *    or was ended by the owner. Preceded by a `pass-ended` message, but the
 *    close alone means the same when it wins the race. Don't reconnect —
 *    a guest who wants back in redeems again.
 * Mirror of mobile's src/protocol/echocatProtocol.ts — keep in sync.
 */
const CLOSE_CODES = Object.freeze({
  PROTOCOL_VERSION_UNSUPPORTED: 4001,
  HANDSHAKE_INVALID: 4002,
  AUTH_FAILED_TERMINAL: 4003,
  AUTH_REVOKED: 4004,
  PASS_ENDED: 4005,
});

/**
 * Direction enum.
 *  - s2c: server → client only
 *  - c2s: client → server only
 *  - both: either direction
 */
const Dir = Object.freeze({ S2C: 's2c', C2S: 'c2s', BOTH: 'both' });

/**
 * Field-shape primitives the validator understands. Keep this small —
 * we want explicit shapes, not a general-purpose JSON schema.
 *  - 'string' | 'number' | 'integer' | 'boolean' | 'object' | 'array'
 *  - 'any' for fields whose shape is too dynamic to be worth pinning
 *  - { oneOf: [...] } for enum-of-strings
 *
 * `required: true` is the default. Set to `false` for optional fields.
 */

// Field shorthand used below to keep the registry readable.
const f = {
  string: { type: 'string' },
  optString: { type: 'string', required: false },
  number: { type: 'number' },
  optNumber: { type: 'number', required: false },
  integer: { type: 'integer' },
  optInteger: { type: 'integer', required: false },
  boolean: { type: 'boolean' },
  optBoolean: { type: 'boolean', required: false },
  array: { type: 'array' },
  optArray: { type: 'array', required: false },
  object: { type: 'object' },
  optObject: { type: 'object', required: false },
  any: { type: 'any', required: false },
  oneOf: (values) => ({ type: 'oneOf', values, required: true }),
  optOneOf: (values) => ({ type: 'oneOf', values, required: false }),
};

/**
 * Message registry.
 *
 * Keyed by `type` field. Each entry declares:
 *   - dir: which direction(s) it flows
 *   - fields: declared field shapes (extra fields allowed but undocumented)
 *   - feature: tag used by the catalog doc
 *
 * NOT every existing message has a fully-typed schema — many older
 * messages use `_` (any-bag) so the v1 cutover is non-breaking. Tighten
 * fields incrementally as features are touched.
 */
const MESSAGES = Object.freeze({
  // ─── Handshake / connection ─────────────────────────────────────────
  hello: {
    dir: Dir.BOTH,
    feature: 'handshake',
    fields: {
      protocolVersion: f.integer,
      // Server-side fields
      serverVersion: f.optString,
      capabilities: f.optArray,
      // Active rig model on the shack ("Flex 8600M", "FTDX10", "IC-7300", …).
      // Lets POTACAT desktop clients in the Remote Radios panel distinguish
      // between multiple paired shacks. Empty string when no rig configured.
      rigModel: f.optString,
      // The desktop's wall clock (epoch ms) at send time, so a client can run
      // its FT8 period bar on the desktop's clock, not its own (LZ3AW 2026-10-16).
      now: f.optNumber,
      // Client-side fields
      clientVersion: f.optString,
      clientPlatform: f.optString,
      // #941 (2026-11-22): a random secret made once per client (ECHOCAT Web:
      // per page, kept in sessionStorage), 22-64 characters [A-Za-z0-9_-].
      // A new connection with the same id, authenticated the same way, while
      // the old connection still holds PTT: the shack unkeys and closes the
      // old one at once instead of waiting about 45 s for the heartbeat.
      // Optional: a client without it behaves as before. Never echoed or logged.
      pttClientId: f.optString,
    },
  },
  'auth-mode': { dir: Dir.S2C, feature: 'handshake', fields: { mode: f.string } },
  auth: { dir: Dir.C2S, feature: 'handshake', fields: { token: f.optString, callsign: f.optString, password: f.optString } },
  // auth-ok carries the bulk of the initial state (settings, feature flags, alt hosts).
  // expiresAt/accountLinked/trusted describe the paired-device row that just authenticated:
  //   - expiresAt: epoch ms when the deviceToken expires, or null/undefined for no-expiry
  //     (trusted devices, account-linked devices). Client uses this to drive the T-14d
  //     re-pair nudge and the "expires in N days" badge in Remote Radios.
  //   - accountLinked: pair came in via Cloud-account attestation (Path 1 in the
  //     desktop-to-desktop plan). Never expires; cloud-revocable.
  //   - trusted: shack operator manually flagged this device as their own. Never expires.
  // For the legacy single-shared-token path and Guest Pass auth, these are absent.
  // tsHost/cloudHost/tsCertPublic/fingerprint are the shack's CURRENT alternate
  // dials + trust info, refreshed on every connect — a client paired cloud-only
  // should ADOPT tsHost from here instead of considering the pairing frozen
  // (LZ3AW 2026-08-03: these were sent since v1.8.5 but unregistered, so the
  // mobile mirror never knew they existed — the tx-meter lesson again).
  //   - tsCertPublic: true = the served cert is a Tailscale-issued LE cert that
  //     validates publicly; dial tsHost with standard TLS, no pin. Absent/false
  //     = self-signed → pin `fingerprint`.
  //   - fingerprint: SHA-256 (colon-hex) of the cert this server is presenting
  //   - spki: SHA-256 (lower-hex, no colons) of the cert's SubjectPublicKeyInfo
  //     DER — stable across cert reissues now that the keypair persists
  //     (cert-pin Phase 2a); changes only on a genuine key reset. Clients that
  //     learn it survive cert rotation without the fingerprint heal dance.
  //     NOW — also the recovery path for a rotated/renewed cert without re-pairing.
  'auth-ok': { dir: Dir.S2C, feature: 'handshake', fields: { cloud: f.optObject, settings: f.optObject, expiresAt: f.optNumber, accountLinked: f.optBoolean, trusted: f.optBoolean, tsHost: f.optString, cloudHost: f.optString, tsCertPublic: f.optBoolean, fingerprint: f.optString, spki: f.optString, colorblindMode: f.optBoolean, cwAvailable: f.optBoolean, cwPaddleAvailable: f.optBoolean, cwPaddleReason: f.optString, vfoLocked: f.optBoolean, stationCallsign: f.optString, audioHeldBy: f.any, passGuest: f.optObject, passSession: f.optObject } },
  // The shack's Cloud state, as auth-ok's `cloud` (capability cloud-state, ECHOCAT ask 2026-11-21):
  // pushed to owner devices when it changes, never to a Guest Pass session.
  'cloud-state': { dir: Dir.S2C, feature: 'handshake', fields: { signedIn: f.boolean, access: f.oneOf(['trial', 'paid', 'none']), trialEndsAt: f.optString, tunnel: f.oneOf(['on', 'off']) } },
  // Mid-session update of the same alternate-dial info auth-ok carries —
  // pushed whenever tsHost/cloudHost actually change (operator signs into
  // Tailscale, Cloud Tunnel comes up/down) so a connected client learns the
  // new dial without reconnecting. Sent since v1.8.5; registered 2026-08-03.
  'alt-hosts': { dir: Dir.S2C, feature: 'handshake', fields: { tsHost: f.optString, cloudHost: f.optString, tsCertPublic: f.optBoolean, fingerprint: f.optString, spki: f.optString } },
  // code 'rig_in_use' + by 'guest' | 'owner': another holder has the rig (Guest Pass hopping).
  'auth-fail': { dir: Dir.S2C, feature: 'handshake', fields: { reason: f.string, code: f.optString, by: f.optString } },
  // Who took the rig: byPlatform / byVersion from its hello, byHost its address
  // (cf-connecting-ip over the Cloud Tunnel), byName (2026-11-26) the guest's
  // callsign, the paired device's name or "this computer"; absent when unknown.
  kicked: { dir: Dir.S2C, feature: 'handshake', fields: { reason: f.string, byPlatform: f.optString, byVersion: f.optString, byHost: f.optString, byName: f.optString } },
  // More than one device at a time (shack setting echocatMultiClient,
  // desktop-to-desktop Phase C). Presence: every connected device, which one
  // holds PTT, and which row is the receiver itself. A guest row (guest:
  // true) also carries passCode and call, in owner devices' copies only
  // (2026-11-22, lib/clients-list.js). Rows are free-form (f.array).
  'clients-list': { dir: Dir.S2C, feature: 'handshake', fields: { clients: f.array, multi: f.optBoolean } },
  // Another connected device just did something (tune, mode, rig, FT8, CW, SSTV).
  'client-action': { dir: Dir.S2C, feature: 'handshake', fields: { by: f.object, action: f.string, freqKhz: f.optString, mode: f.optString, rigId: f.optString } },
  // A PTT press refused because another device is transmitting.
  // kind: 'freedv' when PTT is refused because FreeDV cannot transmit yet (by is then absent).
  'ptt-refused': { dir: Dir.S2C, feature: 'ptt', fields: { by: f.optObject, message: f.string, kind: f.optString } },
  // The audio link moved to another device (the bridge has one peer).
  'audio-moved': { dir: Dir.S2C, feature: 'audio', fields: { by: f.object, message: f.string } },
  // The operator revoked this device's pairing while it was connected.
  // Sent immediately before close(4004 AUTH_REVOKED). Unlike `kicked`
  // (another device took over — reconnecting later is fine), revoked
  // means the device token no longer exists: drop to the paired-out
  // state and don't auto-reconnect.
  revoked: { dir: Dir.S2C, feature: 'handshake', fields: { reason: f.string } },
  ping: { dir: Dir.C2S, feature: 'handshake', fields: { ts: f.optNumber } },
  pong: { dir: Dir.S2C, feature: 'handshake', fields: { ts: f.optNumber } },

  // ─── Spots / sources ────────────────────────────────────────────────
  spots: { dir: Dir.S2C, feature: 'spots', fields: { data: f.array } },
  // Desktop-to-desktop (remote-desktop-plan, Phase 1). Same payload as
  // `spots` (full merged array); a distinct type so a desktop client can
  // tell a throttled refresh from the initial auth-ok push. RemoteClient
  // already handles it (lib/remote-client.js) — this registry entry makes
  // it encodable/validatable too (it was handled-but-unregistered).
  'spots:update': { dir: Dir.S2C, feature: 'spots', fields: { data: f.array } },
  sources: { dir: Dir.S2C, feature: 'spots', fields: { data: f.object } },
  'set-sources': { dir: Dir.C2S, feature: 'spots', fields: { sources: f.object } },
  // echo-filters `data` carries the client's own roaming filter prefs PLUS
  // `muteRules` ([{continent:'AS', band:'40m'}] — desktop-owned per-band
  // region mutes, merged in at send; N7BBQ 2026-08-03). Clients apply
  // muteRules in their spot filter and MUST display active rules.
  'echo-filters': { dir: Dir.S2C, feature: 'spots', fields: { data: f.object } },
  'set-echo-filters': { dir: Dir.C2S, feature: 'spots', fields: { filters: f.object } },
  // Full-list replace of the mute rules from a client editor; desktop
  // sanitizes and echoes the accepted set inside the next echo-filters push.
  'set-spot-mute-rules': { dir: Dir.C2S, feature: 'spots', fields: { rules: f.array } },
  // Hidden and skipped spots, one desktop-owned list (capability 'spot-hides'):
  // full state on hydrate and after every change from any surface. hides =
  // { CALL: { key: expiresAt|null } }, key '*' | whole kHz | 'band:<label>',
  // null = forever. skips = ["CALL	frequency"], memory only, cleared at 0000Z.
  // hide-spot without expiresAt = forever; unhide-spot without key = every key
  // of the call. potacat-app docs/desktop-handoffs/spot-hides-sync-contract.md.
  'spot-hides': { dir: Dir.S2C, feature: 'spots', fields: { hides: f.object, skips: f.array } },
  'hide-spot': { dir: Dir.C2S, feature: 'spots', fields: { call: f.string, key: f.string, expiresAt: f.optNumber } },
  'unhide-spot': { dir: Dir.C2S, feature: 'spots', fields: { call: f.string, key: f.optString } },
  'skip-spot': { dir: Dir.C2S, feature: 'spots', fields: { call: f.string, frequency: f.string, skipped: f.boolean } },
  'worked-parks': { dir: Dir.S2C, feature: 'spots', fields: { refs: f.array } },
  // chunk/totalChunks/total are optional so the single-frame path still
  // validates; capable clients advertise 'chunked-worked-qsos' and accumulate
  // until the last chunk (same shape as all-qsos). Without chunking an
  // oversized history is SKIPPED, and a client with no worked history cannot
  // mark worked spots at all.
  'worked-qsos': { dir: Dir.S2C, feature: 'spots', fields: { entries: f.array, chunk: f.optNumber, totalChunks: f.optNumber, total: f.optNumber } },
  // ─── Special events (13 Colonies, ARRL 250, …) ──────────────────────
  // Catalog + subscriptions + merged per-event checklist progress ride the
  // settings blob (availableEvents / eventSubscriptions inside settings-update /
  // auth-ok). eventAnnouncements (2026-12-15) rides the same blob: the feed's
  // announce blocks in their window, plain text (lib/event-announce.js).
  // A counter event with a target adds autoJoin and `meter` to its catalog and
  // subscription rows (lib/event-meter.js; docs/echocat-protocol.md).
  // These two are the phone→desktop mutations. set-event-progress
  // manually checks/unchecks a checklist station for QSOs logged off-app.
  // Phone-initiated event-catalog refetch ("re-crawl") — the desktop polls
  // potacat.com/events/active.json every 4 h; this forces the fetch NOW so a
  // just-published event (WRTC went live 5 min before its contest) reaches
  // the shack without waiting out the cycle. Ack means "refetch started";
  // the updated catalog arrives via the normal settings-update broadcast
  // (availableEvents / contestCatalogExtras). Desktop rate-limits to one
  // per 10 s — extra taps are silently dropped.
  'refresh-events': { dir: Dir.C2S, feature: 'spots' },
  'refresh-events-ack': { dir: Dir.S2C, feature: 'spots' },
  'set-event-subscription': { dir: Dir.C2S, feature: 'spots', fields: { eventId: f.string, tracking: f.optBoolean, mutedPhone: f.optBoolean, mutedDesktop: f.optBoolean } },
  'set-event-progress': { dir: Dir.C2S, feature: 'spots', fields: { eventId: f.string, itemId: f.string, worked: f.boolean } },
  // Desktop-to-desktop (remote-desktop-plan, Phase 1). Watchlist flows BOTH
  // ways and is last-write-wins: a laptop client edits its watchlist, the
  // shack adopts it and re-broadcasts so any other display stays in sync.
  // The colon-namespaced names match the plan's cross-repo contract table.
  'watchlist:sync': { dir: Dir.BOTH, feature: 'spots', fields: { callsigns: f.array, groups: f.optArray } },

  // ─── Rig control / VFO ──────────────────────────────────────────────
  status: { dir: Dir.S2C, feature: 'rig' },
  // tune: phone sends `freqKhz` as a STRING (server parses it as a float
  // kHz value). Earlier the schema lied and declared `frequency: number` —
  // fixed when the mobile-app dev hit it. Optional `bearing` rotates an
  // antenna rotor for the spot's bearing. (Gap 5, 2026-05-03.)
  // channelId (#308): a Channels tap names its channel; one with the radio's memory number is recalled instead of tuned.
  // pickSideband (#445): a band button or typed frequency with no mode; in voice SSB the shack takes the band's sideband (LSB below 10 MHz, USB above and on 60 m).
  tune: { dir: Dir.C2S, feature: 'rig', fields: { freqKhz: f.string, mode: f.optString, bearing: f.optNumber, channelId: f.optString, pickSideband: f.optBoolean, sstv: f.optBoolean } },
  'tune-blocked': { dir: Dir.S2C, feature: 'rig', fields: { reason: f.string } },
  // A voice transmission put out 0 W with no ALC: the radio got no audio
  // (lib/voice-tx-check.js). Once per rig and kind per session. Not a refusal.
  'voice-tx-hint': { dir: Dir.S2C, feature: 'rig', fields: { key: f.string, text: f.string } },
  // Another shack is on the account's Cloud address too, or took it over
  // (lib/tunnel-claim.js). kind: 'shared' | 'superseded'. Never shown under a
  // "Tune blocked" heading: it is about the address, not the radio.
  'cloud-shack-notice': { dir: Dir.S2C, feature: 'cloud', fields: { kind: f.string, text: f.string } },
  // The Guest Pass this socket rode has ended (expired / revoked / owner_override /
  // disconnected / superseded); CLOSE_CODES.PASS_ENDED follows. Unregistered until
  // 2026-10-27, so phones dropped it as unparseable (echocat session).
  'pass-ended': { dir: Dir.S2C, feature: 'misc', fields: { reason: f.optString, code: f.optString } },
  // A message the shack will not act on for THIS client. reason 'guest-pass':
  // the type (or rig-control action, as 'rig-control:<action>') is outside
  // what a Guest Pass may do (lib/guest-pass-authority.js). `of` names it,
  // `text` is the one wording to show, reqId echoes the request's when it
  // carried one.
  'refused': { dir: Dir.S2C, feature: 'misc', fields: { reason: f.string, of: f.string, text: f.optString, reqId: f.optString } },
  // Guest Pass hopping and take-over (Casey 2026-10-27; potacat-app
  // docs/desktop-handoffs/guest-pass-hopping.md). A guest leaves on purpose
  // (pass-leave → pass-left, then the shack closes; the pass stays valid). An
  // owner device that connected while a guest held the rig (auth-ok.passGuest)
  // takes it back with pass-take-over → pass-take-over-ok; the guest gets
  // pass-paused, and pass-resumed when the owner hands it back. A waiting owner
  // device whose guest's session ended gets pass-guest-gone and operates.
  'pass-leave': { dir: Dir.C2S, feature: 'misc' },
  'pass-left': { dir: Dir.S2C, feature: 'misc' },
  'pass-take-over': { dir: Dir.C2S, feature: 'misc' },
  'pass-take-over-ok': { dir: Dir.S2C, feature: 'misc' },
  'pass-paused': { dir: Dir.S2C, feature: 'misc', fields: { by: f.optString, at: f.optString } },
  'pass-resumed': { dir: Dir.S2C, feature: 'misc', fields: { settings: f.optObject, stationCallsign: f.optString } },
  'pass-guest-gone': { dir: Dir.S2C, feature: 'misc', fields: { reason: f.optString } },
  // Guest Pass states (cap 'pass-state', #541 step 2; lib/pass-state.js): the
  // guest's state and its reason, on connect and on every change. state:
  // on-air | waiting | reconnecting | over; only over ends the pass. pass-claim
  // moves the radio to this device from the same guest's other device (granted
  // only while waiting / other-device; refused = the current pass-state again).
  'pass-state': { dir: Dir.S2C, feature: 'misc', fields: { state: f.string, reason: f.string, endsAt: f.optString, takeAt: f.optString, message: f.optString, device: f.optString } },
  'pass-claim': { dir: Dir.C2S, feature: 'misc' },
  // "Lend my rig" (cap 'owner-presence'): an owner device says whether it is
  // operating; only an operating one keeps a guest off the rig. A guest who
  // takes the rig moves owner devices to waiting with pass-guest-waiting.
  'owner-presence': { dir: Dir.C2S, feature: 'misc', fields: { operating: f.boolean } },
  'pass-guest-waiting': { dir: Dir.S2C, feature: 'misc', fields: { callsign: f.optString, passCode: f.optString, endsAt: f.optString, connected: f.optBoolean, lastActiveAt: f.optNumber } },
  'set-mode': { dir: Dir.C2S, feature: 'rig', fields: { mode: f.string } },
  'set-vfo': { dir: Dir.C2S, feature: 'rig', fields: { vfo: f.string } },
  'swap-vfo': { dir: Dir.C2S, feature: 'rig' },
  // A paired client removing ITS OWN pairing (the device's "Remove" button),
  // so the shack's My devices list does not keep a row nobody holds. Only the
  // pairing that authenticated this socket; a Guest Pass / shared token has
  // none and is ignored. (Desktop-to-desktop A6, 2026-10-21.)
  'unpair-self': { dir: Dir.C2S, feature: 'auth' },
  'set-filter': { dir: Dir.C2S, feature: 'rig', fields: { width: f.number } },
  'filter-step': { dir: Dir.C2S, feature: 'rig', fields: { dir: f.string } },
  'set-rfgain': { dir: Dir.C2S, feature: 'rig', fields: { value: f.number } },
  'set-txpower': { dir: Dir.C2S, feature: 'rig', fields: { value: f.number } },
  'set-nb': { dir: Dir.C2S, feature: 'rig', fields: { on: f.boolean } },
  'set-atu': { dir: Dir.C2S, feature: 'rig', fields: { on: f.boolean } },
  // A momentary tuner cycle (the desktop VFO window's ATU button). set-atu is
  // the enable TOGGLE; this one tunes. Same dispatcher as the desktop button
  // (applyRigControl 'atu-tune'); rig-control {data:{action:'atu-tune'}} is
  // the older spelling and keeps working. iPhone Duo VFO pane, 2026-10-26.
  // ownPowerAsk / ownPowerOk / rigId (2026-11-24): see tune-own-power-ask.
  'atu-tune': { dir: Dir.C2S, feature: 'rig', fields: { ownPowerAsk: f.optBoolean, ownPowerOk: f.optBoolean, rigId: f.optString } },
  // The shack will not key an RF-sense tune at the radio's own power (a radio
  // POTACAT cannot set the power of: FT-817/818/857/897, IC-706MKII/G, DXLab
  // Commander, lib/tx-power-control.js) until its owner has agreed once. Sent
  // to a device whose atu-tune said ownPowerAsk:true; the device shows text
  // with the two labels and, on Tune now, sends atu-tune {ownPowerOk:true,
  // rigId}. A device that did not say ownPowerAsk gets tune-blocked instead.
  'tune-own-power-ask': { dir: Dir.S2C, feature: 'rig', fields: { rigId: f.string, rigName: f.optString, title: f.string, text: f.string, tuneLabel: f.string, cancelLabel: f.string } },
  // The SWR guard's card (the desktop VFO window's vfo-swr-guard-state):
  // hydrated at connect, pushed on every trip and clear. swr is the ratio that
  // tripped it (null when not tripped). Capability 'swr-guard-state'.
  'swr-guard-state': { dir: Dir.S2C, feature: 'rig', fields: { tripped: f.boolean, message: f.optString, swr: f.any, limit: f.optNumber, band: f.optString, atuFailed: f.optBoolean } },
  // Override = re-enable TX now, as the desktop card's button does. A Guest
  // Pass is refused (swr-guard-refused) and sent the true state again.
  'swr-guard-override': { dir: Dir.C2S, feature: 'rig' },
  'swr-guard-refused': { dir: Dir.S2C, feature: 'rig', fields: { reason: f.optString } },
  // The activator card for the frequency the radio is on: the same ops list
  // the desktop VFO window draws (vfo-tuned-spot), {ops: []} when off every
  // spot. image is the QRZ photo URL, or absent. Hydrated at connect, sent on
  // change. Capability 'tuned-spot'.
  'tuned-spot': { dir: Dir.S2C, feature: 'rig', fields: { ops: f.array } },
  // Both handlers destructure `value` — the registry said `on` for months, so
  // a client following the registry was silently ignored (found during the
  // LZ3AW VFO work, 2026-08-03). Registry now matches the shipped handlers.
  // These toggle the spot-tune SETTINGS (use ATU / use split on spot tunes);
  // live rig split is `rig-control {action:'set-split', value}`.
  'set-enable-atu': { dir: Dir.C2S, feature: 'rig', fields: { value: f.boolean } },
  'set-enable-split': { dir: Dir.C2S, feature: 'rig', fields: { value: f.boolean } },
  'set-cw-xit': { dir: Dir.C2S, feature: 'rig', fields: { value: f.number } }, // value, as remote-server reads it (ECHOCAT 2026-11-22: the row said hz)
  'set-cw-filter': { dir: Dir.C2S, feature: 'rig', fields: { width: f.number } },
  'set-ssb-filter': { dir: Dir.C2S, feature: 'rig', fields: { width: f.number } },
  'set-digital-filter': { dir: Dir.C2S, feature: 'rig', fields: { width: f.number } },
  'set-tune-click': { dir: Dir.C2S, feature: 'rig', fields: { mode: f.string } },
  'set-scan-dwell': { dir: Dir.C2S, feature: 'rig', fields: { seconds: f.number } },
  'set-max-age': { dir: Dir.C2S, feature: 'rig', fields: { minutes: f.number } },
  'set-dist-unit': { dir: Dir.C2S, feature: 'rig', fields: { unit: f.string } },
  'set-refresh-interval': { dir: Dir.C2S, feature: 'rig', fields: { seconds: f.number } },
  'scan-step': { dir: Dir.C2S, feature: 'rig', fields: { action: f.string } },
  // Desktop-to-desktop (remote-desktop-plan, Phase 1). The legacy `scan-step`
  // only nudges; a remote client needs the shack to PUSH scan state and to
  // start/stop/skip the scan. scan:control is the command, scan:state the
  // pushed status. Colon-namespaced to match the plan's contract table.
  'scan:control': { dir: Dir.C2S, feature: 'rig', fields: { action: f.oneOf(['start', 'stop', 'skip', 'unskip']), spotId: f.optString } },
  'scan:state': { dir: Dir.S2C, feature: 'rig', fields: { running: f.boolean, currentRef: f.optString, dwellRemaining: f.optNumber, skip: f.optArray } },
  // scan on/off STATE SYNC between desktop and mobile (scan-state-sync-desktop).
  // These are the canonical scan-sync messages mobile shipped against — both
  // Dir.BOTH so either side announces its own engine's on/off and can ask the
  // peer to stop. NOTE: the `scan:*` (colon) pair just above is vestigial —
  // registered but wired nowhere — superseded by these. Kept tolerant: the
  // registry throws on shape mismatch, so `scanning` stays boolean / `action`
  // string. Gated like other rig C2S (authenticated active client; not
  // owner-only — same posture as tune/ptt today). (Casey 2026-06-16)
  'scan-state': { dir: Dir.BOTH, feature: 'rig', fields: { scanning: f.boolean } },
  // #37 (scan-remote-v1): a phone's start may carry ITS scan for the desktop to run:
  // filters {bands, modes, regions, sources, newOnly, hideWorked, sort}, dwellSec, fromFreqKhz.
  'scan-control': { dir: Dir.BOTH, feature: 'rig', fields: { action: f.string, filters: f.optObject, dwellSec: f.optNumber, fromFreqKhz: f.optNumber } },
  // Canonical shape: {type:'rig-control', data:{action:'set-split', value:true}}
  // — the demux reads msg.data.action (top-level action accepted as a
  // fallback since 2026-08-03, but nest under data; the first handoff doc
  // got this wrong and the mobile dev caught it against the shipped senders).
  'rig-control': { dir: Dir.C2S, feature: 'rig', fields: { data: f.optObject } },
  'rig-blocked': { dir: Dir.S2C, feature: 'rig', fields: { reason: f.string, retry: f.optBoolean } },
  rigs: { dir: Dir.S2C, feature: 'rig', fields: { data: f.array, activeRigId: f.optString } },
  'switch-rig': { dir: Dir.C2S, feature: 'rig', fields: { rigId: f.string } },
  'tgxl-select-antenna': { dir: Dir.C2S, feature: 'rig', fields: { antenna: f.optString } },
  'toggle-rotor': { dir: Dir.C2S, feature: 'rig' },
  'vfo-set-lock': { dir: Dir.C2S, feature: 'rig', fields: { locked: f.boolean } },
  'vfo-lock-state': { dir: Dir.S2C, feature: 'rig', fields: { locked: f.boolean } },
  'vfo-profiles': { dir: Dir.BOTH, feature: 'rig', fields: { profiles: f.optArray } },
  'vfo-profiles-update': { dir: Dir.C2S, feature: 'rig', fields: { profiles: f.array } },
  // Payload is the WHOLE profile object (name/freqKhz/mode/filterWidth),
  // NOT an id — the desktop handler (main.js on('apply-vfo-profile'))
  // reads `msg.profile` and tunes to it; there are no stable profile ids
  // (identity is list position). The old `{ id: f.string }` was stale
  // metadata: validate() only runs on `hello` here so it never bit the
  // desktop, but the mobile mirror validates every outbound C2S via
  // encode(), where a required-but-absent `id` made a valid apply throw.
  // Keep in sync with mobile src/protocol/echocatProtocol.ts. (K3SBP.)
  'apply-vfo-profile': { dir: Dir.C2S, feature: 'rig', fields: { profile: f.object } },
  // Rig presets (lib/rig-presets.js, 2026-10-21): named TX power / RF gain /
  // AF gain sets for the ACTIVE rig. S2C carries the list, the family →
  // preset map, the rig id and which levels this radio takes
  // ({txpower, rfgain, afgain}); a tap sends the id; an edited list comes
  // back whole (new presets without rigId are stamped with the active rig).
  // Guest Pass: both C2S refused with rig-presets-refused. Capability 'rig-presets'.
  // 2026-10-24: a preset holds any of FIELDS (lib/rig-presets.js — levels, RX
  // filter width, NB/NR/ANF/comp/VOX/preamp/att switches, AGC); `rules` are
  // band + mode-family triggers, first match wins, byMode the fallback.
  'rig-presets': { dir: Dir.S2C, feature: 'rig', fields: { presets: f.array, byMode: f.object, rules: f.optArray, ruleTexts: f.optArray, rigId: f.optString, caps: f.optObject, bands: f.optArray, fields: f.optArray } },
  'apply-rig-preset': { dir: Dir.C2S, feature: 'rig', fields: { id: f.string } },
  'rig-presets-update': { dir: Dir.C2S, feature: 'rig', fields: { presets: f.array, byMode: f.optObject, rules: f.optArray } },
  'rig-presets-refused': { dir: Dir.S2C, feature: 'rig', fields: { reason: f.optString } },

  // Worked-states / countries map tints (lib/worked-overlay.js, 2026-10-23,
  // docs/worked-states-countries-plan.md). S2C worked-overlay: the shack's
  // switches (`show`), its scope and dial band/mode, and the STATUS
  // ('worked' | 'confirmed') of every US state / Canadian province and every
  // DXCC entity under that scope — only the worked ones, so a few KB; a
  // device has no roster and draws these over the polygons it fetches from
  // GET /geo/worked-overlay.json. Hydrated at connect, pushed on every change
  // (F6/F7/F8 on any surface, a logged QSO, a band or mode change). C2S
  // worked-overlay-set flips the shared switches (Guest Pass refused with
  // worked-overlay-refused). Capability 'worked-overlay'.
  'worked-overlay': { dir: Dir.S2C, feature: 'spots', fields: { show: f.object, scope: f.string, band: f.optString, mode: f.optString, confirmedOnly: f.optBoolean, states: f.object, countries: f.object, counts: f.optObject } },
  'worked-overlay-set': { dir: Dir.C2S, feature: 'spots', fields: { states: f.optBoolean, countries: f.optBoolean, prefixes: f.optBoolean, scope: f.optString, confirmedOnly: f.optBoolean } },
  'worked-overlay-refused': { dir: Dir.S2C, feature: 'spots', fields: { reason: f.optString } },
  // Sent to every client when a preset is applied, by a tap on any device or
  // by the shack on a mode change: `why` is the log wording ("mode changed to
  // USB-D", "digital engine started") or 'tap'. Same capability ('rig-presets').
  'rig-preset-applied': { dir: Dir.S2C, feature: 'rig', fields: { id: f.optString, name: f.string, text: f.optString, skipped: f.optArray, why: f.optString } },
  // Winlink email (docs/winlink-integration-plan.md, capability 'winlink').
  // The SHACK holds the mailbox, the Winlink account and the radio session
  // (Pat runs there); the phone composes, reads and presses Send/Receive.
  // Owner-only: a Guest Pass gets winlink-refused for every C2S and no
  // hydration. State/mailbox/session go to every owner device; replies
  // (message, attachment, gateways, result) to the device that asked.
  'winlink-state': { dir: Dir.S2C, feature: 'winlink', fields: {
    enabled: f.boolean, patReady: f.boolean, patError: f.optString, mycall: f.optString,
    hasPassword: f.optBoolean, noticeAccepted: f.optBoolean, noticeText: f.optString,
    mode: f.optString, modes: f.optArray, unread: f.optInteger, counts: f.optObject,
    session: f.optObject, autoCheck: f.optObject, lastGateway: f.any,
    // {needed, ready, capture, playback, rigName}: the radio's sound devices for ARDOP/packet,
    // picked automatically on the shack when it can tell.
    audio: f.optObject, ardopBw: f.optInteger, wf: f.optObject,
    // Pat runs on first use: false = not started yet (any winlink-* request starts it), not an error.
    patStarted: f.optBoolean,
    // {at, ok, text} of the last finished session; kept across a shack restart.
    lastSession: f.any,
    // #254: the operator's favorite gateways [{call, mode, dialKhz, khz, url, band, savedAt, lastGoodAt}],
    // plus, for a gateway typed in (#585, capability 'winlink-mine'), mine, note, via and bw;
    // message templates [{id, name, to, cc, subject, body}], how long the last propagation
    // ranking took per mode {mode: ms}, and whether the ranking is on.
    favourites: f.optArray, templates: f.optArray, predictMs: f.optObject, predictionOn: f.optBoolean,
    // The address book: contacts [{id, name, address, kind 'winlink'|'email', note, lastUsedAt}], groups [{id, name, members[]}].
    contacts: f.optArray, contactGroups: f.optArray,
    // {grid, lat, lon, km}: the centre of the station's grid and how far off it can be (Position report).
    position: f.any,
    // #475 (capability mail-folders-v2): the Deleted folder empties itself after this many days; 0 = never.
    // counts then also carries `deleted`.
    deletedDays: f.optInteger,
    // Capability 'winlink-catalog': {count, readAt, requestedAt, pendingKind, unreadable, offerMid, picksAt}. A client asks for the
    // catalog again (winlink-catalog-get) when any of them changes; requestedAt > 0 = a LIST request is pending.
    catalog: f.optObject } },
  // messages = the newest 500, no bodies; total = how many the folder holds.
  'winlink-mailbox': { dir: Dir.S2C, feature: 'winlink', fields: { box: f.string, messages: f.array, total: f.optInteger, reqId: f.optString } },
  'winlink-message': { dir: Dir.S2C, feature: 'winlink', fields: { box: f.string, mid: f.string, message: f.object, reqId: f.optString } },
  'winlink-attachment': { dir: Dir.S2C, feature: 'winlink', fields: { box: f.string, mid: f.string, name: f.string, size: f.integer, dataBase64: f.string, reqId: f.optString } },
  'winlink-gateways': { dir: Dir.S2C, feature: 'winlink', fields: { mode: f.string, band: f.optString, list: f.array, predicted: f.optBoolean, note: f.optString, leftOut: f.optNumber, reqId: f.optString } },
  // Gateway history (#254): one row per gateway, mode and dial called, newest
  // first, read from Pat's event log: { call, mode, dialKhz, band, tries, good,
  // lastAt, lastGoodAt, lastResult, lastOk, saved }.
  'winlink-history': { dir: Dir.S2C, feature: 'winlink', fields: { gateways: f.array, reqId: f.optString } },
  // How a session ended is worded on the shack, once, for every surface
  // (lib/winlink-outcome.js, #425). session.error (state 'error') and
  // session.text (state 'done') are whole sentences to show as they are: what
  // happened, what moved, what to do next. Never Pat's reply ("HTTP 500",
  // "Session failure", JSON). session.errorKind adds 'dropped' (the link came
  // up, then ended before the exchange finished) and 'not-connected' to
  // 'login-failed' | 'no-answer' | 'transport-down' | 'rig-refused' | 'stopped'
  // | 'vara-*' | 'failed'. session.outcome = { kind, word, title, detail, next,
  // retry } is the same sentence in its parts (word = "Link dropped" | "No
  // answer" | "Not connected" | "Stopped" | "Failed" | "Finished"; retry =
  // trying the same gateway again is a sensible next step). The text may gain
  // its Outbox sentence a moment after the session ends, in a second push.
  // The automatic retry after a dropped link (#425, additive): an ended
  // session's outcome may also carry retryState ('counting' | 'waiting-clear'
  // | 'starting' | 'cancelled' | 'skipped'), retryInS (seconds left while
  // 'counting', else 0) and retryText (the sentence to show as it is, e.g.
  // "Trying KY4RY again in 20 s." / "Not retried: the channel stayed busy.").
  // While retryState is 'counting' or 'waiting-clear', show Cancel and Try now
  // (C2S winlink-retry) instead of Try again. Pushed once a second while it
  // counts. session.autoRetry = this session IS the automatic retry (it is
  // never retried again); session.origin = who started it.
  'winlink-session': { dir: Dir.S2C, feature: 'winlink', fields: { session: f.object } },
  'winlink-result': { dir: Dir.S2C, feature: 'winlink', fields: { op: f.string, ok: f.boolean, error: f.optString, reqId: f.optString } },
  'winlink-refused': { dir: Dir.S2C, feature: 'winlink', fields: { reason: f.string, reqId: f.optString } },
  'winlink-list': { dir: Dir.C2S, feature: 'winlink', fields: { box: f.string, reqId: f.optString } },
  'winlink-read': { dir: Dir.C2S, feature: 'winlink', fields: { box: f.string, mid: f.string, reqId: f.optString } },
  'winlink-attachment-get': { dir: Dir.C2S, feature: 'winlink', fields: { box: f.string, mid: f.string, name: f.string, reqId: f.optString } },
  // A shack with capability mail-folders-v2 (#475) moves the message to the Deleted folder
  // (box 'deleted'); in box 'deleted' it removes it for good. An older shack removes it for good.
  'winlink-delete': { dir: Dir.C2S, feature: 'winlink', fields: { box: f.string, mid: f.string, reqId: f.optString } },
  // #462 / #475 (capability mail-folders-v2): move one message. in|sent -> archive;
  // archive -> in|sent; in|out|sent|archive -> deleted (= winlink-delete); deleted -> in|out|sent|archive
  // (Restore; to '' = the folder it was deleted from). Reply winlink-result {op: 'move'};
  // the folders are pushed again. A shack without it drops the type.
  'winlink-move': { dir: Dir.C2S, feature: 'winlink', fields: { box: f.string, mid: f.string, to: f.optString, reqId: f.optString } },
  'winlink-compose': { dir: Dir.C2S, feature: 'winlink', fields: { to: f.string, cc: f.optString, subject: f.string, body: f.optString, p2p: f.optBoolean, attachments: f.optArray, reqId: f.optString } },
  // url = the gateway row's own `url` from winlink-gateways (carries its bandwidth); checked against gateway + mode on the shack.
  'winlink-connect': { dir: Dir.C2S, feature: 'winlink', fields: { mode: f.string, gateway: f.optString, dialKhz: f.optNumber, url: f.optString, reqId: f.optString } },
  'winlink-abort': { dir: Dir.C2S, feature: 'winlink', fields: { reqId: f.optString } },
  // The automatic retry's buttons (#425): op 'cancel' | 'now'. Reply winlink-result {op: 'retry'}.
  // A shack without it drops the type; nothing waits on the reply.
  'winlink-retry': { dir: Dir.C2S, feature: 'winlink', fields: { op: f.string, reqId: f.optString } },
  // A gateway was picked: tune there now so the shack's scope / the mail window's waterfall shows it.
  // gateway (#585): the picked call, so the shack can find a gateway the operator typed in (its saved entry decides the reach rule).
  'winlink-qsy': { dir: Dir.C2S, feature: 'winlink', fields: { dialKhz: f.number, mode: f.optString, gateway: f.optString, reqId: f.optString } },
  // The waterfall: a device subscribes with winlink-watch {on} and the shack
  // pushes winlink-spectrum at ~10/s — 128 bins over 0–3000 Hz (0 = noise
  // floor, 255 = +50 dB), the modem's band as fractions lo/hi with its label,
  // and the Busy/Clear verdict decided on the shack (busy + peakDb). Sent
  // only to subscribed owner devices; dropped, never queued, on a slow link.
  // inputDb / inputHot (#669, optional): the modem's receive input level, peak
  // held 0.5 s, whole dBFS, hot at or above -3 dBFS (lib/winlink-wf-audio.js
  // wireInput); inputDb null = no audio, show nothing. Older shacks omit both.
  // badge (#1096, optional): {state, text, title, source} = lib/winlink-spectrum.js
  // busyBadge, the mail window's own badge; source 'modem' while Pat's
  // busy-channel prompt is pending ("Busy (modem)"), else 'detector'. busy and
  // peakDb stay the detector's. Older shacks omit it: show busy as before.
  'winlink-watch': { dir: Dir.C2S, feature: 'winlink', fields: { on: f.boolean } },
  // A device that picked a gateway (winlink-qsy) is leaving its Mail tab: put the dial back (no-op if nothing moved or a session runs).
  'winlink-qsy-restore': { dir: Dir.C2S, feature: 'winlink', fields: { reqId: f.optString } },
  // This device's Mail tab is open (true) or closed (false); sent again after
  // each auth-ok while it is open, and a closed socket counts as closed
  // (hello capability 'winlink-mail-view'). While any Mail view is open the
  // radio stays on the gateway after a session. No reply.
  'winlink-mail-view': { dir: Dir.C2S, feature: 'winlink', fields: { open: f.boolean } },
  // The Winlink account from a device (hello capability 'winlink-account'):
  // check → sign in (set-password) or create (register) → the Mail tab
  // un-gates on the winlink-state push that follows. The password is never
  // sent back on any message. Replies: winlink-account / winlink-recovery-email
  // to the asker, else winlink-result {op: 'account-check' | 'set-password' |
  // 'register' | 'recovery-email'}.
  'winlink-account-check': { dir: Dir.C2S, feature: 'winlink', fields: { reqId: f.optString } },
  'winlink-set-password': { dir: Dir.C2S, feature: 'winlink', fields: { password: f.string, reqId: f.optString } },
  'winlink-register': { dir: Dir.C2S, feature: 'winlink', fields: { password: f.string, recoveryEmail: f.optString, reqId: f.optString } },
  'winlink-recovery-email-get': { dir: Dir.C2S, feature: 'winlink', fields: { reqId: f.optString } },
  'winlink-recovery-email-set': { dir: Dir.C2S, feature: 'winlink', fields: { email: f.string, reqId: f.optString } },
  'winlink-account': { dir: Dir.S2C, feature: 'winlink', fields: { callsign: f.string, exists: f.boolean, reqId: f.optString } },
  'winlink-recovery-email': { dir: Dir.S2C, feature: 'winlink', fields: { email: f.string, reqId: f.optString } },
  'winlink-spectrum': { dir: Dir.S2C, feature: 'winlink', fields: { bins: f.array, busy: f.boolean, peakDb: f.optNumber, lo: f.number, hi: f.number, label: f.optString, inputDb: f.optNumber, inputHot: f.optBoolean, badge: f.optObject } },
  'winlink-prompt': { dir: Dir.C2S, feature: 'winlink', fields: { id: f.string, value: f.string } },
  'winlink-gateways-get': { dir: Dir.C2S, feature: 'winlink', fields: { mode: f.string, band: f.optString, reqId: f.optString } },
  'winlink-history-get': { dir: Dir.C2S, feature: 'winlink', fields: { reqId: f.optString } },
  // My gateways (#254): op 'add' | 'remove' | 'edit' (#585). Reply winlink-result {op: 'favourite'};
  // the list itself rides winlink-state.favourites. #585 Add a gateway: mine, note (60 chars),
  // via (packet digipeaters, 0 to 2), bw (ARDOP Hz); was {call, mode, dialKhz} names the entry 'edit' replaces.
  // A shack that checks and keeps these lists capability 'winlink-mine' (phase 4); an older one drops
  // them and saves a plain favourite. A Mine entry: call with -SSID 0-15, dial kHz, note <= 60 chars,
  // capped at 40 per profile (lib/winlink-my-gateways.js, lib/winlink-favourites.js MAX_MINE).
  'winlink-favourite': { dir: Dir.C2S, feature: 'winlink', fields: { op: f.string, call: f.string, mode: f.string, dialKhz: f.number, url: f.optString, mine: f.optBoolean, note: f.optString, via: f.optArray, bw: f.optNumber, was: f.optObject, reqId: f.optString } },
  // Message templates: op 'save' (new, or the one with id) | 'delete' {id}.
  // Reply winlink-result {op: 'template'}; the list rides winlink-state.templates.
  // Address book: op 'save' (new, or the one with id) | 'delete' {id}. Reply winlink-result {op: 'contact' | 'contact-group'}.
  'winlink-contact': { dir: Dir.C2S, feature: 'winlink', fields: { op: f.string, id: f.optString, name: f.optString, address: f.optString, note: f.optString, reqId: f.optString } },
  'winlink-contact-group': { dir: Dir.C2S, feature: 'winlink', fields: { op: f.string, id: f.optString, name: f.optString, members: f.optArray, reqId: f.optString } },
  // The POTA spot prefill (the desktop form's source). A shack without it drops the type; the phone times out and builds the line itself.
  'winlink-pota-spot-get': { dir: Dir.C2S, feature: 'winlink', fields: { reqId: f.optString } },
  'winlink-pota-spot': { dir: Dir.S2C, feature: 'winlink', fields: { to: f.string, subject: f.string, call: f.optString, parks: f.array, freqKhz: f.optNumber, mode: f.optString, comment: f.optString, body: f.string, missing: f.array, hint: f.optString, reqId: f.optString } },
  'winlink-template': { dir: Dir.C2S, feature: 'winlink', fields: { op: f.string, id: f.optString, name: f.optString, to: f.optString, cc: f.optString, subject: f.optString, body: f.optString, reqId: f.optString } },
  'winlink-posreport': { dir: Dir.C2S, feature: 'winlink', fields: { lat: f.optNumber, lon: f.optNumber, comment: f.optString, reqId: f.optString } },
  // Winlink catalog requests (hello capability 'winlink-catalog'; desktop docs/winlink-catalog.md).
  // The shack holds the full catalog (read from a LIST reply in its Inbox), the operator's picks and
  // the pending LIST request; the starter list and every rule are lib/winlink-catalog.js, which a
  // client carries itself. get -> winlink-catalog. request {ids} queues the request messages (at most
  // 10 IDs each, To INQUIRY, Subject REQUEST) and request-list queues LIST; both -> winlink-catalog-queued
  // {ok, error?, queued: the IDs now in the Outbox, messages: how many messages, already?: a LIST request
  // was pending so none was added, picks?}. star {id, on} -> winlink-result {op: 'catalog-star'}.
  // Nothing here connects: the next Send / Receive carries the request.
  'winlink-catalog-get': { dir: Dir.C2S, feature: 'winlink', fields: { reqId: f.optString } },
  'winlink-catalog-request': { dir: Dir.C2S, feature: 'winlink', fields: { ids: f.array, reqId: f.optString } },
  // again: "Request again", allowed once the first request has gone out (never while it is still in the Outbox).
  'winlink-catalog-request-list': { dir: Dir.C2S, feature: 'winlink', fields: { again: f.optBoolean, reqId: f.optString } },
  // A catalog message nobody asked for is offered (winlink-catalog.offer), never taken: use true = "Use it",
  // false = "No thanks". Reply winlink-result {op: 'catalog-offer'}; the change follows in winlink-state.catalog.
  'winlink-catalog-offer': { dir: Dir.C2S, feature: 'winlink', fields: { use: f.boolean, reqId: f.optString } },
  'winlink-catalog-star': { dir: Dir.C2S, feature: 'winlink', fields: { id: f.string, on: f.boolean, reqId: f.optString } },
  // items [{category, id, subject, size|null}] = the full catalog, [] while there is only the starter list;
  // picks {starred: [ids], recent: [ids]}; pending = a LIST request is waited for. To the asker only.
  'winlink-catalog': { dir: Dir.S2C, feature: 'winlink', fields: { ok: f.boolean, items: f.array, count: f.optInteger, modified: f.optString, sourceDate: f.optString, readAt: f.optNumber, pending: f.optBoolean, pendingKind: f.optString, requestedAt: f.optNumber, unreadable: f.optBoolean, offer: f.any, picks: f.optObject, reqId: f.optString } },
  'winlink-catalog-queued': { dir: Dir.S2C, feature: 'winlink', fields: { ok: f.boolean, error: f.optString, queued: f.optArray, messages: f.optInteger, already: f.optBoolean, text: f.optString, busy: f.optBoolean, over: f.optInteger, picks: f.optObject, reqId: f.optString } },
  'winlink-accept-notice': { dir: Dir.C2S, feature: 'winlink', fields: { reqId: f.optString } },
  'winlink-set-mode': { dir: Dir.C2S, feature: 'winlink', fields: { mode: f.string } },
  'settings-update': { dir: Dir.S2C, feature: 'rig', fields: { settings: f.object } },
  'save-settings': { dir: Dir.C2S, feature: 'rig', fields: { settings: f.object } },

  // ─── PTT / WebRTC signaling ─────────────────────────────────────────
  ptt: { dir: Dir.C2S, feature: 'ptt', fields: { state: f.boolean } },
  estop: { dir: Dir.C2S, feature: 'ptt' },
  'ptt-timeout': { dir: Dir.S2C, feature: 'ptt' },
  'ptt-force-rx': { dir: Dir.S2C, feature: 'ptt' },
  'start-audio': { dir: Dir.C2S, feature: 'ptt' },
  signal: { dir: Dir.BOTH, feature: 'ptt', fields: { data: f.any } },
  // stun-config: shack → client ICE configuration for the audio WebRTC peer.
  // Legacy `useStun` bool, plus — when the shack mints a Cloudflare TURN
  // relay (Model A, cloud-audio-turn-relay) — the full `iceServers` array and
  // remaining `iceTtlMs`. `relayOnly` forces iceTransportPolicy:'relay' for
  // testing. Consumed by the web client (renderer/remote.js), the iOS app,
  // and the desktop-client answerer (remote-desktop-plan Phase 2). It was
  // sent-but-unregistered (_sendTo doesn't validate); registering it
  // completes the contract and lets the test cover it.
  'stun-config': { dir: Dir.S2C, feature: 'ptt', fields: { useStun: f.optBoolean, iceServers: f.optArray, iceTtlMs: f.optNumber, relayOnly: f.optBoolean } },
  // Legacy WebRTC envelopes — pre-`signal` clients still send these.
  // Server keeps accepting them; new clients should not.
  sdp: { dir: Dir.C2S, feature: 'ptt-legacy', fields: { sdp: f.any, sessionDescription: f.any } },
  ice: { dir: Dir.C2S, feature: 'ptt-legacy', fields: { candidate: f.any } },
  'get-audio-devices': { dir: Dir.C2S, feature: 'ptt' },
  'set-audio-device': { dir: Dir.C2S, feature: 'ptt', fields: { kind: f.string, deviceId: f.string } },
  // TX DRIVE — the SHACK-side level of the client-mic audio POTACAT feeds the
  // radio (dax_tx / USB CODEC). `value` is an absolute percent 0–200 (100 =
  // unity). This is NOT a client-local mic gain: the web client's own
  // #rc-tx-gain slider scales that browser's microphone before WebRTC and
  // never leaves the browser. Reserve the name "mic level" for any future
  // client-local gain so the two can't be confused (tx-audio-level-mobile ask).
  // Desktop-authoritative: a set is clamped + persisted per-rig and echoed to
  // every client as `tx-drive-state`, which also hydrates at connect — so a
  // client never renders a stale slider. Gated: Guest Pass clients are refused
  // (they must not move the host's TX drive). Capability: 'tx-drive'.
  'set-tx-drive': { dir: Dir.C2S, feature: 'ptt', fields: { value: f.number } },
  'tx-drive-state': { dir: Dir.S2C, feature: 'ptt', fields: { value: f.number } },
  // SHACK-SIDE RECEIVE LEVEL — dB (-20..+20, 0 = unity) on the radio's audio
  // before it reaches the device: the receive twin of TX drive (a fixed-level
  // line out such as a TS-480's ACC2 ignores the radio's AF knob, WB3EGD
  // 2026-10-28). Same rules: desktop-authoritative, per-rig, echoed to every
  // client as `rx-level-state` and hydrated at connect; Guest Pass clients are
  // refused. Capability: 'rx-level'.
  'set-rx-level': { dir: Dir.C2S, feature: 'ptt', fields: { value: f.number } },
  'rx-level-state': { dir: Dir.S2C, feature: 'ptt', fields: { value: f.number } },
  // TUNING STEP — one value for the desktop VFO window's knob/wheel and the
  // band scope, shared with every device (Casey 2026-10-28). Hz, one of
  // 10/50/100/500/1000/5000/10000/25000; anything else is ignored. Sent on
  // change and at connect. Guest Pass sets are refused (the real value is
  // re-sent). Capability: 'tune-step'.
  'set-tune-step': { dir: Dir.C2S, feature: 'rig', fields: { hz: f.number } },
  'tune-step': { dir: Dir.S2C, feature: 'rig', fields: { hz: f.number } },
  // SNAP (#1290) — "Snap VFO tuning to selected step size", one switch for the
  // desktop windows and every device, default off. On: a step up or down goes
  // to the next multiple of the device's step in that direction. Typed
  // frequencies, spots and scope clicks are never rounded. Sent on change and
  // at connect. A guest without a verified callsign is refused, as for the step.
  'set-tune-snap': { dir: Dir.C2S, feature: 'rig', fields: { on: f.boolean } },
  'tune-snap': { dir: Dir.S2C, feature: 'rig', fields: { on: f.boolean } },
  // TX EQ + compressor on the client-mic path (renderer/remote-audio.html).
  // Handled since mobile EQ shipped, registered 2026-10-26 (capability
  // 'tx-eq'). tx-eq-get asks for tx-eq-state, which is also hydrated at
  // connect and echoed to every client on any change. preset is one of the
  // bridge's names ('ragchew', 'contest', …, 'custom'); customParams null =
  // never edited. tx-eq-save-rig-default stamps the CURRENT EQ onto the
  // active rig (the VFO window's "Save for rig") and replies tx-eq-saved.
  // A Guest Pass is refused set and save (tx-eq-refused + the true state).
  'tx-eq-get': { dir: Dir.C2S, feature: 'ptt' },
  'tx-eq-set': { dir: Dir.C2S, feature: 'ptt', fields: { enabled: f.boolean, preset: f.optString, customParams: f.optObject } },
  'tx-eq-state': { dir: Dir.S2C, feature: 'ptt', fields: { enabled: f.boolean, preset: f.string, customParams: f.any } },
  'tx-eq-save-rig-default': { dir: Dir.C2S, feature: 'ptt' },
  'tx-eq-saved': { dir: Dir.S2C, feature: 'ptt', fields: { ok: f.boolean, rigName: f.optString, reason: f.optString } },
  'tx-eq-refused': { dir: Dir.S2C, feature: 'ptt', fields: { reason: f.optString } },
  // PC-side TX peak (0..1 float), pushed ~30ms while the audio bridge is up so
  // a client can render the same meter the desktop shows next to the TX drive
  // slider. Existed and was handled by the web client long before it was
  // registered here (handled-but-unregistered); registered 2026-08-01 so the
  // mobile mirror can consume it.
  'tx-meter': { dir: Dir.S2C, feature: 'ptt', fields: { value: f.number } },

  // ─── Activator mode ─────────────────────────────────────────────────
  'activator-state': { dir: Dir.S2C, feature: 'activator' },
  // The operator's county at a park, changed mid-activation (cap 'park-county';
  // set-activator-park would reset the session's contacts).
  'set-park-county': { dir: Dir.C2S, feature: 'activator', fields: { ref: f.string, state: f.string, county: f.optString } },
  'set-activator-park': { dir: Dir.C2S, feature: 'activator', fields: { parkRefs: f.optArray, activationName: f.optString, sig: f.optString, activationType: f.optString, onAirCallsign: f.optString, parkRef: f.optString, end: f.optBoolean, county: f.optObject, tuneTo: f.optObject } },
  // #146 (cap 'activation-ask-tune'): an activation start never moves the
  // radio. tuneTo {freqKhz, mode} on set-activator-park is the frequency the
  // device wants; the shack asks the device that started it, which answers.
  'activation-tune-ask': { dir: Dir.S2C, feature: 'activator', fields: { id: f.string, freqKhz: f.number, mode: f.optString, current: f.any, rigs: f.array, activeRigId: f.optString, guestOnAir: f.optBoolean, text: f.string, expiresInMs: f.number } },
  'activation-tune-answer': { dir: Dir.C2S, feature: 'activator', fields: { id: f.string, tune: f.boolean, rigId: f.optString } },
  'session-contacts': { dir: Dir.S2C, feature: 'activator', fields: { contacts: f.array } },
  // A forgotten activation ended by itself at the UTC day change or after 6 h
  // with no contacts (GitHub #147; cap 'activation-auto-end'). activator-state
  // follows with appMode 'hunter'; text is the notice to show.
  'activation-ended': { dir: Dir.S2C, feature: 'activator', fields: { refs: f.array, reason: f.string, text: f.string } },

  // ─── Logging ────────────────────────────────────────────────────────
  // Payload is a legacy any-bag; two fields worth naming (2026-08-09):
  // qsoAt (epoch ms) = the EXCHANGE time — honored over the tap time, with
  // now as the fallback so older clients are unchanged; theirGrid = the
  // worked station's grid → ADIF GRIDSQUARE (air-heard beats park beats
  // QRZ-home precedence on the desktop). txPower (number, watts, 2026-11-22,
  // ECHOCAT #85, capability 'log-tx-power'): logged as TX_PWR when > 0 and
  // <= 10000; otherwise the desktop fills its own (lib/log-tx-power.js).
  // myRig / myAntenna (strings, 2026-11-23, #975): the activation's gear,
  // logged as MY_RIG / MY_ANTENNA, trimmed to 64 chars (lib/log-gear.js).
  'log-qso': { dir: Dir.C2S, feature: 'logging' },
  'log-ok': { dir: Dir.S2C, feature: 'logging' },
  // The operators set up on the desktop (multi-op profiles): `active` is the
  // one POTACAT is running as, `profiles` every callsign. A client may name
  // one of them in log-qso.logAs to log that QSO for THAT operator — their
  // logbook, callsign, QRZ key and Cloud account — without switching
  // (KD9WI 2026-10-16). Hydrated at connect, pushed after add/archive.
  // Guest Pass: logAs is ignored. Capability 'log-as'.
  'operators': { dir: Dir.S2C, feature: 'logging', fields: { active: f.string, profiles: f.array } },
  // Daily QSO milestone crossed: 1, 10, 25, 50, 100 or 250 contacts in a UTC
  // day (#1041, lib/qso-sounds.js MILESTONES; the active operator's logbook),
  // once per milestone per day. `message` is "First contact today" or
  // "N contacts today"; `mega` is always false. 150, 200 and 500 are no longer
  // sent (the 500 "UNSTOPPABLE" message is retired). Server capability 'qso-sounds'.
  'qso-milestone': { dir: Dir.S2C, feature: 'logging', fields: { milestone: f.number, count: f.number, mega: f.boolean, message: f.string } },
  // Architecture B (v1.9, Brief C): host forwards an auto-logged QSO
  // (WSJT-X bridge / JTCAT engine) to the active client so the client
  // can write it to ITS logbook + cloud-sync under its own JWT.
  // Client must advertise capabilities:['qso-attributed'] in hello to
  // receive these — otherwise the host emits log-error per the hard
  // rule (a guest's log never lands in the owner's logbook).
  'qso-attributed': { dir: Dir.S2C, feature: 'logging', fields: { qso: f.object } },
  // Architecture B: host couldn't deliver a forwarded QSO to the
  // client. The client surfaces a verbose modal (NOT a toast) with
  // the full QSO details so the operator can write the contact down
  // by hand. See brief-b-additions.md §3 for the modal copy spec.
  // reason: 'no-capability' | 'forward-failed' | 'ws-dropped' | other.
  'log-error': { dir: Dir.S2C, feature: 'logging', fields: { qso: f.object, reason: f.string, message: f.optString } },
  'get-all-qsos': { dir: Dir.C2S, feature: 'logging' },
  // data is one slice when chunked (chunk/totalChunks/total present), else the
  // full list. `truncated` flags a legacy client's most-recent-N cap. All extra
  // fields optional so the single-frame path still validates. (all-qsos-chunking)
  'all-qsos': { dir: Dir.S2C, feature: 'logging', fields: { data: f.array, chunk: f.optNumber, totalChunks: f.optNumber, total: f.optNumber, truncated: f.optBoolean } },
  // Incremental append pushed after each QSO save to clients whose hello
  // advertises 'qso-delta', instead of re-pushing the whole log (the legacy
  // single-frame re-push was the 9.6MB iOS 1009 killer, BUG-N3VD-20260701).
  // `data` is one record in all-qsos shape (idx = position in the full log),
  // `total` the new log length so the client can detect a missed delta and
  // fall back to get-all-qsos.
  'qso-added': { dir: Dir.S2C, feature: 'logging', fields: { data: f.object, total: f.optNumber } },
  // identity (optional, #988): the record's own APP_POTACAT_UUID, CALL,
  // QSO_DATE, TIME_ON, BAND, MODE as received in all-qsos. With it the shack
  // edits/deletes only that QSO (found by identity if idx went stale) and
  // refuses with reason 'not-found' / 'ambiguous' otherwise. Without it, idx
  // alone decides, as before. lib/qso-identity.js.
  'update-qso': { dir: Dir.C2S, feature: 'logging', fields: { idx: f.integer, fields: f.object, identity: f.optObject } },
  'qso-updated': { dir: Dir.S2C, feature: 'logging' },
  'delete-qso': { dir: Dir.C2S, feature: 'logging', fields: { idx: f.integer, identity: f.optObject } },
  'qso-deleted': { dir: Dir.S2C, feature: 'logging' },
  'lookup-call': { dir: Dir.C2S, feature: 'logging', fields: { callsign: f.string } },
  'qrz-lookup': { dir: Dir.C2S, feature: 'logging', fields: { call: f.string } },
  'call-lookup': { dir: Dir.S2C, feature: 'logging' },
  // Contact details for one QSO's station (2026-11-27, capability
  // 'contact-card'): the model the desktop's Contact details window draws
  // (lib/contact-card.js build()), to the asking device only. identity as in
  // update-qso picks the clicked QSO; without it the card is for the call.
  // Refused for Guest Pass with ok:false, error:'guest'.
  'get-contact-card': { dir: Dir.C2S, feature: 'logging', fields: { call: f.string, idx: f.optNumber, identity: f.optObject, reqId: f.optString } },
  'contact-card': { dir: Dir.S2C, feature: 'logging', fields: { ok: f.boolean, vm: f.optObject, error: f.optString, reqId: f.optString } },
  'search-parks': { dir: Dir.C2S, feature: 'logging', fields: { query: f.string } },
  'park-results': { dir: Dir.S2C, feature: 'logging', fields: { results: f.array } },
  // "Parks near me": distance-sorted parks around a point, for one-tap
  // activation-start selection on mobile (activator-mode-plan.md Phase 2
  // items 8-9). Results carry distanceMi + bearingDeg per park.
  'nearby-parks': { dir: Dir.C2S, feature: 'logging', fields: { lat: f.number, lon: f.number, limit: f.optNumber } },
  'nearby-park-results': { dir: Dir.S2C, feature: 'logging', fields: { results: f.array } },
  'get-past-activations': { dir: Dir.C2S, feature: 'logging', fields: { ref: f.string } },
  'past-activations': { dir: Dir.S2C, feature: 'logging', fields: { data: f.array } },
  'get-activation-map-data': { dir: Dir.C2S, feature: 'logging' },
  'activation-map-data': { dir: Dir.S2C, feature: 'logging' },

  // ─── Directory / donors ─────────────────────────────────────────────
  // landmarks / landmarkCategories / ncdxf: the Landmarks tab (lib/landmarks.js, 2026-10-29).
  directory: { dir: Dir.S2C, feature: 'directory', fields: { nets: f.optArray, swl: f.optArray, userNets: f.optArray, landmarks: f.optArray, landmarkCategories: f.optArray, ncdxf: f.any, channels: f.optArray, landmarkFavorites: f.optArray, channelFavorites: f.optArray } },
  // Star or unstar a Landmark or Channel (#329, lib/favorites.js). Denied to a Guest Pass.
  'favorite-set': { dir: Dir.C2S, feature: 'directory', fields: { kind: f.string, id: f.string, on: f.optBoolean } },
  'donor-callsigns': { dir: Dir.S2C, feature: 'directory', fields: { callsigns: f.array } },

  // ─── JTCAT (FT8 / FT4 / FT2) ────────────────────────────────────────
  'jtcat-start': { dir: Dir.C2S, feature: 'jtcat', fields: { mode: f.optString } },
  'jtcat-stop': { dir: Dir.C2S, feature: 'jtcat' },
  // Shack clock from the device (hello capability 'clock-from-device').
  // offsetMs = how far the shack is ahead of the device (positive = fast).
  'clock-probe': { dir: Dir.C2S, feature: 'jtcat', fields: { t0: f.number, seq: f.number } },
  'clock-probe-reply': { dir: Dir.S2C, feature: 'jtcat', fields: { t0: f.number, seq: f.number, t1: f.number, t2: f.number } },
  'clock-apply': { dir: Dir.C2S, feature: 'jtcat', fields: { offsetMs: f.number, rttMs: f.number, samples: f.optNumber } },
  'clock-apply-result': { dir: Dir.S2C, feature: 'jtcat', fields: { ok: f.boolean, correctionMs: f.optNumber, error: f.optString, message: f.optString } },
  'jtcat-status': { dir: Dir.S2C, feature: 'jtcat' },
  'jtcat-set-mode': { dir: Dir.C2S, feature: 'jtcat', fields: { mode: f.string } },
  // MSK144 (#685): every key optional; trSec 'auto'|15|30, region 'auto'|'R1'|'R2'|'R3'.
  'jtcat-msk144-options': { dir: Dir.C2S, feature: 'jtcat', fields: { trSec: f.any, region: f.optString, sh: f.optBoolean, txUntil73: f.optBoolean, depth: f.optInteger, ntol: f.optInteger } },
  'jtcat-set-band': { dir: Dir.C2S, feature: 'jtcat', fields: { band: f.string, freqKhz: f.optNumber } },
  'jtcat-set-tx-freq': { dir: Dir.C2S, feature: 'jtcat', fields: { hz: f.number } },
  // FTx mode hop announced itself (Barry 2026-09-07). Desktop-authoritative:
  // the carousel runs in main, and a client whose mode select still reads FT8
  // while the rig sits on 14080 is telling the operator something untrue.
  'jtcat-mode-hopped': { dir: Dir.S2C, feature: 'jtcat', fields: { mode: f.string, band: f.optString, freqKhz: f.optNumber, from: f.optString, lap: f.optBoolean } },
  // Desktop-to-desktop: a remote POTACAT's JTCAT window (lib/remote-bridge.js).
  // A per-profile preference (JTCAT_PREFS allowlist; Guest Pass refused) and
  // an action the shack runs through its own handler (RELAY_CHANNELS).
  // Who is running FT8 after a hand-over: 'you' (this device took it from the
  // shack's own JTCAT window) or 'shack' (the shack's window took it back).
  'jtcat-owner': { dir: Dir.S2C, feature: 'jtcat', fields: { owner: f.string, message: f.string } },
  // JS8 over the wire for a remote POTACAT's JS8 window (2026-10-21):
  // the band-activity lines (guest: open activity + group traffic only, a
  // tail replayed at connect with replay:true), and three owner-only controls.
  'js8-activity': { dir: Dir.S2C, feature: 'js8', fields: { kind: f.string, text: f.optString, from: f.optString, to: f.optString, snr: f.optNumber, offset: f.optNumber, dial: f.optNumber, utc: f.any, submode: f.optString, replay: f.optBoolean } },
  'js8-set-offset': { dir: Dir.C2S, feature: 'js8', fields: { hz: f.number, reqId: f.optString } },
  'js8-set-mail-opts': { dir: Dir.C2S, feature: 'js8', fields: { hold: f.optBoolean, unattended: f.optBoolean, reqId: f.optString } },
  'js8-set-swr-autotune': { dir: Dir.C2S, feature: 'js8', fields: { enabled: f.boolean, reqId: f.optString } },
  'jtcat-set-pref': { dir: Dir.C2S, feature: 'jtcat', fields: { key: f.string, value: f.any } },
  'jtcat-relay': { dir: Dir.C2S, feature: 'jtcat', fields: { channel: f.string, args: f.optArray } },
  // TX slot LOCK (2026-10-24, lib/jtcat-tx-slot.js): 'auto' | 'even' (1st) |
  // 'odd' (2nd), persisted per profile on the desktop and pushed to every
  // client as jtcat-tx-slot-state (hydrated at connect, capability
  // 'tx-slot-lock'). A reply to a station in the locked slot is refused with
  // jtcat-slot-refused; `retry` is the original jtcat-reply, so the client's
  // "Unlock and call" sends jtcat-set-tx-slot 'auto' and then `retry` as is.
  'jtcat-set-tx-slot': { dir: Dir.C2S, feature: 'jtcat', fields: { slot: f.string } },
  // The bands the active rig is used on (2026-10-24, lib/rig-bands.js):
  // `bands` null = not restricted, else the only bands any band picker,
  // band button or spot list may show; `all` = every band POTACAT knows.
  // Hydrated at connect, pushed on change; capability 'rig-bands'.
  'rig-bands': { dir: Dir.S2C, feature: 'rig', fields: { bands: f.any, all: f.optArray } },
  // Worked All States / DXCC tables (2026-10-24, lib/award-tables.js): the
  // shack builds the rows with the desktop views' own rules; the client
  // only draws them. Capability 'award-tables'. Guest Pass refused.
  'award-table-get': { dir: Dir.C2S, feature: 'logging', fields: { table: f.string, mode: f.optString, band: f.optString, count: f.optString, reqId: f.optString } },
  'award-table': { dir: Dir.S2C, feature: 'logging', fields: { table: f.string, mode: f.string, bands: f.array, rows: f.array, summary: f.object, enabled: f.optBoolean, reqId: f.optString } },
  'award-table-refused': { dir: Dir.S2C, feature: 'logging', fields: { reason: f.string, reqId: f.optString } },
  'jtcat-tx-slot-state': { dir: Dir.S2C, feature: 'jtcat', fields: { lock: f.string } },
  'jtcat-slot-refused': { dir: Dir.S2C, feature: 'jtcat', fields: { call: f.string, lock: f.string, text: f.string, retry: f.any, retryType: f.optString } },
  // Gain sliders. The wire field is `value` (0–1 float) — every sender (web
  // client, mobile, remote-server demux) has always used `value`; the
  // registry said `level` and never matched reality (fixed 2026-07-20).
  // RX gain is DESKTOP-AUTHORITATIVE and synced across all surfaces (main
  // window, popout, clients): a C2S set is applied + persisted
  // (settings.jtcatRxGain) and echoed to clients as jtcat-rx-gain-state,
  // which also hydrates at connect — so a client can SEE a zeroed RX slider
  // (the 2026-07-18 blank-waterfall cause) instead of guessing.
  'jtcat-rx-gain': { dir: Dir.C2S, feature: 'jtcat', fields: { value: f.number } },
  'jtcat-tx-gain': { dir: Dir.C2S, feature: 'jtcat', fields: { value: f.number } },
  'jtcat-rx-gain-state': { dir: Dir.S2C, feature: 'jtcat', fields: { value: f.number } },
  // TX power got the same treatment on 2026-09-09 (NA7C): the desktop
  // persists it (settings.jtcatTxGain) and hydrates every client at connect.
  // `value` is the GAIN, (pct/100)^2, the domain jtcat-tx-gain already sends.
  // Clients must NOT push a saved local copy at connect any more — that is
  // how one phone's low setting silently became the shack's for good.
  'jtcat-tx-gain-state': { dir: Dir.S2C, feature: 'jtcat', fields: { value: f.number } },
  'jtcat-enable-tx': { dir: Dir.C2S, feature: 'jtcat', fields: { enabled: f.boolean } },
  'jtcat-halt-tx': { dir: Dir.C2S, feature: 'jtcat' },
  'jtcat-call-cq': { dir: Dir.C2S, feature: 'jtcat', fields: { modifier: f.optString } },
  // jtcat-reply carries the phone's full tap intent. `text` (raw decode) is
  // the load-bearing field: the host re-derives the QSO step from it
  // authoritatively, so a stale client classifier can't send the wrong
  // opener. nextStep/theirGrid/theirReport are the client's own
  // classification; grid/report/rr73 are legacy equivalents older apps send.
  // (2026-07-09: the server demux used to strip everything but
  // call/grid/df/sliceId — every phone tap on a directed decode answered
  // with a grid instead of a report. See test/echocat-protocol-test.js.)
  'jtcat-reply': { dir: Dir.C2S, feature: 'jtcat', fields: {
    call: f.string, grid: f.optString, df: f.optNumber, sliceId: f.optString,
    text: f.optString, nextStep: f.optString, snr: f.optNumber, slot: f.optString,
    theirGrid: f.optString, theirReport: f.optString, rr73: f.optBoolean, report: f.optString,
  } },
  'jtcat-cancel-qso': { dir: Dir.C2S, feature: 'jtcat' },
  'jtcat-skip-phase': { dir: Dir.C2S, feature: 'jtcat', fields: { unconfirmed: f.optBoolean } }, // unconfirmed: the stopped QSO's 73 only (#807)
  // the wrong-band refusal's "Follow the radio": re-anchor JTCAT to the dial
  'jtcat-follow-radio': { dir: Dir.C2S, feature: 'jtcat' },
  'jtcat-log-qso': { dir: Dir.C2S, feature: 'jtcat' },
  'jtcat-auto-cq-mode': { dir: Dir.C2S, feature: 'jtcat', fields: { mode: f.string } },
  'jtcat-auto-cq-state': { dir: Dir.S2C, feature: 'jtcat' },
  // Hunt filters (docs/plan-jtcat-hunt-priorities.md): every field optional.
  // targets: ['pota','dx',...]; priority: strongest|farthest|needed;
  // hideBelowDb / minDb: number or null (off); ignoreCalls: ['K1ABC','VE3*'];
  // autoSkipMin: 0-240 (0 = off); minDbByBand: '20m -18, 6m -12'.
  'jtcat-hunt-filters': { dir: Dir.C2S, feature: 'jtcat', fields: {
    targets: f.optArray, priority: f.optOneOf(['strongest', 'farthest', 'needed']),
    hideBelowDb: f.any, ignoreCalls: f.optArray, autoSkipMin: f.optNumber,
    minDb: f.any, minDbByBand: f.optString,
  } },
  // The Hunt status line, each period while Hunt runs ({off:true} when it
  // stops): heard / below / worked / ownSlot / notTarget counts, floor, next
  // {call, why}, and the finished sentence in `text` (lib/jtcat-hunt-filters.js).
  'jtcat-hunt-status': { dir: Dir.S2C, feature: 'jtcat' },
  // Chase target — the CQ tag / entity the operator is chasing (drives the
  // outgoing CQ tag and the incoming decode highlight). Shared preference,
  // last-writer-wins. Phone sets via C2S; desktop echoes the agreed value S2C.
  'jtcat-set-chase-target': { dir: Dir.C2S, feature: 'jtcat', fields: { tag: f.optString } },
  'jtcat-chase-target': { dir: Dir.S2C, feature: 'jtcat', fields: { tag: f.optString } },
  // ULTRACAT (hidden tier-2). Tells the client whether the desktop is
  // ULTRACAT-unlocked and whether Full Auto CQ run mode is active, so the
  // mobile app can reveal + mirror the matching controls.
  'jtcat-ultracat-state': { dir: Dir.S2C, feature: 'jtcat' },
  // Phone drives Full Auto CQ run mode (the §5 control path of
  // ios-handoffs/ultracat-full-auto-cq). Desktop-side startFullAutoCq guards
  // the ULTRACAT unlock — a locked desktop refuses and re-broadcasts
  // jtcat-ultracat-state so the phone's toggle reconciles. `on:false` always
  // stops, regardless of who started the run (any client may silence TX).
  // txOn (#1085, capability jtcat-run-tx-on): turn TX on with the start; a
  // refused start leaves TX as it was. On a refusal the desktop's
  // jtcat-ultracat-state carries code ('ultracat-locked' | 'engine-off' |
  // 'no-call-grid', lib/jtcat-run-refusal.js) and reason, that cause's sentence.
  'jtcat-full-auto-cq': { dir: Dir.C2S, feature: 'jtcat', fields: { on: f.boolean, modifier: f.optString, txOn: f.optBoolean } },
  // Spot Target (docs/mobile-handoff-spot-target.md): tap a digital-mode spot,
  // the desktop watches decodes for that call and auto-calls at a polite
  // opening (their CQ / QSO end). `target` is sanitized desktop-side on
  // ingest — never acted on verbatim. NOTE: target.freqKhz is a NUMBER (kHz),
  // unlike tune.freqKhz which is a STRING — same name, two types, both
  // registries carry this warning. Gated by the 'spot-target' hello
  // capability so older desktops never receive a tap they'd silently drop.
  'jtcat-spot-target-set': { dir: Dir.C2S, feature: 'jtcat', fields: { target: f.object } },
  'jtcat-spot-target-clear': { dir: Dir.C2S, feature: 'jtcat' },
  'jtcat-spot-target-call-now': { dir: Dir.C2S, feature: 'jtcat' },
  // S2C state mirror: armed/engaged/cleared + heard refreshes + connect
  // hydration (hydration is ADOPTION — the phone toasts only on live
  // transitions, never the first push of a session).
  'jtcat-spot-target': { dir: Dir.S2C, feature: 'jtcat' },
  'jtcat-decode': { dir: Dir.S2C, feature: 'jtcat' },
  // a QSO was logged: clear New call / grid / DXCC on decodes already shown
  'jtcat-worked-update': { dir: Dir.S2C, feature: 'jtcat' },
  // JTCAT followed the radio's dial to another band's FT8/FT4/FT2 dial
  'jtcat-band-follow': { dir: Dir.S2C, feature: 'jtcat' },
  'jtcat-decode-batch': { dir: Dir.S2C, feature: 'jtcat', fields: { entries: f.array } },
  // WSPR (beacon/propagation mode). Spots flow host->client; the client may
  // drive the beacon — the host owns the beacon's RF power, the reported dBm,
  // the attended-operator watchdog and the TX path, so the client only sends intent.
  'jtcat-wspr-spots': { dir: Dir.S2C, feature: 'jtcat', fields: { spots: f.array, error: f.optString } },
  // runMin: how long the beacon runs, minutes (0 = until stopped); runAsked: the one-time question was answered (K2BDE 2026-10-30).
  // dBmAuto (2026-11-13, #268): true = report the beacon's own RF power; false = report dBm (0..60, WSPR values).
  'jtcat-wspr-beacon': { dir: Dir.C2S, feature: 'jtcat', fields: { enabled: f.optBoolean, txPct: f.optNumber, dBm: f.optNumber, dBmAuto: f.optBoolean, runMin: f.optNumber, runAsked: f.optBoolean } },
  // dBm (the value on air now), dBmAuto, beaconWatts (the RF power it runs at) ride along since 2026-11-13 (#268).
  'jtcat-wspr-beacon-state': { dir: Dir.S2C, feature: 'jtcat', fields: { enabled: f.boolean, dBm: f.optNumber, dBmAuto: f.optBoolean, beaconWatts: f.optNumber } },
  'jtcat-cycle': { dir: Dir.S2C, feature: 'jtcat' },
  // MSK144 (#685): one ping as it decodes, and the settings in force. docs/echocat-protocol.md.
  'jtcat-msk144-ping': { dir: Dir.S2C, feature: 'jtcat' },
  'jtcat-msk144-state': { dir: Dir.S2C, feature: 'jtcat' },
  'jtcat-tx-status': { dir: Dir.S2C, feature: 'jtcat' },
  'jtcat-qso-state': { dir: Dir.S2C, feature: 'jtcat' },
  // Sent only to a client whose hello capabilities include 'jtcat-qso-logged'.
  // A JTCAT contact was written to the shack's log. parksText: "at US-1111" /
  // "at US-1111 and US-2222" ('' = not at a park); parksNote: the parks read
  // from the activator's own spot comment, "US-2222: from their own spot comment" ('' = none).
  // todayCount: the shack's QSOs on this UTC day, this one included (lib/qsos-today.js;
  // absent from a shack before 2026-12-10: show no count).
  'jtcat-qso-logged': { dir: Dir.S2C, feature: 'jtcat', fields: { callsign: f.string, parksText: f.optString, parksNote: f.optString, band: f.optString, mode: f.optString, grid: f.optString, rstSent: f.optString, rstRcvd: f.optString, todayCount: f.optInteger } },
  'jtcat-spectrum': { dir: Dir.S2C, feature: 'jtcat', fields: { bins: f.array, source: f.optString } },
  // Mobile gates the desktop's in-process spectrum FFT on this
  // subscribe. Sent { on: true } when the user opens the spectrum
  // panel; { on: false } when it's closed or the WS reconnects.
  // Desktop only runs the FFT loop when at least one consumer is
  // listening, so CPU is zero when nobody's looking. K3SBP 2026-05-31.
  'jtcat-spectrum-subscribe': { dir: Dir.C2S, feature: 'jtcat', fields: { on: f.boolean } },

  // ─── Band scope (the radio's own spectrum — FT-710 over USB) ────────────
  // Mirrors the FT8 spectrum shape: the client subscribes while its scope
  // view is on screen, the shack streams peak-held bins at ~10 fps, and a
  // separate state message carries the axis (span, anchor mode, centre) plus
  // the helper's status and diagnostics. hello capability 'scope'.
  'scope-subscribe': { dir: Dir.C2S, feature: 'scope', fields: { on: f.boolean, bins: f.optInteger } },
  // Put the FT-710's own scope in CENTER (cap 'scope-anchor'); a radio write.
  'scope-anchor': { dir: Dir.C2S, feature: 'scope', fields: { anchor: f.string } },
  // Zoom the band scope to one of scope-state.spans (cap 'scope-span').
  'scope-span': { dir: Dir.C2S, feature: 'scope', fields: { spanHz: f.number } },
  // A Flex pan takes the digital view (centred on the decode window) while the
  // device shows FT8 or a digital Pan (cap 'scope-digital-view').
  // `view` 'winlink' (cap 'scope-winlink-view'): the Winlink channel view,
  // the modem's channel centred at its RF position, 6 kHz wide. Absent = the
  // JTCAT view. Each view is asked and ended on its own.
  'scope-digital-view': { dir: Dir.C2S, feature: 'scope', fields: { on: f.boolean, view: f.optString } },
  'scope-frame': { dir: Dir.S2C, feature: 'scope', fields: { bins: f.array, seq: f.optNumber, kind: f.optNumber } },
  // `source`: 'radio' (the FT-710's own scope, or the synthetic signal) or
  // 'sdr' (a separate SDR through rtl_tcp, lib/sdr-scope.js — any rig; the
  // rig's caps then report nativeScope: 'sdr'). Same frames, same axis rules;
  // an SDR has no sweep speed and no SCU-LAN10.
  'scope-state': { dir: Dir.S2C, feature: 'scope' },
  // The one thing the client may change on the radio: SCU-LAN10 ON, the menu
  // item that makes the bridge stream. Explicit, per press, logged, restored.
  'scope-enable-radio': { dir: Dir.C2S, feature: 'scope' },
  'jtcat-waterfall': { dir: Dir.C2S, feature: 'jtcat', fields: { enabled: f.boolean } },
  'jtcat-start-multi-remote': { dir: Dir.C2S, feature: 'jtcat' },
  // WSJT-X-style steady-tone Tune. Phone tap toggles; desktop emits state
  // back so the phone UI can light up the button + show the countdown.
  // (Gap 11, mobile dev report 2026-05-04.)
  'jtcat-tune-toggle': { dir: Dir.C2S, feature: 'jtcat' },
  'jtcat-tune-state': { dir: Dir.S2C, feature: 'jtcat', fields: { active: f.boolean, secondsRemaining: f.optInteger } },
  // Auto Seq: when true, the QSO state machine auto-advances on each
  // matching decode. When false, engine still records what it heard but
  // doesn't compose the next TX — user drives via Skip. (Gap 12.)
  'jtcat-set-auto-seq': { dir: Dir.C2S, feature: 'jtcat', fields: { enabled: f.boolean } },
  'jtcat-auto-seq-state': { dir: Dir.S2C, feature: 'jtcat', fields: { enabled: f.boolean } },

  // ─── FreeDV ─────────────────────────────────────────────────────────
  'freedv-start': { dir: Dir.C2S, feature: 'freedv', fields: { mode: f.optString } },
  'freedv-stop': { dir: Dir.C2S, feature: 'freedv' },
  'freedv-set-mode': { dir: Dir.C2S, feature: 'freedv', fields: { mode: f.string } },
  // The server reads `on` or `enabled` (agreed with ECHOCAT 2026-11-16). FreeDV
  // cannot transmit yet: `on: true` is refused with ptt-refused kind 'freedv'.
  'freedv-set-tx': { dir: Dir.C2S, feature: 'freedv', fields: { on: f.optBoolean, enabled: f.optBoolean } },
  'freedv-set-squelch': { dir: Dir.C2S, feature: 'freedv', fields: { enabled: f.optBoolean, threshold: f.optNumber } },
  // freedv-sync: the engine's sync/SNR, every change. ECHOCAT Web uses it; the
  // phone uses freedv-status. Sent since 1.3.x, declared 2026-11-16.
  'freedv-sync': { dir: Dir.S2C, feature: 'freedv', fields: { sync: f.any, snr: f.any, tuneHint: f.any } },
  // freedv-status: the single source for the phone's FreeDV strip and honest
  // states. After every auth-ok and on change; sync/SNR at most 4 per second.
  // reason is a sentence to show as is; reasonCode ('disabled', 'no-decoder',
  // 'too-slow', 'tx-not-built') is for placement and tests. tx false and
  // callsign null until FreeDV transmit (FDV2). lib/freedv-status.js builds it.
  // tuneHint 'up' | 'down' | null: RADE V2 hears a station too far off
  // frequency to decode; which way to turn the dial (2026-12-24).
  'freedv-status': { dir: Dir.S2C, feature: 'freedv', fields: { state: f.string, mode: f.any, modes: f.any, rx: f.optBoolean, tx: f.optBoolean, sync: f.optBoolean, snr: f.any, tuneHint: f.any, reason: f.any, reasonCode: f.any, callsign: f.any, callsignAt: f.any } },
  'set-freedv': { dir: Dir.C2S, feature: 'freedv', fields: { enabled: f.boolean } },
  // freedv-enabled: server tells client whether the FreeDV master toggle is
  // on. Pushed at startup and whenever settings.enableFreedv changes. (Gap 1.)
  'freedv-enabled': { dir: Dir.S2C, feature: 'freedv', fields: { enabled: f.boolean } },

  // ─── CW ─────────────────────────────────────────────────────────────
  'cw-available': { dir: Dir.S2C, feature: 'cw', fields: { enabled: f.boolean } },
  'cw-paddle-available': { dir: Dir.S2C, feature: 'cw' },
  'cw-config': { dir: Dir.C2S, feature: 'cw', fields: { wpm: f.optNumber, mode: f.optString } },
  'cw-config-ack': { dir: Dir.S2C, feature: 'cw', fields: { wpm: f.number, mode: f.string } },
  'cw-state': { dir: Dir.S2C, feature: 'cw', fields: { keying: f.boolean } },
  // live:true = key-as-I-type streaming: single chars/short chunks that
  // APPEND to the in-flight send (bypasses the duplicate-send guard, which
  // would otherwise eat repeated letters).
  'cw-text': { dir: Dir.C2S, feature: 'cw', fields: { text: f.string, wpm: f.optNumber, live: f.optBoolean } },
  'cw-stop': { dir: Dir.C2S, feature: 'cw' },
  'cw-enable': { dir: Dir.C2S, feature: 'cw', fields: { enabled: f.boolean } },
  // contact/state are what clients have always sent (the old `event` field
  // never existed on the wire). `hold` marks a repeat of a still-held
  // contact — see _armCwPaddleWatchdog in lib/remote-server.js.
  paddle: { dir: Dir.C2S, feature: 'cw', fields: { contact: f.string, state: f.number, hold: f.optBoolean } },
  // Timed keying from the CLIENT's own keyer (server hello capability
  // 'cw-key-stream'); the shack replays it at the same spacing through a
  // jitter buffer (lib/cw-key-playout.js) instead of re-keying from paddle
  // contacts. at = client ms (monotonic); down + ms = an iambic element;
  // down without ms = straight-key press; !down = key up (cancel drops
  // anything queued after it); hold = straight-key keepalive (~400 ms).
  'cw-key': { dir: Dir.C2S, feature: 'cw', fields: { at: f.optNumber, down: f.optBoolean, ms: f.optNumber, cancel: f.optBoolean, hold: f.optBoolean } },
  // The web keyer's timing for one over, logged on the desktop (LZ3AW extra
  // elements): sound-after-choice (scheduling lead + device output latency),
  // keyer timer lateness, paddle input lag. Diagnostic only.
  'cw-diag': { dir: Dir.C2S, feature: 'cw', fields: { elements: f.optNumber, wpm: f.optNumber, soundAfterChoiceMaxMs: f.optNumber, soundAfterChoiceAvgMs: f.optNumber, outputLatencyMs: f.optNumber, timerLateMaxMs: f.optNumber, timerLateAvgMs: f.optNumber, inputLagMaxMs: f.optNumber, paddleMemory: f.optString } },
  // The page keyer's timing record of one over (#244, lib/cw-keyer-timing-diag.js):
  // counts and milliseconds only, one message about 2 s after the over ends.
  // The desktop logs one line from it. Diagnostic only; unknowns are left out.
  'cw-timing': { dir: Dir.C2S, feature: 'cw', fields: { elements: f.optNumber, measured: f.optNumber, withdrawn: f.optNumber, edges: f.optNumber, mode: f.optString, wpm: f.optNumber, afterReleaseN: f.optNumber, afterReleaseMinMs: f.optNumber, afterReleaseMaxMs: f.optNumber, leadMinMs: f.optNumber, leadMedMs: f.optNumber, leadMaxMs: f.optNumber, baseLatencyMs: f.optNumber, outputLatencyMinMs: f.optNumber, outputLatencyMaxMs: f.optNumber, lastReleaseAfterStartMs: f.optNumber } },
  'save-cw-macros': { dir: Dir.C2S, feature: 'cw', fields: { macros: f.array } },

  // ─── SSTV ───────────────────────────────────────────────────────────
  'sstv-open': { dir: Dir.C2S, feature: 'sstv' },
  // freqKhz (#357): the SSTV frequency chosen on the client. The desktop tunes
  // there before the picture keys; without it, to the SSTV channel of the
  // radio's band unless the radio is already within 10 kHz of one.
  'sstv-photo': { dir: Dir.C2S, feature: 'sstv', fields: { image: f.string, mode: f.optString, freqKhz: f.optNumber, waitQuiet: f.optBoolean } },
  // #326: the picture waiting for a quiet frequency goes now.
  'sstv-send-now': { dir: Dir.C2S, feature: 'sstv' },
  // reason 'user' = the app's explicit Stop RX; bare = older apps' tab switch.
  'sstv-stop': { dir: Dir.C2S, feature: 'sstv', fields: { reason: f.optString } },
  // Whether the desktop decoder runs (NOT part of activity-state: a listening
  // decoder must not make the radio look busy). openedBy: 'app'|'desktop'|null.
  'sstv-decoder-state': { dir: Dir.S2C, feature: 'sstv', fields: { running: f.boolean, windowOpen: f.boolean, openedBy: f.optString } },
  // SSTV style packs the operator has claimed, synced both ways over the
  // pairing (a union: neither side's claim is dropped by the other). active =
  // the pack the templates are dressed in ('' = none); lookShuffle = the
  // operator's Shuffle choice for their per-callsign look. Never exchanged
  // with a Guest Pass client: a guest's templates are their own.
  'sstv-pack-claims': { dir: Dir.BOTH, feature: 'sstv', fields: { claimed: f.array, active: f.optString, lookShuffle: f.optNumber } },
  'sstv-halt-tx': { dir: Dir.C2S, feature: 'sstv' },
  // Newest first by receive time. thumbs:true (capability sstv-gallery-thumbs)
  // = 160 px JPEG dataUrls with thumb:true; the full picture on tap via
  // sstv-get-gallery-image. error = the folder could not be read (the list
  // is empty for that reason, not because there are no pictures).
  'sstv-get-gallery': { dir: Dir.C2S, feature: 'sstv', fields: { limit: f.optNumber, offset: f.optNumber, requestId: f.optString, thumbs: f.optBoolean } },
  'sstv-gallery': { dir: Dir.S2C, feature: 'sstv', fields: { images: f.array, requestId: f.optString, total: f.optNumber, error: f.optString } },
  'sstv-get-gallery-image': { dir: Dir.C2S, feature: 'sstv', fields: { filename: f.string, requestId: f.optString } },
  'sstv-gallery-image': { dir: Dir.S2C, feature: 'sstv', fields: { filename: f.string, requestId: f.optString, dataUrl: f.optString, width: f.optNumber, height: f.optNumber, error: f.optString } },
  'sstv-get-compose': { dir: Dir.C2S, feature: 'sstv' },
  'sstv-compose-state': { dir: Dir.S2C, feature: 'sstv' },
  // freqHz/rigMode: where the picture was heard (the dial when its VIS header
  // arrived) and the radio's mode then; reply there. Gallery records carry
  // the same (freqHz, freqKhz, rigMode).
  'sstv-rx-image': { dir: Dir.S2C, feature: 'sstv', fields: { image: f.string, mode: f.optString, width: f.optNumber, height: f.optNumber, timestamp: f.optNumber, weak: f.optBoolean, freqHz: f.optNumber, rigMode: f.optString, filename: f.optString } },
  // The FSK ID callsign sent after a picture (MMSSTV/QSSTV format): the
  // sending station, for "their call" in a reply. Follows its sstv-rx-image.
  'sstv-rx-fskid': { dir: Dir.S2C, feature: 'sstv', fields: { call: f.string, at: f.optNumber } },
  'sstv-rx-progress': { dir: Dir.S2C, feature: 'sstv' },
  // state 'tx' (durationSec) | 'rx' | 'auto-rx' (freqKhz). error (#357): a
  // picture was not sent and why, one line to show on the status line until
  // the next send; it comes with state 'rx' or 'auto-rx'. state 'waiting'
  // (#326): a picture is held until the frequency is quiet; waitedSec of
  // maxWaitSec, quietSec of quietNeedSec, heard 'busy'|'quiet'|'no-audio'.
  'sstv-tx-status': { dir: Dir.S2C, feature: 'sstv', fields: { state: f.string, durationSec: f.optNumber, freqKhz: f.optNumber, error: f.optString, waitedSec: f.optNumber, maxWaitSec: f.optNumber, quietSec: f.optNumber, quietNeedSec: f.optNumber, heard: f.optString } },
  // A decode ended with no picture (lock lost / discarded): leave "Receiving".
  'sstv-rx-ended': { dir: Dir.S2C, feature: 'sstv', fields: { reason: f.optString } },
  'sstv-wf-bins': { dir: Dir.S2C, feature: 'sstv', fields: { bins: f.array } },
  // Mobile toggles auto-SSTV-on-idle remotely. Banner appears on the phone
  // when desktop pushes `sstv-tx-status: { state: 'auto-rx' }`; tapping it
  // sends `enabled: false`. (Gap 14.)
  'sstv-set-auto-enabled': { dir: Dir.C2S, feature: 'sstv', fields: { enabled: f.boolean } },

  // Mobile-triggered audio reset. Same effect as the desktop's
  // Settings → ECHOCAT → "Restart audio" button: rebuild the WebRTC
  // bridge + nudge JTCAT to re-grab its DAX capture. Recovers from
  // Windows RDP audio-shuffle without touching the shack PC.
  'restart-audio': { dir: Dir.C2S, feature: 'core' },
  'restart-audio-result': { dir: Dir.S2C, feature: 'core', fields: { ok: f.boolean, error: f.string, note: f.string } },
  // Audio-bridge health push. Desktop emits ok:false with a reason
  // when the rig→phone audio source goes silent for >5s; emits ok:true
  // when audio recovers. iOS subscribes to drive auto-restart with
  // cool-down + circuit-breaker safety net.
  'audio-health': { dir: Dir.S2C, feature: 'core', fields: { ok: f.boolean, reason: f.string, since: f.number } },

  // ─── Diagnostics (Unified Bug Report) ───────────────────────────────
  // Canonical contract: status/brief-bug-report-{desktop,mobile}.md. A
  // "Report a Bug" tap on EITHER side gathers its own state, requests a
  // snapshot from the other side, and assembles one shareable report.
  // BIDIRECTIONAL — either side can be requester or responder — so both
  // types are Dir.BOTH (same as hello/signal/vfo-profiles). Do NOT pair
  // them as two one-direction types.
  //
  // `redact:true` => the snapshot is safe to paste into a PUBLIC report
  // (email masked, IPs to /24, JWT/Bearer/long-token strings stripped).
  //
  // `sections` is an any-bag object: its shape (account/connection/
  // pairedDevices/rig/tailscale/cloudTunnel/logLines, plus the mobile-only
  // `network`) mirrors the mobile BugReportAssembler HostSnapshot and
  // evolves independently, so it is intentionally untyped here. Every
  // field except requestId is optional so a refused/failed gather can
  // reply with `error` and no sections rather than going silent (which
  // would strand the requester on its 5s timeout). `platform` is an
  // object {os, osVersion, deviceModel}; `timestamp` is an ISO-8601 string.
  'request-diagnostic': { dir: Dir.BOTH, feature: 'core', fields: { requestId: f.string, redact: f.optBoolean } },
  'diagnostic-snapshot': { dir: Dir.BOTH, feature: 'core', fields: { requestId: f.string, source: f.optString, appVersion: f.optString, platform: f.optObject, timestamp: f.optString, sections: f.optObject, error: f.optString } },

  // ─── Cloud (Cognito QSO sync) ───────────────────────────────────────
  'cloud-login': { dir: Dir.C2S, feature: 'cloud' },
  'cloud-login-result': { dir: Dir.S2C, feature: 'cloud' },
  'cloud-register': { dir: Dir.C2S, feature: 'cloud' },
  'cloud-register-result': { dir: Dir.S2C, feature: 'cloud' },
  'cloud-logout': { dir: Dir.C2S, feature: 'cloud' },
  'cloud-logout-result': { dir: Dir.S2C, feature: 'cloud' },
  'cloud-get-status': { dir: Dir.C2S, feature: 'cloud' },
  'cloud-status': { dir: Dir.S2C, feature: 'cloud' },
  'cloud-sync-now': { dir: Dir.C2S, feature: 'cloud' },
  'cloud-sync-result': { dir: Dir.S2C, feature: 'cloud' },
  'cloud-bulk-upload': { dir: Dir.C2S, feature: 'cloud' },
  'cloud-upload-result': { dir: Dir.S2C, feature: 'cloud' },
  'cloud-verify-subscription': { dir: Dir.C2S, feature: 'cloud' },
  'cloud-verify-result': { dir: Dir.S2C, feature: 'cloud' },
  'cloud-save-bmac-email': { dir: Dir.C2S, feature: 'cloud', fields: { bmacEmail: f.string } },
  'cloud-bmac-result': { dir: Dir.S2C, feature: 'cloud' },
  // Billing (2026-10-14, hello capability 'cloud-billing'). `cloud-status`
  // now carries `subscription` (GET /v1/subscription/status, incl. its
  // `billing` object: state / provider / message / action / notify) plus
  // `localQsos` and `checkout`; lib/cloud-billing-ui.js decides what to
  // draw from it. Stripe: the client asks for a URL and opens it ITSELF
  // (the shack PC's browser is no use to a phone); main runs the checkout
  // watch and pushes cloud-billing-state when the payment lands. A Guest
  // Pass is refused (cloud-stripe-result {error:'guest_pass'}).
  'cloud-stripe-checkout': { dir: Dir.C2S, feature: 'cloud', fields: { plan: f.string } },
  'cloud-stripe-portal': { dir: Dir.C2S, feature: 'cloud' },
  // ECHOCAT ask 2026-11-21 (capability cloud-tunnel-enable): an owner device turns the
  // shack's Cloud Tunnel on, only when the account has Cloud access; never a Guest Pass.
  'cloud-tunnel-enable': { dir: Dir.C2S, feature: 'cloud' },
  'cloud-tunnel-result': { dir: Dir.S2C, feature: 'cloud', fields: { ok: f.boolean, error: f.optString, message: f.optString } },
  'cloud-stripe-result': { dir: Dir.S2C, feature: 'cloud', fields: { kind: f.string, url: f.optString, plan: f.optString, error: f.optString, message: f.optString } },
  'cloud-billing-state': { dir: Dir.S2C, feature: 'cloud', fields: { subscription: f.optObject, reason: f.optString, localQsos: f.optNumber } },
  'cloud-checkout-state': { dir: Dir.S2C, feature: 'cloud', fields: { phase: f.string, plan: f.optString, stripeConfigured: f.optBoolean } },

  // ─── KiwiSDR / WebSDR ───────────────────────────────────────────────
  // `password` is forwarded to KiwiSDR servers that require auth (most are
  // open). See main.js:6230. (Gap 20b.)
  'kiwi-connect': { dir: Dir.C2S, feature: 'kiwi', fields: { host: f.optString, id: f.optString, password: f.optString } },
  'kiwi-disconnect': { dir: Dir.C2S, feature: 'kiwi' },
  // QSY the SDR receiver while connected. Mobile freq input wired to this.
  'kiwi-tune': { dir: Dir.C2S, feature: 'kiwi', fields: { freqKhz: f.string, mode: f.optString } },
  // Connection state + S-meter pushed back so mobile can render the SDR card.
  'kiwi-status': { dir: Dir.S2C, feature: 'kiwi', fields: { connected: f.boolean, host: f.optString, error: f.optString, kind: f.optString } }, // kind: kiwisdr | websdr | rtl_tcp | sdrconnect (rtl_tcp and sdrconnect have no station web page: their audio rides the WebRTC voice path; a client shows an unknown kind as a plain SDR)
  // ─── APRS (phase 6, 2026-11-18; lib/aprs-echocat.js) ─────────────────
  // Only for a client whose hello lists 'aprs' (the shack lists it too). An
  // old client never sees these. The internet beacon only; the radio beacon
  // is not on the wire. docs/echocat-protocol.md "APRS" has every field.
  'aprs-subscribe': { dir: Dir.C2S, feature: 'aprs', fields: { on: f.boolean, rangeKm: f.optNumber } },
  'aprs-listen': { dir: Dir.C2S, feature: 'aprs', fields: { on: f.boolean, band: f.optString } },
  'aprs-igate': { dir: Dir.C2S, feature: 'aprs', fields: { on: f.boolean } },
  'aprs-beacon-is': { dir: Dir.C2S, feature: 'aprs' },
  // One beacon over the radio (2026-11-21, Casey's go; owner only). band is used only when
  // Listen is off and the desktop sets the radio up. Refusals: refused {of:'aprs-beacon-rf', reason, text}.
  'aprs-beacon-rf': { dir: Dir.C2S, feature: 'aprs', fields: { band: f.optString } },
  // Follow ONE call per device on APRS-IS beyond rangeKm (2026-11-21): {call: 'K5ABC'} or
  // 'K5ABC-9'; {call: ''} stops. Read only, nothing transmits. Refusals: refused {of: 'aprs-find', reason, text}.
  // aprs-stations rows also carry rf.band / rf.bands (the band the radio heard them on); rows are untyped here.
  'aprs-find': { dir: Dir.C2S, feature: 'aprs', fields: { call: f.optString } },
  // Map view (2026-11-22, lib/aprs-view.js): the map's visible area in degrees, w > e across the antimeridian;
  // {} stops. Checked strictly (finite, lat +-90, lon +-180), capped to 4000 km a side. aprs-state.feed.area
  // {n, s, e, w, capped} | null is the device's own area (feed is an object here). Read only, Guest Pass allowed.
  // Refusals: refused {of: 'aprs-view', reason: 'bad-view'|'not-subscribed'|'full', text}.
  'aprs-view': { dir: Dir.C2S, feature: 'aprs', fields: { n: f.optNumber, s: f.optNumber, e: f.optNumber, w: f.optNumber } },
  // Heard you (2026-11-22, lib/aprs-heard-you.js): aprs-state.beacon.rf.heard {until, count, lastAt} and
  // aprs-stations rows' heardMe {at, by: 'igate'|'digi', beacons, lastBeaconAt} | null ride inside the
  // untyped objects below (beacon: f.object, rows in f.optArray); docs/echocat-protocol.md has the shapes.
  'aprs-state': { dir: Dir.S2C, feature: 'aprs', fields: { feed: f.object, listen: f.object, igate: f.object, beacon: f.object, refusal: f.optString, mayBeacon: f.optBoolean, mayIgate: f.optBoolean, mayBeaconRf: f.optBoolean } },
  'aprs-stations': { dir: Dir.S2C, feature: 'aprs', fields: { op: f.string, stations: f.optArray, chunk: f.optInteger, totalChunks: f.optInteger, total: f.optInteger, add: f.optArray, update: f.optArray, gone: f.optArray } },
  // Other-VFO frequency while split is on (TX side; 0 = split off/hide).
  'freq-other': { dir: Dir.S2C, feature: 'rig', fields: { value: f.optNumber } },
  // The callsign being worked, for CW-macro {call}. C2S: a web field reports
  // what it holds (source names the field). S2C: the merged winner across
  // every desktop and web field, hydrated at connect. lib/typed-call.js.
  'typed-call': { dir: Dir.BOTH, feature: 'rig', fields: { call: f.optString, source: f.optString } },
  // Measured forward power in watts during TX (Flex TX bridge; 0 = TX over
  // / decayed). Distinct from 'power' (the rig's power SETTING) and from
  // 'tx-meter' (PC-side TX audio peak).
  'fwd-power': { dir: Dir.S2C, feature: 'rig', fields: { value: f.number } },
  'kiwi-smeter': { dir: Dir.S2C, feature: 'kiwi', fields: { dbm: f.number } },
  // Raw PCM frames. WebSDR/Kiwi sample rates vary (8000..14238 Hz). Mobile
  // routes through WebRTC instead of decoding directly — this entry exists
  // for the desktop-renderer + ECHOCAT browser path.
  'kiwi-audio': { dir: Dir.S2C, feature: 'kiwi', fields: { pcm: f.array, sampleRate: f.number } },

  // ─── PSK31 (continuous-character digital) ───────────────────────────
  // Registered 2026-08-20 FROM OBSERVED FRAMES — these two carried live
  // traffic unregistered since the PSK31 build, so the schemas mirror the
  // wire exactly (metadata optional; hydration replays add replay:true).
  'jtcat-psk-rx':      { dir: Dir.S2C, feature: 'jtcat', fields: { chars: f.string, freqHz: f.optNumber, snrDb: f.optNumber, metric: f.optNumber, replay: f.optBoolean } },
  'jtcat-psk-send':    { dir: Dir.C2S, feature: 'jtcat', fields: { text: f.string } },
  // Squelch from a remote client — same clamp + persist as the popout's
  // IPC twin (main.js jtcat-psk-set-sql).
  'jtcat-psk-set-sql': { dir: Dir.C2S, feature: 'jtcat', fields: { value: f.number } },

  // ─── JTTY (WSJT-X 3.2 keyboard/contest mode; lib/jtty-engine.js) ─────
  // Hello capability 'jtty'. jtcat-start / jtcat-set-mode accept 'JTTY'.
  // RX is MESSAGE-framed: each update is {id, text, complete, freqHz, snrDb,
  // utcMs}; an id repeats as the message grows frame by frame and closes
  // with complete:true. Hydration replays the recent rows as replay:true.
  // Send carries an optional per-message exchange profile ('unknown' |
  // 'field-day' | 'rtty-roundup'); the host REFUSES (jtcat-jtty-refused),
  // never trims, a message the grammar cannot carry (>80 chars, >16 frames).
  // potacat-meta work/open/jtty-mobile.md.
  // `epoch` = the decoding engine's start time (ms). Row ids restart at 1 per
  // engine, so a client keys rows by id WITHIN an epoch and clears its list
  // when the epoch changes (a mode round-trip rebuilds the engine).
  'jtcat-jtty-rx':          { dir: Dir.S2C, feature: 'jtcat', fields: { updates: f.array, replay: f.optBoolean, epoch: f.optNumber } },
  'jtcat-jtty-send':        { dir: Dir.C2S, feature: 'jtcat', fields: { text: f.string, profile: f.optString } },
  'jtcat-jtty-set-profile': { dir: Dir.C2S, feature: 'jtcat', fields: { profile: f.string } },
  'jtcat-jtty-refused':     { dir: Dir.S2C, feature: 'jtcat', fields: { message: f.string, reason: f.string } },

  // ─── Propagation (RBN + PSKReporter Map) ────────────────────────────
  // Server pushes the full RBN spot array (where the user is being heard)
  // and PSKReporter Map spots (FT8/digital reception reports of the user).
  // Mirrors what the local Propagation popout receives. (Gaps 15, 19.)
  // Solar/space-weather blob for the client's SFI/K/A pills - the same
  // payload the desktop status bar and Conditions panel receive (hamqsl
  // with SWPC fallback; kpHistory + alerts included). Cached + hydrated.
  'solar-data': { dir: Dir.S2C, feature: 'prop', fields: { sfi: f.optNumber, kIndex: f.optNumber, aIndex: f.optNumber } },
  'rbn-prop-spots':  { dir: Dir.S2C, feature: 'prop', fields: { spots: f.array } },
  // DXpedition + contest-station callsigns (DX Expeditions spot sources):
  // metadata[call] = {sources:'clublog,dx-world', kind:'dxpedition'|'contest',
  // entity, dates, ...}. Replayed at connect; the client marks those spots
  // (DXP / CONTEST) when settings.enableDxe and one of their sources is on.
  'expedition-callsigns': { dir: Dir.S2C, feature: 'spots', fields: { callsigns: f.array, metadata: f.optObject } },
  'pskr-map-spots':  { dir: Dir.S2C, feature: 'prop', fields: { spots: f.array } },
  'pskr-map-status': { dir: Dir.S2C, feature: 'prop', fields: { connected: f.boolean, spotCount: f.optNumber, nextPollAt: f.optNumber, pollUpdate: f.optBoolean } },

  // ─── Activity ("now") feed + idle-session results ───────────────────
  // What the station is doing right now — the router for a mobile app
  // that opens INTO the running activity (idle WSPR, JS8, an SSTV decode
  // worth waiting out). Cached and hydrated FIRST in the connect burst so
  // the client can route before content arrives. One PRIMARY activity by
  // design; a `secondary` field can grow later without breaking the shape.
  // activity: 'idle'|'jtcat'|'js8'|'psk31'|'wspr'|'sstv'|'freedv'.
  // busy answers "should I wait": {tx, decoding, progress?, etaMs?}.
  // wspr detail.band: the band while hopping, for display only (#1566).
  'activity-state': { dir: Dir.S2C, feature: 'activity', fields: {
    activity: f.string, auto: f.boolean, since: f.number,
    detail: f.optObject, busy: f.optObject,
  } },
  // The WSPR session's ACCUMULATED spots (cap 500) — what the desktop's
  // popout shows after an hour of idle WSPR, not just the last 2-minute
  // batch. jtcat-wspr-spots keeps its shipped replace-the-list semantics;
  // this is the new session-scope feed. active:false = the session ended
  // (mode changed away) but its results remain serveable.
  // today = the per-UTC-day rollup ({date, decoded, uniqueCalls, bestDxMi,
  // bestDxCall, uploadedWsprnet, sentPskr}). Field-name honesty is load-
  // bearing: wsprnet uploads are request/response (ACCEPTED); PSKReporter
  // is fire-and-forget UDP (SENT — there is no ack; never render
  // "received").
  'wspr-session': { dir: Dir.S2C, feature: 'activity', fields: {
    startedAt: f.number, count: f.integer, active: f.boolean, spots: f.array,
    today: f.optObject,
  } },

  // ─── JS8 (native HF messaging) ──────────────────────────────────────
  // JS8 is decoded/transmitted by POTACAT itself (lib/js8-engine.js); the
  // phone is a full peer of the desktop JS8 window: same conversation
  // store, same unread counts, same groups. Conversation state lives in
  // MAIN — the phone renders it, never owns it.
  //
  // Guest Pass: js8-start/js8-stop/js8-heartbeat/js8-send are REFUSED for
  // guests (they key or configure the host's transmitter); browsing threads
  // is allowed (RX-only). A refusal answers with js8-send-result
  // {ok:false, error} so the guest's UI shows why instead of doing nothing.
  // reqId (declared, not merely tolerated — mobile ask 2026-08-09) lets a
  // host-side start failure answer on js8-send-result attributed to the tap.
  'js8-start': { dir: Dir.C2S, feature: 'js8', fields: { reqId: f.optString } },
  'js8-stop': { dir: Dir.C2S, feature: 'js8', fields: { reqId: f.optString } },
  // enabled toggles the scheduler (session-only on the host, 30-min attended
  // watchdog); intervalMin (5-60) persists. Either field alone is valid.
  // enabled:true also TRANSMITS one heartbeat immediately (a button named HB
  // that only arms a timer is not a heartbeat) — expect js8-state.txQueue to
  // tick right after enabling.
  'js8-heartbeat': { dir: Dir.C2S, feature: 'js8', fields: { enabled: f.optBoolean, intervalMin: f.optInteger, reqId: f.optString } },
  // Send ONE heartbeat now (momentary, repeatable) — distinct from the
  // js8-heartbeat scheduler toggle. Guest-refused (keys the rig).
  'js8-send-hb': { dir: Dir.C2S, feature: 'js8', fields: { reqId: f.optString } },
  // ⚙ opt-ins. HB ACK arms automatic TX (guest-refused, session-only on the
  // host); the APRS gate is a persisted internet-only setting (guest-refused —
  // it publishes under the OWNER's callsign).
  'js8-set-hback': { dir: Dir.C2S, feature: 'js8', fields: { enabled: f.optBoolean } },
  'js8-set-aprs-gate': { dir: Dir.C2S, feature: 'js8', fields: { enabled: f.optBoolean } },
  // Idle Mode (Auto-RX) — capability 'idle-mode'. Every field optional and
  // validated alone: mode sstv|wspr|psk31|js8|jtty|aprs (aprs: APRS phase 4, the radio listens on the APRS frequency; jtty = 20m day / 40m
  // night), enabled, timeoutMin 5-1440, wsprBand, wsprHop, pskBand. Owner
  // only. Echoed via the settings blob (idleRxMode, enableAutoSstv,
  // autoSstvInactivityMin, idleWsprBand, idleWsprBandHop, idlePskBand) after
  // every set; idle-mode-result answers the sender.
  // Turn one of the owner's SAVED DX cluster nodes on/off (capability
  // 'cluster-node-choice'; the list rides the settings blob as
  // clusterNodeChoices). Owner only; at most 3 on; a refusal comes back as
  // cluster-node-result {ok:false, error} and the blob re-echoes the truth.
  // Watchlist sync: edit the general watchlist by operation (entries
  // "CALL[:band][:mode]" or a state token, compared whole and case-
  // insensitively); the blob's `watchlist` is the truth after every edit.
  'watchlist-edit': { dir: Dir.C2S, feature: 'spots', fields: { add: f.optArray, remove: f.optArray, reqId: f.optString } },
  'watchlist-result': { dir: Dir.S2C, feature: 'spots', fields: { ok: f.boolean, error: f.optString, reqId: f.optString, added: f.optArray, removed: f.optArray } },
  'set-cluster-node': { dir: Dir.C2S, feature: 'spots', fields: { id: f.string, enabled: f.boolean, reqId: f.optString } },
  'cluster-node-result': { dir: Dir.S2C, feature: 'spots', fields: { ok: f.boolean, error: f.optString, reqId: f.optString } },
  'set-idle-rx': { dir: Dir.C2S, feature: 'idle-mode', fields: { mode: f.optString, enabled: f.optBoolean, timeoutMin: f.optInteger, wsprBand: f.optString, wsprHop: f.optBoolean, pskBand: f.optString, reqId: f.optString } },
  'idle-mode-result': { dir: Dir.S2C, feature: 'idle-mode', fields: { ok: f.boolean, applied: f.optArray, rejected: f.optArray, error: f.optString, reqId: f.optString } },
  // Outbound SMS/email via APRS (owner-only): host builds the padded packet
  // + sequence from settings-configured gateways; result rides js8-send-result.
  'js8-send-sms': { dir: Dir.C2S, feature: 'js8', fields: { kind: f.optString, to: f.optString, text: f.optString, reqId: f.optString } },
  // Reachability, the other direction (heartbeat map): stations whose SNR
  // replies prove they hear US. Same shape as js8-heard.
  'js8-heard-by': { dir: Dir.S2C, feature: 'js8', fields: { list: f.optArray } },
  // Mail (DM-class, owner-only): one message on store, full list at connect,
  // read-marks from the phone.
  'js8-mail': { dir: Dir.S2C, feature: 'js8', fields: { id: f.optString, from: f.optString, text: f.optString, utc: f.optNumber } },
  'js8-mail-list': { dir: Dir.S2C, feature: 'js8', fields: { messages: f.optArray } },
  'js8-mail-read': { dir: Dir.C2S, feature: 'js8', fields: { id: f.optString } },
  // Joined @NETS from the phone (portable operating; mobile RESPONSE §5).
  'js8-set-groups': { dir: Dir.C2S, feature: 'js8', fields: { groups: f.optString } },
  // Transmit. `to` is the destination (callsign or @GROUP) — the HOST
  // composes the addressed form, so the phone never learns the "@GROUP text"
  // vs "CALL: text" rules. reqId (client-chosen) rides back on the result so
  // the phone can match refusals to taps.
  'js8-send': { dir: Dir.C2S, feature: 'js8', fields: { text: f.string, to: f.optString, reqId: f.optString } },
  'js8-send-result': { dir: Dir.S2C, feature: 'js8', fields: { ok: f.boolean, error: f.optString, text: f.optString, frames: f.optInteger, waiting: f.optBoolean, reqId: f.optString } },
  // Opening a thread marks it read on the HOST (the one unread truth) and
  // answers with js8-thread. Closing releases the auto-read claim.
  'js8-thread-open': { dir: Dir.C2S, feature: 'js8', fields: { id: f.string } },
  'js8-thread-closed': { dir: Dir.C2S, feature: 'js8' },
  // Log a conversation: C2S {id} asks the HOST to extract the QSO from the
  // thread (lib/js8-qso.js — reports each way, latest-exchange times, grid,
  // dial+offset frequency); S2C replies with {id, prefill} (prefill null +
  // error when there is nothing to log). The phone opens its own log form
  // with the prefill and submits via the existing log-qso channel, so
  // uuid/cloud-merge/session-contacts apply unchanged. Refused for guests
  // (it writes the owner's logbook).
  'js8-log-prefill': { dir: Dir.BOTH, feature: 'js8', fields: { id: f.string, prefill: f.optObject, error: f.optString, reqId: f.optString } },
  'js8-thread': { dir: Dir.S2C, feature: 'js8', fields: { thread: f.optObject } },
  // Tune the rig to a band's JS8 dial (14078 kHz and friends — the host
  // owns the table). Refused for guests. The result shows up as
  // js8-state.band/dialHz plus the normal radio-status stream.
  'js8-set-band': { dir: Dir.C2S, feature: 'js8', fields: { band: f.string, reqId: f.optString } },
  // Engine + station snapshot. Cached server-side and hydrated at connect.
  // station = { call, grid }. txQueue = frames waiting for their period.
  // dialHz/band (2026-08-09): where the rig is — band-granular pushes on
  // QSY (the Hz-live stream stays on the radio-status broadcast).
  'js8-state': { dir: Dir.S2C, feature: 'js8', fields: { running: f.boolean, tx: f.optBoolean, txQueue: f.optInteger, submode: f.optString, heartbeat: f.optBoolean, heartbeatMin: f.optInteger, station: f.optObject, dialHz: f.optNumber, band: f.optString, txTotal: f.optInteger, txWaiting: f.optInteger, hbNextAt: f.optNumber, hbAck: f.optBoolean, swrAutoTune: f.optBoolean, aprsGate: f.optBoolean, aprsGateUp: f.optBoolean, txOffset: f.optNumber, rxOffset: f.optNumber, swrTripped: f.optBoolean, swrMessage: f.optString, groups: f.optArray, mailUnread: f.optInteger } },
  // Conversation list push: list rows are the store's list() shape
  // ({id, call, isGroup, unread, lastUtc, lastText, lastDir, hbCount,
  // count}); unread is the total badge; when one thread changed, changed
  // carries its id and thread the full content so an open view updates
  // without a round trip. Cached + hydrated at connect.
  'js8-threads': { dir: Dir.S2C, feature: 'js8', fields: { list: f.array, unread: f.integer, changed: f.optString, thread: f.optObject } },
  // Stations audible now ({call, snr, utc, grid}), newest first, cap 40.
  'js8-heard': { dir: Dir.S2C, feature: 'js8', fields: { list: f.array } },

  // ─── Voice macros / preferences / decorations ───────────────────────
  // voice-macro-sync flows BOTH ways: phone uploads a recording (audio is
  // base64-encoded WebM), and at startup the server pushes existing
  // recordings down to the phone the same shape. Earlier the schema only
  // declared C2S. (Gap 3.)
  'voice-macro-sync': { dir: Dir.BOTH, feature: 'misc', fields: { idx: f.integer, label: f.optString, audio: f.optString, hash: f.optString } },
  // voice-macro-delete flows BOTH ways too: the phone deletes a slot, and the
  // desktop sends it when its own Del empties a slot and as the voice-macro-get
  // answer for a slot that is empty now. A client that checks direction
  // dropped the S2C form until 2026-10-25 (echocat).
  'voice-macro-delete': { dir: Dir.BOTH, feature: 'misc', fields: { idx: f.integer } },
  // voice-macro-manifest (2026-10-24): at connect, a client that declared the
  // hello capability 'voice-macro-manifest' gets labels + a content hash per
  // recorded slot instead of every recording (270 KB of unchanged audio went
  // out on every reconnect). It asks for a slot with voice-macro-get when its
  // own copy's hash differs or it has none; the answer is voice-macro-sync
  // (with `hash`), or voice-macro-delete when the slot is empty now.
  'voice-macro-manifest': { dir: Dir.S2C, feature: 'misc', fields: { macros: f.array } },
  'voice-macro-get': { dir: Dir.C2S, feature: 'misc', fields: { idx: f.integer } },
  // Mobile macro-button tap → desktop plays the recorded clip out the rig
  // via the existing local voice-macro-ptt path. No payload back; TX state
  // surfaces via the regular status broadcast. (Gap 18.)
  'voice-macro-play': { dir: Dir.C2S, feature: 'misc', fields: { idx: f.integer } },
  // The device's own recording, played once and not stored (cap 'pass-voice-macros').
  'voice-macro-play-audio': { dir: Dir.C2S, feature: 'misc', fields: { audio: f.string, label: f.optString } },
  'voice-macro-stop': { dir: Dir.C2S, feature: 'misc' },
  'voice-macro-playing': { dir: Dir.S2C, feature: 'misc', fields: { playing: f.boolean, label: f.optString } },

  // JTCAT: hold TX freq toggle. When on, AUTO setTxFreq() calls (QSO state
  // machine, reply station-follow, quiet-freq pickers) are ignored — the
  // pinned TX freq stays put while RX still tracks responders. Deliberate
  // operator moves (jtcat-set-tx-freq / popout TX box / waterfall) are
  // honored and become the new pinned value (WSJT-X "Hold Tx Freq" parity,
  // KF0U 2026-07-17). K0OTC 2026-05-04: requested for fixed-freq park
  // operation while still using auto-Seq for QSO completion.
  'jtcat-set-hold-tx-freq': { dir: Dir.C2S, feature: 'jtcat', fields: { enabled: f.boolean } },
  'jtcat-hold-tx-state':    { dir: Dir.S2C, feature: 'jtcat', fields: { enabled: f.boolean } },
  // voice-macro-labels: server pushes the 5-slot label array on connect,
  // and again whenever the desktop UI saves new labels. (Gap 2.)
  'voice-macro-labels': { dir: Dir.S2C, feature: 'misc', fields: { labels: f.array } },
  'save-echo-pref': { dir: Dir.C2S, feature: 'misc' },
  'save-custom-cat-buttons': { dir: Dir.C2S, feature: 'misc', fields: { buttons: f.array } },
  'colorblind-mode': { dir: Dir.S2C, feature: 'misc', fields: { enabled: f.boolean } },
  'cluster-state': { dir: Dir.S2C, feature: 'misc', fields: { connected: f.boolean } },
  // qrz-names: server pushes a {CALLSIGN: 'Display Name'} map after each
  // batch QRZ lookup so the phone can label spot rows without doing its
  // own QRZ calls. (Gap 7.)
  'qrz-names': { dir: Dir.S2C, feature: 'misc', fields: { data: f.object } },
});

/**
 * First-message types accepted from a *legacy* (pre-v1) client. When a
 * client's first frame is one of these instead of `hello`, the server
 * should fall back to v0 behavior — i.e. skip the version handshake and
 * keep the connection alive, but mark capabilities as v0.
 *
 * The legacy browser ECHOCAT sends `auth` first. Keep that working
 * forever; native clients are expected to lead with `hello`.
 */
const LEGACY_FIRST_MESSAGE_TYPES = Object.freeze(['auth']);

/**
 * Return true if `type` is registered.
 */
function isKnownType(type) {
  return Object.prototype.hasOwnProperty.call(MESSAGES, type);
}

/**
 * Return the registry entry for `type` (or undefined).
 */
function describe(type) {
  return MESSAGES[type];
}

/**
 * Validate a parsed message object.
 *
 * Returns `{ ok: true }` on success, or
 * `{ ok: false, error: string, field?: string }` on failure.
 *
 * `expectedDir` is optional. When provided ('s2c' or 'c2s'), the
 * validator will refuse messages whose registered direction is the
 * opposite (i.e. a server that receives a `spots` push from a client
 * is misbehaving and we want to catch it).
 */
function validate(msg, expectedDir) {
  if (msg == null || typeof msg !== 'object') {
    return { ok: false, error: 'message must be an object' };
  }
  if (typeof msg.type !== 'string' || msg.type.length === 0) {
    return { ok: false, error: 'message.type missing or not a string' };
  }
  const def = MESSAGES[msg.type];
  if (!def) return { ok: false, error: 'unknown message type', field: 'type' };

  if (expectedDir && def.dir !== Dir.BOTH && def.dir !== expectedDir) {
    return { ok: false, error: `message ${msg.type} not allowed in direction ${expectedDir}` };
  }

  if (def.fields) {
    for (const [name, spec] of Object.entries(def.fields)) {
      const required = spec.required !== false;
      // Treat explicit `null` the same as absent (standard JSON-over-
      // wire semantics). Senders emit unset optional fields as `null`
      // (e.g. jtcat-wspr-spots carries `error: null` on a successful
      // batch); counting null as "present" then type-checking it as a
      // string silently DROPPED the whole message in parse(). A null
      // required field still fails below (as "required"). Mirrored in
      // the mobile port src/protocol/echocatProtocol.ts.
      const present = Object.prototype.hasOwnProperty.call(msg, name) && msg[name] !== undefined && msg[name] !== null;
      if (!present) {
        if (required) return { ok: false, error: `field ${name} is required`, field: name };
        continue;
      }
      const value = msg[name];
      const tcheck = checkType(value, spec);
      if (!tcheck.ok) return { ok: false, error: `field ${name}: ${tcheck.error}`, field: name };
    }
  }
  return { ok: true };
}

function checkType(value, spec) {
  switch (spec.type) {
    case 'any':
      return { ok: true };
    case 'string':
      return typeof value === 'string'
        ? { ok: true }
        : { ok: false, error: 'expected string' };
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
        ? { ok: true }
        : { ok: false, error: 'expected finite number' };
    case 'integer':
      return Number.isInteger(value)
        ? { ok: true }
        : { ok: false, error: 'expected integer' };
    case 'boolean':
      return typeof value === 'boolean'
        ? { ok: true }
        : { ok: false, error: 'expected boolean' };
    case 'array':
      return Array.isArray(value)
        ? { ok: true }
        : { ok: false, error: 'expected array' };
    case 'object':
      return value && typeof value === 'object' && !Array.isArray(value)
        ? { ok: true }
        : { ok: false, error: 'expected object' };
    case 'oneOf':
      return spec.values.includes(value)
        ? { ok: true }
        : { ok: false, error: `expected one of [${spec.values.join(',')}]` };
    default:
      return { ok: false, error: `unknown spec type ${spec.type}` };
  }
}

/**
 * Parse + validate a raw text frame from the wire.
 *
 * Returns `{ ok: true, msg }` or `{ ok: false, error }`.
 */
function parse(rawText, expectedDir) {
  let msg;
  try {
    msg = JSON.parse(rawText);
  } catch {
    return { ok: false, error: 'invalid JSON' };
  }
  const v = validate(msg, expectedDir);
  if (!v.ok) return { ok: false, error: v.error, field: v.field, raw: msg };
  return { ok: true, msg };
}

/**
 * Encode a message object to the wire format. Validates first; throws
 * on a malformed message rather than silently sending garbage.
 *
 * Server sites that broadcast structured-but-untyped payloads can pass
 * `{skipValidate: true}` to opt out — we do this for `status` and a
 * handful of pass-through messages whose shapes haven't been pinned
 * yet. Audit and remove these escapes over time.
 */
function encode(msg, opts = {}) {
  if (!opts.skipValidate) {
    const v = validate(msg);
    if (!v.ok) {
      const err = new Error(`echocat-protocol: refused to encode invalid message: ${v.error}`);
      err.code = 'PROTOCOL_INVALID';
      err.field = v.field;
      throw err;
    }
  }
  return JSON.stringify(msg);
}

/**
 * Server hello builder. Server sends this immediately after the WS
 * upgrade — before auth-mode — for any client that has indicated
 * (via a `hello` first frame) that it speaks v1+.
 */
function buildServerHello(opts) {
  return {
    type: 'hello',
    protocolVersion: PROTOCOL_VERSION,
    serverVersion: opts && opts.serverVersion ? String(opts.serverVersion) : '',
    capabilities: opts && opts.capabilities ? opts.capabilities : [],
    rigModel: opts && opts.rigModel ? String(opts.rigModel) : '',
    now: opts && Number.isFinite(opts.now) ? opts.now : Date.now(),
  };
}

/**
 * Client hello builder. Native and CLI clients send this first.
 * Browser ECHOCAT does not, and falls back to legacy v0 mode.
 */
function buildClientHello(opts) {
  return {
    type: 'hello',
    protocolVersion: PROTOCOL_VERSION,
    clientVersion: opts && opts.clientVersion ? String(opts.clientVersion) : '',
    clientPlatform: opts && opts.clientPlatform ? String(opts.clientPlatform) : '',
    // Capability advertisement (Architecture B, v1.9). Lets the host
    // decide whether to forward auto-logged QSOs (qso-attributed) or
    // surface log-error per the hard rule. The hello schema already
    // declares capabilities as f.optArray, so this is additive.
    capabilities: Array.isArray(opts && opts.capabilities) ? opts.capabilities : [],
  };
}

/**
 * Decide compatibility between a remote `hello` and the local
 * PROTOCOL_VERSION. Both sides should call this with the peer's
 * advertised version.
 *
 * Returns:
 *   - { compatible: true }                        — same major
 *   - { compatible: true, downgrade: true }       — peer is older but within range
 *   - { compatible: false, reason: string }       — close the socket
 */
function checkCompatibility(peerVersion) {
  if (typeof peerVersion !== 'number' || !Number.isInteger(peerVersion) || peerVersion < 0) {
    return { compatible: false, reason: 'peer protocolVersion missing or not an integer' };
  }
  if (peerVersion === PROTOCOL_VERSION) return { compatible: true };
  if (Math.abs(peerVersion - PROTOCOL_VERSION) > 1) {
    return {
      compatible: false,
      reason: `peer protocolVersion ${peerVersion} is too far from ours (${PROTOCOL_VERSION})`,
    };
  }
  return { compatible: true, downgrade: peerVersion < PROTOCOL_VERSION };
}

module.exports = {
  PROTOCOL_VERSION,
  CLOSE_CODES,
  Dir,
  MESSAGES,
  LEGACY_FIRST_MESSAGE_TYPES,
  isKnownType,
  describe,
  validate,
  parse,
  encode,
  buildServerHello,
  buildClientHello,
  checkCompatibility,
};
