// A shorter first run, the Cloud step: the screen after the radio check
// (renderer/index.html #welcome-screen-cloud). The flow itself (which step,
// Back, Esc, the saves of settings.firstRunState) lives in app.js and
// lib/first-run.js; app.js hands this file its hooks as window.WelcomeFlow.
//
// One screen, three ways on:
//   Start 30 days free   a new POTACAT Cloud account with the callsign the
//                        station step saved (signup entry 'welcome'). Cloud
//                        starts its trial; main.js reads the new access at
//                        once and the Cloud Tunnel comes on by itself
//                        (lib/cloud-tunnel-auto.js).
//   I already have ...   the same form signs in instead. The subscription is
//                        read again at once, so an account with access turns
//                        the tunnel on by the same rule.
//   Home network only    no account. The phone pairs on this network.
// Every way on goes to the phone pairing screen (slice 1, app.js
// _pairDeviceOpen) with one line saying how the phone will reach this computer.
//
// The password lives only in its box: it is never put in firstRunState or any
// other setting, and it is cleared once Cloud has answered yes. Esc keeps the
// email (lib/first-run.js keepCloudDraft). The price line comes from the
// desktop's billing code (lib/cloud-billing-ui.js PLANS), never from here.
// The anonymous onboarding events (cloud-shown, -skipped, -accepted, -signin)
// go to main, which sends them only when usage statistics are shared
// (lib/onboarding-events.js). test/first-run-cloud-test.js holds this file to
// these rules.
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const dlg = $('welcome-dialog');
  if (!dlg || !window.api || !window.FirstRun || !$('welcome-screen-cloud')) return;
  const FR = window.FirstRun;
  const flow = () => window.WelcomeFlow;

  const emailEl = $('wcl-email');
  const passwordEl = $('wcl-password');
  const callsignEl = $('wcl-callsign');
  const callsignRow = $('wcl-callsign-row');
  const startBtn = $('wcl-start');
  const homeBtn = $('wcl-home');
  const modeBtn = $('wcl-mode');
  const errEl = $('wcl-error');
  const errActions = $('wcl-error-actions');
  const errActionBtn = $('wcl-error-action');
  const statusEl = $('wcl-status');
  const priceEl = $('wcl-price');
  const accountEl = $('wcl-account');

  let mode = 'trial';          // 'trial' | 'signin'
  let callsign = '';           // the station step's callsign
  let needCallsign = false;    // the station step left it blank
  let busy = false;
  let errAction = null;        // what the button under an error does
  let shownThisOpen = false;

  function setStatus(text) {
    statusEl.textContent = text || '';
    statusEl.classList.toggle('hidden', !text);
  }

  function showError(text, action) {
    errEl.textContent = text || '';
    errEl.classList.toggle('hidden', !text);
    errAction = text ? (action || null) : null;
    const labels = { signin: 'Sign in instead', reset: 'Send me a link to set a new password', retry: 'Try again' };
    errActionBtn.textContent = errAction ? labels[errAction] : '';
    errActions.classList.toggle('hidden', !errAction);
  }

  function setBusy(on) {
    busy = on;
    for (const b of [startBtn, homeBtn, modeBtn, $('wcl-back'), errActionBtn]) b.disabled = on;
  }

  function renderMode() {
    const signin = mode === 'signin';
    $('wcl-email-label').textContent = signin ? 'Email or callsign' : 'Email';
    emailEl.placeholder = signin ? 'Email or callsign' : 'name@example.com';
    $('wcl-password-label').textContent = signin ? 'Password' : `Choose a password (${FR.PASSWORD_MIN} characters or more)`;
    passwordEl.setAttribute('autocomplete', signin ? 'current-password' : 'new-password');
    startBtn.textContent = signin ? 'Sign in' : 'Start 30 days free';
    modeBtn.textContent = signin ? 'Make a new account instead' : 'I already have a POTACAT Cloud account';
    callsignRow.classList.toggle('hidden', signin || !needCallsign);
    accountEl.classList.toggle('hidden', signin || needCallsign || !callsign);
    accountEl.textContent = callsign ? `Your account will be under ${callsign}.` : '';
    priceEl.classList.toggle('hidden', signin);
  }

  function setMode(m) {
    mode = FR.CLOUD_MODES.includes(m) ? m : 'trial';
    showError('');
    setStatus('');
    renderMode();
  }

  async function show() {
    showError('');
    setStatus('');
    setBusy(false);
    // Already signed in (Settings > Cloud before the first run, or a second
    // pass with F11): nothing to ask; the phone screen is next.
    let st = null;
    try { st = await window.api.cloudGetStatus(); } catch { st = null; }
    if (st && st.loggedIn) { await finish('already'); return; }
    let s = {};
    try { s = await window.api.getSettings(); } catch { s = {}; }
    const f = FR.cloudFields(s);
    callsign = f.callsign;
    needCallsign = f.needCallsign;
    // What is in the boxes from earlier in this session stays; a kept email
    // fills an empty box after a restart.
    if (!emailEl.value && f.email) emailEl.value = f.email;
    if (!shownThisOpen) mode = f.mode;
    shownThisOpen = true;
    priceEl.textContent = FR.cloudPriceLine(window.CloudBillingUi && window.CloudBillingUi.PLANS);
    renderMode();
    const ev = FR.cloudShownEvent(flow().getState());
    if (ev && window.api.onboardingEvent) window.api.onboardingEvent(ev);
    (needCallsign && mode === 'trial' ? callsignEl : (emailEl.value ? passwordEl : emailEl)).focus();
  }

  function formFields() {
    return { mode, email: emailEl.value, password: passwordEl.value, callsign: needCallsign ? callsignEl.value : callsign };
  }

  async function submit() {
    if (busy) return;
    showError('');
    setStatus('');
    const form = FR.readCloudForm(formFields());
    if (form.error) {
      showError(form.error);
      ({ email: emailEl, password: passwordEl, callsign: callsignEl })[form.field].focus();
      return;
    }
    setBusy(true);
    setStatus(mode === 'signin' ? 'Signing in to POTACAT Cloud.' : 'Making your POTACAT Cloud account.');
    let r = null;
    try {
      r = mode === 'signin'
        ? await window.api.cloudLogin(form.email, form.password)
        : await window.api.cloudRegister(form.email, form.password, form.callsign, { entry: 'welcome' });
    } catch (err) {
      r = { error: (err && err.message) || String(err) };
    }
    setBusy(false);
    setStatus('');
    if (!r || r.error) {
      const e = FR.cloudErrorText(r, mode, form.callsign);
      showError(e.text, e.action);
      return;
    }
    passwordEl.value = '';
    if (mode === 'trial' && needCallsign) {
      // The callsign typed here is the station's callsign too. Only this one
      // key is saved; the rig list is a machine key and is never in this save.
      try { await window.api.saveSettings({ myCallsign: form.callsign }); } catch {}
    }
    // A sign-in: read the account's access now, so an account that has Cloud
    // turns the tunnel on (main.js onBillingState -> cloudTunnelOnWithAccess).
    // A new account is read by main itself on 'register'.
    if (mode === 'signin' && window.api.cloudRefreshSubscription) window.api.cloudRefreshSubscription().catch(() => {});
    await finish(mode === 'signin' ? 'signin' : 'trial');
  }

  // The step is over: save it, report it, close the flow, open the phone screen.
  async function finish(choice) {
    const r = FR.finishCloud(flow().getState(), choice);
    if (r.error) return;
    flow().setState(r.state);
    try { await window.api.saveSettings(r.patch); } catch {}
    if (r.event && window.api.onboardingEvent) window.api.onboardingEvent(r.event);
    shownThisOpen = false;
    flow().closeFlow();
    flow().openPairing({
      routeNote: r.lanOnly
        ? 'Home network only: your phone connects while it is on the same Wi-Fi as this computer. You can add POTACAT Cloud later in Settings > Cloud.'
        : 'POTACAT Cloud is switching on. Pair here at home; once it is on, your phone reaches this radio away from home too.',
    });
  }

  async function errorAction() {
    if (errAction === 'signin') { setMode('signin'); passwordEl.focus(); return; }
    if (errAction === 'retry') { submit(); return; }
    if (errAction === 'reset') {
      const email = emailEl.value.trim();
      if (!email) { emailEl.focus(); return; }
      setBusy(true);
      let res = null;
      try { res = await window.api.cloudForgotPassword(email); } catch { res = null; }
      setBusy(false);
      showError('');
      setStatus(res && res.success
        ? 'A link to set a new password is on its way to the email on that account. Set it, then sign in here.'
        : ((res && res.message) || 'The link could not be sent. Check the email or callsign, or choose Home network only for now.'));
    }
  }

  startBtn.addEventListener('click', submit);
  homeBtn.addEventListener('click', () => { if (!busy) finish('home'); });
  modeBtn.addEventListener('click', () => { setMode(mode === 'signin' ? 'trial' : 'signin'); emailEl.focus(); });
  errActionBtn.addEventListener('click', errorAction);
  $('wcl-back').addEventListener('click', () => { if (!busy) flow().goTo('check'); });
  for (const el of [emailEl, passwordEl, callsignEl]) {
    el.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } });
  }

  window.FirstRunCloud = {
    show(step) { if (step === 'cloud') return show(); },
    // Esc or the close button on this step: the email and the mode are kept,
    // the password stays only in its box for this session.
    keepDraft() {
      const r = FR.keepCloudDraft(flow().getState(), { email: emailEl.value, mode });
      flow().setState(r.state);
      window.api.saveSettings(r.patch);
    },
  };
})();
