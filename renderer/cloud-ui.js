/**
 * POTACAT Cloud Sync UI Logic
 *
 * Manages the Cloud settings tab: login/logout, subscription, sync controls,
 * progress display, and status pill updates.
 *
 * Loaded after app.js in index.html.
 */
(function () {
  'use strict';

  // ── DOM Elements ──────────────────────────────────────────────────

  const loginSection = document.getElementById('cloud-login-section');
  const accountSection = document.getElementById('cloud-account-section');
  const googleSignInBtn = document.getElementById('cloud-google-signin');
  const callsignInput = document.getElementById('cloud-callsign');
  const emailInput = document.getElementById('cloud-email');
  const passwordInput = document.getElementById('cloud-password');
  const loginError = document.getElementById('cloud-login-error');
  const emailSignInBtn = document.getElementById('cloud-email-signin');
  const emailRegisterBtn = document.getElementById('cloud-email-register');
  const signOutBtn = document.getElementById('cloud-signout-btn');
  const userCallsignSpan = document.getElementById('cloud-user-callsign');
  const userEmailSpan = document.getElementById('cloud-user-email');
  const subStatusSpan = document.getElementById('cloud-sub-status');
  const subLevelSpan = document.getElementById('cloud-sub-level');
  const trialInfoSpan = document.getElementById('cloud-trial-info');
  const subscribeSection = document.getElementById('cloud-subscribe-section');
  const subscribeBtn = document.getElementById('cloud-subscribe-btn'); // "Prefer Buy Me a Coffee?"
  const verifyBtn = document.getElementById('cloud-verify-btn');
  // Billing (lib/cloud-billing-ui.js decides; this file only draws).
  const billingStrip = document.getElementById('cloud-billing-strip');
  const manageRow = document.getElementById('cloud-manage-row');
  const manageBtn = document.getElementById('cloud-manage-btn');
  const accessThroughSpan = document.getElementById('cloud-access-through');
  const subscribeHeading = document.getElementById('cloud-subscribe-heading');
  const stripeButtons = document.getElementById('cloud-stripe-buttons');
  const subscribeMonthlyBtn = document.getElementById('cloud-subscribe-monthly');
  const subscribeYearlyBtn = document.getElementById('cloud-subscribe-yearly');
  const checkoutWait = document.getElementById('cloud-checkout-wait');
  const checkoutRefresh = document.getElementById('cloud-checkout-refresh');
  const stripeNote = document.getElementById('cloud-stripe-note');
  const bmacVerifyDetails = document.getElementById('cloud-bmac-verify');
  const uploadNudge = document.getElementById('cloud-upload-nudge');
  const uploadNudgeBtn = document.getElementById('cloud-upload-nudge-btn');
  const joinWebLink = document.getElementById('cloud-join-web-link');
  const Billing = window.CloudBillingUi || null;
  const Guard = window.CloudUploadGuard || null; // #1148 upload caution
  let _uploadRunning = false;
  let _stripeConfigured = true;      // false after a 503 stripe_not_configured
  let _lastStatus = null;            // the last cloud-get-status payload
  let _lastBilling = null;           // subscription.billing, for the strip's button
  let _autoUploadAfterRegister = false; // set by openCloudSignup({autoUpload})
  let _signupEntry = 'settings';         // set by openCloudSignup({entry}); lib/cloud-ipc.js SIGNUP_ENTRIES
  const syncEnabledCheck = document.getElementById('cloud-sync-enabled');
  const syncControls = document.getElementById('cloud-sync-controls');
  const deviceNameInput = document.getElementById('cloud-device-name');
  const syncIntervalSelect = document.getElementById('cloud-sync-interval');
  const syncNowBtn = document.getElementById('cloud-sync-now');
  const initialUploadBtn = document.getElementById('cloud-initial-upload');
  const uploadProgress = document.getElementById('cloud-upload-progress');
  const uploadBar = document.getElementById('cloud-upload-bar');
  const uploadText = document.getElementById('cloud-upload-text');
  const qsoCountSpan = document.getElementById('cloud-qso-count');
  const deviceCountSpan = document.getElementById('cloud-device-count');
  const pendingCountSpan = document.getElementById('cloud-pending-count');
  const pendingOthersSpan = document.getElementById('cloud-pending-others');
  const lastSyncSpan = document.getElementById('cloud-last-sync');
  const downloadAdifBtn = document.getElementById('cloud-download-adif');
  const connCloudPill = document.getElementById('conn-cloud');
  const callsignEditLink = document.getElementById('cloud-callsign-edit-link');
  const callsignEditor = document.getElementById('cloud-callsign-editor');
  const callsignEditorText = document.getElementById('cloud-callsign-editor-text');
  const callsignEditInput = document.getElementById('cloud-callsign-input');
  const callsignSaveBtn = document.getElementById('cloud-callsign-save');
  const callsignCancelBtn = document.getElementById('cloud-callsign-cancel');
  const callsignStatus = document.getElementById('cloud-callsign-status');

  // ── State ─────────────────────────────────────────────────────────

  let isLoggedIn = false;
  let currentSyncStatus = 'idle';
  let _refreshingStatus = false;
  let accountCallsign = '';        // callsign on the Cloud account ('' = none set)
  let callsignEditorMode = null;   // 'missing' | 'change' | null (closed)

  // ── UI Helpers ────────────────────────────────────────────────────

  const loginSignout = document.getElementById('cloud-login-signout');
  const loginSignoutLink = document.getElementById('cloud-login-signout-link');
  // Sign Out moved to its own fieldset at the bottom of the Cloud tab — shown
  // only when signed in, hidden (with the login form) otherwise.
  const signOutFieldset = document.getElementById('cloud-signout-fieldset');

  // Cloud signed this computer out because it was removed from the account
  // (device_revoked): the server's words above the sign-in form.
  const signedOutNotice = document.getElementById('cloud-signed-out-notice');

  function showLogin(hasStaleTokens, notice) {
    renderHeldNotice(0);
    // undefined = leave the notice as it is; '' = clear it (Sign Out).
    if (signedOutNotice && notice !== undefined) {
      signedOutNotice.textContent = notice || '';
      signedOutNotice.classList.toggle('hidden', !notice);
    }
    loginSection.classList.remove('hidden');
    accountSection.classList.add('hidden');
    // A half-done Delete account panel does not survive a sign-out.
    const delPanel = document.getElementById('cloud-delete-account-confirm');
    if (delPanel) delPanel.classList.add('hidden');
    if (signOutFieldset) signOutFieldset.classList.add('hidden');
    if (apiKeysFieldset) apiKeysFieldset.classList.add('hidden');
    isLoggedIn = false;
    accountCallsign = '';
    closeCallsignEditor();
    updateCloudPill('disconnected');
    if (loginSignout) loginSignout.classList.toggle('hidden', !hasStaleTokens);
  }

  function showAccount(user, subscription) {
    loginSection.classList.add('hidden');
    accountSection.classList.remove('hidden');
    if (signOutFieldset) signOutFieldset.classList.remove('hidden');
    isLoggedIn = true;

    accountCallsign = subscription?.callsign || user?.callsign || '';
    userCallsignSpan.textContent = accountCallsign;
    // An Apple "Hide My Email" account (user.emailIsRelay) has an address
    // the operator has never seen: the callsign is the name they recognise,
    // the relay address is noise, so it is not shown.
    userEmailSpan.textContent = (user?.emailIsRelay && accountCallsign) ? 'signed in with Apple' : (user?.email || 'unknown');
    if (callsignEditLink) callsignEditLink.classList.toggle('hidden', !accountCallsign);
    // No callsign on the account → open the editor unprompted; it's the
    // one fix for the tunnel's no_callsign refusal and the free trial.
    if (!accountCallsign) openCallsignEditor('missing');
    else if (callsignEditorMode === 'missing') closeCallsignEditor();

    renderBilling(subscription);
    if (apiKeysFieldset) { apiKeysFieldset.classList.remove('hidden'); loadApiKeys(); }
    loadEmbedPublic();
  }

  // ── Embeddable Widgets consent (cloud users.embed_public) ───────────────
  const embedPublic = document.getElementById('cloud-embed-public');
  const embedPublicStatus = document.getElementById('cloud-embed-public-status');
  function embedSay(msg, color) {
    if (!embedPublicStatus) return;
    embedPublicStatus.textContent = msg || '';
    embedPublicStatus.style.color = color || '';
  }
  async function loadEmbedPublic() {
    if (!embedPublic || !window.api.embedSettingsGet) return;
    try {
      const r = await window.api.embedSettingsGet();
      if (r && r.error) { embedSay(r.status === 404 ? '' : ''); return; }
      embedPublic.checked = !!(r && r.data && r.data.public);
      embedSay(embedPublic.checked ? '' : 'Off: every widget shows "turned off by its owner" and browser API keys are refused.');
    } catch {}
  }
  if (embedPublic) {
    embedPublic.addEventListener('change', async () => {
      const on = embedPublic.checked;
      embedPublic.disabled = true;
      try {
        const r = await window.api.embedSettingsPut(on);
        if (r && r.error) { embedPublic.checked = !on; embedSay('Could not save: ' + (r.message || r.error), 'var(--accent-red)'); return; }
        embedSay(on ? 'Your widgets are public.' : 'Off: every widget shows "turned off by its owner" and browser API keys are refused.', on ? 'var(--accent-green)' : '');
      } finally { embedPublic.disabled = false; }
    });
  }

  // "Import a log into Cloud…": the Logbook's own ADIF import (sameness
  // dedupe against the local log), then a sync so the new records go up.
  const importAdifBtn = document.getElementById('cloud-import-adif');
  if (importAdifBtn) {
    importAdifBtn.addEventListener('click', async () => {
      importAdifBtn.disabled = true;
      const old = importAdifBtn.textContent;
      importAdifBtn.textContent = 'Importing…';
      try {
        const result = await window.api.importAdif();
        if (!result) return;
        if (!result.success) { alert('Import failed' + (result.error ? ': ' + result.error : '')); return; }
        const parts = [`${Number(result.imported || 0).toLocaleString()} QSOs imported`];
        if (result.skipped > 0) parts.push(`${Number(result.skipped).toLocaleString()} already in the log`);
        if (result.imported > 0 && window.api.cloudSyncNow) {
          importAdifBtn.textContent = 'Syncing…';
          try { await window.api.cloudSyncNow(); parts.push('synced to the cloud'); } catch { parts.push('sync them with Sync Now'); }
          refreshStatus();
        }
        alert(parts.join(' · '));
      } finally { importAdifBtn.disabled = false; importAdifBtn.textContent = old; }
    });
  }

  // ── API keys (Settings > Cloud > API keys) ───────────────────────────
  // Shapes: potacat-cloudlog CLOUD_TO_DESKTOP_HANDOFF_2026-10-20_PUBLIC_API_REPLY.md §1.
  const apiKeysFieldset = document.getElementById('cloud-api-keys-fieldset');
  const apiKeysList = document.getElementById('cloud-api-keys-list');
  const apiKeysNew = document.getElementById('cloud-api-keys-new');
  const apiKeysToken = document.getElementById('cloud-api-keys-token');
  const apiKeysCopy = document.getElementById('cloud-api-keys-copy');
  const apiKeysCopied = document.getElementById('cloud-api-keys-copied');
  const apiKeysName = document.getElementById('cloud-api-keys-name');
  const apiKeysKind = document.getElementById('cloud-api-keys-kind');
  const apiKeysOrigin = document.getElementById('cloud-api-keys-origin');
  const apiKeysCreate = document.getElementById('cloud-api-keys-create');
  // Key kinds → the create body (Phase 2 reply §4). Scopes: qsos:read,
  // qsos:write, logbook:admin (imports + webhooks), station:read.
  const API_KEY_KINDS = {
    standard:    { kind: 'secret',      environment: 'live', scopes: ['qsos:read', 'qsos:write'] },
    readonly:    { kind: 'secret',      environment: 'live', scopes: ['qsos:read'] },
    admin:       { kind: 'secret',      environment: 'live', scopes: ['qsos:read', 'qsos:write', 'logbook:admin'] },
    publishable: { kind: 'publishable', environment: 'live', scopes: ['qsos:read', 'station:read'] },
    test:        { kind: 'secret',      environment: 'test', scopes: ['qsos:read', 'qsos:write', 'logbook:admin'] },
  };
  if (apiKeysKind && apiKeysOrigin) {
    apiKeysKind.addEventListener('change', () => apiKeysOrigin.classList.toggle('hidden', apiKeysKind.value !== 'publishable'));
  }
  const apiKeysStatus = document.getElementById('cloud-api-keys-status');
  let apiKeysLoading = false;

  function apiKeysSay(msg, color) {
    if (!apiKeysStatus) return;
    apiKeysStatus.textContent = msg || '';
    apiKeysStatus.style.color = color || '';
  }

  // One sentence per server code; the server's own message otherwise.
  function apiKeysErrorText(r) {
    if (!r) return 'No reply from POTACAT Cloud.';
    if (r.status === 404) return 'The API is not available on POTACAT Cloud yet.';
    if (r.error === 'callsign_required') return 'Set your callsign first (Account, above).';
    if (r.error === 'too_many_keys') return 'At most 20 active keys per account — revoke one you no longer use.';
    if (r.error === 'AUTH_EXPIRED' || r.status === 401) return 'Sign in again to manage API keys.';
    return r.message || r.error || 'Could not reach POTACAT Cloud.';
  }

  function fmtWhen(ts) {
    if (!ts) return 'never';
    try { return new Date(ts).toLocaleDateString(); } catch { return String(ts); }
  }

  function renderApiKeys(keys) {
    if (!apiKeysList) return;
    apiKeysList.innerHTML = '';
    if (!keys.length) {
      apiKeysList.innerHTML = '<div style="color:var(--text-tertiary);">No keys yet.</div>';
      return;
    }
    // Fixed column widths: the settings pane is narrow and the key column
    // used to run into "Last used". Every key shares the pc_live_ prefix, so
    // the cell shows only the 8 characters that tell keys apart.
    const table = document.createElement('table');
    table.style.cssText = 'width:100%;border-collapse:collapse;table-layout:fixed;';
    table.innerHTML = '<colgroup><col style="width:38%"><col style="width:22%"><col style="width:28%"><col style="width:12%"></colgroup>'
      + '<tr style="color:var(--text-secondary);"><th style="text-align:left;padding:4px 0;font-weight:600;">Name</th><th style="text-align:left;padding:4px 0;font-weight:600;">Key</th><th style="text-align:left;padding:4px 0;font-weight:600;">Last used</th><th></th></tr>';
    for (const k of keys) {
      const tr = document.createElement('tr');
      tr.style.borderTop = '1px solid var(--border-primary)';
      const revoked = !!k.revokedAt;
      if (revoked) tr.style.color = 'var(--text-tertiary)';
      const scopes = k.scopes || [];
      const tags = [];
      if (k.environment === 'test') tags.push('test');
      if (k.kind === 'publishable') tags.push('browser');
      else if (!scopes.includes('qsos:write')) tags.push('read only');
      if (scopes.includes('logbook:admin')) tags.push('imports + webhooks');
      const scope = tags.length ? ' (' + tags.join(', ') + ')' : '';
      const used = revoked ? 'revoked ' + fmtWhen(k.revokedAt)
        : (k.lastUsedAt ? fmtWhen(k.lastUsedAt) + (k.lastProgramId ? ' by ' + k.lastProgramId : '') : 'never');
      const name = document.createElement('td'); name.style.cssText = 'padding:6px 6px 6px 0;overflow-wrap:anywhere;'; name.textContent = (k.name || '') + scope;
      const prefix = String(k.prefix || '');
      const tail = prefix.replace(/^pc_[a-z]+_/, '');
      const pre = document.createElement('td'); pre.style.cssText = 'padding:6px 6px 6px 0;white-space:nowrap;';
      const code = document.createElement('code'); code.textContent = '…' + tail; code.title = prefix + '…'; pre.appendChild(code);
      const last = document.createElement('td'); last.style.cssText = 'padding:6px 6px 6px 0;overflow-wrap:anywhere;'; last.textContent = used;
      const act = document.createElement('td'); act.style.cssText = 'text-align:right;padding:6px 0;';
      if (!revoked) {
        const a = document.createElement('a');
        a.href = '#'; a.textContent = 'Revoke'; a.style.color = 'var(--accent-red)';
        a.addEventListener('click', async (e) => {
          e.preventDefault();
          if (!confirm(`Revoke "${k.name}"? Programs using it stop logging immediately.`)) return;
          const r = await window.api.apiKeysRevoke(k.id);
          if (r && r.error) { apiKeysSay(apiKeysErrorText(r), 'var(--accent-red)'); return; }
          apiKeysSay(`Revoked "${k.name}".`, 'var(--accent-green)');
          loadApiKeys();
        });
        act.appendChild(a);
      }
      tr.appendChild(name); tr.appendChild(pre); tr.appendChild(last); tr.appendChild(act);
      table.appendChild(tr);
    }
    apiKeysList.appendChild(table);
  }

  async function loadApiKeys() {
    if (!apiKeysList || apiKeysLoading) return;
    apiKeysLoading = true;
    try {
      const r = await window.api.apiKeysList();
      if (r && r.error) {
        apiKeysList.innerHTML = '';
        apiKeysSay(apiKeysErrorText(r), r.status === 404 ? '' : 'var(--accent-red)');
        if (apiKeysCreate) apiKeysCreate.disabled = r.status === 404;
        return;
      }
      if (apiKeysCreate) apiKeysCreate.disabled = false;
      renderApiKeys((r && r.data) || []);
    } finally { apiKeysLoading = false; }
  }

  if (apiKeysCreate) {
    apiKeysCreate.addEventListener('click', async () => {
      const name = (apiKeysName && apiKeysName.value.trim()) || '';
      if (!name) { apiKeysSay('Give the key a name — the program that will use it.', 'var(--accent-red)'); return; }
      const spec = API_KEY_KINDS[(apiKeysKind && apiKeysKind.value) || 'standard'] || API_KEY_KINDS.standard;
      const body = { name, kind: spec.kind, environment: spec.environment, scopes: spec.scopes };
      if (spec.kind === 'publishable') {
        const origin = (apiKeysOrigin && apiKeysOrigin.value.trim()) || '';
        if (!/^https:\/\/[^/\s]+$/.test(origin)) { apiKeysSay('A browser key needs the website that will use it, as an origin: https://your-site.example (no path).', 'var(--accent-red)'); return; }
        body.allowedOrigins = [origin];
      }
      apiKeysCreate.disabled = true;
      apiKeysSay('Creating…');
      const r = await window.api.apiKeysCreate(body);
      apiKeysCreate.disabled = false;
      if (!r || r.error) { apiKeysSay(apiKeysErrorText(r), 'var(--accent-red)'); return; }
      const key = r.data || {};
      if (apiKeysToken) apiKeysToken.textContent = key.token || '';
      if (apiKeysNew) apiKeysNew.classList.remove('hidden');
      if (apiKeysCopied) apiKeysCopied.classList.add('hidden');
      if (apiKeysName) apiKeysName.value = '';
      apiKeysSay(`Created "${key.name}". Paste the key into the program's POTACAT Cloud settings.`, 'var(--accent-green)');
      loadApiKeys();
    });
  }
  if (apiKeysCopy) {
    apiKeysCopy.addEventListener('click', () => {
      const t = apiKeysToken ? apiKeysToken.textContent : '';
      if (!t) return;
      navigator.clipboard.writeText(t).then(() => {
        if (apiKeysCopied) { apiKeysCopied.classList.remove('hidden'); setTimeout(() => apiKeysCopied.classList.add('hidden'), 3000); }
      });
    });
  }

  /**
   * The status pill, the billing strip, the subscribe section and the
   * manage row — all from one describeBilling() so they cannot disagree.
   * The server writes the sentence (billing.message); we choose where.
   */
  function renderBilling(subscription) {
    const d = Billing ? Billing.describeBilling(subscription, { stripeConfigured: _stripeConfigured }) : null;
    _lastBilling = (subscription && subscription.billing) || null;
    if (!d) {
      // No policy module (should not happen) — the old active/inactive view.
      const active = subscription && subscription.status === 'active';
      subStatusSpan.textContent = subscription?.status || 'inactive';
      subStatusSpan.className = 'status ' + (active ? 'connected' : 'disconnected');
      subscribeSection.style.display = active ? 'none' : '';
      updateCloudPill(active ? 'connected' : 'disconnected');
      return;
    }

    subStatusSpan.textContent = d.pill.text;
    subStatusSpan.className = 'status ' + d.pill.cls;
    subLevelSpan.textContent = (d.access && !d.trial && subscription?.level && d.provider !== 'stripe') ? `(${subscription.level})` : '';
    if (d.trialLine) {
      trialInfoSpan.textContent = d.trialLine.text;
      trialInfoSpan.className = 'cloud-trial-line' + (d.trialLine.urgent ? ' urgent' : '');
    } else {
      trialInfoSpan.className = 'hidden';
      trialInfoSpan.textContent = '';
    }
    updateCloudPill(d.access ? 'connected' : 'disconnected');

    if (billingStrip) {
      if (d.strip) {
        billingStrip.className = 'cloud-billing-strip ' + d.strip.tone;
        billingStrip.querySelector('.cbs-msg').textContent = d.strip.message;
        billingStrip.querySelector('.cbs-action').textContent = d.strip.actionLabel;
      } else {
        billingStrip.className = 'cloud-billing-strip hidden';
      }
    }

    if (manageRow) {
      const show = !!(d.manage || d.accessThrough);
      manageRow.classList.toggle('hidden', !show);
      if (manageBtn) {
        manageBtn.classList.toggle('hidden', !d.manage);
        if (d.manage) manageBtn.textContent = d.manage.label;
      }
      if (accessThroughSpan) accessThroughSpan.textContent = d.accessThrough || '';
    }

    subscribeSection.style.display = d.subscribe.show ? '' : 'none';
    if (subscribeHeading) subscribeHeading.textContent = d.subscribe.heading;
    if (stripeButtons) stripeButtons.classList.toggle('hidden', !d.subscribe.stripe);
    if (stripeNote) {
      stripeNote.classList.toggle('hidden', !d.subscribe.show);
      // With Stripe unavailable the BMAC link is the primary way to pay.
      // Buy Me a Coffee is for people already paying there (the verify box below),
      // and the way to pay only while Stripe is unavailable (ECHOCAT ask 2026-11-21, item 4).
      if (subscribeBtn) {
        subscribeBtn.textContent = 'Subscribe on Buy Me a Coffee';
        subscribeBtn.classList.toggle('hidden', !!d.subscribe.stripe);
      }
    }
    if (bmacVerifyDetails) bmacVerifyDetails.classList.toggle('hidden', !d.verify.show);
  }

  function showError(msg) {
    if (loginError) {
      loginError.textContent = msg;
      loginError.classList.remove('hidden');
      setTimeout(() => loginError.classList.add('hidden'), 8000);
    }
  }

  function updateCloudPill(state) {
    if (!connCloudPill) return;
    connCloudPill.classList.remove('hidden', 'connected', 'syncing');
    if (!isLoggedIn) {
      connCloudPill.classList.add('hidden');
      return;
    }
    if (state === 'syncing') {
      connCloudPill.classList.add('syncing');
    } else if (state === 'connected' || state === 'synced') {
      connCloudPill.classList.add('connected');
    }
    // Default (no class) = red dot / disconnected
  }

  function formatTimestamp(ts) {
    if (!ts) return 'never';
    const d = new Date(ts);
    const now = Date.now();
    const diffMs = now - d.getTime();
    if (diffMs < 60000) return 'just now';
    if (diffMs < 3600000) return `${Math.floor(diffMs / 60000)}m ago`;
    if (diffMs < 86400000) return `${Math.floor(diffMs / 3600000)}h ago`;
    return d.toLocaleDateString();
  }

  async function refreshStatus() {
    if (_refreshingStatus) return;
    _refreshingStatus = true;
    try {
      const status = await window.api.cloudGetStatus();
      if (!status.loggedIn) {
        showLogin(!!status.error, status.signedOutNotice || '');
        return;
      }

      // Use subscription endpoint if available, fall back to user object from login
      const sub = status.subscription || {
        status: status.user?.subscriptionStatus || 'inactive',
        trialActive: status.user?.trialExpiresAt ? new Date(status.user.trialExpiresAt) > new Date() : false,
        trialDaysLeft: status.user?.trialExpiresAt ? Math.ceil((new Date(status.user.trialExpiresAt) - new Date()) / 86400000) : 0,
        trialExpiresAt: status.user?.trialExpiresAt,
        callsign: status.user?.callsign,
      };
      if (sub.status === 'inactive' && sub.trialActive) sub.status = 'trial';

      _lastStatus = status;
      showAccount(status.user, sub);
      renderHeldNotice(status.held || 0);
      renderUploadNudge(status, sub);

      if (status.sync) {
        qsoCountSpan.textContent = status.sync.totalQsos ?? '--';
        deviceCountSpan.textContent = status.sync.deviceCount ?? '--';
      } else {
        qsoCountSpan.textContent = '--';
        deviceCountSpan.textContent = '--';
      }
      pendingCountSpan.textContent = status.pendingChanges ?? 0;
      if (pendingOthersSpan) {
        // Another operator's unsent changes on this PC: shown, never sent
        // to this account (lib/sync-journal.js forOwner).
        const o = status.pendingForOthers;
        if (o && o.count > 0) {
          pendingOthersSpan.textContent = '+ ' + o.count + ' waiting for ' + (o.owners.length === 1 ? 'another account' : o.owners.length + ' other accounts');
          pendingOthersSpan.classList.remove('hidden');
        } else {
          pendingOthersSpan.classList.add('hidden');
        }
      }
      lastSyncSpan.textContent = formatTimestamp(status.lastSyncAt || status.lastSyncTimestamp || status.sync?.lastSyncAt);
    } catch (err) {
      console.error('Cloud status error:', err);
    } finally {
      _refreshingStatus = false;
    }
  }

  // ── Event Handlers ────────────────────────────────────────────────

  if (googleSignInBtn) {
    googleSignInBtn.addEventListener('click', async () => {
      googleSignInBtn.disabled = true;
      googleSignInBtn.textContent = 'Signing in...';
      try {
        const result = await window.api.cloudGoogleSignIn();
        if (result.error) {
          alert('Google sign-in failed: ' + result.error);
        } else {
          await refreshStatus();
        }
      } catch (err) {
        alert('Sign-in error: ' + err.message);
      } finally {
        googleSignInBtn.disabled = false;
        googleSignInBtn.textContent = 'Sign in with Google';
      }
    });
  }

  if (emailSignInBtn) {
    emailSignInBtn.addEventListener('click', async () => {
      const email = emailInput.value.trim();
      const password = passwordInput.value;
      if (!email || !password) return showError('Enter your email or callsign, and your password');

      emailSignInBtn.disabled = true;
      try {
        const result = await window.api.cloudLogin(email, password);
        if (result.error) {
          showError(result.error);
          // No account under that email: the usual cause is an ECHOCAT
          // sign-up through Apple with a hidden relay address. The callsign
          // is the one name they know, so point at it right here.
          if (result.code === 'no_account' && email.includes('@')) {
            emailInput.placeholder = 'Try your callsign, e.g. N2PPI';
            emailInput.value = '';
            try { emailInput.focus(); } catch {}
          }
        } else {
          passwordInput.value = '';
          await refreshStatus();
        }
      } finally {
        emailSignInBtn.disabled = false;
      }
    });
  }

  if (emailRegisterBtn) {
    emailRegisterBtn.addEventListener('click', async () => {
      const callsign = callsignInput ? callsignInput.value.trim().toUpperCase() : '';
      const email = emailInput.value.trim();
      const password = passwordInput.value;
      if (!email || !password) return showError('Enter email and password');
      if (!callsign) return showError('Enter your callsign');
      if (password.length < 8) return showError('Password must be at least 8 characters');

      emailRegisterBtn.disabled = true;
      try {
        const result = await window.api.cloudRegister(email, password, callsign, { entry: _signupEntry });
        _signupEntry = 'settings';
        if (result.error) {
          showError(result.error);
        } else {
          passwordInput.value = '';
          await refreshStatus();
          // From the Cloud prompt: the upload IS the activation event (half
          // of the trials that upload convert; none of the ones that do not),
          // so it runs now rather than waiting to be found as a button.
          if (_autoUploadAfterRegister) {
            _autoUploadAfterRegister = false;
            await runInitialUpload({ confirm: false });
          }
        }
      } finally {
        emailRegisterBtn.disabled = false;
      }
    });
  }

  // Sign-in vs create-account mode. Sign-in (default) only needs email +
  // password; creating an account also needs the callsign. Toggling hides the
  // callsign field in sign-in mode so the form doesn't look like it wants all
  // three at once. K3SBP 2026-06-10.
  const callsignLabel = document.getElementById('cloud-callsign-label');
  const signinActions = document.getElementById('cloud-signin-actions');
  const registerActions = document.getElementById('cloud-register-actions');
  const showRegisterLink = document.getElementById('cloud-show-register');
  const showSigninLink = document.getElementById('cloud-show-signin');
  function setCloudAuthMode(mode) {
    const reg = mode === 'register';
    if (callsignLabel) callsignLabel.classList.toggle('hidden', !reg);
    if (signinActions) signinActions.classList.toggle('hidden', reg);
    if (registerActions) registerActions.classList.toggle('hidden', !reg);
    if (loginError) loginError.classList.add('hidden');
  }
  if (showRegisterLink) showRegisterLink.addEventListener('click', (e) => { e.preventDefault(); setCloudAuthMode('register'); });
  // A desktop that never had an account opens on creating one (ECHOCAT ask
  // 2026-11-21, item 4): the trial is the likely reason anyone is here, and the
  // form used to open on Sign In with "Create" behind a small link.
  try {
    if (window.api && window.api.getSettings) {
      window.api.getSettings().then((s) => {
        if (s && !s.cloudAccessToken && !s.cloudUser && !s.cloudEverSignedIn) setCloudAuthMode('register');
      }).catch(() => {});
    }
  } catch { /* the form stays on Sign In */ }
  if (showSigninLink) showSigninLink.addEventListener('click', (e) => { e.preventDefault(); setCloudAuthMode('signin'); });

  // ── Account callsign (add when missing, or change) ────────────────
  // PUT /v1/auth/callsign via cloud-set-callsign. 'missing' opens by itself
  // from showAccount(); 'change' comes from the "Change callsign" link.

  function setCallsignStatus(msg, color) {
    if (!callsignStatus) return;
    callsignStatus.textContent = msg || '';
    callsignStatus.style.color = color || 'var(--text-secondary)';
    callsignStatus.classList.toggle('hidden', !msg);
  }

  async function openCallsignEditor(mode) {
    if (!callsignEditor || !callsignEditInput) return;
    // Already open in this mode — don't clobber what the user is typing
    // when refreshStatus() re-renders the account.
    if (callsignEditorMode === mode) return;
    callsignEditorMode = mode;
    if (callsignEditorText) {
      callsignEditorText.textContent = mode === 'missing'
        ? 'Your POTACAT Cloud account has no callsign. Add it to use the Cloud Tunnel, embeds, and your free trial.'
        : `Change the callsign on this account (currently ${accountCallsign}). Your Cloud Tunnel address moves with it, and you can change it once every 30 days.`;
    }
    if (callsignCancelBtn) callsignCancelBtn.classList.toggle('hidden', mode === 'missing');
    setCallsignStatus('');
    callsignEditInput.value = mode === 'change' ? accountCallsign : '';
    callsignEditor.classList.remove('hidden');
    if (mode === 'missing') {
      // Suggest the Station callsign — only a suggestion; saving is the
      // user's click (a club station's call may not be the account's).
      try {
        const settings = await window.api.getSettings();
        if (callsignEditorMode === 'missing' && !callsignEditInput.value && settings.myCallsign) {
          callsignEditInput.value = String(settings.myCallsign).toUpperCase();
        }
      } catch {}
    }
  }

  function closeCallsignEditor() {
    callsignEditorMode = null;
    if (callsignEditor) callsignEditor.classList.add('hidden');
    setCallsignStatus('');
  }

  if (callsignEditLink) {
    callsignEditLink.addEventListener('click', (e) => {
      e.preventDefault();
      if (callsignEditorMode === 'change') closeCallsignEditor();
      else openCallsignEditor('change');
    });
  }
  if (callsignCancelBtn) callsignCancelBtn.addEventListener('click', closeCallsignEditor);
  if (callsignEditInput) {
    callsignEditInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && callsignSaveBtn) { e.preventDefault(); callsignSaveBtn.click(); }
    });
  }

  if (callsignSaveBtn) {
    callsignSaveBtn.addEventListener('click', async () => {
      const cs = (callsignEditInput.value || '').trim().toUpperCase();
      if (!cs) return setCallsignStatus('Enter your callsign.', 'var(--accent-red)');
      const previous = accountCallsign;
      if (previous && cs === previous) return closeCallsignEditor();
      if (previous && !confirm(`Change your POTACAT Cloud callsign from ${previous} to ${cs}?\n\nYour Cloud Tunnel address moves to ${cs.toLowerCase()}.potacat.com, so paired phones reconnect through the new address. You can change it again after 30 days.`)) return;

      callsignSaveBtn.disabled = true;
      setCallsignStatus('Saving…');
      try {
        const res = await window.api.cloudSetCallsign(cs);
        if (!res || res.error) {
          let msg = (res && res.error) || 'Could not save the callsign.';
          if (res && res.code === 'callsign_change_limited' && res.nextAllowedAt && !/\d{4}/.test(msg)) {
            msg += ` You can change it again on ${new Date(res.nextAllowedAt).toLocaleDateString()}.`;
          }
          setCallsignStatus(msg, 'var(--accent-red)');
          return;
        }
        closeCallsignEditor();
        await refreshStatus();
        if (res.trialGranted) alert(`Callsign ${cs} saved — your 30-day POTACAT Cloud free trial has started.`);
        // A rename revokes the old tunnel server-side. If this shack had it
        // on, re-provision now so it comes back under the new hostname
        // instead of cloudflared sitting on a dead token.
        if (previous && window.api.cloudTunnelGetState && window.api.cloudTunnelEnable) {
          const st = await window.api.cloudTunnelGetState().catch(() => null);
          if (st && st.enabled) {
            const r = await window.api.cloudTunnelEnable().catch(() => null);
            if (r && r.ok) renderTunnelState(r.state);
            else refreshTunnelState();
          }
        }
      } catch (err) {
        setCallsignStatus('Failed: ' + (err.message || err), 'var(--accent-red)');
      } finally {
        callsignSaveBtn.disabled = false;
      }
    });
  }

  if (signOutBtn) {
    signOutBtn.addEventListener('click', async () => {
      await window.api.cloudLogout();
      showLogin(false, '');
    });
  }

  if (subscribeBtn) {
    // "Prefer Buy Me a Coffee?" — the membership page, as before Stripe.
    subscribeBtn.addEventListener('click', (e) => {
      e.preventDefault();
      window.api.cloudOpenSubscribe({ bmac: true });
    });
  }

  const bmacEmailInput = document.getElementById('cloud-bmac-email');
  const saveBmacEmailBtn = document.getElementById('cloud-save-bmac-email');
  if (saveBmacEmailBtn) {
    saveBmacEmailBtn.addEventListener('click', async () => {
      const bmacEmail = bmacEmailInput ? bmacEmailInput.value.trim() : '';
      if (!bmacEmail) return alert('Enter your BuyMeACoffee email');
      saveBmacEmailBtn.disabled = true;
      saveBmacEmailBtn.textContent = 'Verifying...';
      try {
        const result = await window.api.cloudSaveBmacEmail(bmacEmail);
        if (result.error) {
          alert(result.error);
        } else if (result.status === 'active') {
          alert('Membership verified! Cloud sync is now active.');
          await refreshStatus();
        } else {
          alert(result.message || 'No active membership found for that email on BuyMeACoffee.');
        }
      } finally {
        saveBmacEmailBtn.disabled = false;
        saveBmacEmailBtn.textContent = 'Save & Verify';
      }
    });
  }

  if (loginSignoutLink) {
    loginSignoutLink.addEventListener('click', async (e) => {
      e.preventDefault();
      await window.api.cloudLogout();
      showLogin(false, '');
    });
  }

  // ── Embed widgets ──────────────────────────────────────────────────

  const embedBaseUrl = 'https://api.potacat.com/embed';
  const embedCopiedMsg = document.getElementById('cloud-embed-copied');

  async function getCallsignForEmbed() {
    // Try the UI first, then settings
    const fromUI = userCallsignSpan && userCallsignSpan.textContent.trim();
    if (fromUI) return fromUI;
    try {
      const settings = await window.api.getSettings();
      return settings.cloudUser?.callsign || settings.myCallsign || '';
    } catch { return ''; }
  }

  // The on-air badge is not an iframe: an image link served from potacat.com
  // (potacat-cloudlog docs/onair-badge-plan.md). "Build" opens the builder,
  // which also makes BBCode and Markdown; Copy gives the HTML form.
  const onairBadgeBuilder = 'https://potacat.com/badge/';
  const onairBadgeEmbed = (cs) =>
    `<a href="https://potacat.com/onair/${cs}" title="${cs} on the air, tracked by POTACAT"><img src="https://potacat.com/badge/${cs}.svg" alt="${cs} last on air" width="260" height="64"></a>`;

  document.querySelectorAll('.cloud-embed-view').forEach(link => {
    link.addEventListener('click', async (e) => {
      e.preventDefault();
      const widget = link.dataset.widget;
      if (widget === 'onair-badge') { window.api.openExternal(onairBadgeBuilder); return; }
      const cs = await getCallsignForEmbed();
      if (!cs) return alert('No callsign found. Sign in to POTACAT Cloud first.');
      const extra = link.dataset.extra || '';
      const url = `${embedBaseUrl}/${widget}/${cs}${extra}`;
      window.api.openExternal(url);
    });
  });

  document.querySelectorAll('.cloud-embed-copy').forEach(link => {
    link.addEventListener('click', async (e) => {
      e.preventDefault();
      const cs = await getCallsignForEmbed();
      if (!cs) return;
      const widget = link.dataset.widget;
      const extra = link.dataset.extra || '';
      const height = link.dataset.height || '150';
      const embedCode = widget === 'onair-badge'
        ? onairBadgeEmbed(cs)
        : `<iframe src="${embedBaseUrl}/${widget}/${cs}${extra}" style="border:none;width:400px;height:${height}px;" loading="lazy"></iframe>`;

      navigator.clipboard.writeText(embedCode).then(() => {
        if (embedCopiedMsg) {
          embedCopiedMsg.textContent = `Copied ${widget} embed to clipboard!`;
          embedCopiedMsg.classList.remove('hidden');
          setTimeout(() => embedCopiedMsg.classList.add('hidden'), 3000);
        }
      });
    });
  });

  const clearTokensBtn = document.getElementById('cloud-clear-tokens');
  if (clearTokensBtn) {
    clearTokensBtn.addEventListener('click', async () => {
      await window.api.cloudLogout();
      showLogin(false, '');
    });
  }

  // Signed out, would rather pay than trial: the potacat.com join page
  // (prefilled from the Station callsign) creates the account on payment.
  if (joinWebLink) {
    joinWebLink.addEventListener('click', (e) => {
      e.preventDefault();
      window.api.cloudOpenJoinPage({ plan: 'monthly' });
    });
  }

  // ── Forgot password (POTACAT Cloud) ──
  // Inline mini-form. Calls public POST /v1/auth/forgot-password via
  // cloud-ipc → CloudSyncClient. Cloud always returns success — UI
  // shows the same "check your inbox" regardless of whether the email
  // is registered (enumeration defense).
  const forgotLink = document.getElementById('cloud-forgot-link');
  const forgotSection = document.getElementById('cloud-forgot-section');
  const forgotEmailInput = document.getElementById('cloud-forgot-email');
  const forgotSendBtn = document.getElementById('cloud-forgot-send');
  const forgotCancelBtn = document.getElementById('cloud-forgot-cancel');
  const forgotStatus = document.getElementById('cloud-forgot-status');
  function _gpForgotReset() {
    if (forgotSection) forgotSection.classList.add('hidden');
    if (forgotStatus) forgotStatus.textContent = '';
    if (forgotSendBtn) forgotSendBtn.disabled = false;
  }
  if (forgotLink && forgotSection) {
    forgotLink.addEventListener('click', (e) => {
      e.preventDefault();
      const wasHidden = forgotSection.classList.contains('hidden');
      forgotSection.classList.toggle('hidden');
      if (wasHidden && forgotEmailInput) {
        // Pre-fill from the sign-in email field if the user already typed there.
        const signInEmail = document.getElementById('cloud-email');
        if (signInEmail && signInEmail.value && !forgotEmailInput.value) {
          forgotEmailInput.value = signInEmail.value;
        }
        try { forgotEmailInput.focus(); } catch {}
      }
    });
  }
  if (forgotCancelBtn) {
    forgotCancelBtn.addEventListener('click', _gpForgotReset);
  }
  if (forgotSendBtn) {
    forgotSendBtn.addEventListener('click', async () => {
      const email = (forgotEmailInput && forgotEmailInput.value || '').trim();
      if (!email) {
        if (forgotStatus) {
          forgotStatus.textContent = 'Enter the email or callsign first.';
          forgotStatus.style.color = 'var(--accent-red)';
        }
        return;
      }
      forgotSendBtn.disabled = true;
      if (forgotStatus) {
        forgotStatus.textContent = 'Sending…';
        forgotStatus.style.color = 'var(--text-secondary)';
      }
      try {
        const res = await window.api.cloudForgotPassword(email);
        if (res && res.error) {
          // Status-coded errors get tailored copy. Cloud added the 404
          // 2026-06-01 so older builds silently returned 200 — a typo no
          // longer looks like a working flow that just doesn't send mail.
          // The old 409 ("sign in with Apple directly") is gone from the
          // server since 2026-08-14: an Apple/Google-only account gets the
          // link too, and completing it SETS a first password — the only
          // way such an account can ever sign in on the desktop (KC3SRV).
          let msg;
          if (res.status === 404) {
            // The server's message names the Apple-relay case (cloud
            // 2026-10-23); the local line cannot.
            msg = res.message || "No POTACAT Cloud account uses that email or callsign. Double-check the spelling, or sign up.";
          } else if (res.error === 'network') {
            msg = 'No connection. Check your network and try again.';
          } else {
            msg = res.message || ('Error: ' + res.error);
          }
          if (forgotStatus) {
            forgotStatus.textContent = msg;
            forgotStatus.style.color = 'var(--accent-red)';
          }
          forgotSendBtn.disabled = false;
          return;
        }
        if (forgotStatus) {
          // The server's text says whether the link RESETS a password or
          // SETS a first one for an Apple/Google account; keep it.
          forgotStatus.textContent = (res && res.message) || 'Check your inbox — link valid for 24h.';
          forgotStatus.style.color = 'var(--accent-green)';
        }
        // Re-enable after a beat so re-tries are possible if the email never arrives.
        setTimeout(() => { if (forgotSendBtn) forgotSendBtn.disabled = false; }, 3000);
      } catch (err) {
        if (forgotStatus) {
          forgotStatus.textContent = 'Failed: ' + (err.message || err);
          forgotStatus.style.color = 'var(--accent-red)';
        }
        forgotSendBtn.disabled = false;
      }
    });
  }

  // ── Delete account (signed in) ────────────────────────────────────
  // CLOUD_TO_DESKTOP 2026-11-26. An in-page confirm (no browser dialog),
  // then main asks Cloud to email a one-time link. Main hands back the
  // sentence to show (lib/cloud-delete-account.js). Signed out, the link in
  // the sign-in section is data-external and opens the web page instead.
  const delLink = document.getElementById('cloud-delete-account-link');
  const delConfirm = document.getElementById('cloud-delete-account-confirm');
  const delSendBtn = document.getElementById('cloud-delete-account-send');
  const delCancelBtn = document.getElementById('cloud-delete-account-cancel');
  const delStatus = document.getElementById('cloud-delete-account-status');
  function _delReset() {
    if (delConfirm) delConfirm.classList.add('hidden');
    if (delStatus) { delStatus.textContent = ''; delStatus.classList.add('hidden'); }
    if (delSendBtn) { delSendBtn.disabled = false; delSendBtn.classList.remove('hidden'); }
    if (delCancelBtn) delCancelBtn.textContent = 'Cancel';
  }
  function _delShow(text, ok) {
    if (!delStatus) return;
    delStatus.textContent = text;
    delStatus.style.color = ok ? 'var(--accent-green)' : 'var(--accent-red-text)';
    delStatus.classList.remove('hidden');
  }
  if (delLink && delConfirm) {
    delLink.addEventListener('click', (e) => {
      e.preventDefault();
      const wasHidden = delConfirm.classList.contains('hidden');
      _delReset();
      if (wasHidden) delConfirm.classList.remove('hidden');
    });
  }
  if (delCancelBtn) delCancelBtn.addEventListener('click', _delReset);
  if (delSendBtn) {
    delSendBtn.addEventListener('click', async () => {
      delSendBtn.disabled = true;
      _delShow('Sending...', true);
      if (delStatus) delStatus.style.color = 'var(--text-secondary)';
      let res;
      try {
        res = await window.api.cloudRequestAccountDeletion();
      } catch (err) {
        res = { ok: false, text: 'Could not send the deletion link. Nothing was deleted.' };
      }
      const ok = !!(res && res.ok);
      _delShow((res && res.text) || 'Could not send the deletion link. Nothing was deleted.', ok);
      if (ok) {
        // Sent: one link per request is enough; Cancel becomes Close.
        delSendBtn.classList.add('hidden');
        if (delCancelBtn) delCancelBtn.textContent = 'Close';
      } else {
        delSendBtn.disabled = false;
      }
    });
  }

  if (verifyBtn) {
    verifyBtn.addEventListener('click', async () => {
      verifyBtn.disabled = true;
      verifyBtn.textContent = 'Verifying...';
      try {
        const result = await window.api.cloudVerifySubscription();
        if (result.error) {
          alert('Verification failed: ' + result.error);
        } else if (result.status === 'active') {
          alert('Subscription verified! Cloud sync is now active.');
          await refreshStatus();
        } else {
          alert(result.message || 'No active subscription found. Make sure you use the same email on BuyMeACoffee.');
        }
      } finally {
        verifyBtn.disabled = false;
        verifyBtn.textContent = 'Verify Subscription';
      }
    });
  }

  if (syncNowBtn) {
    syncNowBtn.addEventListener('click', async () => {
      syncNowBtn.disabled = true;
      syncNowBtn.textContent = 'Syncing...';
      try {
        const result = await window.api.cloudSyncNow();
        await refreshStatus();
        if (result.error) {
          alert('Sync failed: ' + result.error);
        } else {
          // Say what moved, so 'it says synced but my QSOs are not there' is
          // answerable. (Pending changes have their own counter.)
          const parts = [`sent ${result.pushed || 0}`, `received ${result.pulled || 0}`];
          if (result.conflicts) parts.push(`${result.conflicts} replaced by the cloud copy`);
          lastSyncSpan.textContent = `just now: ${parts.join(', ')}`;
        }
      } finally {
        syncNowBtn.disabled = false;
        syncNowBtn.textContent = 'Sync Now';
      }
    });
  }

  /**
   * #1148: the caution before an Upload when POTACAT Cloud already holds
   * contacts for this account. The app's own dialog, so the buttons say what
   * they do. Resolves true only on "Upload anyway"; Cancel, Esc and a closed
   * dialog are all "no". Cancel has the focus.
   */
  function askUploadCaution(d) {
    return new Promise((resolve) => {
      const dlg = document.getElementById('cloud-upload-caution-dialog');
      const go = document.getElementById('cloud-upload-caution-go');
      const cancel = document.getElementById('cloud-upload-caution-cancel');
      if (!dlg || !go || !cancel) { resolve(false); return; }
      document.getElementById('cloud-upload-caution-title').textContent = d.title;
      document.getElementById('cloud-upload-caution-line1').textContent = d.lines[0] || '';
      document.getElementById('cloud-upload-caution-line2').textContent = d.lines[1] || '';
      go.textContent = d.goLabel;
      cancel.textContent = d.cancelLabel;
      let done = false;
      const finish = (yes) => {
        if (done) return;
        done = true;
        go.removeEventListener('click', onGo);
        cancel.removeEventListener('click', onCancel);
        dlg.removeEventListener('close', onClose);
        try { dlg.close(); } catch {}
        resolve(yes);
      };
      const onGo = () => finish(true);
      const onCancel = () => finish(false);
      const onClose = () => finish(false); // Esc
      go.addEventListener('click', onGo);
      cancel.addEventListener('click', onCancel);
      dlg.addEventListener('close', onClose);
      if (typeof dlg.showModal === 'function') dlg.showModal();
      else dlg.setAttribute('open', '');
      setTimeout(() => { try { cancel.focus(); } catch {} }, 0);
    });
  }

  /** The account's live Cloud count, read now (falls back to the last status). */
  async function liveCloudCount() {
    try {
      const st = await window.api.cloudGetStatus();
      if (st && st.sync && st.sync.totalQsos != null) return st.sync.totalQsos;
    } catch {}
    return _lastStatus && _lastStatus.sync ? _lastStatus.sync.totalQsos : null;
  }

  /**
   * The first upload of the local log. Shared by the Upload button (asks
   * first), the "not backed up yet" nudge and the Cloud prompt's sign-up
   * (which already promised the upload, so {confirm:false}). Every path
   * shows the #1148 caution first when Cloud already holds contacts.
   */
  async function runInitialUpload(opts) {
    const ask = !(opts && opts.confirm === false);
    const buttons = [initialUploadBtn, uploadNudgeBtn].filter(Boolean);
    if (_uploadRunning) return; // one at a time (the dialog cannot open twice)
    _uploadRunning = true;
    buttons.forEach(b => { b.disabled = true; });
    try {
      // #1148: every path asks first when Cloud already has contacts, the
      // confirm:false ones too (the "not backed up yet" card, the sign-up
      // upload): those are where a second shack most often doubles a log.
      const caution = Guard ? Guard.decideUploadCaution({ cloudQsos: await liveCloudCount() }) : { ask: false };
      if (caution.ask && !(await askUploadCaution(caution))) return;
      if (initialUploadBtn) initialUploadBtn.textContent = 'Scanning log...';
      const prep = await window.api.cloudBulkPrepare();
      if (prep.error) {
        alert('Error reading log: ' + prep.error);
        return;
      }
      if (prep.qsoCount === 0) {
        if (ask || caution.ask) alert('No QSOs found in your log file.');
        return;
      }
      // "Upload anyway" was already the answer; no second question.
      if (ask && !caution.ask) {
        const msg = `Your log has ${prep.qsoCount.toLocaleString()} QSOs.\n\nEstimated upload time: ${prep.estimatedTime}.\n\nUpload to POTACAT Cloud?`;
        if (!confirm(msg)) return;
      }
      uploadProgress.classList.remove('hidden');
      uploadBar.value = 0;
      uploadText.textContent = `Checking which of your ${prep.qsoCount.toLocaleString()} QSOs POTACAT Cloud already has...`;

      const result = await window.api.cloudBulkUpload();
      if (result.error) {
        alert('Upload failed: ' + result.error);
      } else {
        // "Already on Cloud" = held before the upload (own id or a merged
        // alias, never sent) + what the server itself reported it had.
        const already = (result.skipped || 0) + (result.duplicates || 0);
        uploadText.textContent = `Done. ${(result.imported || 0).toLocaleString()} uploaded, ${already.toLocaleString()} already on Cloud.`;
        await refreshStatus();
      }
    } catch (err) {
      alert('Upload error: ' + err.message);
    } finally {
      _uploadRunning = false;
      buttons.forEach(b => { b.disabled = false; });
      if (initialUploadBtn) initialUploadBtn.textContent = 'Upload Existing Log';
      setTimeout(() => uploadProgress.classList.add('hidden'), 8000);
    }
  }

  if (initialUploadBtn) initialUploadBtn.addEventListener('click', () => runInitialUpload({ confirm: true }));
  if (uploadNudgeBtn) uploadNudgeBtn.addEventListener('click', () => runInitialUpload({ confirm: true }));

  /** "Your log is not backed up yet" — an account that has never uploaded. */
  // The main-window card for the same case (decideUploadCard).
  const _launchAt = Date.now();
  let _uploadSeenSince = 0;
  let _uploadCardShown = false;
  let _uploadCardTimer = null;
  async function maybeShowUploadCard(status, sub) {
    const card = document.getElementById('cloud-upload-card');
    if (!card || !Billing || !Billing.decideUploadCard || !window.api.cloudUploadCardGet) return;
    const base = Billing.decideUploadNudge({
      loggedIn: !!(status && status.loggedIn), subscription: sub,
      cloudQsos: status && status.sync ? status.sync.totalQsos : null,
      localQsos: status ? status.localQsos : null,
    });
    if (!base.show) { _uploadSeenSince = 0; card.classList.add('hidden'); return; }
    if (!_uploadSeenSince) _uploadSeenSince = Date.now();
    let extra = {};
    try { extra = (await window.api.cloudUploadCardGet()) || {}; } catch {}
    const a = document.activeElement;
    const typing = !!(a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || a.tagName === 'SELECT' || a.isContentEditable));
    const prompt = document.getElementById('cloud-prompt-card');
    const ss = document.getElementById('station-setup-card');
    const settingsDlg = document.getElementById('settings-dialog');
    const d = Billing.decideUploadCard({
      loggedIn: !!status.loggedIn, subscription: sub,
      cloudQsos: status.sync ? status.sync.totalQsos : null, localQsos: status.localQsos,
      shownThisLaunch: _uploadCardShown, snoozedUntil: extra.snoozedUntil, radioBusy: extra.radioBusy,
      typing, otherCardVisible: !!((prompt && !prompt.classList.contains('hidden')) || (ss && !ss.classList.contains('hidden')) || (settingsDlg && settingsDlg.open)),
      sinceLaunchMs: Date.now() - _launchAt, seenSince: _uploadSeenSince,
    });
    if (d.show) {
      _uploadCardShown = true;
      const n = d.localQsos.toLocaleString();
      document.getElementById('cloud-upload-text').textContent = `${n} contacts on this PC are not backed up yet. The first upload after you signed up did not finish.`;
      card.classList.remove('hidden');
    } else if (d.retry && !_uploadCardTimer) {
      _uploadCardTimer = setTimeout(() => { _uploadCardTimer = null; maybeShowUploadCard(_lastStatus || status, (_lastStatus && _lastStatus.subscription) || sub).catch(() => {}); }, 60000);
    }
  }
  (function bindUploadCard() {
    const card = document.getElementById('cloud-upload-card');
    const now = document.getElementById('cloud-upload-now');
    const later = document.getElementById('cloud-upload-later');
    if (now) now.addEventListener('click', async () => {
      if (card) card.classList.add('hidden');
      try { await runInitialUpload({ confirm: false }); } catch {}
      refreshStatus();
    });
    if (later) later.addEventListener('click', () => {
      if (card) card.classList.add('hidden');
      if (window.api.cloudUploadCardSnooze) window.api.cloudUploadCardSnooze().catch(() => {});
    });
  })();

  function renderUploadNudge(status, sub) {
    maybeShowUploadCard(status, sub).catch(() => {});
    if (!uploadNudge) return;
    const d = Billing ? Billing.decideUploadNudge({
      loggedIn: !!(status && status.loggedIn),
      subscription: sub,
      cloudQsos: status && status.sync ? status.sync.totalQsos : null,
      localQsos: status ? status.localQsos : null,
    }) : { show: false };
    uploadNudge.classList.toggle('hidden', !d.show);
    if (d.show) uploadNudge.querySelector('span').textContent = `Your log is not backed up yet: ${d.localQsos.toLocaleString()} QSOs live only on this PC.`;
  }

  if (downloadAdifBtn) {
    downloadAdifBtn.addEventListener('click', async () => {
      downloadAdifBtn.disabled = true;
      downloadAdifBtn.textContent = 'Downloading...';
      try {
        const result = await window.api.cloudDownloadAdif();
        if (result.error) {
          alert('Download failed: ' + result.error);
          // Account deleted / session unrecoverable — drop to the sign-in
          // form (keep the stale-token sign-out link as the escape hatch).
          if (result.needsSignIn) showLogin(true);
        } else if (!result.canceled) {
          alert('Cloud backup saved to: ' + result.filePath);
        }
      } finally {
        downloadAdifBtn.disabled = false;
        downloadAdifBtn.textContent = 'Download Cloud Backup (.adi)';
      }
    });
  }

  // ── IPC Event Listeners ───────────────────────────────────────────

  if (window.api.onCloudSyncStatus) {
    window.api.onCloudSyncStatus((data) => {
      currentSyncStatus = data.status;
      if (data.status === 'syncing') {
        updateCloudPill('syncing');
      } else if (data.status === 'synced') {
        updateCloudPill('connected');
        lastSyncSpan.textContent = 'just now';
      } else if (data.status === 'error') {
        updateCloudPill('error');
        console.error('Cloud sync error:', data.detail);
      }
    });
  }

  // Removed from the account while POTACAT runs: the card flips to signed
  // out with the reason, whether or not Settings is open.
  if (window.api.onCloudSignedOut) {
    window.api.onCloudSignedOut((data) => {
      showLogin(false, (data && data.message) || '');
    });
  }

  if (window.api.onCloudUploadProgress) {
    window.api.onCloudUploadProgress((data) => {
      if (data.phase === 'upload' && data.total > 0) {
        const pct = Math.round((data.current / data.total) * 100);
        uploadBar.value = pct;
        uploadText.textContent = `Uploading... chunk ${data.current} of ${data.total} (${pct}%)`;
      }
    });
  }

  // ── Settings persistence ─────────────────────────────────────────

  async function loadCloudSettings() {
    try {
      const settings = await window.api.getSettings();
      if (deviceNameInput && settings.cloudDeviceName) {
        deviceNameInput.value = settings.cloudDeviceName;
      }
      if (syncEnabledCheck) {
        syncEnabledCheck.checked = !!settings.cloudSyncEnabled;
      }
      if (syncIntervalSelect && settings.cloudSyncInterval) {
        syncIntervalSelect.value = String(settings.cloudSyncInterval);
      }
      if (bmacEmailInput && settings.cloudBmacEmail) {
        bmacEmailInput.value = settings.cloudBmacEmail;
      }
    } catch {}
  }

  // Save cloud-specific settings when the main settings save happens
  // Also save on change for immediate persistence
  if (deviceNameInput) {
    deviceNameInput.addEventListener('change', async () => {
      try {
        const settings = await window.api.getSettings();
        settings.cloudDeviceName = deviceNameInput.value.trim();
        await window.api.saveSettings(settings);
      } catch {}
    });
  }
  if (syncEnabledCheck) {
    syncEnabledCheck.addEventListener('change', async () => {
      try {
        const settings = await window.api.getSettings();
        settings.cloudSyncEnabled = syncEnabledCheck.checked;
        await window.api.saveSettings(settings);
      } catch {}
    });
  }
  if (syncIntervalSelect) {
    syncIntervalSelect.addEventListener('change', async () => {
      try {
        const settings = await window.api.getSettings();
        settings.cloudSyncInterval = parseInt(syncIntervalSelect.value, 10);
        await window.api.saveSettings(settings);
      } catch {}
    });
  }

  // ── Billing: subscribe, manage, the strip's button, the checkout wait ──
  //
  // Every Stripe URL opens from MAIN (lib/cloud-ipc.js) — the renderer's
  // open-external allow-list has no Stripe host and fails closed silently.

  async function startCheckout(plan, btn) {
    const buttons = [subscribeMonthlyBtn, subscribeYearlyBtn].filter(Boolean);
    buttons.forEach(b => { b.disabled = true; });
    const label = btn ? btn.textContent : '';
    if (btn) btn.textContent = 'Opening checkout…';
    try {
      const r = await window.api.cloudOpenSubscribe(plan);
      if (r && r.error === 'stripe_not_configured') {
        // Server has no Stripe key: the membership page is the way to pay.
        _stripeConfigured = false;
        if (_lastStatus) renderBilling(_lastStatus.subscription);
        return;
      }
      if (r && r.error === 'auth-required') { showLogin(false); return; }
      if (r && r.error) {
        alert('Could not open checkout: ' + (r.message || r.error) + '\n\nYou can also subscribe on Buy Me a Coffee.');
        return;
      }
      showCheckoutWait(true);
    } finally {
      buttons.forEach(b => { b.disabled = false; });
      if (btn) btn.textContent = label;
    }
  }
  if (subscribeMonthlyBtn) subscribeMonthlyBtn.addEventListener('click', () => startCheckout('monthly', subscribeMonthlyBtn));
  if (subscribeYearlyBtn) subscribeYearlyBtn.addEventListener('click', () => startCheckout('yearly', subscribeYearlyBtn));

  function showCheckoutWait(on) {
    if (checkoutWait) checkoutWait.classList.toggle('hidden', !on);
  }
  // "Refresh" beside the status pill — what the Stripe return page and the
  // welcome email tell a member to click if the card still shows the old
  // status (a payment made on potacat.com has no checkout watch here).
  const refreshLink = document.getElementById('cloud-refresh-link');
  if (refreshLink) {
    refreshLink.addEventListener('click', async (e) => {
      e.preventDefault();
      refreshLink.textContent = 'Checking…';
      try { await window.api.cloudRefreshSubscription(); await refreshStatus(); }
      finally { refreshLink.textContent = 'Refresh'; }
    });
  }
  if (checkoutRefresh) {
    checkoutRefresh.addEventListener('click', async (e) => {
      e.preventDefault();
      checkoutRefresh.textContent = 'Checking…';
      try { await window.api.cloudRefreshSubscription(); await refreshStatus(); }
      finally { checkoutRefresh.textContent = 'Refresh'; }
    });
  }
  // The watch lives in main; it tells us when the payment landed (or not).
  if (window.api.onCloudCheckoutState) {
    window.api.onCloudCheckoutState((st) => {
      if (!st) return;
      if (st.stripeConfigured === false) _stripeConfigured = false;
      showCheckoutWait(st.phase === 'waiting');
      if (st.phase === 'active' || st.phase === 'timeout') refreshStatus();
    });
  }
  // A status fetched anywhere (launch check, checkout watch, the web
  // bridge) repaints the card if it is open.
  if (window.api.onCloudBillingState) {
    window.api.onCloudBillingState((p) => {
      if (!p || !p.subscription || !isLoggedIn) return;
      if (_lastStatus) {
        _lastStatus.subscription = p.subscription;
        if (typeof p.localQsos === 'number') _lastStatus.localQsos = p.localQsos;
      }
      renderBilling(p.subscription);
      if (_lastStatus) renderUploadNudge(_lastStatus, p.subscription);
    });
  }

  if (manageBtn) {
    manageBtn.addEventListener('click', async () => {
      manageBtn.disabled = true;
      try {
        const r = await window.api.cloudOpenManage();
        if (r && r.error) alert('Could not open your billing page: ' + (r.message || r.error));
      } finally { manageBtn.disabled = false; }
    });
  }
  if (billingStrip) {
    billingStrip.querySelector('.cbs-action').addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      btn.disabled = true;
      try {
        const r = await window.api.cloudOpenBillingAction(_lastBilling || {});
        if (r && r.error) alert('Could not open your billing page: ' + (r.message || r.error));
      } finally { btn.disabled = false; }
    });
  }

  /**
   * Open Settings › Cloud on the create-account form. Used by the Summary
   * card, the pairing panel, the share-rig notice and the Cloud prompt
   * (which also asks for the upload to run right after sign-up).
   */
  window.openCloudSignup = function (opts) {
    const o = opts || {};
    _autoUploadAfterRegister = !!o.autoUpload;
    _signupEntry = o.entry || 'settings';
    const dlg = document.getElementById('settings-dialog');
    if (dlg && typeof dlg.showModal === 'function' && !dlg.open) {
      try { dlg.showModal(); } catch {}
    }
    const cloudTabBtn = document.querySelector('.settings-tab[data-tab="cloud"]');
    if (cloudTabBtn) cloudTabBtn.click();
    if (!isLoggedIn) {
      setCloudAuthMode(o.mode === 'signin' ? 'signin' : 'register');
      if (callsignInput && !callsignInput.value) {
        window.api.getSettings().then(s => {
          if (s && s.myCallsign && !callsignInput.value) callsignInput.value = String(s.myCallsign).toUpperCase();
        }).catch(() => {});
      }
      const first = (callsignInput && !callsignInput.value) ? callsignInput : emailInput;
      if (first) { try { first.focus(); } catch {} }
    } else if (subscribeSection && subscribeSection.style.display !== 'none') {
      subscribeSection.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    if (loginSection) loginSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  // Render hooks for a live check over DevTools (the contextBridge api
  // cannot be stubbed from the page). Read-only use; nothing calls them.
  window.__cloudUi = { showAccount, renderBilling, renderUploadNudge, showLogin };

  // ── Init ──────────────────────────────────────────────────────────

  // Load saved settings and refresh status when Cloud tab is shown.
  // Scope the observer narrowly: watching the dialog with subtree:true caused
  // a feedback loop because refreshStatus() mutates class attributes inside
  // the dialog (status pill, sub-status span, etc.), retriggering the observer.
  const cloudFieldsets = document.querySelectorAll('[data-settings-tab="cloud"]');
  const onCloudVisible = () => {
    if (cloudFieldsets.length > 0 && !cloudFieldsets[0].classList.contains('hidden') &&
        cloudFieldsets[0].offsetParent !== null) {
      loadCloudSettings();
      refreshStatus();
    }
  };
  const observer = new MutationObserver(onCloudVisible);

  const settingsDialog = document.getElementById('settings-dialog');
  if (settingsDialog) {
    observer.observe(settingsDialog, { attributes: true, attributeFilter: ['open'] });
  }
  // Observe ONLY the first cloud fieldset's class for the tab-visible toggle.
  // Watching every cloud fieldset re-fired this observer whenever
  // refreshStatus()/showAccount() toggled a `hidden` class on a cloud fieldset
  // (e.g. the Sign Out fieldset), looping refreshStatus and making the
  // "Cloud QSOs" count blink --/225. switchSettingsTab sets `tab-visible` on
  // ALL cloud fieldsets including [0], so [0] alone is a sufficient signal and
  // it's never mutated by refreshStatus. K3SBP 2026-06-10.
  if (cloudFieldsets[0]) {
    observer.observe(cloudFieldsets[0], { attributes: true, attributeFilter: ['class'] });
  }

  // Initial load
  setTimeout(() => { loadCloudSettings(); refreshStatus(); }, 2000);

  // ─────────────────────────────────────────────────────────────────
  // POTACAT Cloud (CF tunnel) — one-tap remote toggle
  // ─────────────────────────────────────────────────────────────────
  //
  // Backend: lib/cloud-tunnel.js (CloudTunnelManager). IPC:
  //   cloudTunnelGetState()  → { enabled, status, cloudHost, lastError, ... }
  //   cloudTunnelEnable()    → { ok, state } | { error: 'entitlement-required' | ... }
  //   cloudTunnelDisable()   → { ok, state } | { error }
  //   onCloudTunnelState(cb) → live 'change' events from the manager
  // The tray indicator (#36) sends 'open-settings-panel' { panel:
  // 'cloud-tunnel' } when the user clicks the tray row — we scroll the
  // fieldset into view here.

  const ctFieldset = document.getElementById('cloud-tunnel-fieldset');
  const ctStatusPill = document.getElementById('cloud-tunnel-status-pill');
  const ctHost = document.getElementById('cloud-tunnel-host');
  const ctEnableBtn = document.getElementById('cloud-tunnel-enable-btn');
  const ctDisableBtn = document.getElementById('cloud-tunnel-disable-btn');
  // "Remove my Cloud address" (Casey 2026-11-03): Disable turns the tunnel off
  // on THIS computer and leaves the address to any other shack on it; this is
  // the one control that deletes the address. Built here beside Disable; main
  // confirms it, naming the shacks that would lose the address.
  let ctRemoveBtn = null;
  if (ctDisableBtn && ctDisableBtn.parentNode) {
    ctRemoveBtn = document.createElement('button');
    ctRemoveBtn.type = 'button';
    ctRemoveBtn.id = 'cloud-tunnel-remove-btn';
    ctRemoveBtn.className = 'btn hidden';
    ctRemoveBtn.textContent = 'Remove my Cloud address';
    ctRemoveBtn.title = 'Deletes your <callsign>.potacat.com address for every shack on it. Disable only turns it off on this computer.';
    ctDisableBtn.parentNode.insertBefore(ctRemoveBtn, ctDisableBtn.nextSibling);
  }
  const ctError = document.getElementById('cloud-tunnel-error');
  // A Cloud address per shack (lib/cloud-shacks.js, window.CloudShacks).
  const ctOwn = document.getElementById('cloud-tunnel-own');
  const ctOwnText = document.getElementById('cloud-tunnel-own-text');
  const ctOwnForm = document.getElementById('cloud-tunnel-own-form');
  const ctShackName = document.getElementById('cloud-tunnel-shack-name');
  const ctOwnBtn = document.getElementById('cloud-tunnel-own-btn');
  const ctOwnPreview = document.getElementById('cloud-tunnel-own-preview');
  const ctShacks = document.getElementById('cloud-tunnel-shacks');
  const ctShacksTitle = document.getElementById('cloud-tunnel-shacks-title');
  const ctShacksList = document.getElementById('cloud-tunnel-shacks-list');
  const CS = window.CloudShacks || null;
  let ctOwnState = null;
  let ctShacksAt = 0;
  let ctShacksKey = '';

  function ownPreview() {
    if (!ctOwnPreview) return;
    const o = ctOwnState;
    const host = o && CS ? CS.shackHostPreview(o.prefix, o.suffix, ctShackName ? ctShackName.value : '') : '';
    const typed = ctShackName ? ctShackName.value : '';
    const tooLong = !!(o && CS && CS.shackLabelTooLong && CS.shackLabelTooLong(o.prefix, typed));
    ctOwnPreview.textContent = tooLong
      ? 'That name makes the address too long. Use a shorter name.'
      : (host ? 'Its address will be ' + host : '');
    if (ctOwnBtn) ctOwnBtn.disabled = tooLong || !(CS && CS.sanitizeShackName(typed));
  }

  async function renderOwnAddress(state) {
    const o = state && state.ownAddress ? state.ownAddress : null;
    ctOwnState = o;
    if (!ctOwn) return;
    if (!o) { ctOwn.classList.add('hidden'); return; }
    if (ctOwnText) ctOwnText.textContent = o.message || '';
    if (ctOwnForm) ctOwnForm.classList.toggle('hidden', o.state === 'limit');
    if (ctShackName && !ctShackName.value && window.api && window.api.getSettings) {
      try { const st = await window.api.getSettings(); if (st && st.cloudShackName && !ctShackName.value) ctShackName.value = st.cloudShackName; } catch {}
    }
    ownPreview();
    ctOwn.classList.remove('hidden');
  }

  /** The account's shacks, with Remove on each. Fetched at most every 30 s unless forced. */
  async function refreshShackList(force) {
    if (!ctShacks || !window.api || !window.api.cloudTunnelShacks) return;
    if (!force && Date.now() - ctShacksAt < 30000) return;
    ctShacksAt = Date.now();
    let r = null;
    try { r = await window.api.cloudTunnelShacks(); } catch {}
    const shacks = r && Array.isArray(r.shacks) ? r.shacks : [];
    // Shown when the server has per-shack addresses and there is something to
    // choose between: two or more shacks, or a full membership.
    const show = !!(r && r.supported && (shacks.length > 1 || (ctOwnState && ctOwnState.state === 'limit')));
    ctShacks.classList.toggle('hidden', !show);
    if (!show) return;
    const key = JSON.stringify([r.limit, shacks]);
    if (key === ctShacksKey) return;
    ctShacksKey = key;
    if (ctShacksTitle) ctShacksTitle.textContent = `Your shacks (${shacks.length} of ${r.limit})`;
    if (!ctShacksList) return;
    ctShacksList.textContent = '';
    for (const sh of shacks) {
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;align-items:center;gap:8px;margin-top:3px;';
      const label = document.createElement('span');
      label.style.flex = '1';
      label.textContent = sh.name + (sh.self ? ' (this computer)' : '') + (sh.cloudHost ? ' · ' + sh.cloudHost : '') + (sh.status ? ' · ' + sh.status : (sh.online ? '' : ' · offline'));
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'btn';
      rm.textContent = 'Remove';
      rm.title = 'Remove this shack\'s Cloud address (its LAN and Tailscale connections keep working)';
      rm.addEventListener('click', async () => {
        rm.disabled = true;
        try {
          const res = await window.api.cloudTunnelRemoveShack(sh.deviceId); // main asks first
          if (res && res.error && ctError) { ctError.textContent = res.error; ctError.classList.remove('hidden'); }
          if (res && res.state) renderTunnelState(res.state);
        } finally {
          rm.disabled = false;
          refreshShackList(true);
        }
      });
      row.appendChild(label);
      row.appendChild(rm);
      ctShacksList.appendChild(row);
    }
  }

  if (ctShackName) ctShackName.addEventListener('input', ownPreview);
  if (ctShackName) ctShackName.addEventListener('keydown', (e) => { if (e.key === 'Enter' && ctOwnBtn && !ctOwnBtn.disabled) { e.preventDefault(); ctOwnBtn.click(); } });
  if (ctOwnBtn) {
    ctOwnBtn.addEventListener('click', async () => {
      if (!window.api || !window.api.cloudTunnelEnable || !CS) return;
      const name = CS.sanitizeShackName(ctShackName ? ctShackName.value : '');
      if (!name) return;
      ctOwnBtn.disabled = true;
      ctOwnBtn.textContent = 'Creating…';
      try {
        const res = await window.api.cloudTunnelEnable({ shackName: name });
        if (res && res.ok) renderTunnelState(res.state);
        else if (res && res.error && ctError) { ctError.textContent = res.error; ctError.classList.remove('hidden'); }
      } finally {
        ctOwnBtn.textContent = 'Create this shack\'s address';
        ownPreview();
        refreshShackList(true);
      }
    });
  }
  const ctDegraded = document.getElementById('cloud-tunnel-degraded');
  const ctDegradedText = document.getElementById('cloud-tunnel-degraded-text');
  const ctOrigin = document.getElementById('cloud-tunnel-origin');
  // Start-at-login offer (§5 of the launch-defaults handoff). A tunnel only
  // comes back after a reboot if POTACAT does; the launcher only helps if it
  // is running. Both are OS login items, so neither is ever added silently —
  // they are OFFERED here, at the one moment they matter, and stay offered
  // (quietly) while the tunnel is on and POTACAT is not set to start at
  // login. "Not now" hides it for this session only.
  // Two checkboxes that show the real state (settings.launchAtStartup; the
  // launcher's install state) and apply on change. The old "Turn on / Not
  // now" offer had an answer nobody would pick (Casey 2026-10-20); the
  // opt-in rule is unchanged — nothing is added to the OS until a box is
  // ticked, and unticking removes it.
  const ctStartup = document.getElementById('cloud-tunnel-startup');
  const ctStartupLaunch = document.getElementById('cloud-tunnel-startup-launch');
  const ctStartupLauncher = document.getElementById('cloud-tunnel-startup-launcher');
  const ctStartupDone = document.getElementById('cloud-tunnel-startup-done');

  function startupSay(msg, color) {
    if (!ctStartupDone) return;
    ctStartupDone.textContent = msg || '';
    ctStartupDone.style.color = color || 'var(--accent-green,#4ecca3)';
    ctStartupDone.classList.toggle('hidden', !msg);
  }

  /** Show the row while the tunnel is on, with both boxes reflecting the real state. */
  async function refreshStartupOffer(state) {
    if (!ctStartup || !window.api || !window.api.getSettings) return;
    if (!state || !state.enabled) { ctStartup.classList.add('hidden'); return; }
    let s = null;
    try { s = await window.api.getSettings(); } catch {}
    if (ctStartupLaunch) ctStartupLaunch.checked = !!(s && s.launchAtStartup === true);
    if (ctStartupLauncher && window.api.launcherStatus) {
      try { const ls = await window.api.launcherStatus(); ctStartupLauncher.checked = !!(ls && ls.installed); } catch {}
    }
    ctStartup.classList.remove('hidden');
  }

  if (ctStartupLaunch) {
    ctStartupLaunch.addEventListener('change', async () => {
      const on = ctStartupLaunch.checked;
      // launchAtStartup is applied live at the OS by main on save.
      await window.api.saveSettings({ launchAtStartup: on });
      startupSay(on ? 'POTACAT will start when this computer starts.' : 'POTACAT will no longer start with this computer.');
    });
  }
  if (ctStartupLauncher) {
    ctStartupLauncher.addEventListener('change', async () => {
      const on = ctStartupLauncher.checked;
      ctStartupLauncher.disabled = true;
      try {
        const r = on ? await window.api.launcherInstall() : await window.api.launcherUninstall();
        if (r && r.ok === false) {
          ctStartupLauncher.checked = !on;
          startupSay('The Remote Launcher could not be ' + (on ? 'installed' : 'removed') + ': ' + (r.error || 'unknown error'), 'var(--accent-red)');
        } else {
          startupSay(on ? 'The Remote Launcher is installed and will start at login.' : 'The Remote Launcher login item was removed.');
        }
      } finally { ctStartupLauncher.disabled = false; }
    });
  }
  const ctOriginTitle = document.getElementById('cloud-tunnel-origin-title');
  const ctOriginText = document.getElementById('cloud-tunnel-origin-text');

  // ECHOCAT-tab banner mirrors the canonical Cloud-tab state. The
  // Manage button hands off to the existing 'open-settings-panel'
  // path so the Cloud tab is the single source of truth.
  const ctBannerPill = document.getElementById('echocat-cloud-banner-pill');
  const ctBannerHost = document.getElementById('echocat-cloud-banner-host');
  const ctBannerManage = document.getElementById('echocat-cloud-banner-manage');

  function renderTunnelState(state) {
    if (!state) return;
    // Origin self-test (lib/origin-health.js). The cloud vouching for
    // cloudflared is not the same as POTACAT answering behind it: a dead
    // origin used to show green "Live" with a link that 502'd (K5AWJ).
    const originBad = !!(state.enabled && state.origin && state.origin.state !== 'ok' && state.origin.state !== 'pending' && state.origin.state !== 'off');
    const linkable = state.status === 'live' && !originBad;
    let label, pillClass;
    if (!state.enabled) {
      label = 'LAN only'; pillClass = 'status disconnected';
    } else if (originBad && state.status === 'live') {
      label = state.origin.label || 'Cloud up · POTACAT not answering'; pillClass = 'status connecting';
    } else if (state.degraded) {
      // Nominally up but cloudflared can't refresh DNS — amber, not
      // green: the tunnel is failing and the user needs to act.
      label = 'DNS trouble'; pillClass = 'status connecting';
    } else if (state.status === 'held') {
      // Another shack is on the account's one Cloud address (lib/tunnel-claim.js).
      label = 'Another shack has the address'; pillClass = 'status connecting';
    } else if (state.status === 'live' && state.others) {
      label = 'Live · another shack too'; pillClass = 'status connecting';
    } else if (state.status === 'live') {
      label = 'Live'; pillClass = 'status connected';
    } else if (state.addressGone && state.status === 'error') {
      label = 'No Cloud address'; pillClass = 'status disconnected'; // #1386
    } else if (state.status === 'error') {
      label = 'Error'; pillClass = 'status disconnected';
    } else {
      label = state.status === 'provisioning' ? 'Provisioning…' : 'Reconnecting…';
      pillClass = 'status connecting';
    }
    const hostText = state.enabled && state.cloudHost ? state.cloudHost : '';
    if (ctStatusPill) { ctStatusPill.textContent = label; ctStatusPill.className = pillClass; }
    if (ctHost) {
      // A live tunnel host is an address a browser can open (ECHOCAT
      // Web signs in at login.potacat.com). data-external routes it
      // to the default browser via app.js's delegation.
      ctHost.textContent = '';
      if (hostText && linkable) {
        const a = document.createElement('a');
        a.href = 'https://' + hostText;
        a.textContent = hostText;
        a.setAttribute('data-external', '1');
        a.title = 'Open in your browser';
        ctHost.appendChild(a);
      } else {
        ctHost.textContent = hostText;
      }
    }
    if (ctBannerPill) { ctBannerPill.textContent = label; ctBannerPill.className = pillClass; }
    if (ctBannerHost) ctBannerHost.textContent = hostText ? 'https://' + hostText : '';
    if (ctEnableBtn) ctEnableBtn.classList.toggle('hidden', !!state.enabled && !state.addressGone);
    if (ctDisableBtn) ctDisableBtn.classList.toggle('hidden', !state.enabled);
    if (ctRemoveBtn) ctRemoveBtn.classList.toggle('hidden', !state.enabled);
    if (ctOrigin) {
      if (originBad) {
        if (ctOriginTitle) ctOriginTitle.textContent = '⚠ ' + (state.origin.label || 'Cloud up · POTACAT not answering');
        if (ctOriginText) ctOriginText.textContent = ' — ' + (state.origin.reason || 'POTACAT is not answering behind the tunnel.');
        ctOrigin.classList.remove('hidden');
      } else {
        ctOrigin.classList.add('hidden');
      }
    }
    if (ctDegraded) {
      if (state.degraded) {
        if (ctDegradedText) ctDegradedText.textContent = ' — ' + (state.degradedReason || 'The Cloud Tunnel is having DNS trouble.');
        ctDegraded.classList.remove('hidden');
      } else {
        ctDegraded.classList.add('hidden');
      }
    }
    if (ctError) {
      // Suppress the raw red error while the amber degraded notice is
      // showing — the degraded hint is the actionable version.
      if (state.lastError && !state.degraded) {
        ctError.textContent = state.lastError;
        ctError.classList.remove('hidden');
      } else {
        ctError.classList.add('hidden');
      }
    }
    refreshStartupOffer(state).catch(() => {});
    renderOwnAddress(state).catch(() => {});
    refreshShackList(!!state.ownAddress).catch(() => {});
  }

  if (ctBannerManage) {
    ctBannerManage.addEventListener('click', () => {
      const cloudTabBtn = document.querySelector('.settings-tab[data-tab="cloud"]');
      if (cloudTabBtn) cloudTabBtn.click();
      if (ctFieldset) ctFieldset.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  }

  async function refreshTunnelState() {
    if (!window.api || !window.api.cloudTunnelGetState) return;
    try {
      const state = await window.api.cloudTunnelGetState();
      renderTunnelState(state);
    } catch (err) {
      console.error('[cloud-tunnel] getState failed:', err);
    }
  }

  if (ctEnableBtn) {
    ctEnableBtn.addEventListener('click', async () => {
      if (!window.api || !window.api.cloudTunnelEnable) return;
      ctEnableBtn.disabled = true;
      ctEnableBtn.textContent = 'Enabling…';
      try {
        const res = await window.api.cloudTunnelEnable();
        if (res && res.error === 'entitlement-required') {
          // The wall itself: the user just tried to use the thing, so the
          // fix is one click away. The server's sentence says why (a lapsed
          // grant, a failed card); the subscribe buttons sit right above.
          const b = res.billing || _lastBilling;
          if (ctError) {
            ctError.textContent = (b && b.message) || res.message || 'POTACAT Cloud subscription required. Subscribe in the section above.';
            ctError.classList.remove('hidden');
          }
          if (b && b.action && b.action.label && b.state !== 'none' && b.state !== 'trial_expired') {
            window.api.cloudOpenBillingAction(b).catch(() => {});
          } else if (subscribeSection) {
            subscribeSection.scrollIntoView({ behavior: 'smooth', block: 'center' });
            if (subscribeMonthlyBtn) { try { subscribeMonthlyBtn.focus(); } catch {} }
          }
        } else if (res && res.code === 'no_callsign') {
          // The tunnel hostname is <callsign>.potacat.com — no callsign on
          // the account, no tunnel. Open the callsign editor (above) rather
          // than leaving the user at a dead end.
          if (ctError) {
            ctError.textContent = res.error;
            ctError.classList.remove('hidden');
          }
          await openCallsignEditor('missing');
          if (callsignEditor) callsignEditor.scrollIntoView({ behavior: 'smooth', block: 'center' });
          if (callsignEditInput) { try { callsignEditInput.focus(); } catch {} }
        } else if (res && res.error) {
          if (ctError) {
            ctError.textContent = res.error === 'cloudflared-missing'
              ? 'cloudflared binary missing — reinstall POTACAT.'
              : res.error === 'auth-required'
                ? 'Sign in to POTACAT Cloud above to enable one-tap remote.'
                : res.error;
            ctError.classList.remove('hidden');
          }
        } else if (res && res.ok) {
          renderTunnelState(res.state);
        }
      } catch (err) {
        if (ctError) {
          ctError.textContent = err.message || String(err);
          ctError.classList.remove('hidden');
        }
      } finally {
        ctEnableBtn.disabled = false;
        ctEnableBtn.textContent = 'Turn on Cloud Tunnel';
      }
    });
  }

  if (ctDisableBtn) {
    ctDisableBtn.addEventListener('click', async () => {
      if (!window.api || !window.api.cloudTunnelDisable) return;
      if (!confirm('Turn POTACAT Cloud off on this computer? The LAN connection still works. If another shack is on your Cloud address, it keeps it.')) return;
      ctDisableBtn.disabled = true;
      ctDisableBtn.textContent = 'Disabling…';
      try {
        const res = await window.api.cloudTunnelDisable();
        if (res && res.ok) {
          renderTunnelState(res.state);
          if (res.state && res.state.keptFor && ctError) {
            ctError.textContent = 'Off on this computer. Your Cloud address stays with ' + res.state.keptFor + '.';
            ctError.classList.remove('hidden');
          }
        } else if (res && res.error && ctError) {
          ctError.textContent = res.error;
          ctError.classList.remove('hidden');
        }
      } finally {
        ctDisableBtn.disabled = false;
        ctDisableBtn.textContent = 'Disable';
      }
    });
  }

  if (ctRemoveBtn) {
    ctRemoveBtn.addEventListener('click', async () => {
      if (!window.api || !window.api.cloudTunnelRemoveAddress) return;
      ctRemoveBtn.disabled = true;
      try {
        const res = await window.api.cloudTunnelRemoveAddress(); // main asks first
        if (res && res.ok) renderTunnelState(res.state);
        else if (res && res.error && ctError) {
          ctError.textContent = res.error;
          ctError.classList.remove('hidden');
        }
      } finally {
        ctRemoveBtn.disabled = false;
      }
    });
  }

  if (window.api && window.api.onCloudTunnelState) {
    window.api.onCloudTunnelState((state) => renderTunnelState(state));
  }

  if (window.api && window.api.onOpenSettingsPanel) {
    window.api.onOpenSettingsPanel((payload) => {
      if (!payload || payload.panel !== 'cloud-tunnel') return;
      const dlg = document.getElementById('settings-dialog');
      if (dlg && typeof dlg.showModal === 'function' && !dlg.open) {
        try { dlg.showModal(); } catch {}
      }
      // Switch to Cloud tab — app.js uses .settings-tab[data-tab="cloud"]
      // buttons inside #settings-tab-bar; clicking dispatches its own
      // handler which calls switchSettingsTab().
      const cloudTabBtn = document.querySelector('.settings-tab[data-tab="cloud"]');
      if (cloudTabBtn) cloudTabBtn.click();
      if (ctFieldset) ctFieldset.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  }

  /** The held-deletes notice in Settings > Cloud ('' text = hidden). Looks its
   *  elements up each time: showLogin can run before the section below. */
  function renderHeldNotice(count) {
    const box = document.getElementById('cloud-held-notice');
    const Held = window.CloudHeld;
    if (!box || !Held) return;
    const text = Held.noticeText(count);
    const span = document.getElementById('cloud-held-text');
    if (span) span.textContent = text;
    box.classList.toggle('hidden', !text);
  }

  // ── Deletes POTACAT Cloud is holding (lib/cloud-held.js) ──────────
  // One notice while any are held; Review opens the list. The member picks
  // rows (or all) and answers Delete from Cloud or Keep in Cloud, confirmed
  // inline. Nothing here touches this computer's log.

  const heldReview = document.getElementById('cloud-held-review');
  const heldReviewLink = document.getElementById('cloud-held-review-link');
  const heldClose = document.getElementById('cloud-held-close');
  const heldIntro = document.getElementById('cloud-held-intro');
  const heldAll = document.getElementById('cloud-held-all');
  const heldAllLabel = document.getElementById('cloud-held-all-label');
  const heldBody = document.getElementById('cloud-held-body');
  const heldDeleteBtn = document.getElementById('cloud-held-delete');
  const heldKeepBtn = document.getElementById('cloud-held-keep');
  const heldSelected = document.getElementById('cloud-held-selected');
  const heldActions = document.getElementById('cloud-held-actions');
  const heldConfirm = document.getElementById('cloud-held-confirm');
  const heldConfirmText = document.getElementById('cloud-held-confirm-text');
  const heldConfirmYes = document.getElementById('cloud-held-confirm-yes');
  const heldConfirmNo = document.getElementById('cloud-held-confirm-no');
  const heldStatus = document.getElementById('cloud-held-status');
  let _heldRows = [];
  let _heldTotal = 0;
  let _heldPending = null; // { action, sel, n } while the inline confirm shows
  let _heldBusy = false;

  function heldSetStatus(text, isError) {
    if (!heldStatus) return;
    heldStatus.textContent = text || '';
    heldStatus.style.color = isError ? 'var(--accent-red-text)' : '';
    heldStatus.classList.toggle('hidden', !text);
  }

  function heldChecked() {
    if (!heldBody) return [];
    return Array.from(heldBody.querySelectorAll('input[type="checkbox"]:checked')).map((cb) => cb.dataset.uuid);
  }

  /** What the buttons act on: every hold (all: true) or the ticked rows. */
  function heldSelection() {
    const picked = heldChecked();
    const everyRow = _heldRows.length > 0 && picked.length === _heldRows.length;
    if (everyRow && _heldTotal > _heldRows.length) return { sel: { all: true }, n: _heldTotal };
    return { sel: { uuids: picked }, n: picked.length };
  }

  function heldUpdateButtons() {
    const picked = heldChecked().length;
    const { n } = heldSelection();
    if (heldAll) {
      heldAll.checked = _heldRows.length > 0 && picked === _heldRows.length;
      heldAll.indeterminate = picked > 0 && picked < _heldRows.length;
    }
    if (heldAllLabel) heldAllLabel.textContent = _heldTotal > _heldRows.length ? 'Select all ' + _heldTotal : 'Select all';
    if (heldSelected) heldSelected.textContent = n ? n + ' selected' : '';
    const off = _heldBusy || n === 0 || !!_heldPending;
    if (heldDeleteBtn) heldDeleteBtn.disabled = off;
    if (heldKeepBtn) heldKeepBtn.disabled = off;
  }

  function heldRenderRows() {
    if (!heldBody) return;
    heldBody.textContent = '';
    for (const r of _heldRows) {
      const tr = document.createElement('tr');
      const tdBox = document.createElement('td');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.dataset.uuid = r.uuid;
      cb.setAttribute('aria-label', 'Select ' + (r.call || 'contact') + ' ' + r.date + ' ' + r.time);
      cb.addEventListener('change', heldUpdateButtons);
      tdBox.appendChild(cb);
      tr.appendChild(tdBox);
      for (const v of [r.call, r.date, r.time, r.band, r.mode, r.stationCall]) {
        const td = document.createElement('td');
        td.textContent = v || '';
        tr.appendChild(td);
      }
      heldBody.appendChild(tr);
    }
    const Held = window.CloudHeld;
    if (heldIntro && Held) {
      heldIntro.textContent = _heldTotal
        ? Held.reviewIntro(_heldRows.length, _heldTotal)
        : 'POTACAT Cloud is not holding any deletions for this account.';
    }
    heldUpdateButtons();
  }

  function heldCloseConfirm() {
    _heldPending = null;
    if (heldConfirm) heldConfirm.classList.add('hidden');
    if (heldActions) heldActions.classList.remove('hidden');
    heldUpdateButtons();
  }

  async function heldLoad() {
    if (!window.api || !window.api.cloudHeldList) return false;
    try {
      const res = await window.api.cloudHeldList();
      if (!res || res.error) {
        heldSetStatus('Could not load the list from POTACAT Cloud: ' + ((res && res.error) || 'no answer'), true);
        return false;
      }
      _heldRows = res.rows || [];
      _heldTotal = res.total || 0;
      renderHeldNotice(_heldTotal);
      heldRenderRows();
      return true;
    } catch (err) {
      heldSetStatus('Could not load the list from POTACAT Cloud: ' + err.message, true);
      return false;
    }
  }

  async function heldOpen() {
    if (!heldReview) return;
    heldReview.classList.remove('hidden');
    heldCloseConfirm();
    heldSetStatus('Loading...');
    if (await heldLoad()) heldSetStatus('');
  }

  function heldAsk(action) {
    const Held = window.CloudHeld;
    if (!Held) return;
    const { sel, n } = heldSelection();
    if (!n) return;
    _heldPending = { action, sel, n };
    if (heldConfirmText) heldConfirmText.textContent = Held.confirmText(action, n);
    if (heldActions) heldActions.classList.add('hidden');
    if (heldConfirm) heldConfirm.classList.remove('hidden');
  }

  async function heldRun() {
    const p = _heldPending;
    const Held = window.CloudHeld;
    if (!p || !Held || _heldBusy || !window.api || !window.api.cloudHeldResolve) return;
    _heldBusy = true;
    if (heldConfirmYes) heldConfirmYes.disabled = true;
    heldSetStatus('Sending to POTACAT Cloud...');
    let done = '';
    try {
      const res = await window.api.cloudHeldResolve(p.action, p.sel);
      if (!res || res.error) {
        heldSetStatus('POTACAT Cloud did not accept that: ' + ((res && res.error) || 'no answer'), true);
      } else {
        done = Held.doneText(p.action, res.resolved || 0);
        renderHeldNotice(res.remaining || 0);
      }
    } catch (err) {
      heldSetStatus('POTACAT Cloud did not accept that: ' + err.message, true);
    } finally {
      _heldBusy = false;
      if (heldConfirmYes) heldConfirmYes.disabled = false;
      heldCloseConfirm();
    }
    if (done) {
      await heldLoad();
      heldSetStatus(done);
    }
  }

  if (heldReviewLink) heldReviewLink.addEventListener('click', (e) => { e.preventDefault(); heldOpen(); });
  if (heldClose) heldClose.addEventListener('click', () => { heldCloseConfirm(); heldSetStatus(''); heldReview.classList.add('hidden'); });
  if (heldAll) {
    heldAll.addEventListener('change', () => {
      if (!heldBody) return;
      for (const cb of heldBody.querySelectorAll('input[type="checkbox"]')) cb.checked = heldAll.checked;
      heldUpdateButtons();
    });
  }
  if (heldDeleteBtn) heldDeleteBtn.addEventListener('click', () => heldAsk('delete'));
  if (heldKeepBtn) heldKeepBtn.addEventListener('click', () => heldAsk('keep'));
  if (heldConfirmYes) heldConfirmYes.addEventListener('click', () => { heldRun(); });
  if (heldConfirmNo) heldConfirmNo.addEventListener('click', heldCloseConfirm);
  if (window.api && window.api.onCloudHeldNotice) {
    window.api.onCloudHeldNotice((data) => renderHeldNotice((data && data.count) || 0));
  }

  setTimeout(refreshTunnelState, 2000);
})();
