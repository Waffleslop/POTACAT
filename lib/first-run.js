// A shorter first run: the steps of the Welcome flow, where it resumes, and the
// local milestone markers a later "getting started" card ticks from.
//
// The flow is one decision per screen inside the Welcome dialog:
//   station  callsign, grid square, look, and the usage statistics choice
//   where    where the radio is: here, another computer running POTACAT, or
//            no radio yet
//   radio    which radio (only after "here"): the model first, then what
//            POTACAT fills in from it (lib/rig-quick-setup.js)
//   check    the radio check: Station Setup's "POTACAT can control your radio"
//            and "Hearing the radio" steps, inline (lib/radio-check.js). It
//            reads CAT and listens; nothing transmits.
//   cloud    POTACAT Cloud, offered once after the radio check (passed, failed
//            or skipped): start the trial, sign in, or "Home network only".
//            Every exit goes on to the phone pairing screen
//            (renderer/first-run-cloud.js). Only after "here": a computer
//            that is another shack's screen, or has no radio yet, has nothing
//            for Cloud to reach, and a trial started then would run out before
//            the radio arrives.
// Later steps are added to STEPS as they are built; each screen's code asks
// this module what comes next.
//
// settings.firstRun turns false when the station step is finished, not at the
// end of the flow. main.js telemetryAllowed() and lib/launch-ping.js key off
// firstRun, so nothing is sent before the operator has seen the statistics
// choice on that screen, and nothing waits on the later steps.
//
// State lives in settings.firstRunState (a machine-scoped key, main.js
// GLOBAL_KEYS): { step, where, draft, milestones, rigId, radioCheck, cloud,
// cloudDraft, fresh }. Everything here is pure; the renderer saves what these
// functions return. The milestone markers stay on this computer. The only
// thing reported is the anonymous onboarding events of lib/onboarding-events.js
// (first run, Cloud step shown / skipped / accepted / signed in), sent only
// when the operator shares usage statistics. The Cloud password is never in
// this state: only the email typed so far is kept, so a close resumes with it.
//
// Dual-mode: require() in tests, window.FirstRun in the renderer.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.FirstRun = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const STEPS = ['station', 'where', 'radio', 'check', 'cloud'];

  // How the Cloud step ended.
  //   trial    a new account, its free trial started from this step
  //   signin   an existing account signed in from this step
  //   already  this computer was signed in before the step (nothing asked)
  //   home     "Home network only": no account; the phone pairs on the LAN
  const CLOUD_CHOICES = ['trial', 'signin', 'already', 'home'];
  // The onboarding event each choice is (lib/onboarding-events.js). 'already'
  // asked nothing, so it is not counted.
  const CLOUD_EVENTS = { trial: 'cloud-accepted', signin: 'cloud-signin', home: 'cloud-skipped' };
  // The Cloud form's two modes: a new account, or signing in to one.
  const CLOUD_MODES = ['trial', 'signin'];
  // Cloud's own password rule (POST /v1/auth/register).
  const PASSWORD_MIN = 8;

  // The three answers to "Where is your radio?" and what each one opens.
  //   here    the radio is on this computer or its network: the "which radio" step
  //   remote  another computer runs POTACAT with the radio: the shack pairing panel
  //   none    no radio yet: close the flow, the spots table is the main window
  const WHERE = {
    here: { action: 'radio-step' },
    remote: { action: 'remote-panel' },
    none: { action: 'spots' },
  };

  // Local markers, each a time (ms) or absent. phoneConnected also reads the
  // existing settings.echocatAppConnected flag, so a phone that connected
  // before this module existed still counts.
  const MILESTONES = ['radioCheck', 'cloudOn', 'phoneConnected', 'firstQso', 'logImported'];

  // How the radio check ended. 'passed' also sets the radioCheck milestone;
  // 'failed' and 'skipped' are kept so the getting-started card can offer the
  // check again (the card is a later part of this work).
  const RADIO_CHECK_RESULTS = ['passed', 'failed', 'skipped'];

  function isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }

  /** A clean state from whatever settings.firstRunState holds (missing, old, damaged). */
  function normalize(raw) {
    const r = isObj(raw) ? raw : {};
    const out = {
      step: STEPS.includes(r.step) ? r.step : 'station',
      where: Object.prototype.hasOwnProperty.call(WHERE, r.where) ? r.where : null,
      draft: null,
      milestones: {},
      rigId: typeof r.rigId === 'string' && r.rigId && r.rigId.length <= 64 ? r.rigId : null,
      radioCheck: null,
      cloud: null,
      cloudDraft: null,
      fresh: r.fresh === true,
    };
    if (isObj(r.cloud) && CLOUD_CHOICES.includes(r.cloud.choice)) {
      const at = Number(r.cloud.at);
      out.cloud = { choice: r.cloud.choice, at: Number.isFinite(at) && at > 0 ? at : 0 };
    }
    // Only the email and the mode: a password is never read back from here.
    if (isObj(r.cloudDraft)) {
      out.cloudDraft = {
        email: typeof r.cloudDraft.email === 'string' ? r.cloudDraft.email.trim().slice(0, 254) : '',
        mode: CLOUD_MODES.includes(r.cloudDraft.mode) ? r.cloudDraft.mode : 'trial',
      };
    }
    if (r.step === 'done') out.step = 'done';
    if (isObj(r.draft)) {
      out.draft = {
        callsign: typeof r.draft.callsign === 'string' ? r.draft.callsign.slice(0, 12) : '',
        grid: typeof r.draft.grid === 'string' ? r.draft.grid.slice(0, 8) : '',
      };
    }
    if (isObj(r.milestones)) {
      for (const k of MILESTONES) {
        const t = Number(r.milestones[k]);
        if (Number.isFinite(t) && t > 0) out.milestones[k] = t;
      }
    }
    if (isObj(r.radioCheck) && RADIO_CHECK_RESULTS.includes(r.radioCheck.result)) {
      const at = Number(r.radioCheck.at);
      out.radioCheck = { result: r.radioCheck.result, at: Number.isFinite(at) && at > 0 ? at : 0 };
    }
    return out;
  }

  /**
   * Which step to open, or null for none.
   * A new install (firstRun) opens at the station step, every launch until that
   * step is finished. force (F11, "set up again") opens at the station step,
   * with the saved values filled in. An existing install, or one that finished
   * the station step, sees nothing unasked: a later step is resumed from the
   * getting-started card, never by reopening the flow at launch.
   */
  function openAt(settings, opts) {
    const s = settings || {};
    if ((opts && opts.force) || s.firstRun) return 'station';
    return null;
  }

  /** The step a card's "continue" opens: where the operator stopped. */
  function resumeStep(settings) {
    const s = settings || {};
    if (s.firstRun) return 'station';
    const st = normalize(s.firstRunState);
    return st.step === 'done' ? null : st.step;
  }

  function stepIndex(step) { return STEPS.indexOf(step); }
  function nextStep(step) {
    const i = stepIndex(step);
    return i >= 0 && i < STEPS.length - 1 ? STEPS[i + 1] : null;
  }
  function backStep(step) {
    const i = stepIndex(step);
    return i > 0 ? STEPS[i - 1] : null;
  }
  /** "Step 1 of 4" */
  function stepLabel(step) {
    const i = stepIndex(step);
    return i < 0 ? '' : `Step ${i + 1} of ${STEPS.length}`;
  }

  // Maidenhead: 4, 6 or 8 characters (FN20, FN20jb, FN20jb12).
  const GRID_RE = /^[A-R]{2}[0-9]{2}(?:[A-X]{2}(?:[0-9]{2})?)?$/i;

  /**
   * The grid box, read. Blank is allowed and means "not set": nothing invents a
   * location for the operator. Returns { grid, error }: grid '' when blank, the
   * usual spelling (FN20jb) when valid; error is the sentence to show otherwise.
   */
  function readGrid(text) {
    const t = String(text == null ? '' : text).replace(/\s+/g, '');
    if (!t) return { grid: '', error: null };
    if (!GRID_RE.test(t)) {
      return { grid: null, error: 'That is not a grid square. A grid square is 4 or 6 characters, for example FN20 or FN20jb. Leave it blank if you are not sure.' };
    }
    const g = t.slice(0, 4).toUpperCase() + t.slice(4, 6).toLowerCase() + t.slice(6);
    return { grid: g, error: null };
  }

  /** The line under the grid box: what the grid is for, or what a blank one means. */
  function gridNote(text) {
    const t = String(text == null ? '' : text).trim();
    if (!t) return 'No grid square yet. Distances and your place on the map stay blank until you add one in Settings > Station.';
    return 'Used for distances, the map and your log.';
  }

  function readCallsign(text) {
    return String(text == null ? '' : text).replace(/\s+/g, '').toUpperCase().slice(0, 12);
  }

  /**
   * Finishing the station step. fields: { callsign, grid, telemetry, appVersion, fresh }.
   * fresh: settings.firstRun was still true, so this is a new install's first
   * run (not F11 on an install that finished it long ago); only such a flow
   * reports the Cloud step's onboarding events.
   * Returns { error } when the grid is not a grid square, otherwise
   * { patch, state }: patch is the one settings save, and it is the save that
   * turns firstRun false (and so releases the held launch ping, if allowed).
   */
  function finishStation(stateIn, fields) {
    const f = fields || {};
    const g = readGrid(f.grid);
    if (g.error) return { error: g.error };
    const state = normalize(stateIn);
    state.draft = null;
    state.step = 'where';
    if (f.fresh === true) state.fresh = true;
    const patch = {
      myCallsign: readCallsign(f.callsign),
      grid: g.grid,
      enableTelemetry: f.telemetry === true,
      firstRun: false,
      firstRunState: state,
    };
    if (f.appVersion) patch.lastVersion = f.appVersion;
    return { patch, state };
  }

  /**
   * The flow closed part-way (Esc or the close button) on the station step: keep
   * what was typed so the next open shows it again. Nothing else changes, and
   * firstRun stays as it is.
   */
  function keepDraft(stateIn, fields) {
    const f = fields || {};
    const state = normalize(stateIn);
    state.draft = { callsign: readCallsign(f.callsign), grid: String(f.grid == null ? '' : f.grid).trim().slice(0, 8) };
    return state;
  }

  /**
   * An answer to "Where is your radio?". Returns { action, state, patch } or
   * { error } for an unknown answer. "Here" goes on to the "which radio" step;
   * "another computer" stays on this step for the pairing panel; "no radio
   * yet" ends the flow.
   */
  function chooseWhere(stateIn, choice) {
    if (!Object.prototype.hasOwnProperty.call(WHERE, choice)) return { error: 'unknown choice' };
    const state = normalize(stateIn);
    state.where = choice;
    // The remote panel is still part of this step (the operator pairs, then
    // presses Get Started).
    state.step = choice === 'here' ? 'radio' : choice === 'remote' ? 'where' : 'done';
    return { action: WHERE[choice].action, state, patch: { firstRunState: state } };
  }

  /**
   * The radio was saved on the "which radio" step. rigId is the rig it saved,
   * so going Back and saving again changes that rig instead of adding another.
   */
  function saveRadio(stateIn, rigId) {
    const state = normalize(stateIn);
    if (typeof rigId === 'string' && rigId) state.rigId = rigId.slice(0, 64);
    state.step = 'check';
    return { state, patch: { firstRunState: state } };
  }

  /** Whether the Cloud step is offered: only when the radio is on this computer or its network. */
  function offersCloud(stateIn) {
    return normalize(stateIn).where === 'here';
  }

  /**
   * The radio check ended: 'passed' (both steps work), 'failed' (Done with a
   * step still not working) or 'skipped'. Keeps the result (a pass is also the
   * radioCheck milestone) and goes on to the Cloud step whichever way it
   * ended: Cloud does not need the check to have passed.
   */
  function finishCheck(stateIn, result, now) {
    let state = normalize(stateIn);
    if (!RADIO_CHECK_RESULTS.includes(result)) return { error: 'unknown result' };
    const at = Number(now) || Date.now();
    state.radioCheck = { result, at };
    if (result === 'passed') state = markMilestone(state, 'radioCheck', at);
    state.step = offersCloud(state) ? 'cloud' : 'done';
    state.draft = null;
    return { state, patch: { firstRunState: state } };
  }

  // --- The Cloud step ---------------------------------------------------------

  /** The values the Cloud screen opens with: the email kept by a close, the mode, the callsign. */
  function cloudFields(settings) {
    const s = settings || {};
    const st = normalize(s.firstRunState);
    const d = st.cloudDraft;
    const callsign = readCallsign(s.myCallsign);
    return {
      email: d ? d.email : '',
      mode: d ? d.mode : 'trial',
      callsign,
      needCallsign: !CALLSIGN_RE.test(callsign),
    };
  }

  /**
   * The flow closed (Esc, the close button) on the Cloud step: keep the email
   * and the mode so it resumes as it was. The password is never kept.
   */
  function keepCloudDraft(stateIn, fields) {
    const f = fields || {};
    const state = normalize(stateIn);
    state.cloudDraft = {
      email: String(f.email == null ? '' : f.email).trim().slice(0, 254),
      mode: CLOUD_MODES.includes(f.mode) ? f.mode : 'trial',
    };
    return { state, patch: { firstRunState: state } };
  }

  const CALLSIGN_RE = /^[A-Z0-9/]{3,12}$/;
  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

  /**
   * The Cloud form, read before anything is sent. fields: { mode, email,
   * password, callsign }. A new account needs an email, a password of at least
   * PASSWORD_MIN characters and the callsign (asked here only when the station
   * step left it blank). Signing in takes the email or the callsign, as
   * Settings > Cloud does. Returns { error, field } or { email, password, callsign }.
   */
  function readCloudForm(fields) {
    const f = fields || {};
    const mode = CLOUD_MODES.includes(f.mode) ? f.mode : 'trial';
    const email = String(f.email == null ? '' : f.email).trim();
    const password = String(f.password == null ? '' : f.password);
    const callsign = readCallsign(f.callsign);
    if (mode === 'signin') {
      if (!email) return { error: 'Type the email (or callsign) of your POTACAT Cloud account.', field: 'email' };
      if (!password) return { error: 'Type your POTACAT Cloud password.', field: 'password' };
      return { email, password, callsign };
    }
    if (!EMAIL_RE.test(email)) return { error: 'Type your email address, for example name@example.com.', field: 'email' };
    if (password.length < PASSWORD_MIN) return { error: `Choose a password of at least ${PASSWORD_MIN} characters.`, field: 'password' };
    if (!CALLSIGN_RE.test(callsign)) return { error: 'Type your callsign. Your Cloud account and its address are named after it.', field: 'callsign' };
    return { email, password, callsign };
  }

  // Node's "could not reach the server" errors, and the Cloud client's timeout.
  const OFFLINE_CODES = ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENETUNREACH', 'EHOSTUNREACH', 'ECONNABORTED'];

  /**
   * What the Cloud screen says when Cloud refuses or cannot be reached, and the
   * way on it offers. result: what window.api.cloudRegister / cloudLogin
   * returned ({ error, code, status }). mode: 'trial' | 'signin'.
   * Returns { kind, text, action } with action one of 'signin' (switch to
   * signing in), 'reset' (send a password reset link), 'retry', or null.
   */
  function cloudErrorText(result, mode, callsign) {
    const r = result || {};
    const msg = String(r.error || '');
    const code = String(r.code || '');
    const status = Number(r.status) || 0;
    const call = readCallsign(callsign);
    if (OFFLINE_CODES.includes(code) || /request timeout|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|network|fetch failed|socket hang up/i.test(msg)) {
      return { kind: 'offline', action: 'retry',
        text: 'POTACAT could not reach POTACAT Cloud. Check that this computer is on the internet and try again, or choose Home network only and add Cloud later in Settings > Cloud.' };
    }
    if (/email already registered/i.test(code + ' ' + msg)) {
      return { kind: 'email-taken', action: 'signin',
        text: 'There is already a POTACAT Cloud account with this email. Sign in to it, or use a different email.' };
    }
    if (/callsign already registered/i.test(code + ' ' + msg)) {
      return { kind: 'callsign-taken', action: 'signin',
        text: (call ? call + ' already has' : 'Your callsign already has') + ' a POTACAT Cloud account. Sign in to that account instead.' };
    }
    if (mode === 'signin' && (status === 401 || /invalid credentials/i.test(code + ' ' + msg))) {
      return { kind: 'bad-login', action: 'reset',
        text: 'That email or callsign and password did not match a POTACAT Cloud account. Check them and try again, or get a link to set a new password.' };
    }
    if (status >= 500 || /HTTP 5\d\d|gateway/i.test(msg)) {
      return { kind: 'server', action: 'retry',
        text: 'POTACAT Cloud is not answering right now. Try again in a few minutes, or choose Home network only and add Cloud later in Settings > Cloud.' };
    }
    // Cloud's own sentence (an invalid email, an invalid callsign, a password rule).
    const plain = msg.replace(/^POTACAT cloud error \(HTTP \d+\):\s*/i, '').trim();
    return { kind: 'other', action: null, text: plain || 'POTACAT Cloud did not accept that. Check the details and try again.' };
  }

  /**
   * The line under the buttons: no card, and what Cloud costs after the trial,
   * from the desktop's billing code (lib/cloud-billing-ui.js PLANS), never
   * written here. plans missing: the line says only that no card is needed.
   */
  function cloudPriceLine(plans) {
    const p = plans || {};
    const m = p.monthly && p.monthly.price;
    const y = p.yearly && p.yearly.price;
    const price = m && y ? `${m} or ${y}` : (m || y || '');
    if (!price) return 'No card needed for the 30 days.';
    return `No card needed for the 30 days. After that, Cloud is ${price} if you decide to keep it. Nothing is charged unless you subscribe.`;
  }

  /**
   * The Cloud step ended. choice: one of CLOUD_CHOICES. A trial or a sign-in
   * (or an account already signed in) is the cloudOn milestone. The flow is
   * over either way; the pairing screen opens next, on the LAN only for
   * "Home network only". event: the onboarding event to report, or null
   * (also null unless this is a new install's own first run).
   * Returns { state, patch, lanOnly, event } or { error }.
   */
  function finishCloud(stateIn, choice, now) {
    if (!CLOUD_CHOICES.includes(choice)) return { error: 'unknown choice' };
    let state = normalize(stateIn);
    const at = Number(now) || Date.now();
    if (choice !== 'home') state = markMilestone(state, 'cloudOn', at);
    state.cloud = { choice, at };
    state.cloudDraft = null;
    state.step = 'done';
    const event = state.fresh ? (CLOUD_EVENTS[choice] || null) : null;
    return { state, patch: { firstRunState: state }, lanOnly: choice === 'home', event };
  }

  /** The cloud-shown event for this flow, or null when it is not a new install's first run. */
  function cloudShownEvent(stateIn) {
    return normalize(stateIn).fresh ? 'cloud-shown' : null;
  }

  /** How the last radio check ended: 'passed', 'failed', 'skipped', or null if never run. */
  function radioCheckResult(settings) {
    const st = normalize((settings || {}).firstRunState);
    if (st.milestones.radioCheck && (!st.radioCheck || st.radioCheck.result === 'passed')) return 'passed';
    return st.radioCheck ? st.radioCheck.result : null;
  }

  /**
   * Back (or forward) to a step of the flow, so a close there resumes there.
   * The station step is not a target: once finished, it is reopened only by F11.
   */
  function atStep(stateIn, step) {
    const state = normalize(stateIn);
    if (STEPS.includes(step) && step !== 'station') state.step = step;
    return { state, patch: { firstRunState: state } };
  }

  /** Get Started on the remote panel, or any other normal end of the flow. */
  function finishFlow(stateIn) {
    const state = normalize(stateIn);
    state.step = 'done';
    state.draft = null;
    return { state, patch: { firstRunState: state } };
  }

  /** Record a milestone once; the first time stays. */
  function markMilestone(stateIn, name, now) {
    const state = normalize(stateIn);
    if (!MILESTONES.includes(name)) return state;
    if (!state.milestones[name]) state.milestones[name] = Number(now) || Date.now();
    return state;
  }

  /** Whether a milestone is reached, from the markers and the flags that already exist. */
  function milestoneDone(settings, name) {
    const s = settings || {};
    const st = normalize(s.firstRunState);
    if (st.milestones[name]) return true;
    if (name === 'phoneConnected' && s.echocatAppConnected === true) return true;
    return false;
  }

  /** The values the station screen opens with: a kept draft wins over what is saved. */
  function stationFields(settings) {
    const s = settings || {};
    const st = normalize(s.firstRunState);
    const d = st.draft;
    return {
      callsign: d ? d.callsign : (s.myCallsign || ''),
      grid: d ? d.grid : (s.grid || ''),
      // A new install's settings carry enableTelemetry: true (the box is ticked);
      // an older install that never chose has it unset, which stays unticked.
      telemetry: s.enableTelemetry === true,
    };
  }

  return {
    STEPS, WHERE, MILESTONES, RADIO_CHECK_RESULTS, CLOUD_CHOICES, CLOUD_EVENTS, CLOUD_MODES, PASSWORD_MIN,
    normalize, openAt, resumeStep, stepIndex, nextStep, backStep, stepLabel,
    readGrid, gridNote, readCallsign, finishStation, keepDraft, chooseWhere, finishFlow,
    atStep, saveRadio, finishCheck, radioCheckResult, offersCloud,
    cloudFields, keepCloudDraft, readCloudForm, cloudErrorText, cloudPriceLine, finishCloud, cloudShownEvent,
    markMilestone, milestoneDone, stationFields,
  };
});
