(function () {
  'use strict';

  const {
    normalizeDigits,
    luhnCheck,
    formatInr,
    escapeHtml,
    renderQrSvg,
    uuid,
    playFeedback
  } = window.MintyClient;

  let currentView = 'view-home';
  let desktopWs = null;
  let desktopSse = null;
  let activeScanSession = null;
  let activeScannerSource = 'PHONE';
  let allContacts = [];
  let catalogModels = [];

  // Customer Billing State
  let cbAvailableStock = [];
  let cbSelectedPhones = [];
  let cbTradeInPhones = [];
  window.cbMoneyTouched = false;

  // New Deal State
  let dealType = 'Add Stock (Vendor)';
  let dealScanSide = 'IN';
  let dealPhonesOut = [];
  let dealPhonesIn = [];

  // People & Stock State
  let peopleRoleFilter = 'ALL';
  let activeContactId = null;
  let currentStockFilter = 'In Stock';
  let activeStockTakeId = null;
  let searchDebounce = null;
  let csvPreviewRows = [];

  function toast(msg, type = 'ok') {
    const box = document.getElementById('toastBox');
    if (!box) return;
    const el = document.createElement('div');
    el.className = 'toast ' + type;
    el.textContent = msg;
    box.appendChild(el);
    setTimeout(() => el.remove(), 3600);
  }
  window.toast = toast;

  function openModal(html) {
    document.getElementById('modalCardBody').innerHTML = html;
    document.getElementById('modalOverlay').classList.add('open');
  }
  window.openModal = openModal;
  let remoteOwnerUnlockedSecret = '';
  window.closeModal = function () {
    remoteOwnerUnlockedSecret = '';
    document.getElementById('modalOverlay').classList.remove('open');
  };

  async function api(url, opts = {}) {
    const res = await fetch(url, {
      headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
      ...opts
    });
    const isJson = (res.headers.get('content-type') || '').includes('application/json');
    const data = isJson ? await res.json() : await res.text();
    if (!res.ok) {
      if (res.status === 401) showAuthGate(true);
      throw new Error((data && data.error) || `Request failed (${res.status})`);
    }
    return data;
  }

  // ==========================================
  // AUTH & BOOT
  // ==========================================
  async function checkAuthAndBoot() {
    applySavedTheme();
    applySavedHideCosts();
    const res = await fetch('/api/auth/status');
    const st = await res.json();
    document.getElementById('authShopTitle').textContent = st.shop_name || 'Minty Mobiles';
    document.getElementById('sbShopName').textContent = st.shop_name || 'Minty Mobiles';
    if (!st.configured) showAuthGate(false);
    else if (!st.authenticated) showAuthGate(true);
    else bootDesktop();
  }

  function showAuthGate(isLogin = true) {
    document.getElementById('authGate').classList.remove('hidden');
    document.getElementById('appShell').classList.add('hidden');
    document.getElementById('authSetupPane').classList.toggle('hidden', isLogin);
    document.getElementById('authLoginPane').classList.toggle('hidden', !isLogin);
    document.getElementById('authSubtitle').textContent = isLogin ? 'Sign in to continue' : 'First-Time Owner Setup';
    setTimeout(() => document.getElementById(isLogin ? 'loginSecret' : 'setupSecret')?.focus(), 50);
  }

  window.submitAuthSetup = async function () {
    const mode = document.getElementById('setupAuthMode').value;
    const s1 = document.getElementById('setupSecret').value;
    const s2 = document.getElementById('setupSecretConfirm').value;
    const err = document.getElementById('authError');
    err.textContent = '';
    if (s1 !== s2) { err.textContent = 'Entries do not match.'; return; }
    try {
      await api('/api/auth/setup', { method: 'POST', body: JSON.stringify({ secret: s1, mode }) });
      bootDesktop();
    } catch (e) { err.textContent = e.message; }
  };

  window.submitAuthLogin = async function () {
    const secret = document.getElementById('loginSecret').value;
    const err = document.getElementById('authError');
    err.textContent = '';
    try {
      await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ secret, label: 'Desktop Register' }) });
      document.getElementById('loginSecret').value = '';
      bootDesktop();
    } catch (e) { err.textContent = e.message; }
  };

  window.logoutOwner = async function () {
    await fetch('/api/auth/logout', { method: 'POST' });
    if (desktopWs) { try { desktopWs.close(); } catch { } desktopWs = null; }
    if (desktopSse) { try { desktopSse.close(); } catch { } desktopSse = null; }
    showAuthGate(true);
  };

  async function bootDesktop() {
    document.getElementById('authGate').classList.add('hidden');
    document.getElementById('appShell').classList.remove('hidden');
    const todayIso = new Date().toISOString().slice(0, 10);
    document.getElementById('ndDate').value = todayIso;
    if (document.getElementById('cbDate')) document.getElementById('cbDate').value = todayIso;
    await Promise.all([loadCatalog(), refreshContactsCache(), loadHomeDashboard()]);
    connectDesktopRealtime();
    initKeyboardShortcuts();
    initHardwareWedgeDetector();
  }

  // ==========================================
  // THEME & COST PRIVACY
  // ==========================================
  function applySavedTheme() {
    const t = localStorage.getItem('minty_theme') || 'light';
    document.documentElement.setAttribute('data-theme', t);
    const btn = document.getElementById('btnThemeToggle');
    if (btn) btn.textContent = t === 'dark' ? 'Light' : 'Dark';
  }
  window.toggleTheme = function () {
    const cur = document.documentElement.getAttribute('data-theme') || 'light';
    localStorage.setItem('minty_theme', cur === 'dark' ? 'light' : 'dark');
    applySavedTheme();
  };

  function isStaffMode() {
    return localStorage.getItem('minty_hide_costs') === '1';
  }
  function applySavedHideCosts() {
    const hide = isStaffMode();
    document.body.classList.toggle('hide-costs', hide);
    const btn = document.getElementById('btnHideCosts');
    if (btn) {
      btn.textContent = hide ? 'Mode: Staff' : 'Mode: Owner';
      btn.className = hide ? 'pill warn' : 'pill connected';
    }
  }
  window.toggleHideCosts = function () {
    if (!isStaffMode()) {
      localStorage.setItem('minty_hide_costs', '1');
      applySavedHideCosts();
      toast('Switched to Staff Mode (costs & profit hidden).', 'warn');
      return;
    }
    openModal(`
      <div class="modal-head"><h3>Switch to Owner Mode</h3><button class="btn btn-sm" onclick="closeModal()">Close</button></div>
      <p class="muted">Enter Owner PIN or Password to view costs, profit, and Discounts report.</p>
      <input id="ownerModePinInput" type="password" class="inp" style="margin-bottom:12px;" placeholder="Owner PIN / Password" onkeydown="if(event.key==='Enter')submitOwnerModeUnlock()">
      <button class="btn btn-primary" style="width:100%;" onclick="submitOwnerModeUnlock()">Unlock Owner Mode</button>
    `);
    setTimeout(() => document.getElementById('ownerModePinInput')?.focus(), 50);
  };
  window.submitOwnerModeUnlock = async function () {
    const secret = document.getElementById('ownerModePinInput')?.value || '';
    try {
      await api('/api/remote-owner/unlock', { method: 'POST', body: JSON.stringify({ secret }) });
      localStorage.setItem('minty_hide_costs', '0');
      applySavedHideCosts();
      window.closeModal();
      toast('Switched to Owner Mode.');
    } catch (err) { toast(err.message, 'err'); }
  };

  // ==========================================
  // NAVIGATION, SHORTCUTS & GLOSSARY
  // ==========================================
  window.refreshCurrentView = async function () {
    await refreshContactsCache();
    if (currentView === 'view-home') await loadHomeDashboard();
    else if (currentView === 'view-customer-billing') await window.loadCustomerBillingStock();
    else if (currentView === 'view-people') await loadPeople();
    else if (currentView === 'view-stock') await window.loadStockList(currentStockFilter);
    else if (currentView === 'view-search') await window.runSearch();
    toast('Refreshed!');
  };

  function mapPresetToSidebarNav(preset) {
    if (preset === 'Add Stock (Vendor)') return 'Add Stock (Vendor)';
    if (['Give to Dealer Partner', 'Dealer Partner Confirms Sale', 'Dealer Partner Returns', 'Dealer Confirms Sale', 'Dealer Returns'].includes(preset)) {
      return 'Give to Dealer Partner';
    }
    return null;
  }

  window.showView = function (viewId, activePreset = null) {
    currentView = viewId;
    document.querySelectorAll('.view-pane').forEach(p => p.classList.toggle('hidden', p.id !== viewId));
    const navPreset = viewId === 'view-new-deal' ? mapPresetToSidebarNav(activePreset || dealType) : null;
    document.querySelectorAll('.nav-btn').forEach(b => {
      const matchView = b.dataset.view === viewId;
      const matchPreset = !navPreset || b.dataset.preset === navPreset;
      b.classList.toggle('active', matchView && matchPreset);
    });
    if (viewId === 'view-home') loadHomeDashboard();
    if (viewId === 'view-customer-billing') {
      renderCbContactOptions();
      loadCustomerBillingStock();
    }
    if (viewId === 'view-dealer') {
      loadDealerWorkspaceData();
    }
    if (viewId === 'view-people') loadPeople();
    if (viewId === 'view-stock') loadStockList(currentStockFilter);
    if (viewId === 'view-search') runSearch();
    if (viewId === 'view-reports') loadReport('overview');
    if (viewId === 'view-settings') loadSettings();
  };

  window.focusGlobalSearch = function () {
    const el = document.getElementById('globalQuickSearch');
    if (el) { el.focus(); el.select(); }
  };

  window.triggerGlobalSearch = function () {
    const q = document.getElementById('globalQuickSearch').value.trim();
    document.getElementById('searchMainInput').value = q;
    showView('view-search');
    runSearch();
  };

  let shortcutsBound = false;
  function initKeyboardShortcuts() {
    if (shortcutsBound) return;
    shortcutsBound = true;
    window.addEventListener('keydown', (e) => {
      const tag = document.activeElement?.tagName;
      const inInput = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault(); window.focusGlobalSearch(); return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && currentView === 'view-customer-billing') {
        e.preventDefault(); window.saveCustomerBill(); return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && currentView === 'view-new-deal') {
        e.preventDefault(); window.saveNewDeal(); return;
      }
      if (e.key === '/' && !inInput) { e.preventDefault(); window.focusGlobalSearch(); return; }
      if (e.key.toLowerCase() === 'b' && !inInput) { e.preventDefault(); window.openCustomerBilling(); return; }
      if (e.key.toLowerCase() === 'n' && !inInput) { e.preventDefault(); window.openNewDeal('Add Stock (Vendor)'); return; }
      if (e.key.toLowerCase() === 'p' && !inInput) { e.preventDefault(); window.openNewDeal('Receive Payment'); return; }
      if (e.key === '?' && !inInput) { e.preventDefault(); window.openShortcutsModal(); return; }
      if (e.key === 'Escape') { window.closeModal(); }
    });
  }

  window.openShortcutsModal = function () {
    openModal(`
      <div class="modal-head"><h3>Keyboard Shortcuts</h3><button class="btn btn-sm" onclick="closeModal()">Close</button></div>
      <table><tbody>
        <tr><td><span class="mono">B</span></td><td>Open Customer Billing</td></tr>
        <tr><td><span class="mono">N</span></td><td>Open New Deal</td></tr>
        <tr><td><span class="mono">P</span></td><td>Receive Payment</td></tr>
        <tr><td><span class="mono">Ctrl + Enter</span></td><td>Save Customer Bill / New Deal</td></tr>
        <tr><td><span class="mono">Ctrl + K</span> or <span class="mono">/</span></td><td>Global Search</td></tr>
        <tr><td><span class="mono">?</span></td><td>Shortcuts Cheat-Sheet</td></tr>
        <tr><td><span class="mono">Esc</span></td><td>Close Modal</td></tr>
      </tbody></table>
    `);
  };

  window.openGlossaryModal = function () {
    openModal(`
      <div class="modal-head"><h3>Minty Mobiles — Business Glossary</h3><button class="btn btn-sm" onclick="closeModal()">Close</button></div>
      <table><tbody>
        <tr><td><strong>Customer</strong></td><td>Person who buys from us, sells to us, or exchanges phones.</td></tr>
        <tr><td><strong>Vendor</strong></td><td>Person or business from whom we buy stock.</td></tr>
        <tr><td><strong>Dealer Partner</strong></td><td>Nearby mobile shop or reseller who takes phones from us for resale and pays later.</td></tr>
        <tr><td><strong>Stock (In Stock)</strong></td><td>Phones physically available in our shop ready to sell or give.</td></tr>
        <tr><td><strong>With Dealer Partner</strong></td><td>Phones currently handed over to a Dealer Partner.</td></tr>
        <tr><td><strong>Phone In / Phone Out</strong></td><td>Always from our shop's point of view (In = comes to us; Out = leaves us).</td></tr>
        <tr><td><strong>Amount to Receive</strong></td><td>Money someone owes us.</td></tr>
        <tr><td><strong>Amount to Pay</strong></td><td>Money we owe someone.</td></tr>
        <tr><td><strong>Settled</strong></td><td>Nothing owed either way (₹0).</td></tr>
        <tr><td><strong>Return vs Cancel</strong></td><td><strong>Return</strong> is a real later event linked to the original deal. <strong>Cancel Deal</strong> reverses a mistaken entry with a mandatory reason.</td></tr>
      </tbody></table>
    `);
  };

  // ==========================================
  // SCANNER LINK + PASSCODE-GATED PHONE/GUN SWITCH
  // ==========================================
  function connectDesktopRealtime() {
    if (desktopWs) { try { desktopWs.close(); } catch { } }
    if (desktopSse) { try { desktopSse.close(); } catch { } }
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${window.location.host}/ws/desktop`);
    desktopWs = ws;
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        handleRealtimeEvent(msg.event, msg.payload);
      } catch { }
    };
    ws.onclose = () => {
      startDesktopSseFallback();
      setTimeout(connectDesktopRealtime, 4000);
    };
  }

  function startDesktopSseFallback() {
    if (desktopSse) return;
    desktopSse = new EventSource('/api/scanner/events');
    ['hello', 'scanner_roster', 'scanner_source_updated', 'session_updated', 'scan_received', 'lookup_scan', 'pending_scans_updated'].forEach(evName => {
      desktopSse.addEventListener(evName, (e) => {
        try { handleRealtimeEvent(evName, JSON.parse(e.data)); } catch { }
      });
    });
  }

  function handleRealtimeEvent(event, payload) {
    if (event === 'hello' || event === 'scanner_roster') {
      updateScannerStatusPill(payload.scanners || []);
      updateActiveSessionUI(payload.active_session || null);
      if (payload.active_scanner_source) updateScannerSourceUI(payload.active_scanner_source);
      if (payload.pending_scans_count !== undefined) updatePendingBadge(payload.pending_scans_count);
    } else if (event === 'scanner_source_updated') {
      updateScannerSourceUI(payload.active_scanner_source);
    } else if (event === 'session_updated') {
      updateActiveSessionUI(payload.session || null);
    } else if (event === 'pending_scans_updated') {
      updatePendingBadge(payload.count || 0);
    } else if (event === 'lookup_scan') {
      onRemoteLookupScan(payload);
    } else if (event === 'scan_received') {
      onRemoteSessionScan(payload);
    }
  }

  function updateScannerStatusPill(scanners) {
    const online = scanners.filter(s => s.online);
    const pill = document.getElementById('scannerStatusPill');
    const txt = document.getElementById('scannerStatusText');
    if (!pill || !txt) return;
    if (online.length > 0) {
      pill.classList.add('connected');
      txt.textContent = `Scanner connected: ${online.map(s => s.name).join(', ')}`;
    } else {
      pill.classList.remove('connected');
      txt.textContent = scanners.length > 0 ? 'Scanner Offline' : 'Connect Scanner';
    }
  }

  function updateScannerSourceUI(source) {
    activeScannerSource = source === 'GUN' ? 'GUN' : 'PHONE';
    const pill = document.getElementById('scannerSourcePill');
    if (pill) {
      pill.textContent = activeScannerSource === 'GUN' ? 'Source: Scanner Gun' : 'Source: Phone';
      pill.className = activeScannerSource === 'GUN' ? 'pill warn' : 'pill connected';
    }
  }

  function updatePendingBadge(count) {
    const pill = document.getElementById('pendingScansPill');
    const num = document.getElementById('pendingScansCount');
    if (num) num.textContent = String(count);
    if (pill) pill.classList.toggle('hidden', count <= 0);
  }

  function updateActiveSessionUI(sess) {
    activeScanSession = sess;
    const btn = document.getElementById('btnToggleDealSession');
    if (btn) {
      btn.textContent = (sess && sess.workflow_type === 'NEW_DEAL') ? 'Stop Phone Scanner' : 'Start Phone Scanner';
    }
    const cbBtn = document.getElementById('cbBtnScannerMode');
    if (cbBtn) {
      cbBtn.textContent = (sess && sess.workflow_type === 'CUSTOMER_BILLING') ? 'Stop Phone Scanner' : 'Use Phone Scanner';
      cbBtn.classList.toggle('btn-primary', Boolean(sess && sess.workflow_type === 'CUSTOMER_BILLING'));
    }
    if (sess && sess.workflow_type === 'NEW_DEAL' && sess.active_side) {
      dealScanSide = sess.active_side;
      renderSideButtons();
    }
  }

  window.openSwitchScannerSourceModal = function () {
    const next = activeScannerSource === 'PHONE' ? 'GUN' : 'PHONE';
    openModal(`
      <div class="modal-head"><h3>Switch Active Scanner Source</h3><button class="btn btn-sm" onclick="closeModal()">Close</button></div>
      <p class="muted">Switching between Phone Wireless Scanner and Hardware Scanner Gun requires your Owner Passcode.</p>
      <label class="lbl">Switch To</label>
      <select id="switchSourceTarget" class="inp" style="margin-bottom:10px;">
        <option value="PHONE" ${next === 'PHONE' ? 'selected' : ''}>Phone Wireless Scanner (Blocks USB Gun)</option>
        <option value="GUN" ${next === 'GUN' ? 'selected' : ''}>Hardware Scanner Gun (USB / Bluetooth — Blocks Phone)</option>
      </select>
      <label class="lbl">Owner Passcode *</label>
      <input id="switchSourceSecret" type="password" class="inp" style="margin-bottom:12px;" onkeydown="if(event.key==='Enter')submitScannerSourceSwitch()">
      <button class="btn btn-primary" style="width:100%;" onclick="submitScannerSourceSwitch()">Verify Passcode &amp; Switch</button>
    `);
    setTimeout(() => document.getElementById('switchSourceSecret')?.focus(), 50);
  };

  window.submitScannerSourceSwitch = async function () {
    try {
      const res = await api('/api/scanner/source', {
        method: 'POST',
        body: JSON.stringify({
          source: document.getElementById('switchSourceTarget').value,
          secret: document.getElementById('switchSourceSecret').value
        })
      });
      updateScannerSourceUI(res.active_scanner_source);
      window.closeModal();
      toast(`Active scanner set to ${res.active_scanner_source === 'GUN' ? 'Hardware Scanner Gun' : 'Phone Wireless'}`);
    } catch (err) { toast(err.message, 'err'); }
  };

  let wedgeBound = false;
  function initHardwareWedgeDetector() {
    if (wedgeBound) return;
    wedgeBound = true;
    let buf = ''; let lastTs = 0; let firstTs = 0;
    window.addEventListener('keydown', (e) => {
      if (e.ctrlKey || e.altKey || e.metaKey) return;
      if (document.getElementById('modalOverlay')?.classList.contains('open')) {
        // Still allow Stock-Take modal scan input if open in GUN mode
        if (document.activeElement?.id !== 'stModalInput') return;
      }
      const now = Date.now();
      if (now - lastTs > 65) { buf = ''; firstTs = now; }
      lastTs = now;

      if (e.key === 'Enter') {
        const clean = normalizeDigits(buf);
        const isWedge = buf.length >= 10 && (now - firstTs) <= 500;
        buf = '';
        if (!isWedge) return;

        if (activeScannerSource !== 'GUN') {
          e.preventDefault();
          if (document.activeElement?.tagName === 'INPUT') document.activeElement.value = '';
          toast('Scanner Gun blocked — active source is Phone. Click "Source: Phone" with passcode to switch.', 'warn');
          return;
        }
        e.preventDefault();
        if (!luhnCheck(clean)) { playFeedback('error'); toast(`Invalid IMEI read (${clean})`, 'err'); return; }
        playFeedback('success');
        handleHardwareGunScan(clean);
        return;
      }
      if (e.key.length === 1) buf += e.key;
    }, true);
  }

  async function handleHardwareGunScan(imei15) {
    if (activeStockTakeId && document.getElementById('stModalInput')) {
      document.getElementById('stModalInput').value = imei15;
      await window.scanIntoStockTake();
      return;
    }
    if (currentView === 'view-customer-billing') {
      document.getElementById('cbStockSearch').value = imei15;
      await window.selectCbFirstOrExactMatch();
      return;
    }
    if (currentView === 'view-new-deal') {
      if (dealScanSide === 'OUT') {
        document.getElementById('ndOutSearch').value = imei15;
        await window.addPhoneOutFromInput();
      } else {
        document.getElementById('ndInImei1').value = imei15;
        await window.onDealInImeiInput();
        if (dealType !== 'Add Stock (Vendor)' || (document.getElementById('ndInBrand').value && document.getElementById('ndInModel').value)) {
          await window.addPhoneInFromForm();
        }
      }
      return;
    }
    document.getElementById('globalQuickSearch').value = imei15;
    window.triggerGlobalSearch();
  }

  window.openConnectScannerModal = async function () {
    const data = await api('/api/scanner/pairing-token', { method: 'POST', body: JSON.stringify({ name: 'Office Phone' }) });
    openModal(`
      <div class="modal-head"><h3>Connect Official Phone Scanner</h3><button class="btn btn-sm" onclick="closeModal()">Close</button></div>
      <p class="muted">Phone and PC must be on the same Shop Wi-Fi (<span class="mono">${escapeHtml(data.local_ip)}</span>).</p>
      <div class="two-col">
        <div class="card" style="text-align:center;">
          <strong>Step 1 (Once per phone): Trust Certificate</strong>
          <div id="qrCertBox" style="margin:10px auto;"></div>
          <div class="mono" style="font-size:0.74rem;word-break:break-all;">${escapeHtml(data.cert_setup_url)}</div>
        </div>
        <div class="card" style="text-align:center;">
          <strong>Step 2: Pair Scanner</strong>
          <div id="qrPairBox" style="margin:10px auto;"></div>
          <div class="mono" style="font-size:0.74rem;word-break:break-all;">${escapeHtml(data.pair_url)}</div>
        </div>
      </div>
    `);
    renderQrSvg(document.getElementById('qrCertBox'), data.cert_setup_url, 4);
    renderQrSvg(document.getElementById('qrPairBox'), data.pair_url, 4);
  };

  window.openPendingInboxModal = async function () {
    const data = await api('/api/scanner/pending');
    const rows = data.pending || [];
    openModal(`
      <div class="modal-head"><h3>Pending Scans Inbox</h3><button class="btn btn-sm" onclick="closeModal()">Close</button></div>
      <p class="muted">Scans that arrived while no deal was open or offline queue synced late.</p>
      ${rows.length === 0 ? '<div class="muted">Inbox is empty.</div>' : rows.map(r => `
        <div style="display:flex;justify-content:space-between;align-items:center;padding:8px 0;border-bottom:1px solid var(--border);">
          <div>
            <div class="mono" style="font-weight:700;">${escapeHtml(r.raw_value)}</div>
            <div class="muted" style="font-size:0.76rem;">${escapeHtml(r.scanner_name || 'Phone')} · ${escapeHtml(r.reason)}</div>
          </div>
          <div style="display:flex;gap:6px;">
            <button class="btn btn-sm btn-primary" onclick="resolvePendingToDeal('${escapeHtml(r.id)}','${escapeHtml(r.raw_value)}')">Add to Deal</button>
            <button class="btn btn-sm" onclick="dismissPendingScan('${escapeHtml(r.id)}')">Dismiss</button>
          </div>
        </div>
      `).join('')}
    `);
  };

  window.resolvePendingToDeal = async function (id, imei) {
    await api(`/api/scanner/pending/${id}/resolve`, { method: 'POST' });
    window.closeModal();
    window.openNewDeal('Add Stock (Vendor)');
    document.getElementById('ndInImei1').value = imei;
    window.onDealInImeiInput();
  };

  window.dismissPendingScan = async function (id) {
    await api(`/api/scanner/pending/${id}/dismiss`, { method: 'POST' });
    window.openPendingInboxModal();
  };

  function onRemoteLookupScan(payload) {
    if (!payload.found) { toast(`Scanned ${payload.imei1}: Not in register`, 'warn'); return; }
    window.showView('view-search');
    document.getElementById('searchMainInput').value = payload.imei1;
    window.runSearch().then(() => openDeviceDetailInPane(payload.device.device_id, 'searchDetailPane'));
    toast(`Lookup: ${payload.device.brand || 'Phone'} ${payload.device.model || ''} (${payload.device.current_status})`);
  }

  async function onRemoteSessionScan(payload) {
    if (payload.status !== 'accepted') {
      toast(`${payload.imei1 || ''}: ${payload.message}`, payload.status === 'duplicate' ? 'warn' : 'err');
      return;
    }
    if (payload.workflow_type === 'STOCK_TAKE' && activeStockTakeId) {
      document.getElementById('stModalInput').value = payload.imei1;
      await window.scanIntoStockTake();
      return;
    }
    if (payload.workflow_type === 'CUSTOMER_BILLING' && payload.device) {
      stageCbDevice(payload.device);
      return;
    }
    if (payload.workflow_type === 'NEW_DEAL') {
      if (payload.side === 'OUT' && payload.device) {
        stageDeviceOut(payload.device);
      } else if (payload.side === 'IN') {
        document.getElementById('ndInImei1').value = payload.imei1;
        if (payload.imei2) document.getElementById('ndInImei2').value = payload.imei2;
        if (payload.device) {
          // Return or trade-in relink
          document.getElementById('ndInBrand').value = payload.device.brand || '';
          document.getElementById('ndInModel').value = payload.device.model || '';
          document.getElementById('ndInStorage').value = payload.device.storage || '';
          document.getElementById('ndInColor').value = payload.device.colour || '';
          if (payload.device.last_sale_price_paise) document.getElementById('ndInPrice').value = payload.device.last_sale_price_paise / 100;
          await window.addPhoneInFromForm();
        } else {
          if (payload.tac_hint) {
            if (!document.getElementById('ndInBrand').value) document.getElementById('ndInBrand').value = payload.tac_hint.brand;
            if (!document.getElementById('ndInModel').value) document.getElementById('ndInModel').value = payload.tac_hint.model_name;
          }
          if (document.getElementById('ndInBrand').value && document.getElementById('ndInModel').value) {
            await window.addPhoneInFromForm();
          } else {
            toast(`Scanned ${payload.imei1} — confirm details and click Add In`);
          }
        }
      }
    }
  }

  function txDisplayAmountPaise(t) {
    if (!t) return 0;
    if (t.transaction_type === 'Payment Received') return Number(t.totals?.paid_in_paise || 0);
    if (t.transaction_type === 'Payment Made') return Number(t.totals?.paid_out_paise || 0);
    const net = Math.abs(Number(t.totals?.net_paise || 0));
    if (net > 0) return net;
    return Number(t.totals?.paid_in_paise || t.totals?.paid_out_paise || 0);
  }

  // ==========================================
  // HOME DASHBOARD
  // ==========================================
  async function loadHomeDashboard() {
    try {
      const d = await api('/api/dashboard/home');
      document.getElementById('homeInStock').textContent = d.stock.in_stock_count;
      document.getElementById('homeInStockVal').textContent = `Cost: ${formatInr(d.stock.in_stock_cost_paise)}`;
      document.getElementById('homeWithDealer').textContent = d.stock.with_dealer_count;
      const dlrSub = document.getElementById('homeDealerReceiveSub');
      if (dlrSub) dlrSub.textContent = `From Dealers: ${formatInr(d.financials.dealer_receive_paise || 0)}`;
      document.getElementById('homeIncompleteSub').textContent = `Drafts: ${d.stock.incomplete_count}`;
      document.getElementById('homeReceive').textContent = formatInr(d.financials.amount_to_receive_paise);
      document.getElementById('homePay').textContent = formatInr(d.financials.amount_to_pay_paise);
      document.getElementById('homeTodayDeals').textContent = d.today.deals_count;
      document.getElementById('homeTodayCash').textContent = `In: ${formatInr(d.today.cash_in_paise)} · Out: ${formatInr(d.today.cash_out_paise)}`;
      updatePendingBadge(d.pending_scans_count || 0);

      document.getElementById('homeTopBalances').innerHTML = d.top_balances.length === 0
        ? '<div class="muted">All settled — zero pending balances.</div>'
        : d.top_balances.map(c => `
          <div style="display:flex;justify-content:space-between;padding:8px 0;border-bottom:1px solid var(--border);cursor:pointer;" onclick="showView('view-people');setTimeout(()=>openContactProfile('${escapeHtml(c.contact_id)}'),100)">
            <div><strong>${escapeHtml(c.name)}</strong> <span class="muted" style="font-size:0.76rem;">${escapeHtml(c.roles.join(', '))}</span></div>
            <div style="text-align:right;font-weight:700;">
              ${c.amount_to_receive_paise > 0 ? `<span style="color:var(--accent);">Rec: ${formatInr(c.amount_to_receive_paise)}</span> ` : ''}
              ${c.amount_to_pay_paise > 0 ? `<span style="color:var(--warn);">Pay: ${formatInr(c.amount_to_pay_paise)}</span>` : ''}
            </div>
          </div>
        `).join('');

      document.getElementById('homeRecentActivity').innerHTML = d.recent_activity.length === 0
        ? '<div class="muted">No deals yet.</div>'
        : d.recent_activity.map(t => `
          <div style="display:flex;justify-content:space-between;align-items:center;padding:7px 0;border-bottom:1px solid var(--border);font-size:0.82rem;cursor:pointer;" onclick="openBillModal('${escapeHtml(t.transaction_id)}')">
            <div>
              <span class="badge ${t.status === 'cancelled' ? 'badge-red' : ''}">${escapeHtml(t.transaction_type)}</span>
              <strong>${escapeHtml(t.contact_name || 'No Contact')}</strong>
              <span class="muted">${escapeHtml(t.transaction_reference)}</span>
            </div>
            <div><strong>${formatInr(txDisplayAmountPaise(t))}</strong></div>
          </div>
        `).join('');
      await window.loadHomeInventory(homeInvStatus);
    } catch { }
  }

  let homeInvStatus = 'In Stock';
  let homeInvBrand = '';
  let homeInvCache = [];

  window.loadHomeInventory = async function (status = 'In Stock') {
    homeInvStatus = status;
    homeInvBrand = '';
    document.getElementById('homeInvBtnInStock')?.classList.toggle('btn-primary', status === 'In Stock');
    document.getElementById('homeInvBtnDealer')?.classList.toggle('btn-primary', status === 'With Dealer Partner');
    document.getElementById('homeInvBtnAll')?.classList.toggle('btn-primary', status === 'ALL');
    const tbody = document.getElementById('homeInventoryBody');
    try {
      const data = await api(`/api/devices?status=${encodeURIComponent(status)}&limit=150`);
      homeInvCache = data.devices || [];
      renderHomeBrandChips();
      window.filterHomeInventory();
    } catch (err) {
      if (tbody) tbody.innerHTML = `<tr><td colspan="5" style="color:var(--danger);">Failed to load inventory: ${escapeHtml(err.message)}</td></tr>`;
    }
  };

  window.setHomeBrandFilter = function (brand) {
    homeInvBrand = brand;
    renderHomeBrandChips();
    window.filterHomeInventory();
  };

  function renderHomeBrandChips() {
    const box = document.getElementById('homeBrandChips');
    if (!box) return;
    const counts = new Map();
    for (const d of homeInvCache) {
      const b = (d.brand || 'Other').trim();
      counts.set(b, (counts.get(b) || 0) + 1);
    }
    const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]);
    box.innerHTML = `<button class="btn btn-sm ${homeInvBrand === '' ? 'btn-primary' : ''}" onclick="setHomeBrandFilter('')">All (${homeInvCache.length})</button>` +
      sorted.map(([b, cnt]) => `<button class="btn btn-sm ${homeInvBrand === b ? 'btn-primary' : ''}" onclick="setHomeBrandFilter('${escapeHtml(b)}')">${escapeHtml(b)} (${cnt})</button>`).join('');
  }

  window.filterHomeInventory = function () {
    const q = (document.getElementById('homeInvSearch')?.value || '').trim().toLowerCase();
    const tbody = document.getElementById('homeInventoryBody');
    if (!tbody) return;
    const rows = homeInvCache.filter(d => {
      if (homeInvBrand && (d.brand || 'Other').trim() !== homeInvBrand) return false;
      if (!q) return true;
      return [d.brand, d.model, d.storage, d.colour, d.imei_1, d.imei_2, d.internal_code, d.current_holder_name]
        .filter(Boolean).join(' ').toLowerCase().includes(q);
    });
    if (!rows.length) {
      tbody.innerHTML = '<tr><td colspan="5" class="muted">No phones found in this view.</td></tr>';
      return;
    }
    tbody.innerHTML = rows.map(d => {
      const badgeCls = d.current_status === 'In Stock' ? 'badge-green' : d.current_status === 'With Dealer Partner' ? 'badge-amber' : '';
      const who = d.current_holder_name
        ? escapeHtml(d.current_holder_name)
        : (d.current_status === 'In Stock' ? 'In Shop' : '—');
      return `
        <tr class="clickable" onclick="showView('view-stock');setTimeout(()=>openDeviceDetailInPane('${escapeHtml(d.device_id)}','stockDetailPane'),80)">
          <td><strong>${escapeHtml([d.brand, d.model].filter(Boolean).join(' ') || 'Draft Phone')}</strong><div class="muted" style="font-size:0.76rem;">${escapeHtml([d.storage, d.colour, d.condition].filter(Boolean).join(' · ') || 'Details pending')}</div></td>
          <td class="mono" style="font-size:0.8rem;">${escapeHtml(d.imei_1 || d.internal_code)}</td>
          <td><span class="badge ${badgeCls}">${escapeHtml(d.current_status)}</span></td>
          <td style="font-size:0.82rem;">${who}</td>
          <td class="num"><strong>${d.expected_price_paise != null ? formatInr(d.expected_price_paise) : '—'}</strong><div class="muted cost-sensitive" style="font-size:0.75rem;">Cost: ${d.purchase_cost_paise != null ? formatInr(d.purchase_cost_paise) : '—'}</div></td>
        </tr>
      `;
    }).join('');
  };

  // ==========================================
  // DEDICATED CUSTOMER BILLING (DIRECT IN-STOCK)
  // ==========================================
  window.openCustomerBilling = async function (preContactId = null) {
    window.showView('view-customer-billing');
    if (document.getElementById('cbDate') && !document.getElementById('cbDate').value) {
      document.getElementById('cbDate').value = new Date().toISOString().slice(0, 10);
    }
    renderCbContactOptions();
    if (preContactId) {
      const sel = document.getElementById('cbContactSelect');
      if (sel) sel.value = preContactId;
      window.onCbContactChanged();
    }
    window.toggleCbInlineCustomerBox(false);
    await window.loadCustomerBillingStock();
    renderCbSelectedTable();
  };

  window.toggleCbInlineCustomerBox = function (forceState) {
    const box = document.getElementById('cbInlineCustomerBox');
    if (!box) return;
    const open = typeof forceState === 'boolean' ? forceState : box.classList.contains('hidden');
    box.classList.toggle('hidden', !open);
    if (open) {
      document.getElementById('cbInlineName')?.focus();
    } else {
      ['cbInlineName', 'cbInlinePhone', 'cbInlineCity', 'cbInlineAddr'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.value = '';
      });
      document.getElementById('cbInlineDupWarn')?.classList.add('hidden');
    }
  };

  window.checkCbInlineDup = async function () {
    const name = document.getElementById('cbInlineName')?.value.trim() || '';
    const phone = document.getElementById('cbInlinePhone')?.value.trim() || '';
    const box = document.getElementById('cbInlineDupWarn');
    if (!box) return;
    if (name.length < 2 && phone.length < 4) { box.classList.add('hidden'); return; }
    try {
      const d = await api(`/api/contacts/check-duplicate?name=${encodeURIComponent(name)}&phone=${encodeURIComponent(phone)}`);
      if (!d.matches || d.matches.length === 0) { box.classList.add('hidden'); return; }
      box.classList.remove('hidden');
      box.innerHTML = '<strong>Existing match:</strong> ' + d.matches.map(m =>
        `<button type="button" class="btn btn-sm" onclick="useCbInlineExisting('${escapeHtml(m.contact_id)}')">Use: ${escapeHtml(m.name)}${m.phone_number ? ' (' + escapeHtml(m.phone_number) + ')' : ''}</button>`
      ).join(' ');
    } catch { }
  };

  window.useCbInlineExisting = function (cid) {
    window.toggleCbInlineCustomerBox(false);
    const sel = document.getElementById('cbContactSelect');
    if (sel) sel.value = cid;
    window.onCbContactChanged();
  };

  window.saveCbInlineCustomerNow = async function (silent = false) {
    const name = document.getElementById('cbInlineName')?.value.trim() || '';
    if (!name) {
      if (!silent) toast('Enter customer name first.', 'err');
      return null;
    }
    const res = await api('/api/contacts', {
      method: 'POST',
      body: JSON.stringify({
        name,
        phone_number: document.getElementById('cbInlinePhone')?.value.trim() || '',
        city: document.getElementById('cbInlineCity')?.value.trim() || '',
        address: document.getElementById('cbInlineAddr')?.value.trim() || '',
        credit_limit_inr: 0,
        due_days: 0,
        roles: ['Customer']
      })
    });
    await refreshContactsCache();
    const sel = document.getElementById('cbContactSelect');
    if (sel) sel.value = res.contact.contact_id;
    window.onCbContactChanged();
    window.toggleCbInlineCustomerBox(false);
    if (!silent) toast(`Customer "${res.contact.name}" added & selected!`);
    return res.contact.contact_id;
  };

  function renderCbContactOptions() {
    const sel = document.getElementById('cbContactSelect');
    if (!sel) return;
    const prev = sel.value;
    const list = allContacts.filter(c => c.contact_id === 'cnt_walkin' || c.roles.includes('Customer') || c.roles.length === 0);
    sel.innerHTML = list.map(c =>
      `<option value="${escapeHtml(c.contact_id)}">${escapeHtml(c.name)}${c.phone_number ? ' · ' + escapeHtml(c.phone_number) : ''}</option>`
    ).join('');
    if (prev && [...sel.options].some(o => o.value === prev)) sel.value = prev;
    else if ([...sel.options].some(o => o.value === 'cnt_walkin')) sel.value = 'cnt_walkin';
    window.onCbContactChanged();
  }

  window.onCbContactChanged = function () {
    const sel = document.getElementById('cbContactSelect');
    const cid = sel ? sel.value : '';
    const c = allContacts.find(x => x.contact_id === cid);
    const badge = document.getElementById('cbContactBalanceBadge');
    if (!badge) return;
    if (!c || c.is_system) {
      badge.innerHTML = '<span>Walk-in Customer (pays in full)</span>';
      return;
    }
    const parts = [];
    if (c.amount_to_receive_paise > 0) parts.push(`<span style="color:var(--accent);font-weight:700;">Amount to Receive: ${formatInr(c.amount_to_receive_paise)}</span>`);
    if (c.amount_to_pay_paise > 0) parts.push(`<span style="color:var(--warn);font-weight:700;">Amount to Pay: ${formatInr(c.amount_to_pay_paise)}</span>`);
    badge.innerHTML = parts.length ? parts.join(' · ') : '<span>Settled (₹0)</span>';
  };

  window.loadCustomerBillingStock = async function () {
    try {
      const data = await api('/api/stock/available?limit=200');
      cbAvailableStock = data.devices || [];

      const modelSelect = document.getElementById('cbModelFilter');
      if (modelSelect) {
        const prev = modelSelect.value;
        const counts = new Map();
        for (const d of cbAvailableStock) {
          const label = `${d.brand || ''} ${d.model || ''}`.trim() || 'Unspecified Model';
          counts.set(label, (counts.get(label) || 0) + 1);
        }
        const sorted = [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0]));
        modelSelect.innerHTML = `<option value="">All In Stock Models (${cbAvailableStock.length})</option>` +
          sorted.map(([lbl, cnt]) => `<option value="${escapeHtml(lbl)}">${escapeHtml(lbl)} (${cnt} in stock)</option>`).join('');
        if (prev && [...modelSelect.options].some(o => o.value === prev)) modelSelect.value = prev;
      }

      window.filterCustomerBillingStock();
    } catch (err) {
      toast(err.message, 'err');
    }
  };

  window.filterCustomerBillingStock = function () {
    const tbody = document.getElementById('cbAvailableBody');
    if (!tbody) return;
    const modelFilter = (document.getElementById('cbModelFilter')?.value || '').trim().toLowerCase();
    const q = (document.getElementById('cbStockSearch')?.value || '').trim().toLowerCase();
    const qDigits = normalizeDigits(q);

    const matched = cbAvailableStock.filter(d => {
      const modelLabel = `${d.brand || ''} ${d.model || ''}`.trim().toLowerCase();
      if (modelFilter && modelLabel !== modelFilter) return false;
      if (!q) return true;
      const hay = `${modelLabel} ${d.storage || ''} ${d.colour || ''} ${d.internal_code || ''} ${d.original_vendor_name || ''}`.toLowerCase();
      if (hay.includes(q)) return true;
      if (qDigits && ((d.imei_1 || '').includes(qDigits) || (d.imei_2 || '').includes(qDigits))) return true;
      return false;
    });

    if (matched.length === 0) {
      tbody.innerHTML = '<tr><td colspan="5" class="muted">No In Stock phones match this model / IMEI search.</td></tr>';
      return;
    }

    tbody.innerHTML = matched.map(d => {
      const isAdded = cbSelectedPhones.some(s => s.device_id === d.device_id);
      const spec = [d.storage, d.colour, d.condition, d.battery_health ? `Bat ${d.battery_health}%` : ''].filter(Boolean).join(' · ');
      const vendorLabel = d.original_vendor_name
        ? d.original_vendor_name
        : (d.source_type === 'customer_buyback' || d.source_type === 'exchange' ? 'Customer Trade-In' : 'Not Recorded');
      const suggestedPaise = d.last_sale_price_paise || d.expected_price_paise || 0;
      return `
        <tr>
          <td>
            <strong>${escapeHtml(d.brand || 'Phone')} ${escapeHtml(d.model || '')}</strong>
            <div class="muted" style="font-size:0.75rem;">${escapeHtml(spec || 'No extra specs')}</div>
          </td>
          <td>
            <div class="mono" style="font-size:0.8rem;">${escapeHtml(d.imei_1 || d.internal_code)}</div>
            ${d.imei_2 ? `<div class="mono muted" style="font-size:0.72rem;">IMEI 2: ${escapeHtml(d.imei_2)}</div>` : ''}
          </td>
          <td><span class="badge">${escapeHtml(vendorLabel)}</span></td>
          <td><strong>${suggestedPaise > 0 ? formatInr(suggestedPaise) : 'Set price on bill'}</strong></td>
          <td style="text-align:right;">
            ${isAdded
          ? '<span class="badge badge-green">Selected</span>'
          : `<button class="btn btn-sm btn-primary" onclick="addCbPhoneById('${escapeHtml(d.device_id)}')">+ Select</button>`
        }
          </td>
        </tr>
      `;
    }).join('');
  };

  window.selectCbFirstOrExactMatch = async function () {
    const q = (document.getElementById('cbStockSearch')?.value || '').trim();
    if (!q) return;
    const digits = normalizeDigits(q);
    let dev = null;
    if (digits.length === 15) {
      dev = cbAvailableStock.find(d => d.imei_1 === digits || d.imei_2 === digits);
    }
    if (!dev && digits.length >= 4) {
      const matches = cbAvailableStock.filter(d => (d.imei_1 || '').endsWith(digits) || (d.imei_2 || '').endsWith(digits) || (d.imei_1 || '').includes(digits));
      if (matches.length === 1) dev = matches[0];
    }
    if (!dev) {
      const ql = q.toLowerCase();
      const matches = cbAvailableStock.filter(d => (`${d.brand || ''} ${d.model || ''}`.trim().toLowerCase().includes(ql)) || (d.internal_code || '').toLowerCase() === ql);
      if (matches.length === 1) dev = matches[0];
    }
    if (!dev) {
      // Check live API in case stock changed or explain why unavailable
      try {
        const res = await api(`/api/search?q=${encodeURIComponent(q)}&limit=3`);
        const found = (res.devices || [])[0];
        if (!found) { toast(`No stock found matching "${q}".`, 'err'); return; }
        if (found.current_status !== 'In Stock') {
          toast(`${found.brand || 'Phone'} (${found.imei_1 || found.internal_code}) is ${found.current_status}, not In Stock.`, 'err');
          return;
        }
        dev = found;
      } catch (err) {
        toast(err.message, 'err');
        return;
      }
    }
    stageCbDevice(dev);
    document.getElementById('cbStockSearch').value = '';
    window.filterCustomerBillingStock();
  };

  function stageCbDevice(dev) {
    if (dev.current_status && dev.current_status !== 'In Stock') {
      toast(`${dev.brand || 'Phone'} (${dev.imei_1 || dev.internal_code}) is ${dev.current_status}.`, 'err');
      return;
    }
    if (cbSelectedPhones.some(x => x.device_id === dev.device_id)) {
      toast('Phone is already selected on this Customer Bill.', 'warn');
      return;
    }
    const defaultPaise = dev.expected_price_paise != null ? dev.expected_price_paise : (dev.last_sale_price_paise || 0);
    const listInr = Math.round(defaultPaise / 100);
    const vendorLabel = dev.original_vendor_name
      ? dev.original_vendor_name
      : (dev.source_type === 'customer_buyback' || dev.source_type === 'exchange' ? 'Customer Trade-In' : 'Not Recorded');
    cbSelectedPhones.push({
      device_id: dev.device_id,
      imei_1: dev.imei_1,
      imei_2: dev.imei_2,
      internal_code: dev.internal_code,
      brand: dev.brand || 'Phone',
      model: dev.model || '',
      storage: dev.storage || '',
      colour: dev.colour || '',
      condition: dev.condition || 'Good',
      battery_health: dev.battery_health || null,
      lock_status: dev.lock_status || '',
      accessories: dev.accessories || '',
      shop_location: dev.shop_location || '',
      vendor_name: vendorLabel,
      purchase_cost_paise: dev.purchase_cost_paise != null ? Number(dev.purchase_cost_paise) : null,
      list_price_inr: listInr,
      discount_inr: 0,
      discount_pct: 0,
      price_inr: listInr,
      discount_reason: ''
    });
    renderCbSelectedTable();
    window.filterCustomerBillingStock();
  }

  window.addCbPhoneById = function (deviceId) {
    const dev = cbAvailableStock.find(d => d.device_id === deviceId);
    if (dev) stageCbDevice(dev);
  };

  window.removeCbPhone = function (idx) {
    cbSelectedPhones.splice(idx, 1);
    renderCbSelectedTable();
    window.filterCustomerBillingStock();
  };

  window.cbPricingChanged = function (idx, field, val) {
    const it = cbSelectedPhones[idx];
    if (!it) return;
    const num = Math.max(0, Number(val || 0));
    if (field === 'list') {
      it.list_price_inr = num;
      it.discount_inr = Math.max(0, Math.round(it.list_price_inr - it.price_inr));
      it.discount_pct = it.list_price_inr > 0 ? Math.round((it.discount_inr / it.list_price_inr) * 1000) / 10 : 0;
    } else if (field === 'disc_inr') {
      it.discount_inr = num;
      it.price_inr = Math.max(0, Math.round(it.list_price_inr - it.discount_inr));
      it.discount_pct = it.list_price_inr > 0 ? Math.round((it.discount_inr / it.list_price_inr) * 1000) / 10 : 0;
    } else if (field === 'disc_pct') {
      it.discount_pct = Math.min(100, num);
      it.discount_inr = Math.round((it.list_price_inr * it.discount_pct) / 100);
      it.price_inr = Math.max(0, Math.round(it.list_price_inr - it.discount_inr));
    } else if (field === 'final') {
      it.price_inr = num;
      if (it.list_price_inr < num) it.list_price_inr = num;
      it.discount_inr = Math.max(0, Math.round(it.list_price_inr - it.price_inr));
      it.discount_pct = it.list_price_inr > 0 ? Math.round((it.discount_inr / it.list_price_inr) * 1000) / 10 : 0;
    }
    const row = document.getElementById(`cbSelRow_${idx}`);
    if (row) {
      if (field !== 'list') row.querySelector('.cb-inp-list').value = it.list_price_inr;
      if (field !== 'disc_inr') row.querySelector('.cb-inp-discinr').value = it.discount_inr;
      if (field !== 'disc_pct') row.querySelector('.cb-inp-discpct').value = it.discount_pct;
      if (field !== 'final') row.querySelector('.cb-inp-final').value = it.price_inr;
      const warnEl = row.querySelector('.cb-below-cost');
      if (warnEl) {
        const below = it.purchase_cost_paise != null && (it.price_inr * 100) < it.purchase_cost_paise;
        warnEl.classList.toggle('hidden', !below);
      }
    }
    window.updateCbSummary();
  };

  window.cbReasonChip = function (idx, reason) {
    if (!cbSelectedPhones[idx]) return;
    cbSelectedPhones[idx].discount_reason = cbSelectedPhones[idx].discount_reason === reason ? '' : reason;
    renderCbSelectedTable();
  };

  function renderCbSelectedTable() {
    document.getElementById('cbSelectedCount').textContent = String(cbSelectedPhones.length);
    const emptyEl = document.getElementById('cbSelectedEmpty');
    const wrapEl = document.getElementById('cbSelectedTableWrap');
    const tbody = document.getElementById('cbSelectedBody');
    if (cbSelectedPhones.length === 0) {
      emptyEl.classList.remove('hidden');
      wrapEl.classList.add('hidden');
      tbody.innerHTML = '';
    } else {
      emptyEl.classList.add('hidden');
      wrapEl.classList.remove('hidden');
      const reasons = ['Festival', 'Bulk', 'Regular customer', 'Bargain', 'Other'];
      tbody.innerHTML = cbSelectedPhones.map((it, idx) => {
        const specs = [it.storage, it.colour, it.condition, it.battery_health ? `Bat ${it.battery_health}%` : '', it.accessories, it.lock_status].filter(Boolean).join(' · ');
        const belowCost = it.purchase_cost_paise != null && (it.price_inr * 100) < it.purchase_cost_paise;
        return `
          <div class="cb-item-card" id="cbSelRow_${idx}">
            <div class="cb-item-top">
              <div style="min-width:0;">
                <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                  <strong>${escapeHtml(it.brand)} ${escapeHtml(it.model)}</strong>
                  <span class="badge">${escapeHtml(it.vendor_name)}</span>
                </div>
                <div class="muted" style="font-size:0.76rem;margin-top:2px;">${escapeHtml(specs || 'Standard specs')}</div>
                <div class="mono muted" style="font-size:0.75rem;margin-top:2px;">
                  IMEI 1: ${escapeHtml(it.imei_1 || '-')}${it.imei_2 ? ` · IMEI 2: ${escapeHtml(it.imei_2)}` : ''}
                </div>
              </div>
              <button class="btn btn-sm btn-danger" onclick="removeCbPhone(${idx})">Remove</button>
            </div>
            <div class="cb-pricing-row">
              <div><span class="mini-lbl">List ₹</span><input type="number" class="inp cb-inp-list" min="0" value="${it.list_price_inr}" oninput="cbPricingChanged(${idx},'list',this.value)"></div>
              <div><span class="mini-lbl">Disc ₹</span><input type="number" class="inp cb-inp-discinr" min="0" value="${it.discount_inr}" oninput="cbPricingChanged(${idx},'disc_inr',this.value)"></div>
              <div><span class="mini-lbl">Disc %</span><input type="number" class="inp cb-inp-discpct" min="0" max="100" step="0.1" value="${it.discount_pct}" oninput="cbPricingChanged(${idx},'disc_pct',this.value)"></div>
              <div><span class="mini-lbl">Final ₹</span><input type="number" class="inp cb-inp-final" style="font-weight:700;" min="0" value="${it.price_inr}" oninput="cbPricingChanged(${idx},'final',this.value)"></div>
            </div>
            <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;margin-top:7px;">
              <div style="display:flex;gap:4px;flex-wrap:wrap;">
                ${reasons.map(r => `<button type="button" class="btn btn-sm ${it.discount_reason === r ? 'btn-primary' : ''}" style="padding:2px 7px;font-size:0.7rem;" onclick="cbReasonChip(${idx},'${r}')">${r}</button>`).join('')}
              </div>
              <div class="cb-below-cost cost-sensitive ${belowCost ? '' : 'hidden'}" style="color:var(--danger);font-size:0.72rem;font-weight:700;">Below cost (${it.purchase_cost_paise != null ? formatInr(it.purchase_cost_paise) : ''})</div>
            </div>
          </div>
        `;
      }).join('');
    }
    window.updateCbSummary();
  }

  window.toggleCbTradeInSection = function () {
    const checked = document.getElementById('cbToggleTradeIn')?.checked;
    document.getElementById('cbTradeInBox')?.classList.toggle('hidden', !checked);
    document.getElementById('cbSumInWrap')?.classList.toggle('hidden', !checked && cbTradeInPhones.length === 0);
    window.updateCbSummary();
  };

  window.onCbInImeiInput = async function () {
    const inp = document.getElementById('cbInImei1');
    const clean = normalizeDigits(inp.value);
    inp.value = clean;
    const st = document.getElementById('cbInImeiStatus');
    if (clean.length === 0) { st.textContent = ''; return; }
    if (clean.length < 15) { st.textContent = `${clean.length}/15 digits...`; st.style.color = '#d97706'; return; }
    if (!luhnCheck(clean)) { st.textContent = '✗ Invalid Luhn checksum'; st.style.color = 'var(--danger)'; return; }
    const v = await api(`/api/imei/validate?imei=${clean}`);
    if (v.duplicate) {
      const d = v.existing_device;
      st.textContent = `Existing phone: ${d.brand || ''} ${d.model || ''} · ${d.current_status}`;
      st.style.color = 'var(--warn)';
    } else {
      st.textContent = v.tac_hint ? `✓ Valid IMEI · ${v.tac_hint.brand} ${v.tac_hint.model_name}` : '✓ Valid 15-digit IMEI';
      st.style.color = 'var(--accent)';
      if (v.tac_hint) {
        if (!document.getElementById('cbInBrand').value) document.getElementById('cbInBrand').value = v.tac_hint.brand;
        if (!document.getElementById('cbInModel').value) document.getElementById('cbInModel').value = v.tac_hint.model_name;
      }
    }
  };

  window.addCbTradeInFromForm = function () {
    const imei1 = normalizeDigits(document.getElementById('cbInImei1').value);
    const imei2 = normalizeDigits(document.getElementById('cbInImei2')?.value || '');
    if (imei1 && !luhnCheck(imei1)) { toast('Invalid 15-digit Luhn IMEI 1.', 'err'); return false; }
    if (imei2 && !luhnCheck(imei2)) { toast('Invalid 15-digit Luhn IMEI 2.', 'err'); return false; }
    if (imei1 && cbTradeInPhones.some(x => x.imei_1 === imei1)) { toast('Trade-in IMEI already added.', 'warn'); return false; }
    const brand = document.getElementById('cbInBrand').value.trim();
    const model = document.getElementById('cbInModel').value.trim();
    const priceInr = Number(document.getElementById('cbInPrice').value || 0);
    const expectedVal = document.getElementById('cbInExpected')?.value;
    const batteryVal = document.getElementById('cbInBattery')?.value;
    if (!brand && !model && !imei1) { toast('Enter Trade-In phone IMEI or Model.', 'err'); return false; }
    cbTradeInPhones.push({
      imei_1: imei1 || null,
      imei_2: imei2 || null,
      brand: brand || null,
      model: model || null,
      storage: document.getElementById('cbInStorage').value.trim() || null,
      colour: document.getElementById('cbInColor')?.value.trim() || null,
      condition: document.getElementById('cbInCondition').value || 'Good',
      price_inr: priceInr,
      expected_price_inr: expectedVal ? Number(expectedVal) : undefined,
      battery_health: batteryVal ? Number(batteryVal) : undefined,
      lock_status: document.getElementById('cbInLock')?.value.trim() || null,
      notes: document.getElementById('cbInNotes')?.value.trim() || null
    });
    ['cbInImei1', 'cbInImei2', 'cbInBrand', 'cbInModel', 'cbInStorage', 'cbInColor', 'cbInPrice', 'cbInExpected', 'cbInBattery', 'cbInLock', 'cbInNotes'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.value = '';
    });
    document.getElementById('cbInImeiStatus').textContent = '';
    renderCbTradeInList();
    window.cbMoneyTouched = false;
    window.updateCbSummary();
    return true;
  };

  window.removeCbTradeIn = function (idx) {
    cbTradeInPhones.splice(idx, 1);
    renderCbTradeInList();
    window.updateCbSummary();
  };

  function renderCbTradeInList() {
    const box = document.getElementById('cbTradeInList');
    if (!box) return;
    box.innerHTML = cbTradeInPhones.map((it, idx) => `
      <div style="display:flex;justify-content:space-between;align-items:center;padding:6px 10px;background:var(--surface-2);border-radius:8px;margin-bottom:4px;font-size:0.84rem;">
        <div><strong>${escapeHtml(it.brand || 'Trade-In')} ${escapeHtml(it.model || '')}</strong> <span class="mono muted">${escapeHtml(it.imei_1 || 'No IMEI')}</span> · ${escapeHtml(it.condition || '')}</div>
        <div style="display:flex;align-items:center;gap:10px;">
          <strong>₹${Number(it.price_inr || 0).toLocaleString('en-IN')}</strong>
          <button class="btn btn-sm btn-danger" onclick="removeCbTradeIn(${idx})">✕</button>
        </div>
      </div>
    `).join('');
  }

  window.fillCbFullPayment = function () {
    const outFinal = cbSelectedPhones.reduce((s, i) => s + Number(i.price_inr || 0), 0);
    const billDisc = Math.max(0, Number(document.getElementById('cbBillDiscount')?.value || 0));
    const netOut = Math.max(0, outFinal - billDisc);
    const stagedInTotal = cbTradeInPhones.reduce((s, i) => s + Number(i.price_inr || 0), 0);
    const pendingInPrice = document.getElementById('cbToggleTradeIn')?.checked
      ? Math.max(0, Number(document.getElementById('cbInPrice')?.value || 0))
      : 0;
    const inTotal = stagedInTotal + pendingInPrice;
    const net = netOut - inTotal;
    document.getElementById('cbMoneyDir').value = net >= 0 ? 'IN' : 'OUT';
    document.getElementById('cbMoneyAmount').value = String(Math.abs(net));
    window.cbMoneyTouched = true;
    window.updateCbSummary();
  };

  window.updateCbSummary = function () {
    const listTotal = cbSelectedPhones.reduce((s, i) => s + Number(i.list_price_inr || i.price_inr || 0), 0);
    const itemDiscTotal = cbSelectedPhones.reduce((s, i) => s + Number(i.discount_inr || 0), 0);
    const outFinal = cbSelectedPhones.reduce((s, i) => s + Number(i.price_inr || 0), 0);
    const billDisc = Math.max(0, Number(document.getElementById('cbBillDiscount')?.value || 0));
    const totalDisc = itemDiscTotal + billDisc;
    const netOut = Math.max(0, outFinal - billDisc);
    const stagedInTotal = cbTradeInPhones.reduce((s, i) => s + Number(i.price_inr || 0), 0);
    const pendingInPrice = document.getElementById('cbToggleTradeIn')?.checked
      ? Math.max(0, Number(document.getElementById('cbInPrice')?.value || 0))
      : 0;
    const inTotal = stagedInTotal + pendingInPrice;
    const net = netOut - inTotal;
    if (!window.cbMoneyTouched) {
      document.getElementById('cbMoneyDir').value = net >= 0 ? 'IN' : 'OUT';
      document.getElementById('cbMoneyAmount').value = String(Math.abs(net));
    }
    const moneyNow = Number(document.getElementById('cbMoneyAmount').value || 0);
    const dir = document.getElementById('cbMoneyDir').value;
    const signed = dir === 'IN' ? moneyNow : -moneyNow;
    const rem = net - signed;

    if (document.getElementById('cbSumList')) document.getElementById('cbSumList').textContent = `₹${listTotal.toLocaleString('en-IN')}`;
    if (document.getElementById('cbSumDisc')) document.getElementById('cbSumDisc').textContent = `₹${totalDisc.toLocaleString('en-IN')}`;
    document.getElementById('cbSumOut').textContent = `₹${netOut.toLocaleString('en-IN')}`;
    document.getElementById('cbSumIn').textContent = `₹${inTotal.toLocaleString('en-IN')}`;
    document.getElementById('cbSumInWrap')?.classList.toggle('hidden', inTotal === 0 && !document.getElementById('cbToggleTradeIn')?.checked);
    document.getElementById('cbSumNet').textContent = `${net < 0 ? '-' : ''}₹${Math.abs(net).toLocaleString('en-IN')}`;

    const wordsEl = document.getElementById('cbSumRemainingWords');
    if (rem > 0) {
      wordsEl.textContent = `They owe me ₹${rem.toLocaleString('en-IN')} (Amount to Receive)`;
      wordsEl.style.color = 'var(--accent)';
    } else if (rem < 0) {
      wordsEl.textContent = `I owe them ₹${Math.abs(rem).toLocaleString('en-IN')} (Amount to Pay)`;
      wordsEl.style.color = 'var(--warn)';
    } else {
      wordsEl.textContent = 'Settled';
      wordsEl.style.color = 'var(--text)';
    }
  };

  window.resetCustomerBilling = function () {
    cbSelectedPhones = [];
    cbTradeInPhones = [];
    window.cbMoneyTouched = false;
    document.getElementById('cbMoneyAmount').value = '0';
    if (document.getElementById('cbBillDiscount')) document.getElementById('cbBillDiscount').value = '0';
    document.getElementById('cbRefNote').value = '';
    if (document.getElementById('cbToggleTradeIn')) document.getElementById('cbToggleTradeIn').checked = false;
    document.getElementById('cbTradeInBox')?.classList.add('hidden');
    renderCbTradeInList();
    renderCbSelectedTable();
    window.filterCustomerBillingStock();
  };

  window.toggleCustomerBillingScannerSession = async function () {
    if (activeScanSession && activeScanSession.workflow_type === 'CUSTOMER_BILLING') {
      await api('/api/scanner/session', { method: 'DELETE' });
      toast('Phone scanner returned to Lookup mode.', 'warn');
      return;
    }
    const cid = document.getElementById('cbContactSelect')?.value || null;
    await api('/api/scanner/session', {
      method: 'POST',
      body: JSON.stringify({
        workflow_type: 'CUSTOMER_BILLING',
        title: 'Customer Billing',
        contact_id: cid,
        active_side: 'OUT',
        metadata: { deal_type: 'Customer Bill' }
      })
    });
    toast('Phone scanner live for Customer Billing!');
  };

  window.saveCustomerBill = async function () {
    try {
      if (cbSelectedPhones.length === 0) {
        toast('Select at least one In Stock phone to bill.', 'err');
        return;
      }
      const inlineBox = document.getElementById('cbInlineCustomerBox');
      if (inlineBox && !inlineBox.classList.contains('hidden') && document.getElementById('cbInlineName')?.value.trim()) {
        await window.saveCbInlineCustomerNow(true);
      }
      // Auto-stage typed Trade-In phone if Exchange is checked and user didn't click "+ Add Trade-In Phone"
      if (document.getElementById('cbToggleTradeIn')?.checked) {
        const hasTypedTradeIn = Boolean(
          document.getElementById('cbInImei1')?.value.trim() ||
          document.getElementById('cbInBrand')?.value.trim() ||
          document.getElementById('cbInModel')?.value.trim() ||
          document.getElementById('cbInPrice')?.value.trim()
        );
        if (hasTypedTradeIn) {
          const ok = window.addCbTradeInFromForm();
          if (!ok) return;
        }
      }
      const isExchange = cbTradeInPhones.length > 0;
      const payload = {
        deal_type: isExchange ? 'Exchange' : 'Customer Bill',
        contact_id: document.getElementById('cbContactSelect').value || 'cnt_walkin',
        transaction_date: document.getElementById('cbDate').value,
        phones_out: cbSelectedPhones.map(p => ({
          device_id: p.device_id,
          imei_1: p.imei_1,
          list_price_inr: p.list_price_inr,
          price_inr: p.price_inr,
          discount_reason: p.discount_reason || ''
        })),
        phones_in: cbTradeInPhones,
        bill_discount_inr: Number(document.getElementById('cbBillDiscount')?.value || 0),
        given_in_mode: isStaffMode() ? 'STAFF' : 'OWNER',
        money_amount_inr: document.getElementById('cbMoneyAmount').value || 0,
        money_direction: document.getElementById('cbMoneyDir').value,
        payment_mode: document.getElementById('cbPayMode').value,
        reference_number: document.getElementById('cbRefNote').value.trim(),
        notes: document.getElementById('cbRefNote').value.trim(),
        idempotency_key: uuid()
      };
      const res = await api('/api/deals', { method: 'POST', body: JSON.stringify(payload) });
      toast(`Customer Bill ${res.transaction.transaction_reference} generated!`);
      window.resetCustomerBilling();
      await Promise.all([refreshContactsCache(), window.loadCustomerBillingStock()]);
      openBillModal(res.transaction.transaction_id);
    } catch (err) {
      toast(err.message, 'err');
    }
  };

  // ==========================================
  // DEDICATED DEALER WORKSPACE (MASTER-DETAIL)
  // ==========================================
  let activeDealerId = null;
  let dlDealersList = [];
  let dlInStock = [];
  let dlGiveCart = [];

  window.openDealerWorkspace = async function (_tab = 'give', preContactId = null) {
    if (preContactId) activeDealerId = preContactId;
    window.showView('view-dealer');
    const dateEl = document.getElementById('dlDate');
    if (dateEl && !dateEl.value) dateEl.value = new Date().toISOString().slice(0, 10);
    await window.loadDealerWorkspaceData(preContactId || activeDealerId);
  };

  window.loadDealerWorkspaceData = async function (selectCid = null) {
    try {
      const [cRes, sRes] = await Promise.all([
        api('/api/contacts?role=Dealer%20Partner&include_system=false'),
        api('/api/devices?status=In%20Stock&limit=200')
      ]);
      dlDealersList = cRes.contacts || [];
      dlInStock = sRes.devices || [];
      renderDealerMasterList();
      const targetCid = selectCid && dlDealersList.some(d => d.contact_id === selectCid)
        ? selectCid
        : (activeDealerId && dlDealersList.some(d => d.contact_id === activeDealerId)
          ? activeDealerId
          : (dlDealersList[0]?.contact_id || null));
      if (targetCid) {
        await window.selectDealerMaster(targetCid);
      } else {
        activeDealerId = null;
        document.getElementById('dlDetailPane').innerHTML = '<div class="card"><div class="muted">No dealers yet. Click <strong>+ New Dealer</strong> above to add one.</div></div>';
      }
    } catch (err) {
      toast(err.message, 'err');
    }
  };

  window.renderDealerMasterList = function () {
    const tbody = document.getElementById('dlMasterBody');
    if (!tbody) return;
    const q = (document.getElementById('dlListSearch')?.value || '').trim().toLowerCase();
    const rows = dlDealersList.filter(c => {
      if (!q) return true;
      return `${c.name || ''} ${c.phone_number || ''} ${c.city || ''}`.toLowerCase().includes(q);
    });
    tbody.innerHTML = rows.map(c => `
      <tr class="clickable ${c.contact_id === activeDealerId ? 'selected' : ''}" onclick="selectDealerMaster('${escapeHtml(c.contact_id)}')">
        <td>
          <strong>${escapeHtml(c.name)}</strong>
          <div class="muted" style="font-size:0.75rem;">${escapeHtml([c.phone_number, c.city].filter(Boolean).join(' · ') || 'Dealer Partner')}</div>
        </td>
        <td class="num"><span class="badge ${c.phones_with_dealer > 0 ? 'badge-amber' : ''}">${c.phones_with_dealer || 0}</span></td>
        <td class="num" style="font-weight:700;color:${c.amount_to_receive_paise > 0 ? 'var(--accent)' : 'var(--muted)'};">${formatInr(c.amount_to_receive_paise || 0)}</td>
      </tr>
    `).join('') || '<tr><td colspan="3" class="muted">No dealers match.</td></tr>';
  };

  window.toggleDlInlineBox = function (forceState) {
    const box = document.getElementById('dlInlineBox');
    if (!box) return;
    const open = typeof forceState === 'boolean' ? forceState : box.classList.contains('hidden');
    box.classList.toggle('hidden', !open);
    if (open) document.getElementById('dlInlineName')?.focus();
    else['dlInlineName', 'dlInlinePhone', 'dlInlineCity', 'dlInlineAddr'].forEach(id => { const el = document.getElementById(id); if (el) el.value = ''; });
  };

  window.saveDlInlineNow = async function () {
    const name = document.getElementById('dlInlineName')?.value.trim() || '';
    if (!name) { toast('Enter dealer name first.', 'err'); return; }
    try {
      const res = await api('/api/contacts', {
        method: 'POST',
        body: JSON.stringify({
          name,
          phone_number: document.getElementById('dlInlinePhone')?.value.trim() || '',
          city: document.getElementById('dlInlineCity')?.value.trim() || '',
          address: document.getElementById('dlInlineAddr')?.value.trim() || '',
          roles: ['Dealer Partner']
        })
      });
      window.toggleDlInlineBox(false);
      await refreshContactsCache();
      await window.loadDealerWorkspaceData(res.contact.contact_id);
      toast(`Dealer "${res.contact.name}" added!`);
    } catch (err) { toast(err.message, 'err'); }
  };

  window.selectDealerMaster = async function (cid) {
    activeDealerId = cid;
    dlGiveCart = [];
    window.renderDealerMasterList();
    const pane = document.getElementById('dlDetailPane');
    if (!pane) return;
    pane.innerHTML = '<div class="card"><div class="muted">Loading dealer details...</div></div>';
    try {
      const d = await api(`/api/contacts/${encodeURIComponent(cid)}`);
      if (activeDealerId !== cid) return;
      const dc = d.contact || {};
      const b = d.balances || {};
      const held = d.devices_with_dealer || [];
      const sold = d.dealer_sold_devices || [];
      const ret = (d.returns || []).filter(r => r.transaction_type === 'Dealer Partner Return');
      const txs = d.transactions || [];

      pane.innerHTML = `
        <!-- 1. DEALER HEADER, KPI & QUICK PAYMENT -->
        <div class="card">
          <div class="card-head">
            <div>
              <h2 style="margin:0;font-size:1.15rem;">${escapeHtml(dc.name)}</h2>
              <div class="muted" style="font-size:0.82rem;">${escapeHtml([dc.phone_number, dc.city, dc.address].filter(Boolean).join(' · ') || 'Dealer Partner')}</div>
            </div>
            <div class="toolbar-group">
              <button class="btn btn-sm" onclick="shareContactWhatsApp('${escapeHtml(cid)}')">WhatsApp</button>
              <button class="btn btn-sm" onclick="openEditContactModal('${escapeHtml(cid)}')">Edit</button>
            </div>
          </div>

          <div class="kpi-grid" style="grid-template-columns:repeat(4,minmax(0,1fr));margin-bottom:12px;">
            <div class="kpi-card"><div class="kpi-label">With Dealer</div><div class="kpi-val">${held.length}</div><div class="kpi-sub">${formatInr(d.dealer_summary?.still_with_him_paise || 0)}</div></div>
            <div class="kpi-card"><div class="kpi-label">Sold</div><div class="kpi-val">${sold.length}</div><div class="kpi-sub">${formatInr(d.dealer_summary?.sold_by_him_gross_paise || 0)}</div></div>
            <div class="kpi-card"><div class="kpi-label">Returned</div><div class="kpi-val">${ret.length}</div><div class="kpi-sub">Back to shop</div></div>
            <div class="kpi-card"><div class="kpi-label">To Receive</div><div class="kpi-val" style="color:var(--accent);">${formatInr(b.amount_to_receive_paise || 0)}</div><div class="kpi-sub">${b.amount_to_pay_paise > 0 ? 'Pay: ' + formatInr(b.amount_to_pay_paise) : 'Balance due'}</div></div>
          </div>

          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding-top:10px;border-top:1px solid var(--border);">
            <strong style="font-size:0.82rem;">Quick Payment:</strong>
            <input id="dlPayNowAmt" type="number" class="inp" style="width:130px;height:32px;" min="0" placeholder="Amount ₹" value="${Math.round((b.amount_to_receive_paise || 0) / 100) || ''}">
            <select id="dlPayNowMode" class="inp" style="width:105px;height:32px;"><option value="Cash">Cash</option><option value="UPI">UPI</option><option value="Bank">Bank</option><option value="Other">Other</option></select>
            <input id="dlPayNowNote" class="inp" style="flex:1;min-width:140px;height:32px;" placeholder="Note / UTR">
            <button class="btn btn-sm btn-primary" onclick="submitDealerQuickPayment('${escapeHtml(cid)}')">Receive Payment</button>
          </div>
        </div>

        <!-- 2. PHONES CURRENTLY WITH DEALER (1-TAP SOLD OR RETURN) -->
        <div class="card">
          <div class="card-head">
            <h3 class="card-title">Phones Currently With ${escapeHtml(dc.name)} (${held.length})</h3>
          </div>
          <div class="table-wrap" style="max-height:260px;">
            <table>
              <thead><tr><th>Phone</th><th>IMEI</th><th>Taken</th><th class="num">Sale Price (₹)</th><th style="text-align:right;">Manage</th></tr></thead>
              <tbody>
                ${held.map(dv => {
        const defInr = Math.round((dv.agreed_price_paise || 0) / 100);
        return `
                    <tr>
                      <td><strong>${escapeHtml(dv.brand || 'Phone')} ${escapeHtml(dv.model || '')}</strong><div class="muted" style="font-size:0.75rem;">${escapeHtml([dv.storage, dv.colour, dv.condition].filter(Boolean).join(' · '))}</div></td>
                      <td class="mono" style="font-size:0.8rem;">${escapeHtml(dv.imei_1 || dv.internal_code)}</td>
                      <td>${escapeHtml(dv.handover_date || '-')} <span class="badge ${dv.is_overdue_hold ? 'badge-red' : 'badge-amber'}">${dv.days_held || 0}d</span></td>
                      <td class="num"><input id="dlHeldPrice_${escapeHtml(dv.device_id)}" type="number" class="inp" style="width:96px;height:30px;text-align:right;" min="0" value="${defInr}"></td>
                      <td style="text-align:right;white-space:nowrap;">
                        <button class="btn btn-sm btn-primary" onclick="dealerMarkPhoneSold('${escapeHtml(cid)}','${escapeHtml(dv.device_id)}')">Sold</button>
                        <button class="btn btn-sm" onclick="dealerMarkPhoneReturned('${escapeHtml(cid)}','${escapeHtml(dv.device_id)}','${escapeHtml(dv.imei_1 || '')}')">Return</button>
                      </td>
                    </tr>
                  `;
      }).join('') || '<tr><td colspan="5" class="muted">No phones currently with this dealer.</td></tr>'}
              </tbody>
            </table>
          </div>
        </div>

        <!-- 3. GIVE PHONES FROM MY STOCK -->
        <div class="card">
          <div class="card-head">
            <h3 class="card-title">Give Stock to ${escapeHtml(dc.name)}</h3>
            <div class="toolbar-group">
              <input id="dlStockSearch" class="inp mono" style="width:210px;height:30px;" placeholder="Search In-Stock model/IMEI..." oninput="renderDlGiveStockPicker()">
            </div>
          </div>
          <div class="table-wrap" style="max-height:200px;margin-bottom:10px;">
            <table>
              <thead><tr><th>In-Stock Phone</th><th>IMEI</th><th class="num">Price</th><th></th></tr></thead>
              <tbody id="dlStockBody"></tbody>
            </table>
          </div>
          <div id="dlGiveCartWrap" class="hidden" style="padding:10px;background:var(--surface-2);border:1px solid var(--accent);border-radius:8px;">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
              <strong>Selected to Give (<span id="dlGiveCount">0</span>)</strong>
              <div style="display:flex;gap:8px;align-items:center;">
                <span>Total: <strong id="dlGiveTotal">₹0</strong></span>
                <button class="btn btn-sm" onclick="clearDlGive()">Clear</button>
                <button class="btn btn-sm btn-primary" onclick="submitDealerGive('${escapeHtml(cid)}')">Handover &amp; Print Slip</button>
              </div>
            </div>
            <div id="dlGiveList"></div>
          </div>
        </div>

        <!-- 4. PAST HISTORY: SOLD, RETURNED & ALL BILLS -->
        <div class="card">
          <div class="card-head"><h3 class="card-title">Past History (Sold, Returned &amp; Slips)</h3></div>
          <div class="two-col" style="margin-bottom:12px;">
            <div>
              <h4 style="margin:0 0 6px;font-size:0.86rem;">Sold by Dealer (${sold.length})</h4>
              <div class="table-wrap" style="max-height:200px;">
                <table>
                  <thead><tr><th>Phone</th><th>IMEI</th><th>Date</th><th class="num">Price</th></tr></thead>
                  <tbody>
                    ${sold.map(dv => `
                      <tr>
                        <td><strong>${escapeHtml(dv.brand || 'Phone')} ${escapeHtml(dv.model || '')}</strong></td>
                        <td class="mono" style="font-size:0.78rem;">${escapeHtml(dv.imei_1 || dv.internal_code)}</td>
                        <td>${escapeHtml(dv.sold_date || '-')}</td>
                        <td class="num">${formatInr(dv.last_sale_price_paise || 0)}</td>
                      </tr>
                    `).join('') || '<tr><td colspan="4" class="muted">None yet.</td></tr>'}
                  </tbody>
                </table>
              </div>
            </div>
            <div>
              <h4 style="margin:0 0 6px;font-size:0.86rem;">Returned Back (${ret.length})</h4>
              <div class="table-wrap" style="max-height:200px;">
                <table>
                  <thead><tr><th>Phone</th><th>IMEI</th><th>Date</th><th class="num">Credit</th></tr></thead>
                  <tbody>
                    ${ret.map(r => `
                      <tr class="clickable" onclick="openBillModal('${escapeHtml(r.transaction_id)}')">
                        <td><strong>${escapeHtml(r.brand || 'Phone')} ${escapeHtml(r.model || '')}</strong></td>
                        <td class="mono" style="font-size:0.78rem;">${escapeHtml(r.imei_1 || '-')}</td>
                        <td>${escapeHtml(r.transaction_date || '-')}</td>
                        <td class="num">${formatInr(r.item_price_paise || 0)}</td>
                      </tr>
                    `).join('') || '<tr><td colspan="4" class="muted">None yet.</td></tr>'}
                  </tbody>
                </table>
              </div>
            </div>
          </div>

          <h4 style="margin:0 0 6px;font-size:0.86rem;">All Slips, Bills &amp; Payments (${txs.length})</h4>
          <div class="table-wrap" style="max-height:220px;">
            <table>
              <thead><tr><th>Ref</th><th>Type</th><th>Date</th><th class="num">Amount</th></tr></thead>
              <tbody>
                ${txs.map(t => `
                  <tr class="clickable" onclick="openBillModal('${escapeHtml(t.transaction_id)}')">
                    <td class="mono">${escapeHtml(t.transaction_reference)}</td>
                    <td>${escapeHtml(t.transaction_type)}${t.status === 'cancelled' ? ' <span class="badge badge-red">Cancelled</span>' : ''}</td>
                    <td>${escapeHtml(t.transaction_date)}</td>
                    <td class="num">${formatInr(txDisplayAmountPaise(t))}</td>
                  </tr>
                `).join('') || '<tr><td colspan="4" class="muted">No transactions yet.</td></tr>'}
              </tbody>
            </table>
          </div>
        </div>
      `;
      window.renderDlGiveStockPicker();
    } catch (err) {
      pane.innerHTML = `<div class="card" style="color:var(--danger);">Failed to load dealer: ${escapeHtml(err.message)}</div>`;
    }
  };

  window.renderDlGiveStockPicker = function () {
    const tbody = document.getElementById('dlStockBody');
    if (!tbody) return;
    const q = (document.getElementById('dlStockSearch')?.value || '').trim().toLowerCase();
    const rows = dlInStock.filter(d => {
      if (dlGiveCart.some(x => x.device_id === d.device_id)) return false;
      if (!q) return true;
      return `${d.brand || ''} ${d.model || ''} ${d.storage || ''} ${d.imei_1 || ''} ${d.internal_code || ''}`.toLowerCase().includes(q);
    }).slice(0, 40);
    tbody.innerHTML = rows.map(d => {
      const p = d.expected_price_paise ?? d.last_sale_price_paise ?? d.purchase_cost_paise ?? 0;
      return `
        <tr class="clickable" onclick="addDlGivePhone('${escapeHtml(d.device_id)}')">
          <td><strong>${escapeHtml(d.brand || 'Phone')} ${escapeHtml(d.model || '')}</strong> <span class="muted">${escapeHtml(d.storage || '')}</span></td>
          <td class="mono" style="font-size:0.78rem;">${escapeHtml(d.imei_1 || d.internal_code)}</td>
          <td class="num">${formatInr(p)}</td>
          <td style="text-align:right;"><button type="button" class="btn btn-sm btn-primary">+ Give</button></td>
        </tr>
      `;
    }).join('') || '<tr><td colspan="4" class="muted">No matching In-Stock phones.</td></tr>';
  };

  window.addDlGivePhone = function (deviceId) {
    const d = dlInStock.find(x => x.device_id === deviceId);
    if (!d || dlGiveCart.some(x => x.device_id === deviceId)) return;
    const p = d.expected_price_paise ?? d.last_sale_price_paise ?? d.purchase_cost_paise ?? 0;
    dlGiveCart.push({
      device_id: d.device_id,
      label: `${d.brand || 'Phone'} ${d.model || ''}`.trim(),
      imei: d.imei_1 || d.internal_code,
      price_inr: Math.round(p / 100)
    });
    renderDlGiveCart();
    window.renderDlGiveStockPicker();
  };

  window.removeDlGive = function (idx) {
    dlGiveCart.splice(idx, 1);
    renderDlGiveCart();
    window.renderDlGiveStockPicker();
  };

  window.clearDlGive = function () {
    dlGiveCart = [];
    renderDlGiveCart();
    window.renderDlGiveStockPicker();
  };

  function renderDlGiveCart() {
    const wrap = document.getElementById('dlGiveCartWrap');
    if (!wrap) return;
    wrap.classList.toggle('hidden', dlGiveCart.length === 0);
    document.getElementById('dlGiveCount').textContent = String(dlGiveCart.length);
    const total = dlGiveCart.reduce((s, x) => s + Number(x.price_inr || 0), 0);
    document.getElementById('dlGiveTotal').textContent = formatInr(total * 100);
    document.getElementById('dlGiveList').innerHTML = dlGiveCart.map((it, idx) => `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:6px 0;border-bottom:1px solid var(--border);">
        <div><strong>${escapeHtml(it.label)}</strong> <span class="mono muted" style="font-size:0.75rem;">${escapeHtml(it.imei)}</span></div>
        <div style="display:flex;align-items:center;gap:6px;">
          <input type="number" class="inp" style="width:96px;height:30px;text-align:right;" min="0" value="${it.price_inr}" oninput="dlGiveCart[${idx}].price_inr=Math.max(0,Number(this.value||0));document.getElementById('dlGiveTotal').textContent=formatInr(dlGiveCart.reduce((s,x)=>s+Number(x.price_inr||0),0)*100)">
          <button class="btn btn-sm btn-danger" onclick="removeDlGive(${idx})">×</button>
        </div>
      </div>
    `).join('');
  }

  window.submitDealerGive = async function (cid) {
    if (dlGiveCart.length === 0) return;
    try {
      const res = await api('/api/deals', {
        method: 'POST',
        body: JSON.stringify({
          deal_type: 'Give to Dealer Partner',
          contact_id: cid,
          transaction_date: document.getElementById('dlDate')?.value || new Date().toISOString().slice(0, 10),
          phones_out: dlGiveCart.map(x => ({ device_id: x.device_id, price_inr: x.price_inr })),
          phones_in: [],
          money_amount_inr: 0,
          money_direction: 'IN',
          payment_mode: 'Cash',
          idempotency_key: uuid()
        })
      });
      toast(`Handed over ${dlGiveCart.length} phone(s) (${res.transaction.transaction_reference})!`);
      dlGiveCart = [];
      await Promise.all([refreshContactsCache(), window.loadDealerWorkspaceData(cid), loadHomeDashboard()]);
      openBillModal(res.transaction.transaction_id);
    } catch (err) { toast(err.message, 'err'); }
  };

  window.dealerMarkPhoneSold = async function (cid, deviceId) {
    const priceInr = Number(document.getElementById(`dlHeldPrice_${deviceId}`)?.value || 0);
    try {
      await api('/api/deals', {
        method: 'POST',
        body: JSON.stringify({
          deal_type: 'Dealer Partner Confirms Sale',
          contact_id: cid,
          transaction_date: document.getElementById('dlDate')?.value || new Date().toISOString().slice(0, 10),
          phones_out: [{ device_id: deviceId, price_inr: priceInr }],
          phones_in: [],
          money_amount_inr: 0,
          money_direction: 'IN',
          payment_mode: 'Cash',
          idempotency_key: uuid()
        })
      });
      toast('Marked Sold! Use Quick Payment above to record money received.');
      await Promise.all([refreshContactsCache(), window.loadDealerWorkspaceData(cid), loadHomeDashboard()]);
    } catch (err) { toast(err.message, 'err'); }
  };

  window.dealerMarkPhoneReturned = async function (cid, deviceId, imei1) {
    try {
      await api('/api/deals', {
        method: 'POST',
        body: JSON.stringify({
          deal_type: 'Dealer Partner Returns',
          contact_id: cid,
          transaction_date: document.getElementById('dlDate')?.value || new Date().toISOString().slice(0, 10),
          phones_out: [],
          phones_in: [{ device_id: deviceId, imei_1: imei1 || null }],
          money_amount_inr: 0,
          money_direction: 'IN',
          payment_mode: 'Cash',
          idempotency_key: uuid()
        })
      });
      toast('Phone returned to shop stock & balance adjusted!');
      await Promise.all([refreshContactsCache(), window.loadDealerWorkspaceData(cid), loadHomeDashboard()]);
    } catch (err) { toast(err.message, 'err'); }
  };

  window.submitDealerQuickPayment = async function (cid) {
    const amt = Number(document.getElementById('dlPayNowAmt')?.value || 0);
    if (amt <= 0) { toast('Enter payment amount > 0.', 'err'); return; }
    try {
      await api('/api/deals', {
        method: 'POST',
        body: JSON.stringify({
          deal_type: 'Receive Payment',
          contact_id: cid,
          transaction_date: document.getElementById('dlDate')?.value || new Date().toISOString().slice(0, 10),
          phones_out: [],
          phones_in: [],
          money_amount_inr: amt,
          money_direction: 'IN',
          account_type: 'Amount to Receive',
          payment_mode: document.getElementById('dlPayNowMode')?.value || 'Cash',
          notes: document.getElementById('dlPayNowNote')?.value.trim() || '',
          idempotency_key: uuid()
        })
      });
      toast(`Received ₹${amt.toLocaleString('en-IN')}!`);
      await Promise.all([refreshContactsCache(), window.loadDealerWorkspaceData(cid), loadHomeDashboard()]);
    } catch (err) { toast(err.message, 'err'); }
  };

  // ==========================================
  // ONE-SCREEN NEW DEAL
  // ==========================================
  async function loadCatalog() {
    try {
      catalogModels = await api('/api/catalog');
      const dl = document.getElementById('modelSuggestions');
      if (dl) dl.innerHTML = catalogModels.map(m => `<option value="${escapeHtml(m.model_name)}">`).join('');
    } catch { }
  }

  async function refreshContactsCache() {
    try {
      const data = await api('/api/contacts?include_system=true');
      allContacts = data.contacts || [];
      renderDealContactOptions();
      renderCbContactOptions();
    } catch { }
  }

  function renderDealContactOptions() {
    const sel = document.getElementById('ndContactSelect');
    if (!sel) return;
    const prev = sel.value;
    let roleHint = 'ALL';
    if (dealType === 'Add Stock (Vendor)' || dealType === 'Return to Vendor') roleHint = 'Vendor';
    else if (['Give to Dealer Partner', 'Dealer Partner Confirms Sale', 'Dealer Partner Returns', 'Dealer Confirms Sale', 'Dealer Returns'].includes(dealType)) roleHint = 'Dealer Partner';

    const list = allContacts.filter(c => {
      if (dealType === 'Customer Bill' || dealType === 'Exchange' || dealType === 'Buy from Customer') return true;
      if (c.is_system) return false;
      return roleHint === 'ALL' || c.roles.includes(roleHint) || c.roles.length === 0;
    });

    sel.innerHTML = `<option value="">-- ${dealType === 'Add Stock (Vendor)' ? 'No Vendor / Unknown' : 'Select Contact'} --</option>` +
      list.map(c => `<option value="${escapeHtml(c.contact_id)}">${escapeHtml(c.name)}${c.phone_number ? ' · ' + escapeHtml(c.phone_number) : ''}${c.roles.length ? ' [' + escapeHtml(c.roles.join(', ')) + ']' : ''}</option>`).join('');

    if (prev && [...sel.options].some(o => o.value === prev)) sel.value = prev;
    else if ((dealType === 'Customer Bill' || dealType === 'Exchange') && [...sel.options].some(o => o.value === 'cnt_walkin')) {
      sel.value = 'cnt_walkin';
    }
    window.onDealContactChanged();
  }

  let ndOutPickerDevices = [];
  let ndInDealerDevices = [];

  function getDealRoleForPreset(preset) {
    if (preset === 'Add Stock (Vendor)' || preset === 'Return to Vendor' || preset === 'Make Payment') return 'Vendor';
    if (['Give to Dealer Partner', 'Dealer Partner Confirms Sale', 'Dealer Partner Returns', 'Dealer Confirms Sale', 'Dealer Returns'].includes(preset)) return 'Dealer Partner';
    return 'Customer';
  }

  window.toggleInlineContactBox = function (forceState) {
    const box = document.getElementById('ndInlineContactBox');
    if (!box) return;
    const open = typeof forceState === 'boolean' ? forceState : box.classList.contains('hidden');
    box.classList.toggle('hidden', !open);
    if (open) {
      document.getElementById('ndInlineName')?.focus();
    } else {
      ['ndInlineName', 'ndInlinePhone', 'ndInlineCity', 'ndInlineNotes'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.value = '';
      });
      document.getElementById('ndInlineDupWarn')?.classList.add('hidden');
    }
  };

  window.checkInlineDupContact = async function () {
    const name = document.getElementById('ndInlineName')?.value.trim() || '';
    const phone = document.getElementById('ndInlinePhone')?.value.trim() || '';
    const box = document.getElementById('ndInlineDupWarn');
    if (!box) return;
    if (name.length < 2 && phone.length < 4) { box.classList.add('hidden'); return; }
    try {
      const d = await api(`/api/contacts/check-duplicate?name=${encodeURIComponent(name)}&phone=${encodeURIComponent(phone)}`);
      if (!d.matches || d.matches.length === 0) { box.classList.add('hidden'); return; }
      box.classList.remove('hidden');
      box.innerHTML = '<strong>Existing match:</strong> ' + d.matches.map(m =>
        `<button type="button" class="btn btn-sm" onclick="useInlineExistingContact('${escapeHtml(m.contact_id)}')">Use: ${escapeHtml(m.name)}${m.phone_number ? ' (' + escapeHtml(m.phone_number) + ')' : ''}</button>`
      ).join(' ');
    } catch { }
  };

  window.useInlineExistingContact = function (cid) {
    window.toggleInlineContactBox(false);
    const sel = document.getElementById('ndContactSelect');
    if (sel) sel.value = cid;
    window.onDealContactChanged();
  };

  window.saveInlineContactNow = async function (silent = false) {
    const name = document.getElementById('ndInlineName')?.value.trim() || '';
    if (!name) {
      if (!silent) toast('Enter name first.', 'err');
      return null;
    }
    const role = getDealRoleForPreset(dealType);
    const res = await api('/api/contacts', {
      method: 'POST',
      body: JSON.stringify({
        name,
        phone_number: document.getElementById('ndInlinePhone')?.value.trim() || '',
        city: document.getElementById('ndInlineCity')?.value.trim() || '',
        address: document.getElementById('ndInlineNotes')?.value.trim() || '',
        credit_limit_inr: 0,
        due_days: 0,
        roles: [role]
      })
    });
    await refreshContactsCache();
    const sel = document.getElementById('ndContactSelect');
    if (sel) sel.value = res.contact.contact_id;
    window.onDealContactChanged();
    window.toggleInlineContactBox(false);
    if (!silent) toast(`${role} "${res.contact.name}" added & selected!`);
    return res.contact.contact_id;
  };

  window.loadNdOutPicker = async function () {
    const wrap = document.getElementById('ndOutPickerWrap');
    if (!wrap || wrap.classList.contains('hidden')) return;
    const status = (dealType === 'Dealer Partner Confirms Sale' || dealType === 'Dealer Confirms Sale')
      ? 'With Dealer Partner'
      : 'In Stock';
    try {
      const data = await api(`/api/devices?status=${encodeURIComponent(status)}&limit=150`);
      ndOutPickerDevices = data.devices || [];
      window.filterNdOutPicker();
    } catch { }
  };

  window.filterNdOutPicker = function () {
    const tbody = document.getElementById('ndOutPickerBody');
    if (!tbody) return;
    const q = (document.getElementById('ndOutSearch')?.value || '').trim().toLowerCase();
    const selectedCid = document.getElementById('ndContactSelect')?.value || '';
    const isDealerConfirm = dealType === 'Dealer Partner Confirms Sale' || dealType === 'Dealer Confirms Sale';
    const filtered = ndOutPickerDevices.filter(d => {
      if (dealPhonesOut.some(x => x.device_id === d.device_id)) return false;
      if (isDealerConfirm && selectedCid && d.current_holder_contact_id !== selectedCid) return false;
      if (!q) return true;
      const hay = `${d.brand || ''} ${d.model || ''} ${d.imei_1 || ''} ${d.imei_2 || ''} ${d.internal_code || ''} ${d.current_holder_name || ''} ${d.original_vendor_name || ''}`.toLowerCase();
      return hay.includes(q);
    }).slice(0, 40);

    tbody.innerHTML = filtered.map(d => {
      const price = d.expected_price_paise != null ? formatInr(d.expected_price_paise) : (d.purchase_cost_paise != null ? formatInr(d.purchase_cost_paise) : '—');
      const holder = isDealerConfirm ? (d.current_holder_name || 'Dealer') : (d.original_vendor_name || 'Shop');
      return `
        <tr class="clickable" onclick="pickNdOutDevice('${escapeHtml(d.device_id)}')">
          <td><strong>${escapeHtml(d.brand || 'Phone')} ${escapeHtml(d.model || '')}</strong> <span class="muted">${escapeHtml(d.storage || '')}</span></td>
          <td class="mono">${escapeHtml(d.imei_1 || d.internal_code)}</td>
          <td><span class="muted">${escapeHtml(holder)}</span> · ${price}</td>
          <td style="text-align:right;"><button type="button" class="btn btn-sm btn-primary">+ Add</button></td>
        </tr>
      `;
    }).join('') || '<tr><td colspan="4" class="muted">No matching phones available.</td></tr>';
  };

  window.pickNdOutDevice = function (deviceId) {
    const dev = ndOutPickerDevices.find(d => d.device_id === deviceId);
    if (dev) {
      stageDeviceOut(dev);
      window.filterNdOutPicker();
    }
  };

  window.loadNdInDealerPicker = async function () {
    const wrap = document.getElementById('ndInPickerWrap');
    if (!wrap || wrap.classList.contains('hidden')) return;
    try {
      const data = await api('/api/devices?status=With%20Dealer%20Partner&limit=150');
      ndInDealerDevices = data.devices || [];
      renderNdInDealerPicker();
    } catch { }
  };

  function renderNdInDealerPicker() {
    const tbody = document.getElementById('ndInPickerBody');
    if (!tbody) return;
    const selectedCid = document.getElementById('ndContactSelect')?.value || '';
    const list = ndInDealerDevices.filter(d => !selectedCid || d.current_holder_contact_id === selectedCid).slice(0, 40);
    tbody.innerHTML = list.map(d => `
      <tr class="clickable" onclick="pickNdInDealerDevice('${escapeHtml(d.device_id)}')">
        <td><strong>${escapeHtml(d.brand || 'Phone')} ${escapeHtml(d.model || '')}</strong></td>
        <td class="mono">${escapeHtml(d.imei_1 || d.internal_code)}</td>
        <td>${escapeHtml(d.current_holder_name || '-')}</td>
        <td style="text-align:right;"><button type="button" class="btn btn-sm btn-primary">+ Return</button></td>
      </tr>
    `).join('') || '<tr><td colspan="4" class="muted">No phones currently with dealer.</td></tr>';
  }

  window.pickNdInDealerDevice = function (deviceId) {
    const d = ndInDealerDevices.find(x => x.device_id === deviceId);
    if (!d) return;
    if (d.current_holder_contact_id && !document.getElementById('ndContactSelect').value) {
      document.getElementById('ndContactSelect').value = d.current_holder_contact_id;
      window.onDealContactChanged();
    }
    document.getElementById('ndInImei1').value = d.imei_1 || '';
    document.getElementById('ndInBrand').value = d.brand || '';
    document.getElementById('ndInModel').value = d.model || '';
    document.getElementById('ndInStorage').value = d.storage || '';
    document.getElementById('ndInColor').value = d.colour || '';
    document.getElementById('ndInCondition').value = d.condition || 'Good';
    document.getElementById('ndInPrice').value = d.expected_price_paise != null ? Math.round(d.expected_price_paise / 100) : '';
    window.addPhoneInFromForm();
  };

  window.openNewDeal = function (preset = 'Add Stock (Vendor)', preContactId = null) {
    if (preset === 'Give to Dealer Partner') {
      window.openDealerWorkspace('give', preContactId);
      return;
    }
    if (['Dealer Partner Confirms Sale', 'Dealer Partner Returns', 'Dealer Confirms Sale', 'Dealer Returns'].includes(preset)) {
      window.openDealerWorkspace('settle', preContactId);
      return;
    }
    dealType = preset;
    dealPhonesOut = [];
    dealPhonesIn = [];
    window.showView('view-new-deal', preset);
    document.getElementById('ndPresetSelect').value = preset;
    document.querySelectorAll('#view-new-deal [data-preset]').forEach(btn => {
      btn.classList.toggle('btn-primary', btn.getAttribute('data-preset') === preset);
    });

    const isAddStock = preset === 'Add Stock (Vendor)';
    const isDealer = ['Give to Dealer Partner', 'Dealer Partner Confirms Sale', 'Dealer Partner Returns', 'Dealer Confirms Sale', 'Dealer Returns'].includes(preset);
    const isPaymentOnly = ['Receive Payment', 'Make Payment'].includes(preset);
    const roleLabel = getDealRoleForPreset(preset);

    document.getElementById('ndTitle').textContent = isAddStock ? 'Add Stock' : preset;
    const subEl = document.getElementById('ndSubtitle');
    if (subEl) {
      subEl.textContent = isAddStock
        ? 'Add incoming phones to stock with optional Vendor details — or add a new Vendor right here.'
        : isDealer
          ? 'Hand over stock to a Dealer Partner, confirm dealer sales, or log returns.'
          : 'Record payments, customer buybacks, or returns.';
    }

    const ctxBar = document.getElementById('ndContextToolbar');
    if (ctxBar) ctxBar.classList.toggle('hidden', isAddStock);
    document.getElementById('ndDealerTabs')?.classList.toggle('hidden', !isDealer);
    document.getElementById('ndOtherTabs')?.classList.toggle('hidden', isAddStock || isDealer);

    const whoLbl = document.getElementById('ndWhoLabel');
    if (whoLbl) {
      whoLbl.textContent = isAddStock
        ? '1. Vendor Details (optional — or add new Vendor inline)'
        : isDealer
          ? '1. Dealer Partner'
          : `1. ${roleLabel} / Contact`;
    }
    const inlineBtn = document.getElementById('ndBtnInlineNew');
    if (inlineBtn) inlineBtn.textContent = `+ New ${roleLabel === 'Dealer Partner' ? 'Dealer' : roleLabel}`;
    const inlineTitle = document.getElementById('ndInlineTitle');
    if (inlineTitle) inlineTitle.textContent = `Add New ${roleLabel} Instantly`;
    const inlineNameLbl = document.getElementById('ndInlineNameLbl');
    if (inlineNameLbl) inlineNameLbl.textContent = `${roleLabel} Name *`;
    window.toggleInlineContactBox(false);

    const saveBtn = document.getElementById('ndSaveBtn');
    if (saveBtn) saveBtn.textContent = isAddStock ? 'Save Stock (Ctrl+Enter)' : 'Save Deal (Ctrl+Enter)';

    document.getElementById('ndMoneyAmount').value = '0';
    document.getElementById('ndRefNote').value = '';

    const needsOut = ['Customer Bill', 'Exchange', 'Give to Dealer Partner', 'Dealer Partner Confirms Sale', 'Dealer Confirms Sale', 'Return to Vendor'].includes(preset);
    const needsIn = ['Add Stock (Vendor)', 'Buy from Customer', 'Exchange', 'Dealer Partner Returns', 'Dealer Returns', 'Customer Return'].includes(preset);
    document.getElementById('ndOutCard').classList.toggle('hidden', !needsOut);
    document.getElementById('ndInCard').classList.toggle('hidden', !needsIn);
    const splitWrap = document.getElementById('ndSplitWrap');
    if (splitWrap) {
      splitWrap.classList.toggle('hidden', !needsOut && !needsIn);
      splitWrap.style.gridTemplateColumns = (needsOut && needsIn) ? '1.15fr 0.85fr' : '1fr';
    }
    document.getElementById('ndSideToggleWrap')?.classList.toggle('hidden', !(needsOut && needsIn));
    document.getElementById('ndAccountTypeWrap')?.classList.toggle('hidden', !isPaymentOnly);
    if (document.getElementById('ndAccountType')) document.getElementById('ndAccountType').value = '';

    const showOutPicker = ['Give to Dealer Partner', 'Dealer Partner Confirms Sale', 'Dealer Confirms Sale', 'Return to Vendor'].includes(preset);
    document.getElementById('ndOutPickerWrap')?.classList.toggle('hidden', !showOutPicker);
    if (showOutPicker) {
      const pLbl = document.getElementById('ndOutPickerLabel');
      if (pLbl) pLbl.textContent = preset === 'Give to Dealer Partner'
        ? 'Tap an In-Stock phone to give to Dealer:'
        : preset === 'Return to Vendor'
          ? 'Tap a phone to return to Vendor:'
          : 'Tap a phone With Dealer to confirm sale:';
      window.loadNdOutPicker();
    }

    const showInPicker = ['Dealer Partner Returns', 'Dealer Returns'].includes(preset);
    document.getElementById('ndInPickerWrap')?.classList.toggle('hidden', !showInPicker);
    if (showInPicker) window.loadNdInDealerPicker();

    if (['Add Stock (Vendor)', 'Buy from Customer', 'Make Payment', 'Customer Return'].includes(preset)) {
      document.getElementById('ndMoneyDir').value = 'OUT';
    } else {
      document.getElementById('ndMoneyDir').value = 'IN';
    }

    document.getElementById('ndInPriceLabel').textContent = isAddStock ? 'Purchase Cost (₹, optional)' : 'Agreed Value (₹)';
    document.getElementById('ndVendorSkipPayWrap')?.classList.toggle('hidden', !isAddStock);
    if (document.getElementById('ndTrackVendorPayment')) document.getElementById('ndTrackVendorPayment').checked = false;
    window.toggleVendorPaymentFields();

    renderDealContactOptions();
    if (preContactId) document.getElementById('ndContactSelect').value = preContactId;
    window.onDealContactChanged();
    window.setDealScanSide(needsOut ? 'OUT' : 'IN');
    renderDealTables();
  };

  window.setDealScanSide = async function (side) {
    dealScanSide = side === 'OUT' ? 'OUT' : 'IN';
    renderSideButtons();
    if (activeScanSession && activeScanSession.workflow_type === 'NEW_DEAL') {
      await api('/api/scanner/session/side', { method: 'PATCH', body: JSON.stringify({ active_side: dealScanSide }) });
    }
  };

  function renderSideButtons() {
    document.getElementById('btnSideOut')?.classList.toggle('btn-primary', dealScanSide === 'OUT');
    document.getElementById('btnSideIn')?.classList.toggle('btn-primary', dealScanSide === 'IN');
  }

  window.toggleDealScannerSession = async function () {
    if (activeScanSession && activeScanSession.workflow_type === 'NEW_DEAL') {
      await api('/api/scanner/session', { method: 'DELETE' });
      toast('Phone scanner returned to Lookup mode.', 'warn');
      return;
    }
    const cid = document.getElementById('ndContactSelect').value || null;
    await api('/api/scanner/session', {
      method: 'POST',
      body: JSON.stringify({
        workflow_type: 'NEW_DEAL',
        title: dealType,
        contact_id: cid,
        active_side: dealScanSide,
        metadata: { deal_type: dealType }
      })
    });
    toast(`Phone scanner live for: ${dealType} (${dealScanSide})`);
  };

  window.onDealContactChanged = function () {
    const cid = document.getElementById('ndContactSelect').value;
    const c = allContacts.find(x => x.contact_id === cid);
    const badge = document.getElementById('ndContactBalanceBadge');
    if (!c) { badge.innerHTML = ''; return; }
    const parts = [];
    if (c.amount_to_receive_paise > 0) parts.push(`<span style="color:var(--accent);font-weight:700;">Amount to Receive: ${formatInr(c.amount_to_receive_paise)}</span>`);
    if (c.receive_credit_paise > 0) parts.push(`<span style="color:var(--warn);font-weight:700;">Credit (We owe them): ${formatInr(c.receive_credit_paise)}</span>`);
    if (c.amount_to_pay_paise > 0) parts.push(`<span style="color:var(--warn);font-weight:700;">Amount to Pay: ${formatInr(c.amount_to_pay_paise)}</span>`);
    if (parts.length === 0) parts.push('<span>Settled (₹0)</span>');
    badge.innerHTML = parts.join(' · ');
    if (document.getElementById('ndOutPickerWrap') && !document.getElementById('ndOutPickerWrap').classList.contains('hidden')) {
      window.filterNdOutPicker();
    }
    if (document.getElementById('ndInPickerWrap') && !document.getElementById('ndInPickerWrap').classList.contains('hidden')) {
      renderNdInDealerPicker();
    }
  };

  window.addPhoneOutFromInput = async function () {
    const q = document.getElementById('ndOutSearch').value.trim();
    if (!q) return;
    const data = await api(`/api/search?q=${encodeURIComponent(q)}&limit=5`);
    const dev = data.devices[0];
    if (!dev) { toast(`No phone found matching "${q}"`, 'err'); return; }
    stageDeviceOut(dev);
    document.getElementById('ndOutSearch').value = '';
  };

  function stageDeviceOut(dev) {
    if (dealType === 'Dealer Partner Confirms Sale' || dealType === 'Dealer Confirms Sale') {
      if (dev.current_status !== 'With Dealer Partner') { toast(`Status is ${dev.current_status}, not With Dealer Partner.`, 'err'); return; }
    } else if (dealType === 'Return to Vendor') {
      if (!['In Stock', 'Defective'].includes(dev.current_status)) { toast(`Cannot return to Vendor (${dev.current_status}).`, 'err'); return; }
      if (dev.original_vendor_id && !document.getElementById('ndContactSelect').value) {
        document.getElementById('ndContactSelect').value = dev.original_vendor_id;
        window.onDealContactChanged();
      }
    } else if (dev.current_status !== 'In Stock') {
      toast(`${dev.brand || 'Phone'} (${dev.imei_1 || dev.internal_code}) is ${dev.current_status}${dev.current_holder_name ? ' (' + dev.current_holder_name + ')' : ''}`, 'err');
      return;
    }

    if (dealPhonesOut.some(x => x.device_id === dev.device_id)) { toast('Phone already in Phones Out list.', 'warn'); return; }
    const defaultPaise = dealType === 'Return to Vendor'
      ? (dev.purchase_cost_paise || 0)
      : (dev.last_sale_price_paise ?? dev.expected_price_paise ?? dev.purchase_cost_paise ?? 0);

    const listPaise = dev.expected_price_paise != null ? dev.expected_price_paise : defaultPaise;
    dealPhonesOut.push({
      device_id: dev.device_id,
      label: `${dev.brand || 'Phone'} ${dev.model || ''} (${dev.imei_1 || dev.internal_code})`.trim(),
      list_price_inr: listPaise / 100,
      price_inr: defaultPaise / 100
    });
    renderDealTables();
  }

  window.onDealInImeiInput = async function () {
    const inp = document.getElementById('ndInImei1');
    const clean = normalizeDigits(inp.value);
    inp.value = clean;
    const st = document.getElementById('ndInImeiStatus');
    if (clean.length === 0) { st.textContent = 'Leave IMEI blank to save as draft ("Details missing").'; st.style.color = ''; return; }
    if (clean.length < 15) { st.textContent = `${clean.length}/15 digits...`; st.style.color = '#d97706'; return; }
    if (!luhnCheck(clean)) { st.textContent = '✗ Invalid Luhn checksum'; st.style.color = 'var(--danger)'; return; }
    const v = await api(`/api/imei/validate?imei=${clean}`);
    if (v.duplicate) {
      const d = v.existing_device;
      st.textContent = `Existing phone: ${d.brand || ''} ${d.model || ''} · ${d.current_status}${d.current_holder_name ? ' (' + d.current_holder_name + ')' : ''}`;
      st.style.color = 'var(--warn)';
      if (dealType === 'Dealer Partner Returns' || dealType === 'Dealer Returns' || dealType === 'Customer Return') {
        const full = await api(`/api/devices/${d.device_id}`);
        if (full.device.current_holder_contact_id && !document.getElementById('ndContactSelect').value) {
          document.getElementById('ndContactSelect').value = full.device.current_holder_contact_id;
          window.onDealContactChanged();
        }
        document.getElementById('ndInBrand').value = full.device.brand || '';
        document.getElementById('ndInModel').value = full.device.model || '';
        document.getElementById('ndInPrice').value = (full.device.last_sale_price_paise || 0) / 100;
      }
    } else {
      st.textContent = v.tac_hint ? `✓ Valid IMEI · ${v.tac_hint.brand} ${v.tac_hint.model_name}` : '✓ Valid 15-digit IMEI';
      st.style.color = 'var(--accent)';
      if (v.tac_hint) {
        if (!document.getElementById('ndInBrand').value) document.getElementById('ndInBrand').value = v.tac_hint.brand;
        if (!document.getElementById('ndInModel').value) document.getElementById('ndInModel').value = v.tac_hint.model_name;
      }
    }
  };

  window.addPhoneInFromForm = async function () {
    const imei1 = normalizeDigits(document.getElementById('ndInImei1').value);
    const imei2 = normalizeDigits(document.getElementById('ndInImei2').value);
    if (imei1 && !luhnCheck(imei1)) { toast('Invalid 15-digit Luhn IMEI 1.', 'err'); return; }
    if (imei2 && !luhnCheck(imei2)) { toast('Invalid 15-digit Luhn IMEI 2.', 'err'); return; }
    if (imei1 && dealPhonesIn.some(x => x.imei_1 === imei1)) { toast('IMEI already in Phones In list.', 'warn'); return; }

    dealPhonesIn.push({
      imei_1: imei1 || null,
      imei_2: imei2 || null,
      brand: document.getElementById('ndInBrand').value.trim() || null,
      model: document.getElementById('ndInModel').value.trim() || null,
      storage: document.getElementById('ndInStorage').value.trim() || null,
      colour: document.getElementById('ndInColor').value.trim() || null,
      condition: document.getElementById('ndInCondition').value || null,
      price_inr: document.getElementById('ndInPrice').value,
      battery_health: document.getElementById('ndInBattery').value || null,
      grade: document.getElementById('ndInGrade').value.trim() || null,
      lock_status: document.getElementById('ndInLock').value.trim() || null,
      accessories: document.getElementById('ndInAcc').value.trim() || null,
      expected_price_inr: document.getElementById('ndInExpected').value || null,
      notes: document.getElementById('ndInNotes').value.trim() || ''
    });

    // Clear all device fields after staging so clicking Save Deal never creates a duplicate draft
    document.getElementById('ndInImei1').value = '';
    document.getElementById('ndInImei2').value = '';
    document.getElementById('ndInBrand').value = '';
    document.getElementById('ndInModel').value = '';
    document.getElementById('ndInStorage').value = '';
    document.getElementById('ndInColor').value = '';
    document.getElementById('ndInPrice').value = '';
    if (document.getElementById('ndInExpected')) document.getElementById('ndInExpected').value = '';
    if (document.getElementById('ndInCondition')) document.getElementById('ndInCondition').value = '';
    document.getElementById('ndInNotes').value = '';
    document.getElementById('ndInBattery').value = '';
    document.getElementById('ndInImeiStatus').textContent = 'Added! Scan next or Save Deal.';
    renderDealTables();
    document.getElementById('ndInImei1').focus();
  };

  function renderDealTables() {
    const outBody = document.getElementById('ndOutBody');
    outBody.innerHTML = dealPhonesOut.length === 0
      ? '<tr><td colspan="3" class="muted">No Phones Out added.</td></tr>'
      : dealPhonesOut.map((it, idx) => `
        <tr>
          <td>${escapeHtml(it.label)}</td>
          <td><input type="number" class="inp" style="width:100px;" value="${it.price_inr}" oninput="dealOutPriceChange(${idx},this.value)"></td>
          <td><button class="btn btn-sm btn-danger" onclick="removeDealOut(${idx})">✕</button></td>
        </tr>
      `).join('');

    const inBody = document.getElementById('ndInBody');
    inBody.innerHTML = dealPhonesIn.length === 0
      ? '<tr><td colspan="4" class="muted">No Phones In added.</td></tr>'
      : dealPhonesIn.map((it, idx) => `
        <tr>
          <td><strong>${escapeHtml(it.brand || 'Draft')} ${escapeHtml(it.model || '')}</strong><div class="mono muted" style="font-size:0.75rem;">${escapeHtml(it.imei_1 || 'IMEI missing')}</div></td>
          <td>${escapeHtml(it.condition || '-')}</td>
          <td><input type="number" class="inp" style="width:100px;" value="${it.price_inr || 0}" oninput="dealInPriceChange(${idx},this.value)">${it.expected_price_inr ? `<div class="muted" style="font-size:0.72rem;">Sell: ₹${Number(it.expected_price_inr).toLocaleString('en-IN')}</div>` : ''}</td>
          <td><button class="btn btn-sm btn-danger" onclick="removeDealIn(${idx})">✕</button></td>
        </tr>
      `).join('');

    window.updateDealLiveSummary();
  }

  window.dealOutPriceChange = (i, v) => { dealPhonesOut[i].price_inr = Number(v || 0); window.updateDealLiveSummary(); };
  window.dealInPriceChange = (i, v) => { dealPhonesIn[i].price_inr = Number(v || 0); window.updateDealLiveSummary(); };
  window.removeDealOut = (i) => { dealPhonesOut.splice(i, 1); renderDealTables(); };
  window.removeDealIn = (i) => { dealPhonesIn.splice(i, 1); renderDealTables(); };

  window.resetNewDealItems = function () {
    dealPhonesOut = []; dealPhonesIn = [];
    document.getElementById('ndMoneyAmount').value = '0';
    renderDealTables();
  };

  window.updateDealLiveSummary = function () {
    const outTotal = dealPhonesOut.reduce((s, i) => s + Number(i.price_inr || 0), 0);
    const inTotal = dealPhonesIn.reduce((s, i) => s + Number(i.price_inr || 0), 0);
    const net = outTotal - inTotal; // + they owe us; - we owe them
    const moneyNow = Number(document.getElementById('ndMoneyAmount').value || 0);
    const dir = document.getElementById('ndMoneyDir').value;
    const moneySigned = dir === 'IN' ? moneyNow : -moneyNow;
    const rem = net - moneySigned; // + they owe me; - I owe them

    document.getElementById('ndSumOut').textContent = `₹${outTotal.toLocaleString('en-IN')}`;
    document.getElementById('ndSumIn').textContent = `₹${inTotal.toLocaleString('en-IN')}`;
    document.getElementById('ndSumNet').textContent = `${net < 0 ? '-' : ''}₹${Math.abs(net).toLocaleString('en-IN')}`;

    const wordsEl = document.getElementById('ndSumRemainingWords');
    if (dealType === 'Add Stock (Vendor)' && !document.getElementById('ndTrackVendorPayment')?.checked) {
      wordsEl.textContent = 'Paid Earlier (No balance tracked)';
      wordsEl.style.color = 'var(--muted)';
    } else if (rem > 0) {
      wordsEl.textContent = `They owe me ₹${rem.toLocaleString('en-IN')} (Amount to Receive)`;
      wordsEl.style.color = 'var(--accent)';
    } else if (rem < 0) {
      wordsEl.textContent = `I owe them ₹${Math.abs(rem).toLocaleString('en-IN')} (Amount to Pay)`;
      wordsEl.style.color = 'var(--warn)';
    } else {
      wordsEl.textContent = 'Settled';
      wordsEl.style.color = 'var(--text)';
    }
  };

  window.toggleVendorPaymentFields = function () {
    const isAddStock = dealType === 'Add Stock (Vendor)';
    const track = document.getElementById('ndTrackVendorPayment')?.checked;
    const hideMoney = isAddStock && !track;
    document.getElementById('ndMoneyFieldsGrid')?.classList.toggle('hidden', hideMoney);
    if (hideMoney) {
      document.getElementById('ndMoneyAmount').value = '0';
    }
    window.updateDealLiveSummary();
  };

  window.saveNewDeal = async function () {
    try {
      // Auto-create inline Vendor/Dealer/Contact if user filled in inline box without clicking "Save & Select"
      const inlineBox = document.getElementById('ndInlineContactBox');
      if (inlineBox && !inlineBox.classList.contains('hidden') && document.getElementById('ndInlineName')?.value.trim()) {
        await window.saveInlineContactNow(true);
      }

      // Auto-stage typed Phones In only if nothing is staged yet (user clicked Save directly without clicking "Add In")
      const inCardVisible = !document.getElementById('ndInCard')?.classList.contains('hidden');
      if (inCardVisible && dealPhonesIn.length === 0) {
        const hasTypedIn = Boolean(
          document.getElementById('ndInImei1')?.value.trim() ||
          document.getElementById('ndInBrand')?.value.trim() ||
          document.getElementById('ndInModel')?.value.trim() ||
          document.getElementById('ndInPrice')?.value.trim() ||
          document.getElementById('ndInExpected')?.value.trim() ||
          document.getElementById('ndInNotes')?.value.trim()
        );
        if (hasTypedIn) {
          const prevLen = dealPhonesIn.length;
          await window.addPhoneInFromForm();
          if (dealPhonesIn.length === prevLen) return;
        }
      }

      const skipVendorLedger = dealType === 'Add Stock (Vendor)' && !document.getElementById('ndTrackVendorPayment')?.checked;
      const payload = {
        deal_type: dealType,
        contact_id: document.getElementById('ndContactSelect').value || null,
        transaction_date: document.getElementById('ndDate').value,
        phones_out: dealPhonesOut,
        phones_in: dealPhonesIn,
        skip_vendor_ledger: skipVendorLedger,
        given_in_mode: isStaffMode() ? 'STAFF' : 'OWNER',
        money_amount_inr: document.getElementById('ndMoneyAmount').value || 0,
        money_direction: document.getElementById('ndMoneyDir').value,
        account_type: document.getElementById('ndAccountType')?.value || undefined,
        payment_mode: document.getElementById('ndPayMode').value,
        reference_number: document.getElementById('ndRefNote').value.trim(),
        notes: document.getElementById('ndRefNote').value.trim(),
        idempotency_key: uuid()
      };

      const res = await api('/api/deals', { method: 'POST', body: JSON.stringify(payload) });
      toast(`Saved ${res.transaction.transaction_reference}!`);
      dealPhonesOut = [];
      dealPhonesIn = [];
      document.getElementById('ndMoneyAmount').value = '0';
      document.getElementById('ndRefNote').value = '';
      ['ndInImei1', 'ndInImei2', 'ndInBrand', 'ndInModel', 'ndInStorage', 'ndInColor', 'ndInPrice', 'ndInExpected', 'ndInBattery', 'ndInGrade', 'ndInLock', 'ndInAcc', 'ndInNotes'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.value = '';
      });
      if (document.getElementById('ndInCondition')) document.getElementById('ndInCondition').value = '';
      renderDealTables();
      await Promise.all([refreshContactsCache(), loadHomeDashboard()]);

      if (['Customer Bill', 'Exchange', 'Give to Dealer Partner', 'Buy from Customer'].includes(dealType)) {
        openBillModal(res.transaction.transaction_id);
      }
    } catch (err) {
      toast(err.message, 'err');
    }
  };

  function amountInWordsInr(paise) {
    const n = Math.round(Math.abs(Number(paise || 0)) / 100);
    if (n === 0) return 'Rupees Zero Only';
    const ones = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten',
      'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
    const tens = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
    const twoDigits = (x) => x < 20 ? ones[x] : `${tens[Math.floor(x / 10)]}${x % 10 ? ' ' + ones[x % 10] : ''}`;
    const threeDigits = (x) => (x >= 100 ? `${ones[Math.floor(x / 100)]} Hundred${x % 100 ? ' ' + twoDigits(x % 100) : ''}` : twoDigits(x));
    let rem = n;
    const parts = [];
    const crore = Math.floor(rem / 10000000); rem %= 10000000;
    const lakh = Math.floor(rem / 100000); rem %= 100000;
    const thousand = Math.floor(rem / 1000); rem %= 1000;
    if (crore) parts.push(`${threeDigits(crore)} Crore`);
    if (lakh) parts.push(`${twoDigits(lakh)} Lakh`);
    if (thousand) parts.push(`${twoDigits(thousand)} Thousand`);
    if (rem) parts.push(threeDigits(rem));
    return `Rupees ${parts.join(' ')} Only`;
  }

  window.openBillModal = async function (txId) {
    const d = await api(`/api/deals/${encodeURIComponent(txId)}`);
    const tx = d.transaction;
    const t = d.totals || {};
    const isDeliverySlip = tx.transaction_type === 'Dealer Partner Handover';
    const isExchange = tx.transaction_type === 'Customer Exchange';
    const isPurchase = tx.transaction_type === 'Vendor Stock Purchase' || tx.transaction_type === 'Customer Purchase';
    const docLabel = isDeliverySlip ? 'DEALER DELIVERY SLIP' : isExchange ? 'EXCHANGE INVOICE' : isPurchase ? 'PURCHASE RECEIPT' : 'RETAIL INVOICE';

    const outItems = d.items.filter(i => i.item_direction === 'OUT');
    const inItems = d.items.filter(i => i.item_direction === 'IN');
    const payModes = (d.payments || []).map(p => p.payment_mode).filter((v, i, a) => a.indexOf(v) === i).join(', ') || '—';

    const slipWaText = encodeURIComponent(
      `${d.shop.shop_name} — ${docLabel} ${tx.transaction_reference} (${tx.transaction_date})\n` +
      `Party: ${tx.contact_name || 'Walk-in'}\n` +
      d.items.map(it => {
        const listP = it.list_price_paise != null ? it.list_price_paise : it.item_price_paise;
        return `• [${it.item_direction}] ${it.brand || 'Phone'} ${it.model || ''} (${it.imei_1 || it.internal_code}): ${formatInr(it.item_price_paise)}` +
          (it.item_direction === 'OUT' && listP > it.item_price_paise ? ` (List ${formatInr(listP)})` : '');
      }).join('\n') +
      `\nNet Payable: ${formatInr(Math.abs(t.net_paise || 0))}`
    );

    const renderOutRow = (it, idx) => {
      const listP = it.list_price_paise != null ? it.list_price_paise : it.item_price_paise;
      const discP = Number(it.discount_paise || Math.max(0, listP - it.item_price_paise));
      const specs = [it.storage, it.colour, it.condition, it.battery_health ? `Bat ${it.battery_health}%` : ''].filter(Boolean).join(' · ');
      return `
        <tr>
          <td style="color:#64748b;">${idx + 1}</td>
          <td>
            <div style="font-weight:700;">${escapeHtml(it.brand || 'Phone')} ${escapeHtml(it.model || '')}</div>
            <div style="font-size:0.75rem;color:#475569;">${escapeHtml(specs || 'Tested Device')}${it.discount_reason ? ` · Disc: ${escapeHtml(it.discount_reason)}` : ''}</div>
          </td>
          <td style="font-family:Consolas,monospace;font-size:0.78rem;">
            <div>1: ${escapeHtml(it.imei_1 || it.internal_code)}</div>
            ${it.imei_2 ? `<div style="color:#64748b;">2: ${escapeHtml(it.imei_2)}</div>` : ''}
          </td>
          <td style="text-align:right;">${formatInr(listP)}</td>
          <td style="text-align:right;color:#b45309;">${discP > 0 ? '-' + formatInr(discP) : '—'}</td>
          <td style="text-align:right;font-weight:700;">${formatInr(it.item_price_paise)}</td>
        </tr>
      `;
    };

    const renderInRow = (it, idx) => {
      const specs = [it.storage, it.colour, it.condition].filter(Boolean).join(' · ');
      return `
        <tr>
          <td style="color:#64748b;">${idx + 1}</td>
          <td>
            <div style="font-weight:700;">${escapeHtml(it.brand || 'Phone')} ${escapeHtml(it.model || '')}</div>
            <div style="font-size:0.75rem;color:#475569;">${escapeHtml(specs || 'Trade-In / Purchase')}</div>
          </td>
          <td style="font-family:Consolas,monospace;font-size:0.78rem;">
            <div>1: ${escapeHtml(it.imei_1 || it.internal_code)}</div>
            ${it.imei_2 ? `<div style="color:#64748b;">2: ${escapeHtml(it.imei_2)}</div>` : ''}
          </td>
          <td colspan="2" style="text-align:right;color:#64748b;">${isExchange ? 'Trade-In Value' : 'Agreed Value'}</td>
          <td style="text-align:right;font-weight:700;">${formatInr(it.item_price_paise)}</td>
        </tr>
      `;
    };

    const exchangeLegalClause = isExchange
      ? `<li><strong>Exchange / Trade-In Ownership Declaration:</strong> Customer confirms lawful ownership of the traded-in handset(s) listed above, free from theft, EMI/finance lock, or iCloud/FRP lock, and transfers full ownership to ${escapeHtml(d.shop.shop_name)} upon exchange.</li>`
      : '';

    const termsHtml = isDeliverySlip
      ? `<ol style="margin:6px 0 0;padding-left:16px;font-size:0.73rem;color:#475569;line-height:1.45;">
           <li>Handsets listed above are delivered to the Dealer Partner on approval/resale; agreed value is debited from handover date.</li>
           <li>Unsold returns receive full credit reversal only if returned in original undamaged, liquid-free, and iCloud/FRP-unlocked condition.</li>
           <li>Any customer sale confirmation or price adjustment must be settled against the running Dealer Partner balance.</li>
         </ol>`
      : `<ol style="margin:6px 0 0;padding-left:16px;font-size:0.73rem;color:#475569;line-height:1.45;">
           <li><strong>IMEI &amp; Inspection:</strong> Buyer has verified IMEI 1/IMEI 2 against this bill, physical condition, and iCloud/FRP-unlocked status before delivery.</li>
           ${exchangeLegalClause}
           <li><strong>Warranty:</strong> Sealed new handsets carry brand-authorized service center warranty only. Pre-owned devices carry no warranty against physical damage, liquid/water ingress, display cracks, rooting/software tampering, or battery wear.</li>
           <li><strong>No Cash Refunds:</strong> Goods once sold are non-refundable in cash. Exchange/trade-in valuations are final after inspection; any approved testing replacement requires this original invoice.</li>
           <li><strong>Jurisdiction:</strong> All disputes subject to ${escapeHtml(d.shop.city || 'local shop')} jurisdiction only.</li>
         </ol>`;

    openModal(`
      <div class="modal-head no-print">
        <h3>${docLabel} · ${escapeHtml(tx.transaction_reference)}</h3>
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          ${isExchange ? `<button class="btn btn-sm btn-soft" onclick="closeModal();showView('view-stock')">View Trade-In in Stock</button>` : ''}
          <a class="btn btn-sm" href="https://wa.me/?text=${slipWaText}" target="_blank">WhatsApp</a>
          <button class="btn btn-sm btn-primary" onclick="downloadBillPdf('${escapeHtml(tx.transaction_reference)}')">Save PDF</button>
          <button class="btn btn-sm" onclick="window.print()">Print</button>
          ${tx.status === 'active' ? `<button class="btn btn-sm btn-danger owner-only" onclick="cancelBillAction('${escapeHtml(tx.transaction_id)}')">Cancel Deal</button>` : '<span class="badge badge-red">CANCELLED</span>'}
          <button class="btn btn-sm" onclick="closeModal()">Close</button>
        </div>
      </div>

      <div id="printableBill" style="padding:20px;border:1px solid #cbd5e1;border-radius:10px;background:#ffffff;color:#0f172a;font-family:'Segoe UI',system-ui,sans-serif;">
        <!-- Header Band -->
        <div style="display:flex;justify-content:space-between;align-items:flex-start;border-bottom:2px solid #0f172a;padding-bottom:12px;margin-bottom:14px;gap:12px;">
          <div>
            <div style="font-size:1.35rem;font-weight:800;letter-spacing:-0.02em;">${escapeHtml(d.shop.shop_name)}</div>
            <div style="font-size:0.78rem;color:#475569;">${escapeHtml(d.shop.tagline || '')}</div>
            <div style="font-size:0.78rem;color:#334155;margin-top:3px;">${escapeHtml(d.shop.address)}, ${escapeHtml(d.shop.city)} · Ph: ${escapeHtml(d.shop.phone)}</div>
          </div>
          <div style="text-align:right;">
            <span style="display:inline-block;background:#0f172a;color:#fff;font-size:0.72rem;font-weight:800;letter-spacing:0.06em;padding:4px 10px;border-radius:6px;">${docLabel}</span>
            <div style="font-family:Consolas,monospace;font-weight:700;font-size:0.95rem;margin-top:6px;">${escapeHtml(tx.transaction_reference)}</div>
            <div style="font-size:0.78rem;color:#475569;">Date: ${escapeHtml(tx.transaction_date)} · ${tx.status === 'cancelled' ? '<strong style="color:#dc2626;">CANCELLED</strong>' : 'ACTIVE'}</div>
          </div>
        </div>

        <!-- 2-Column Metadata -->
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:10px 12px;margin-bottom:14px;font-size:0.82rem;">
          <div>
            <div style="color:#64748b;font-size:0.72rem;font-weight:700;text-transform:uppercase;">Billed To / Party</div>
            <div style="font-weight:700;font-size:0.92rem;">${escapeHtml(tx.contact_name || 'Walk-in Customer')}</div>
            <div style="color:#475569;">${[tx.contact_phone, tx.contact_city, tx.contact_address].filter(Boolean).map(escapeHtml).join(' · ') || 'Counter Sale'}</div>
          </div>
          <div style="text-align:right;">
            <div style="color:#64748b;font-size:0.72rem;font-weight:700;text-transform:uppercase;">Deal &amp; Payment</div>
            <div>Type: <strong>${escapeHtml(tx.transaction_type)}</strong></div>
            <div>Mode: <strong>${escapeHtml(payModes)}</strong></div>
          </div>
        </div>

        <!-- Itemized Table(s) -->
        ${outItems.length > 0 ? `
          <div style="font-size:0.74rem;font-weight:800;text-transform:uppercase;color:#475569;margin-bottom:4px;">${isExchange ? 'Part A · Phone(s) Sold (Out)' : 'Device Details'}</div>
          <table style="width:100%;border-collapse:collapse;font-size:0.82rem;margin-bottom:10px;">
            <thead>
              <tr style="background:#f1f5f9;border-bottom:1px solid #cbd5e1;">
                <th style="padding:7px 8px;">#</th>
                <th style="padding:7px 8px;">Device &amp; Specs</th>
                <th style="padding:7px 8px;">IMEI 1 / IMEI 2</th>
                <th style="padding:7px 8px;text-align:right;">List Price</th>
                <th style="padding:7px 8px;text-align:right;">${isDeliverySlip ? 'Diff' : 'Discount'}</th>
                <th style="padding:7px 8px;text-align:right;">${isDeliverySlip ? 'Agreed' : 'Final'}</th>
              </tr>
            </thead>
            <tbody>${outItems.map(renderOutRow).join('')}</tbody>
          </table>
        ` : ''}

        ${inItems.length > 0 ? `
          <div style="font-size:0.74rem;font-weight:800;text-transform:uppercase;color:#475569;margin:8px 0 4px;">${isExchange ? 'Part B · Trade-In Phone(s) Taken In' : 'Phone(s) Received In'}</div>
          <table style="width:100%;border-collapse:collapse;font-size:0.82rem;margin-bottom:10px;">
            <thead>
              <tr style="background:#f1f5f9;border-bottom:1px solid #cbd5e1;">
                <th style="padding:7px 8px;">#</th>
                <th style="padding:7px 8px;">Device &amp; Specs</th>
                <th style="padding:7px 8px;">IMEI 1 / IMEI 2</th>
                <th colspan="2" style="padding:7px 8px;text-align:right;">Valuation</th>
                <th style="padding:7px 8px;text-align:right;">Amount</th>
              </tr>
            </thead>
            <tbody>${inItems.map(renderInRow).join('')}</tbody>
          </table>
        ` : ''}

        ${d.items.length === 0 ? '<div style="padding:10px;background:#f8fafc;border-radius:8px;margin-bottom:10px;font-size:0.85rem;">Payment / Ledger Adjustment Entry</div>' : ''}

        <!-- Financial Summary -->
        <div style="display:flex;justify-content:space-between;align-items:flex-end;gap:14px;border-top:1px solid #cbd5e1;padding-top:12px;margin-top:8px;flex-wrap:wrap;">
          <div style="flex:1;min-width:220px;font-size:0.78rem;color:#334155;">
            <div style="color:#64748b;font-size:0.72rem;font-weight:700;text-transform:uppercase;">Amount in Words</div>
            <div style="font-weight:700;margin-top:2px;">${escapeHtml(amountInWordsInr(t.net_paise))}</div>
            ${tx.notes ? `<div style="margin-top:6px;color:#475569;"><strong>Note:</strong> ${escapeHtml(tx.notes)}</div>` : ''}
          </div>
          <div style="min-width:240px;font-size:0.84rem;line-height:1.65;">
            ${t.list_total_paise > 0 ? `<div style="display:flex;justify-content:space-between;gap:16px;"><span style="color:#64748b;">Total List Price:</span><strong>${formatInr(t.list_total_paise)}</strong></div>` : ''}
            ${t.total_discount_paise > 0 ? `<div style="display:flex;justify-content:space-between;gap:16px;color:#b45309;"><span>Total Discount${t.bill_discount_paise > 0 ? ` (incl. round-off ${formatInr(t.bill_discount_paise)})` : ''}:</span><strong>-${formatInr(t.total_discount_paise)}</strong></div>` : ''}
            ${t.in_total_paise > 0 && outItems.length > 0 ? `<div style="display:flex;justify-content:space-between;gap:16px;"><span style="color:#64748b;">Trade-In Deduction:</span><strong>-${formatInr(t.in_total_paise)}</strong></div>` : ''}
            <div style="display:flex;justify-content:space-between;gap:16px;border-top:1px solid #cbd5e1;margin-top:4px;padding-top:4px;font-size:0.95rem;">
              <span>Net Payable:</span><strong>${formatInr(Math.abs(t.net_paise || 0))}</strong>
            </div>
            ${t.paid_in_paise > 0 ? `<div style="display:flex;justify-content:space-between;gap:16px;"><span style="color:#64748b;">Paid / Received:</span><strong>${formatInr(t.paid_in_paise)}</strong></div>` : ''}
            ${t.paid_out_paise > 0 ? `<div style="display:flex;justify-content:space-between;gap:16px;"><span style="color:#64748b;">Paid Out:</span><strong>${formatInr(t.paid_out_paise)}</strong></div>` : ''}
            <div style="display:flex;justify-content:space-between;gap:16px;color:${t.remaining_paise > 0 ? '#059669' : t.remaining_paise < 0 ? '#d97706' : '#0f172a'};">
              <span>Balance:</span>
              <strong>${t.remaining_paise > 0 ? 'Due ' + formatInr(t.remaining_paise) : t.remaining_paise < 0 ? 'Payable ' + formatInr(Math.abs(t.remaining_paise)) : 'Settled'}</strong>
            </div>
          </div>
        </div>

        <!-- Strict Terms & Conditions -->
        <div style="margin-top:14px;padding-top:10px;border-top:1px dashed #cbd5e1;">
          <div style="font-size:0.74rem;font-weight:800;text-transform:uppercase;color:#334155;">Terms, Warranty &amp; Return Policy</div>
          ${termsHtml}
        </div>

        <!-- Dual Signature Footer -->
        <div style="display:flex;justify-content:space-between;margin-top:26px;padding-top:8px;font-size:0.76rem;color:#334155;">
          <div>
            <div style="border-top:1px solid #64748b;width:190px;padding-top:4px;"><strong>${isDeliverySlip ? 'Dealer Partner Signature' : 'Customer Signature'}</strong></div>
            <div style="font-size:0.7rem;color:#64748b;">IMEI &amp; physical condition verified</div>
          </div>
          <div style="text-align:right;">
            <div style="border-top:1px solid #64748b;width:190px;padding-top:4px;margin-left:auto;"><strong>For ${escapeHtml(d.shop.shop_name)}</strong></div>
            <div style="font-size:0.7rem;color:#64748b;">Authorised Signatory</div>
          </div>
        </div>
      </div>
    `);
  };

  window.downloadBillPdf = function (ref) {
    const el = document.getElementById('printableBill');
    if (el && window.html2pdf) window.html2pdf().from(el).set({ margin: 8, filename: `${ref}.pdf` }).save();
  };

  window.cancelBillAction = async function (txId) {
    const reason = prompt('Mandatory reason to Cancel this Deal:');
    if (!reason) return;
    try {
      await api(`/api/deals/${txId}/cancel`, { method: 'POST', body: JSON.stringify({ reason }) });
      toast('Deal cancelled and reversed cleanly.', 'warn');
      window.closeModal();
      loadHomeDashboard();
      if (activeContactId && currentView === 'view-people') openContactProfile(activeContactId);
    } catch (err) { toast(err.message, 'err'); }
  };

  // ==========================================
  // PEOPLE (CONTACTS & ROLES)
  // ==========================================
  window.setPeopleRoleFilter = function (role, btn) {
    peopleRoleFilter = role;
    document.querySelectorAll('#view-people [data-role]').forEach(b => b.classList.toggle('btn-primary', b === btn));
    loadPeople();
  };

  window.loadPeople = async function () {
    const q = document.getElementById('peopleSearchInput').value.trim();
    const onlyPending = document.getElementById('chkPeoplePending').checked;
    const data = await api(`/api/contacts?role=${encodeURIComponent(peopleRoleFilter)}&q=${encodeURIComponent(q)}&only_pending=${onlyPending}`);
    document.getElementById('peopleTableBody').innerHTML = data.contacts.map(c => `
      <tr class="clickable ${c.contact_id === activeContactId ? 'selected' : ''}" onclick="openContactProfile('${escapeHtml(c.contact_id)}')">
        <td>
          <strong>${escapeHtml(c.name)}</strong>
          ${c.is_overdue ? '<span class="badge badge-red">OVERDUE</span>' : ''}
          ${c.credit_limit_exceeded ? '<span class="badge badge-amber">LIMIT</span>' : ''}
          <div class="muted" style="font-size:0.75rem;">${escapeHtml(c.roles.join(' · '))} ${c.phone_number ? '· ' + escapeHtml(c.phone_number) : ''}</div>
        </td>
        <td class="num">${c.phones_with_dealer}</td>
        <td class="num" style="color:var(--accent);font-weight:700;">
          ${formatInr(c.amount_to_receive_paise)}
          ${c.receive_credit_paise > 0 ? `<div style="color:var(--warn);font-size:0.72rem;">Credit: ${formatInr(c.receive_credit_paise)}</div>` : ''}
        </td>
        <td class="num" style="color:var(--warn);font-weight:700;">${formatInr(c.amount_to_pay_paise)}</td>
      </tr>
    `).join('') || '<tr><td colspan="4" class="muted">No contacts found.</td></tr>';
  };

  let activeDealerTab = 'with_him';
  let lastDealerProfileData = null;

  window.switchDealerTab = function (tabName) {
    activeDealerTab = tabName;
    if (lastDealerProfileData) renderDealerProfilePane(lastDealerProfileData);
  };

  function getSelectedDealerDeviceIds() {
    return [...document.querySelectorAll('.dlr-chk:checked')].map(el => el.value);
  }

  window.dealerQuickReturn = async function (contactId, deviceIds, askCondition = true) {
    if (!deviceIds || deviceIds.length === 0) { toast('Select at least one phone.', 'warn'); return; }
    let cond = 'Good';
    if (askCondition) {
      const damaged = confirm('Are all returned phones in good working condition?\n\nClick OK for In Stock (Good), or Cancel to mark as Defective.');
      cond = damaged ? 'Good' : 'Faulty';
    }
    try {
      await api('/api/deals', {
        method: 'POST',
        body: JSON.stringify({
          deal_type: 'Dealer Partner Returns',
          contact_id: contactId,
          phones_in: deviceIds.map(id => ({ device_id: id, condition: cond })),
          idempotency_key: uuid()
        })
      });
      toast(`Returned ${deviceIds.length} phone(s) to ${cond === 'Faulty' ? 'Defective' : 'In Stock'}.`);
      await Promise.all([refreshContactsCache(), openContactProfile(contactId), loadPeople(), loadHomeDashboard()]);
    } catch (err) { toast(err.message, 'err'); }
  };

  window.dealerScanTakeBack = async function (contactId) {
    const inp = document.getElementById('dlrScanReturnInp');
    const q = (inp ? inp.value : '').trim();
    if (!q) return;
    await window.dealerQuickReturn(contactId, [q], true);
  };

  window.dealerQuickMarkSold = async function (contactId, deviceIds) {
    if (!deviceIds || deviceIds.length === 0) { toast('Select at least one phone.', 'warn'); return; }
    const customerNote = prompt('Optional: End customer name / note (leave blank if none):', '') || '';
    let finalPriceInr = '';
    if (deviceIds.length === 1) {
      finalPriceInr = prompt('Optional: Final price if different from agreed price (leave blank to keep agreed price):', '') || '';
    }
    try {
      await api('/api/deals', {
        method: 'POST',
        body: JSON.stringify({
          deal_type: 'Dealer Partner Confirms Sale',
          contact_id: contactId,
          phones_out: deviceIds.map(id => ({
            device_id: id,
            ...(finalPriceInr !== '' ? { price_inr: Number(finalPriceInr) } : {}),
            notes: customerNote
          })),
          notes: customerNote,
          idempotency_key: uuid()
        })
      });
      toast(`Marked ${deviceIds.length} phone(s) as Sold (via Dealer Partner).`);
      await Promise.all([refreshContactsCache(), openContactProfile(contactId), loadPeople(), loadHomeDashboard()]);
    } catch (err) { toast(err.message, 'err'); }
  };

  window.dealerRefundCredit = async function (contactId, creditPaise) {
    const amt = prompt(`Refund credit to Dealer Partner (max ₹${creditPaise / 100}):`, String(creditPaise / 100));
    if (!amt) return;
    try {
      await api('/api/deals', {
        method: 'POST',
        body: JSON.stringify({
          deal_type: 'Make Payment',
          contact_id: contactId,
          money_amount_inr: Number(amt),
          account_type: 'Amount to Receive',
          notes: 'Refund excess credit after dealer return',
          idempotency_key: uuid()
        })
      });
      toast('Credit refunded cleanly.');
      await Promise.all([refreshContactsCache(), openContactProfile(contactId), loadPeople(), loadHomeDashboard()]);
    } catch (err) { toast(err.message, 'err'); }
  };

  function renderDealerProfilePane(d) {
    lastDealerProfileData = d;
    const c = d.contact;
    const ds = d.dealer_summary || {};
    const b = d.balances;
    const held = d.devices_with_dealer || [];
    const sold = d.dealer_sold_devices || [];
    const returns = d.returns || [];
    const pays = d.payments || [];
    const txs = d.transactions || [];

    const topHeadline = ds.i_owe_credit_paise > 0
      ? `<div style="font-size:1.45rem;font-weight:800;color:var(--warn);">I owe him ${formatInr(ds.i_owe_credit_paise)} (credit)</div>
         <div style="display:flex;gap:8px;margin-top:6px;">
           <button class="btn btn-sm btn-primary" onclick="dealerRefundCredit('${escapeHtml(c.contact_id)}', ${ds.i_owe_credit_paise})">Refund Credit</button>
           <button class="btn btn-sm" onclick="toast('Credit kept for next handover.')">Keep for Next Handover</button>
         </div>`
      : ds.he_owes_paise > 0
        ? `<div style="font-size:1.55rem;font-weight:800;color:var(--accent);">He owes me ${formatInr(ds.he_owes_paise)}</div>`
        : `<div style="font-size:1.45rem;font-weight:800;">Settled · ₹0</div>`;

    let tabHtml = '';
    if (activeDealerTab === 'with_him') {
      tabHtml = `
        <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px;align-items:center;">
          <input id="dlrScanReturnInp" class="inp mono" style="flex:1;min-width:180px;" placeholder="Scan IMEI to take back..." onkeydown="if(event.key==='Enter')dealerScanTakeBack('${escapeHtml(c.contact_id)}')">
          <button class="btn btn-sm" onclick="dealerScanTakeBack('${escapeHtml(c.contact_id)}')">Take Back IMEI</button>
          <button class="btn btn-sm btn-primary" onclick="dealerQuickMarkSold('${escapeHtml(c.contact_id)}', getSelectedDealerDeviceIds())">Mark Sold (Selected)</button>
          <button class="btn btn-sm btn-danger" onclick="dealerQuickReturn('${escapeHtml(c.contact_id)}', getSelectedDealerDeviceIds())">Not sold, take back (Selected)</button>
        </div>
        <div class="table-wrap" style="max-height:260px;">
          <table>
            <thead><tr><th></th><th>Phone &amp; IMEI</th><th>Agreed</th><th>Given / Held</th><th>Actions</th></tr></thead>
            <tbody>
              ${held.map(dv => `
                <tr style="${dv.is_overdue_hold ? 'background:var(--warn-soft);' : ''}">
                  <td><input type="checkbox" class="dlr-chk" value="${escapeHtml(dv.device_id)}"></td>
                  <td><strong>${escapeHtml(dv.brand || 'Phone')} ${escapeHtml(dv.model || '')}</strong><div class="mono muted" style="font-size:0.74rem;">${escapeHtml(dv.imei_1 || dv.internal_code)}</div></td>
                  <td><strong>${formatInr(dv.agreed_price_paise)}</strong></td>
                  <td>${escapeHtml(dv.handover_date || '')} · <span class="badge ${dv.is_overdue_hold ? 'badge-red' : ''}">${dv.days_held}d</span></td>
                  <td style="white-space:nowrap;">
                    <button class="btn btn-sm btn-primary" onclick="dealerQuickMarkSold('${escapeHtml(c.contact_id)}',['${escapeHtml(dv.device_id)}'])">Mark Sold</button>
                    <button class="btn btn-sm btn-danger" onclick="dealerQuickReturn('${escapeHtml(c.contact_id)}',['${escapeHtml(dv.device_id)}'])">Not sold, take back</button>
                  </td>
                </tr>
              `).join('') || '<tr><td colspan="5" class="muted">No phones currently with this Dealer Partner.</td></tr>'}
            </tbody>
          </table>
        </div>
      `;
    } else if (activeDealerTab === 'sold') {
      tabHtml = `
        <div class="table-wrap" style="max-height:260px;">
          <table>
            <thead><tr><th>Phone &amp; IMEI</th><th>Status</th><th>Price</th><th>Action</th></tr></thead>
            <tbody>
              ${sold.map(dv => `
                <tr>
                  <td><strong>${escapeHtml(dv.brand || 'Phone')} ${escapeHtml(dv.model || '')}</strong><div class="mono muted" style="font-size:0.74rem;">${escapeHtml(dv.imei_1 || dv.internal_code)}</div></td>
                  <td><span class="badge badge-green">Sold (via ${escapeHtml(c.name)})</span></td>
                  <td>${formatInr(dv.last_sale_price_paise || 0)}</td>
                  <td><button class="btn btn-sm btn-danger" onclick="dealerQuickReturn('${escapeHtml(c.contact_id)}',['${escapeHtml(dv.device_id)}'])">Return after sale</button></td>
                </tr>
              `).join('') || '<tr><td colspan="4" class="muted">No phones marked sold yet.</td></tr>'}
            </tbody>
          </table>
        </div>
      `;
    } else if (activeDealerTab === 'returned') {
      tabHtml = `
        <div class="table-wrap" style="max-height:260px;">
          <table>
            <thead><tr><th>Ref</th><th>Date</th><th>Phone</th><th>Reversed</th></tr></thead>
            <tbody>
              ${returns.map(r => `<tr><td class="mono">${escapeHtml(r.transaction_reference)}</td><td>${escapeHtml(r.transaction_date)}</td><td>${escapeHtml(r.brand || '')} ${escapeHtml(r.model || '')} (${escapeHtml(r.imei_1 || '')})</td><td>${formatInr(r.item_price_paise)}</td></tr>`).join('') || '<tr><td colspan="4" class="muted">No returns recorded.</td></tr>'}
            </tbody>
          </table>
        </div>
      `;
    } else if (activeDealerTab === 'payments') {
      tabHtml = `
        <div class="table-wrap" style="max-height:260px;">
          <table>
            <thead><tr><th>Date</th><th>Direction</th><th>Mode</th><th>Amount</th></tr></thead>
            <tbody>
              ${pays.map(p => `<tr><td>${escapeHtml(p.payment_date)}</td><td>${p.payment_direction === 'IN' ? 'Received' : 'Paid/Refund'}</td><td>${escapeHtml(p.payment_mode)}</td><td><strong>${formatInr(p.amount_paise)}</strong></td></tr>`).join('') || '<tr><td colspan="4" class="muted">No payments yet.</td></tr>'}
            </tbody>
          </table>
        </div>
      `;
    } else {
      tabHtml = `
        <div class="table-wrap" style="max-height:260px;">
          <table>
            <thead><tr><th>Ref</th><th>Type</th><th>Date</th><th>Net</th></tr></thead>
            <tbody>
              ${txs.map(t => `<tr class="clickable" onclick="openBillModal('${escapeHtml(t.transaction_id)}')"><td class="mono">${escapeHtml(t.transaction_reference)}</td><td>${escapeHtml(t.transaction_type)}${t.status === 'cancelled' ? ' (Cancelled)' : ''}</td><td>${escapeHtml(t.transaction_date)}</td><td>${formatInr(Math.abs(t.totals?.net_paise || 0))}</td></tr>`).join('') || '<tr><td colspan="4" class="muted">No transactions.</td></tr>'}
            </tbody>
          </table>
        </div>
      `;
    }

    document.getElementById('personDetailPane').innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;margin-bottom:10px;flex-wrap:wrap;">
        <div>
          <h2 style="margin:0;">${escapeHtml(c.name)}</h2>
          <div class="muted">${escapeHtml(c.roles.join(' · '))} · ${escapeHtml(c.phone_number || 'No phone')}</div>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          <button class="btn btn-sm btn-primary" onclick="openNewDeal('Give to Dealer Partner','${escapeHtml(c.contact_id)}')">Give Phones</button>
          <button class="btn btn-sm" onclick="openNewDeal('Receive Payment','${escapeHtml(c.contact_id)}')">Receive Payment</button>
          <button class="btn btn-sm" onclick="shareContactWhatsApp('${escapeHtml(c.contact_id)}')">Share Statement</button>
          <button class="btn btn-sm" onclick="openEditContactModal('${escapeHtml(c.contact_id)}')">Edit</button>
          <button class="btn btn-sm btn-danger owner-only" onclick="deleteContactAction('${escapeHtml(c.contact_id)}')">Delete</button>
        </div>
      </div>

      <div class="card" style="background:var(--surface-2);margin-bottom:12px;">
        ${topHeadline}
        <div class="muted" style="font-size:0.82rem;margin-top:6px;">
          Still with him (unsold): <strong>${ds.still_with_him_count || 0} phones, ${formatInr(ds.still_with_him_paise || 0)}</strong>
          · Sold by him, unpaid: <strong>${formatInr(ds.sold_unpaid_paise || 0)}</strong>
          (Payments received: ${formatInr(ds.payments_received_paise || 0)})
        </div>
        ${b.amount_to_pay_paise > 0 ? `<div style="margin-top:6px;"><span class="badge badge-amber">Amount to Pay: ${formatInr(b.amount_to_pay_paise)}</span></div>` : ''}
      </div>

      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px;">
        <button class="btn btn-sm ${activeDealerTab === 'with_him' ? 'btn-primary' : ''}" onclick="switchDealerTab('with_him')">With him (${held.length})</button>
        <button class="btn btn-sm ${activeDealerTab === 'sold' ? 'btn-primary' : ''}" onclick="switchDealerTab('sold')">Sold (${sold.length})</button>
        <button class="btn btn-sm ${activeDealerTab === 'returned' ? 'btn-primary' : ''}" onclick="switchDealerTab('returned')">Returned (${returns.length})</button>
        <button class="btn btn-sm ${activeDealerTab === 'payments' ? 'btn-primary' : ''}" onclick="switchDealerTab('payments')">Payments (${pays.length})</button>
        <button class="btn btn-sm ${activeDealerTab === 'statement' ? 'btn-primary' : ''}" onclick="switchDealerTab('statement')">Statement (${txs.length})</button>
      </div>

      ${tabHtml}
    `;
  }

  window.openContactProfile = async function (contactId) {
    activeContactId = contactId;
    const d = await api(`/api/contacts/${contactId}`);
    const c = d.contact;
    const b = d.balances;
    const isVendor = c.roles.includes('Vendor');
    const isDealer = c.roles.includes('Dealer Partner');
    const isCust = c.roles.includes('Customer');

    if (isDealer) {
      renderDealerProfilePane(d);
      return;
    }

    document.getElementById('personDetailPane').innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;margin-bottom:10px;">
        <div>
          <h2 style="margin:0;">${escapeHtml(c.name)}</h2>
          <div class="muted">${escapeHtml(c.roles.join(' · '))} · ${escapeHtml(c.phone_number || 'No phone')} · ${escapeHtml(c.city || '')}</div>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          <button class="btn btn-sm btn-primary" onclick="openNewDeal('Receive Payment','${escapeHtml(c.contact_id)}')">Receive Payment</button>
          <button class="btn btn-sm" onclick="openNewDeal('Make Payment','${escapeHtml(c.contact_id)}')">Make Payment</button>
          <button class="btn btn-sm" onclick="shareContactWhatsApp('${escapeHtml(c.contact_id)}')">WhatsApp</button>
          <button class="btn btn-sm" onclick="openEditContactModal('${escapeHtml(c.contact_id)}')">Edit</button>
          ${!c.is_system ? `<button class="btn btn-sm btn-danger owner-only" onclick="deleteContactAction('${escapeHtml(c.contact_id)}')">Delete</button>` : ''}
        </div>
      </div>

      <div class="kpi-grid" style="grid-template-columns:1fr 1fr;margin-bottom:10px;">
        <div class="kpi-card">
          <div class="kpi-label">Amount to Receive</div>
          <div class="kpi-val" style="color:var(--accent);font-size:1.15rem;">${formatInr(b.amount_to_receive_paise)}</div>
          ${b.receive_credit_paise > 0 ? `<div class="kpi-sub" style="color:var(--warn);font-weight:700;">I owe them ${formatInr(b.receive_credit_paise)} (credit to settle/refund)</div>` : ''}
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Amount to Pay</div>
          <div class="kpi-val" style="color:var(--warn);font-size:1.15rem;">${formatInr(b.amount_to_pay_paise)}</div>
          ${b.pay_credit_paise > 0 ? `<div class="kpi-sub" style="color:var(--accent);font-weight:700;">Vendor credit: ${formatInr(b.pay_credit_paise)}</div>` : ''}
        </div>
      </div>

      ${(b.amount_to_receive_paise > 0 && b.amount_to_pay_paise > 0) ? `
        <div style="margin-bottom:10px;">
          <button class="btn btn-sm" onclick="settleAccountsAction('${escapeHtml(c.contact_id)}', ${Math.min(b.amount_to_receive_paise, b.amount_to_pay_paise)})">
            Settle against each other (up to ${formatInr(Math.min(b.amount_to_receive_paise, b.amount_to_pay_paise))})
          </button>
        </div>
      ` : ''}

      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px;">
        ${isVendor ? `<button class="btn btn-sm" onclick="openNewDeal('Add Stock (Vendor)','${escapeHtml(c.contact_id)}')">Add Stock</button>` : ''}
        ${isDealer ? `<button class="btn btn-sm" onclick="openNewDeal('Give to Dealer Partner','${escapeHtml(c.contact_id)}')">Give Phones</button>` : ''}
        ${isDealer ? `<button class="btn btn-sm" onclick="openNewDeal('Dealer Partner Confirms Sale','${escapeHtml(c.contact_id)}')">Confirm Sale</button>` : ''}
        ${isDealer ? `<button class="btn btn-sm" onclick="openNewDeal('Dealer Partner Returns','${escapeHtml(c.contact_id)}')">Dealer Partner Return</button>` : ''}
        ${isCust ? `<button class="btn btn-sm btn-primary" onclick="openCustomerBilling('${escapeHtml(c.contact_id)}')">Customer Billing</button>` : ''}
        ${isCust ? `<button class="btn btn-sm" onclick="openNewDeal('Exchange','${escapeHtml(c.contact_id)}')">Exchange</button>` : ''}
      </div>

      ${isDealer ? `<h4>Phones Currently With Dealer Partner (${d.devices_with_dealer.length})</h4>` + (d.devices_with_dealer.map(dv => `<div style="font-size:0.82rem;padding:4px 0;border-bottom:1px solid var(--border);">${escapeHtml(dv.brand || 'Phone')} ${escapeHtml(dv.model || '')} (<span class="mono">${escapeHtml(dv.imei_1 || dv.internal_code)}</span>) · ${formatInr(dv.last_sale_price_paise)} · ${dv.days_held}d</div>`).join('') || '<div class="muted">None</div>') : ''}

      ${isVendor ? `<h4 style="margin-top:10px;">Phones Bought from Vendor (${d.vendor_devices.length} · Return/Defect rate: ${d.vendor_return_rate_pct}%)</h4>` + (d.vendor_devices.slice(0, 10).map(dv => `<div style="font-size:0.82rem;padding:4px 0;border-bottom:1px solid var(--border);">${escapeHtml(dv.brand || 'Phone')} ${escapeHtml(dv.model || '')} · <span class="badge">${escapeHtml(dv.current_status)}</span></div>`).join('') || '<div class="muted">None</div>') : ''}

      <h4 style="margin-top:12px;">Bills &amp; Transactions (${d.transactions.length})</h4>
      <div class="table-wrap" style="max-height:200px;">
        <table>
          <thead><tr><th>Ref</th><th>Type</th><th>Date</th><th>Net</th></tr></thead>
          <tbody>${d.transactions.map(t => `<tr class="clickable" onclick="openBillModal('${escapeHtml(t.transaction_id)}')"><td class="mono">${escapeHtml(t.transaction_reference)}</td><td>${escapeHtml(t.transaction_type)}${t.status === 'cancelled' ? ' (Cancelled)' : ''}</td><td>${escapeHtml(t.transaction_date)}</td><td>${formatInr(txDisplayAmountPaise(t))}</td></tr>`).join('') || '<tr><td colspan="4" class="muted">None</td></tr>'}</tbody>
        </table>
      </div>
    `;
  };

  window.settleAccountsAction = async function (contactId, maxPaise) {
    const amtStr = prompt(`Enter amount in ₹ to offset between Amount to Receive and Amount to Pay (max ₹${maxPaise / 100}):`, String(maxPaise / 100));
    if (!amtStr) return;
    const reason = prompt('Reason for mutual settlement:', 'Settle Amount to Receive against Amount to Pay');
    if (!reason) return;
    try {
      await api(`/api/contacts/${contactId}/settle-accounts`, { method: 'POST', body: JSON.stringify({ amount_inr: amtStr, reason, idempotency_key: uuid() }) });
      toast('Accounts settled cleanly.');
      openContactProfile(contactId);
      loadPeople();
    } catch (err) { toast(err.message, 'err'); }
  };

  window.openEditContactModal = async function (contactId) {
    const { contact: c } = await api(`/api/contacts/${contactId}`);
    openModal(`
      <div class="modal-head"><h3>Edit Contact · ${escapeHtml(c.name)}</h3><button class="btn btn-sm" onclick="closeModal()">Close</button></div>
      <div class="form-grid" style="margin-bottom:10px;">
        <div><label class="lbl">Name *</label><input id="ecName" class="inp" value="${escapeHtml(c.name)}"></div>
        <div><label class="lbl">Phone</label><input id="ecPhone" class="inp" value="${escapeHtml(c.phone_number || '')}"></div>
        <div><label class="lbl">City</label><input id="ecCity" class="inp" value="${escapeHtml(c.city || '')}"></div>
        <div><label class="lbl">Address</label><input id="ecAddr" class="inp" value="${escapeHtml(c.address || '')}"></div>
        <div><label class="lbl">Credit Limit (₹)</label><input id="ecLimit" type="number" class="inp" value="${(c.credit_limit_paise || 0) / 100}"></div>
        <div><label class="lbl">Due Days</label><input id="ecDue" type="number" class="inp" value="${c.due_days || 0}"></div>
      </div>
      <label class="lbl">Roles</label>
      <div style="display:flex;gap:14px;margin-bottom:12px;">
        <label><input type="checkbox" class="ecRole" value="Customer" ${c.roles.includes('Customer') ? 'checked' : ''}> Customer</label>
        <label><input type="checkbox" class="ecRole" value="Vendor" ${c.roles.includes('Vendor') ? 'checked' : ''}> Vendor</label>
        <label><input type="checkbox" class="ecRole" value="Dealer Partner" ${c.roles.includes('Dealer Partner') ? 'checked' : ''}> Dealer Partner</label>
      </div>
      <button class="btn btn-primary" style="width:100%;" onclick="submitEditContact('${escapeHtml(c.contact_id)}')">Save Contact Changes</button>
    `);
  };

  window.submitEditContact = async function (contactId) {
    const roles = [...document.querySelectorAll('.ecRole:checked')].map(el => el.value);
    if (roles.length === 0) { toast('Select at least one role.', 'err'); return; }
    try {
      await api(`/api/contacts/${contactId}`, {
        method: 'PUT',
        body: JSON.stringify({
          name: document.getElementById('ecName').value,
          phone_number: document.getElementById('ecPhone').value,
          city: document.getElementById('ecCity').value,
          address: document.getElementById('ecAddr').value,
          credit_limit_inr: document.getElementById('ecLimit').value,
          due_days: document.getElementById('ecDue').value,
          roles
        })
      });
      toast('Contact updated.');
      window.closeModal();
      await refreshContactsCache();
      await Promise.all([loadPeople(), openContactProfile(contactId)]);
    } catch (err) { toast(err.message, 'err'); }
  };

  window.deleteContactAction = async function (contactId) {
    if (!confirm('Delete this contact / vendor? (Only allowed if balance is ₹0 and no phones held.)')) return;
    try {
      await api(`/api/contacts/${contactId}`, { method: 'DELETE' });
      toast('Contact deleted.', 'warn');
      activeContactId = null;
      document.getElementById('personDetailPane').innerHTML = '<div class="muted">Select a person or business on the left.</div>';
      await Promise.all([refreshContactsCache(), loadPeople()]);
    } catch (err) { toast(err.message, 'err'); }
  };

  window.shareContactWhatsApp = async function (contactId) {
    const d = await api(`/api/contacts/${contactId}/whatsapp-statement`);
    window.open(d.whatsapp_link, '_blank');
  };

  let newContactTargetSelect = 'ndContactSelect';
  window.openNewContactModal = function (fromDeal = false, defaultRole = 'Customer', targetSelectId = 'ndContactSelect') {
    newContactTargetSelect = targetSelectId || 'ndContactSelect';
    openModal(`
      <div class="modal-head"><h3>Add Contact</h3><button class="btn btn-sm" onclick="closeModal()">Close</button></div>
      <div class="form-grid" style="margin-bottom:8px;">
        <div><label class="lbl">Name *</label><input id="ncName" class="inp" oninput="checkDupContact()"></div>
        <div><label class="lbl">Phone</label><input id="ncPhone" class="inp" oninput="checkDupContact()"></div>
        <div><label class="lbl">City</label><input id="ncCity" class="inp"></div>
        <div><label class="lbl">Address</label><input id="ncAddr" class="inp"></div>
        <div><label class="lbl">Credit Limit (₹)</label><input id="ncLimit" type="number" class="inp" value="0"></div>
        <div><label class="lbl">Due Days</label><input id="ncDue" type="number" class="inp" value="0"></div>
      </div>
      <div id="ncDupWarn" class="hidden" style="padding:8px;border-radius:8px;background:var(--warn-soft);margin-bottom:8px;font-size:0.82rem;"></div>
      <label class="lbl">Roles (select one or more)</label>
      <div style="display:flex;gap:14px;margin-bottom:12px;">
        <label><input type="checkbox" class="ncRole" value="Customer" ${defaultRole === 'Customer' ? 'checked' : ''}> Customer</label>
        <label><input type="checkbox" class="ncRole" value="Vendor"> Vendor</label>
        <label><input type="checkbox" class="ncRole" value="Dealer Partner"> Dealer Partner</label>
      </div>
      <button class="btn btn-primary" style="width:100%;" onclick="submitNewContact(${Boolean(fromDeal)})">Save Contact</button>
    `);
  };

  window.checkDupContact = async function () {
    const name = document.getElementById('ncName').value.trim();
    const phone = document.getElementById('ncPhone').value.trim();
    const box = document.getElementById('ncDupWarn');
    if (name.length < 2 && phone.length < 4) { box.classList.add('hidden'); return; }
    const d = await api(`/api/contacts/check-duplicate?name=${encodeURIComponent(name)}&phone=${encodeURIComponent(phone)}`);
    if (d.matches.length === 0) { box.classList.add('hidden'); return; }
    box.classList.remove('hidden');
    box.innerHTML = '<strong>Existing match found:</strong> ' + d.matches.map(m => `<button class="btn btn-sm" onclick="useExistingContact('${escapeHtml(m.contact_id)}')">Use existing: ${escapeHtml(m.name)} (${escapeHtml(m.phone_number)})</button>`).join(' ');
  };

  window.useExistingContact = function (cid) {
    window.closeModal();
    if (currentView === 'view-customer-billing') {
      document.getElementById('cbContactSelect').value = cid;
      window.onCbContactChanged();
    } else if (currentView === 'view-new-deal') {
      document.getElementById('ndContactSelect').value = cid;
      window.onDealContactChanged();
    } else {
      window.showView('view-people');
      openContactProfile(cid);
    }
  };

  window.submitNewContact = async function (fromDeal) {
    const roles = [...document.querySelectorAll('.ncRole:checked')].map(c => c.value);
    try {
      const res = await api('/api/contacts', {
        method: 'POST',
        body: JSON.stringify({
          name: document.getElementById('ncName').value,
          phone_number: document.getElementById('ncPhone').value,
          city: document.getElementById('ncCity').value,
          address: document.getElementById('ncAddr').value,
          credit_limit_inr: document.getElementById('ncLimit').value || 0,
          due_days: document.getElementById('ncDue').value || 0,
          roles
        })
      });
      toast('Contact saved.');
      window.closeModal();
      await refreshContactsCache();
      if (fromDeal) {
        const target = document.getElementById(newContactTargetSelect) || document.getElementById('ndContactSelect');
        if (target) target.value = res.contact.contact_id;
        if (newContactTargetSelect === 'cbContactSelect') window.onCbContactChanged();
        else window.onDealContactChanged();
      } else if (currentView === 'view-people') {
        loadPeople();
      }
    } catch (err) { toast(err.message, 'err'); }
  };

  // ==========================================
  // STOCK, COMPLETE LATER, SEARCH, DETAIL, QUALITY, TRACE, WHATSAPP
  // ==========================================
  window.loadStockList = async function (filter) {
    currentStockFilter = filter;
    document.querySelectorAll('#view-stock .toolbar .seg-bar .btn').forEach(b => {
      const oc = b.getAttribute('onclick') || '';
      b.classList.toggle('btn-primary', oc.includes(`'${filter}'`));
    });
    const url = filter === 'INCOMPLETE'
      ? '/api/devices/incomplete'
      : `/api/devices?status=${encodeURIComponent(filter)}&limit=150`;
    const data = await api(url);
    document.getElementById('stockTableBody').innerHTML = data.devices.map(d => `
      <tr class="clickable" onclick="openDeviceDetailInPane('${escapeHtml(d.device_id)}','stockDetailPane')">
        <td class="mono">${escapeHtml(d.imei_1 || d.internal_code)}${!d.details_complete ? ' <span class="badge badge-amber">Draft</span>' : ''}</td>
        <td><strong>${escapeHtml(d.brand || 'Unknown')} ${escapeHtml(d.model || '')}</strong> <span class="muted">${escapeHtml(d.storage || '')}</span></td>
        <td><span class="badge">${escapeHtml(d.current_status)}</span></td>
        <td>${d.current_holder_name ? escapeHtml(d.current_holder_name) : (d.original_vendor_name ? `<span class="owner-only">${escapeHtml(d.original_vendor_name)}</span>` : '-')}</td>
        <td class="num cost-sensitive">${d.purchase_cost_paise != null ? formatInr(d.purchase_cost_paise) : '-'}</td>
      </tr>
    `).join('') || '<tr><td colspan="5" class="muted">No phones in this list.</td></tr>';
  };

  window.debouncedSearch = function () {
    if (searchDebounce) clearTimeout(searchDebounce);
    searchDebounce = setTimeout(window.runSearch, 180);
  };

  window.runSearch = async function () {
    const q = document.getElementById('searchMainInput').value.trim();
    const d = await api(`/api/search?q=${encodeURIComponent(q)}&limit=100`);
    document.getElementById('searchDevicesBody').innerHTML = d.devices.map(x => `
      <tr class="clickable" onclick="openDeviceDetailInPane('${escapeHtml(x.device_id)}','searchDetailPane')">
        <td class="mono">${escapeHtml(x.imei_1 || x.internal_code)}</td>
        <td><strong>${escapeHtml(x.brand || 'Draft')} ${escapeHtml(x.model || '')}</strong></td>
        <td><span class="badge">${escapeHtml(x.current_status)}</span></td>
        <td>${escapeHtml(x.current_holder_name || '-')}</td>
        <td>${formatInr(x.last_sale_price_paise ?? x.expected_price_paise ?? x.purchase_cost_paise ?? 0)}</td>
      </tr>
    `).join('') || '<tr><td colspan="5" class="muted">No phones found.</td></tr>';

    const extra = document.getElementById('searchExtraPane');
    const cHtml = (d.contacts || []).map(c => `<div style="padding:4px 0;cursor:pointer;" onclick="showView('view-people');setTimeout(()=>openContactProfile('${escapeHtml(c.contact_id)}'),80)"><strong>${escapeHtml(c.name)}</strong> (${escapeHtml(c.roles.join(', '))}) · Rec ${formatInr(c.amount_to_receive_paise)} · Pay ${formatInr(c.amount_to_pay_paise)}</div>`).join('');
    const bHtml = (d.bills || []).map(b => `<div style="padding:4px 0;cursor:pointer;" onclick="openBillModal('${escapeHtml(b.transaction_id)}')"><span class="mono">${escapeHtml(b.transaction_reference)}</span> · ${escapeHtml(b.transaction_type)} · ${escapeHtml(b.contact_name || '')}</div>`).join('');
    extra.innerHTML = (cHtml || bHtml) ? `${cHtml ? '<strong>Contacts:</strong>' + cHtml : ''}${bHtml ? '<strong style="display:block;margin-top:8px;">Bills:</strong>' + bHtml : ''}` : '<span class="muted">Type IMEI, last 4–6 digits, contact, or bill # to filter.</span>';
  };

  window.openDeviceDetailInPane = async function (deviceId, paneId) {
    const res = await api(`/api/devices/${deviceId}`);
    const d = res.device;
    const statusLabel = d.sold_via_dealer_name ? `Sold (via ${d.sold_via_dealer_name})` : d.current_status;
    document.getElementById(paneId).innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;margin-bottom:10px;">
        <div>
          <h2 style="margin:0;">${escapeHtml(d.brand || 'Incomplete Draft')} ${escapeHtml(d.model || '')}</h2>
          <div class="mono muted">${escapeHtml(d.imei_1 || 'No IMEI')} · ${escapeHtml(d.internal_code)}</div>
          <div class="muted">${escapeHtml(d.storage || '')} ${escapeHtml(d.colour || '')} · ${escapeHtml(d.condition || '')} · ${d.days_in_stock}d</div>
        </div>
        <span class="badge badge-green">${escapeHtml(statusLabel)}</span>
      </div>
      <div class="kpi-grid" style="grid-template-columns:repeat(3,1fr);margin-bottom:10px;">
        <div class="kpi-card owner-only"><div class="kpi-label">Vendor</div><div style="font-weight:700;">${escapeHtml(d.original_vendor_name || 'Unknown')}</div></div>
        <div class="kpi-card cost-sensitive"><div class="kpi-label">Purchase Cost</div><div style="font-weight:700;">${d.purchase_cost_paise != null ? formatInr(d.purchase_cost_paise) : '-'}</div></div>
        <div class="kpi-card cost-sensitive"><div class="kpi-label">Sale / Profit</div><div style="font-weight:700;">${d.last_sale_price_paise != null ? formatInr(d.last_sale_price_paise) : '-'} ${d.profit_paise != null ? '(' + formatInr(d.profit_paise) + ')' : ''}</div></div>
      </div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px;">
        <button class="btn btn-sm btn-primary" onclick="openEditDeviceModal('${escapeHtml(d.device_id)}')">Edit / Complete Details</button>
        <button class="btn btn-sm" onclick="openQualityCardModal('${escapeHtml(d.device_id)}')">Quality Card</button>
        <button class="btn btn-sm" onclick="openTraceDossierModal('${escapeHtml(d.device_id)}')">Trace Dossier</button>
        ${d.current_status === 'In Stock' ? `<button class="btn btn-sm" onclick="shareSingleDeviceWhatsApp('${escapeHtml(d.device_id)}')">WhatsApp</button>` : ''}
        <button class="btn btn-sm btn-danger owner-only" onclick="deleteDeviceAction('${escapeHtml(d.device_id)}')">Delete Phone</button>
      </div>
      <h4>Complete Phone History</h4>
      <div class="timeline">
        ${res.history.map(h => {
      const isVendorEvt = (h.event_type || '').toLowerCase().includes('vendor');
      const contactSpan = h.related_contact_name
        ? (isVendorEvt ? `<span class="owner-only">· ${escapeHtml(h.related_contact_name)}</span>` : `· ${escapeHtml(h.related_contact_name)}`)
        : '';
      return `
          <div class="timeline-item">
            <div><strong>${escapeHtml(h.event_type)}</strong> ${contactSpan} <span class="badge">${escapeHtml(h.new_status || '')}</span></div>
            <div class="muted" style="font-size:0.78rem;">${escapeHtml(h.event_date)} ${h.notes ? '· ' + escapeHtml(h.notes) : ''}</div>
          </div>
        `;
    }).join('')}
      </div>
    `;
  };

  window.openEditDeviceModal = async function (deviceId) {
    const { device: d } = await api(`/api/devices/${deviceId}`);
    const vendors = allContacts.filter(c => !c.is_system && (c.roles.includes('Vendor') || c.roles.length === 0));
    openModal(`
      <div class="modal-head"><h3>Edit / Complete Phone (${escapeHtml(d.internal_code)})</h3><button class="btn btn-sm" onclick="closeModal()">Close</button></div>
      <div class="form-grid" style="margin-bottom:12px;">
        <div><label class="lbl">IMEI 1</label><input id="edImei1" class="inp mono" maxlength="15" value="${escapeHtml(d.imei_1 || '')}"></div>
        <div><label class="lbl">IMEI 2</label><input id="edImei2" class="inp mono" maxlength="15" value="${escapeHtml(d.imei_2 || '')}"></div>
        <div><label class="lbl">Brand</label><input id="edBrand" class="inp" value="${escapeHtml(d.brand || '')}"></div>
        <div><label class="lbl">Model</label><input id="edModel" class="inp" value="${escapeHtml(d.model || '')}"></div>
        <div><label class="lbl">Storage</label><input id="edStorage" class="inp" value="${escapeHtml(d.storage || '')}"></div>
        <div><label class="lbl">Colour</label><input id="edColour" class="inp" value="${escapeHtml(d.colour || '')}"></div>
        <div><label class="lbl">Condition</label><select id="edCondition" class="inp"><option value="">(Optional)</option><option value="New" ${d.condition === 'New' ? 'selected' : ''}>New</option><option value="Like New" ${d.condition === 'Like New' ? 'selected' : ''}>Like New</option><option value="Good" ${d.condition === 'Good' ? 'selected' : ''}>Good</option><option value="Fair" ${d.condition === 'Fair' ? 'selected' : ''}>Fair</option><option value="Faulty" ${d.condition === 'Faulty' ? 'selected' : ''}>Faulty</option></select></div>
        <div><label class="lbl">Battery Health %</label><input id="edBattery" type="number" class="inp" value="${d.battery_health != null ? d.battery_health : ''}"></div>
        <div><label class="lbl">Grade</label><input id="edGrade" class="inp" value="${escapeHtml(d.grade || '')}"></div>
        <div><label class="lbl">Lock Status</label><input id="edLock" class="inp" value="${escapeHtml(d.lock_status || '')}"></div>
        <div><label class="lbl">Accessories</label><input id="edAcc" class="inp" value="${escapeHtml(d.accessories || '')}"></div>
        <div class="owner-only"><label class="lbl">Vendor</label><select id="edVendor" class="inp"><option value="">-- Unknown / None --</option>${vendors.map(v => `<option value="${escapeHtml(v.contact_id)}" ${d.original_vendor_id === v.contact_id ? 'selected' : ''}>${escapeHtml(v.name)}</option>`).join('')}</select></div>
        <div class="cost-sensitive"><label class="lbl">Purchase Cost (₹)</label><input id="edCost" type="number" class="inp" value="${d.purchase_cost_paise != null ? d.purchase_cost_paise / 100 : ''}"></div>
        <div><label class="lbl">Expected Sell Price (₹)</label><input id="edExpected" type="number" class="inp" value="${d.expected_price_paise != null ? d.expected_price_paise / 100 : ''}"></div>
        <div><label class="lbl">Last Sale / Agreed Price (₹)</label><input id="edLastSale" type="number" class="inp" value="${d.last_sale_price_paise != null ? d.last_sale_price_paise / 100 : ''}"></div>
        <div><label class="lbl">Location</label><input id="edLocation" class="inp" value="${escapeHtml(d.shop_location || '')}"></div>
        <div style="grid-column:1 / -1;"><label class="lbl">Known Defects</label><input id="edDefects" class="inp" value="${escapeHtml(d.known_defects || '')}"></div>
        <div style="grid-column:1 / -1;"><label class="lbl">Notes</label><input id="edNotes" class="inp" value="${escapeHtml(d.notes || '')}"></div>
      </div>
      <button class="btn btn-primary" style="width:100%;" onclick="submitEditDevice('${escapeHtml(d.device_id)}')">Save Phone Details</button>
    `);
  };

  window.submitEditDevice = async function (deviceId) {
    try {
      await api(`/api/devices/${deviceId}`, {
        method: 'PUT',
        body: JSON.stringify({
          imei_1: document.getElementById('edImei1').value,
          imei_2: document.getElementById('edImei2').value,
          brand: document.getElementById('edBrand').value,
          model: document.getElementById('edModel').value,
          storage: document.getElementById('edStorage').value,
          colour: document.getElementById('edColour').value,
          condition: document.getElementById('edCondition').value || null,
          battery_health: document.getElementById('edBattery').value || null,
          grade: document.getElementById('edGrade').value,
          lock_status: document.getElementById('edLock').value,
          accessories: document.getElementById('edAcc').value,
          original_vendor_id: document.getElementById('edVendor').value || null,
          ...(document.getElementById('edCost') && !isStaffMode() ? { purchase_cost_inr: document.getElementById('edCost').value } : {}),
          expected_price_inr: document.getElementById('edExpected').value,
          last_sale_price_inr: document.getElementById('edLastSale').value,
          shop_location: document.getElementById('edLocation').value,
          known_defects: document.getElementById('edDefects').value,
          notes: document.getElementById('edNotes').value
        })
      });
      toast('Phone updated.');
      window.closeModal();
      if (currentView === 'view-stock') { loadStockList(currentStockFilter); openDeviceDetailInPane(deviceId, 'stockDetailPane'); }
      if (currentView === 'view-home') loadHomeDashboard();
      if (currentView === 'view-search') runSearch();
    } catch (err) { toast(err.message, 'err'); }
  };

  window.deleteDeviceAction = async function (deviceId) {
    if (!confirm('Delete this phone from stock?')) return;
    try {
      await api(`/api/devices/${deviceId}`, { method: 'DELETE' });
      toast('Phone deleted from stock.', 'warn');
      if (currentView === 'view-stock') {
        document.getElementById('stockDetailPane').innerHTML = '<div class="muted">Phone deleted.</div>';
        loadStockList(currentStockFilter);
      }
      if (currentView === 'view-home') loadHomeDashboard();
      if (currentView === 'view-search') runSearch();
    } catch (err) { toast(err.message, 'err'); }
  };

  window.openQualityCardModal = async function (id) {
    const d = await api(`/api/devices/${id}/quality-card`);
    openModal(`
      <div class="modal-head"><h3>Quality Card</h3><div><button class="btn btn-sm btn-primary" onclick="window.print()">Print</button> <button class="btn btn-sm" onclick="closeModal()">Close</button></div></div>
      <div style="border:2px solid #059669;border-radius:12px;padding:18px;background:#fff;color:#0f172a;">
        <div style="display:flex;justify-content:space-between;border-bottom:1px solid #cbd5e1;padding-bottom:8px;margin-bottom:10px;">
          <div><h2 style="margin:0;">${escapeHtml(d.shop_name)}</h2><div style="font-size:0.8rem;">${escapeHtml(d.tagline)}</div></div>
          <span style="background:#ecfdf5;color:#065f46;padding:4px 10px;border-radius:999px;font-weight:800;">TESTED</span>
        </div>
        <h3 style="margin:0 0 6px;">${escapeHtml(d.brand || '')} ${escapeHtml(d.model || '')} (${escapeHtml(d.storage || '')} ${escapeHtml(d.colour || '')})</h3>
        <div class="mono" style="margin-bottom:10px;">IMEI: ${escapeHtml(d.imei_1 || d.internal_code)}</div>
        <div>Condition: <strong>${escapeHtml(d.condition || 'Good')}</strong> ${d.battery_health ? `· Battery: <strong>${d.battery_health}%</strong>` : ''}</div>
        <div style="font-size:0.78rem;color:#475569;border-top:1px solid #e2e8f0;margin-top:12px;padding-top:8px;">${escapeHtml(d.warranty_terms)} · ${escapeHtml(d.shop_phone)}</div>
      </div>
    `);
  };

  window.openTraceDossierModal = async function (id) {
    const { device: d, history } = await api(`/api/devices/${id}/trace-dossier`);
    openModal(`
      <div class="modal-head"><h3>Phone Verification &amp; Trace Dossier</h3><div><button class="btn btn-sm btn-primary" onclick="window.print()">Print</button> <button class="btn btn-sm" onclick="closeModal()">Close</button></div></div>
      <div style="border:1px solid #0f172a;border-radius:10px;padding:16px;background:#fff;color:#0f172a;">
        <strong>${escapeHtml(d.shop_name)}</strong> · ${escapeHtml(d.shop_address)}, ${escapeHtml(d.shop_city)}<hr>
        <div><strong>Phone:</strong> ${escapeHtml(d.brand || '')} ${escapeHtml(d.model || '')} (<span class="mono">${escapeHtml(d.imei_1 || d.internal_code)}</span>)</div>
        <div><strong>Original Vendor:</strong> ${escapeHtml(d.vendor_name || '-')} (${escapeHtml(d.vendor_phone || '-')})</div>
        <div><strong>Current Status:</strong> ${escapeHtml(d.current_status)} ${d.holder_name ? '(' + escapeHtml(d.holder_name) + ')' : ''}</div>
        <ul style="font-size:0.84rem;">${history.map(h => `<li><strong>${escapeHtml(h.event_date)}</strong> — ${escapeHtml(h.event_type)} ${h.related_contact_name ? '(' + escapeHtml(h.related_contact_name) + ')' : ''}</li>`).join('')}</ul>
      </div>
    `);
  };

  window.shareSingleDeviceWhatsApp = async function (deviceId) {
    const data = await api('/api/broadcast/whatsapp');
    const dev = data.devices.find(x => x.device_id === deviceId);
    if (!dev) { toast('Only In Stock phones can be shared.', 'warn'); return; }
    await api('/api/broadcast/track', { method: 'POST', body: JSON.stringify({ share_type: 'SINGLE_DEVICE', device_id: deviceId, summary: dev.imei_1 || dev.internal_code }) });
    window.open(`https://wa.me/?text=${encodeURIComponent(dev.whatsapp_text)}`, '_blank');
  };

  window.openWhatsAppBroadcastModal = async function () {
    const data = await api('/api/broadcast/whatsapp');
    openModal(`
      <div class="modal-head"><h3>WhatsApp Stock Broadcaster</h3><button class="btn btn-sm" onclick="closeModal()">Close</button></div>
      <textarea id="waBroadcastTxt" class="inp" style="height:180px;margin-bottom:10px;">${escapeHtml(data.broadcast_text)}</textarea>
      <div style="display:flex;gap:8px;margin-bottom:12px;">
        <button class="btn btn-primary" onclick="navigator.clipboard.writeText(document.getElementById('waBroadcastTxt').value);toast('Copied!')">Copy Stock List</button>
        <button class="btn" onclick="window.open('https://wa.me/?text='+encodeURIComponent(document.getElementById('waBroadcastTxt').value),'_blank')">Open WhatsApp</button>
      </div>
      <div style="max-height:180px;overflow:auto;">
        ${data.devices.map(d => `<div style="display:flex;justify-content:space-between;padding:6px 0;border-bottom:1px solid var(--border);font-size:0.82rem;"><span>${escapeHtml(d.brand || '')} ${escapeHtml(d.model || '')} (${escapeHtml(d.imei_1 || d.internal_code)}) · ${d.share_count}x sent</span><button class="btn btn-sm" onclick="shareSingleDeviceWhatsApp('${escapeHtml(d.device_id)}')">Send</button></div>`).join('')}
      </div>
    `);
  };

  // ==========================================
  // STOCK-TAKE, REPORTS, HEALTH CHECK, IMPORT, SETTINGS
  // ==========================================
  window.openStockTakeModal = async function () {
    const st = await api('/api/stock-takes', { method: 'POST', body: JSON.stringify({}) });
    activeStockTakeId = st.id;
    await api('/api/scanner/session', { method: 'POST', body: JSON.stringify({ workflow_type: 'STOCK_TAKE', title: st.title }) });
    openModal(`
      <div class="modal-head"><h3>Stock-Take Audit (${escapeHtml(st.title)})</h3><button class="btn btn-sm" onclick="completeStockTake()">Complete &amp; Close</button></div>
      <div style="display:flex;gap:8px;margin-bottom:10px;">
        <input id="stModalInput" class="inp mono" placeholder="Scan shelf IMEI (Phone or Gun)..." onkeydown="if(event.key==='Enter')scanIntoStockTake()">
        <button class="btn btn-primary" onclick="scanIntoStockTake()">Scan</button>
      </div>
      <div id="stModalReport">Expected In Stock: ${st.expected_count}. Start scanning...</div>
    `);
  };

  window.scanIntoStockTake = async function () {
    if (!activeStockTakeId) return;
    const imei = document.getElementById('stModalInput').value.trim();
    if (!imei) return;
    try {
      await api(`/api/stock-takes/${activeStockTakeId}/scan`, { method: 'POST', body: JSON.stringify({ imei }) });
      document.getElementById('stModalInput').value = '';
      const r = await api(`/api/stock-takes/${activeStockTakeId}`);
      document.getElementById('stModalReport').innerHTML = `
        <div>Expected: <strong>${r.summary.expected_count}</strong> · Matched: <strong style="color:var(--accent);">${r.summary.matched_count}</strong> · Missing: <strong style="color:var(--danger);">${r.summary.missing_count}</strong> · Unexpected: <strong style="color:var(--warn);">${r.summary.unexpected_count}</strong></div>
        ${r.missing.length ? `<div style="margin-top:8px;"><strong>Missing (${r.missing.length}):</strong><div class="mono" style="font-size:0.78rem;">${r.missing.map(m => escapeHtml(m.imei_1 || m.internal_code)).join(', ')}</div></div>` : ''}
      `;
    } catch (err) { toast(err.message, 'err'); }
  };

  window.completeStockTake = async function () {
    if (activeStockTakeId) {
      await api(`/api/stock-takes/${activeStockTakeId}/complete`, { method: 'POST' });
      await api('/api/scanner/session', { method: 'DELETE' });
      activeStockTakeId = null;
      toast('Stock-Take completed.');
    }
    window.closeModal();
  };

  let activeReportPeriod = '30d';
  let activeReportKind = 'overview';

  window.setReportPeriod = function (period) {
    activeReportPeriod = period;
    document.querySelectorAll('#repPeriodBar .btn').forEach(b => {
      b.classList.toggle('btn-primary', b.dataset.period === period);
    });
    window.loadReport(activeReportKind);
  };

  window.loadReport = async function (kind) {
    activeReportKind = kind;
    document.querySelectorAll('#view-reports .toolbar .seg-bar .btn').forEach(b => {
      const oc = b.getAttribute('onclick') || '';
      b.classList.toggle('btn-primary', oc.includes(`'${kind}'`));
    });
    const box = document.getElementById('reportContainer');
    if (kind === 'overview') {
      const ov = await api(`/api/reports/overview?period=${encodeURIComponent(activeReportPeriod)}`);
      const k = ov.kpis;
      const maxRev = Math.max(1, ...ov.daily_trend.map(x => x.revenue_paise));
      box.innerHTML = `
        <div class="kpi-grid">
          <div class="kpi-card">
            <div class="kpi-label">Sales Revenue</div>
            <div class="kpi-val">${formatInr(k.revenue_paise)}</div>
            <div class="kpi-sub">${k.units_sold} phone(s) sold</div>
          </div>
          <div class="kpi-card cost-sensitive">
            <div class="kpi-label">Gross Profit</div>
            <div class="kpi-val" style="color:var(--accent);">${formatInr(k.profit_paise)}</div>
            <div class="kpi-sub">Margin: ${k.margin_pct}%</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">Stock Added</div>
            <div class="kpi-val">${k.units_purchased}</div>
            <div class="kpi-sub">Units purchased / traded in</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">Cash Flow</div>
            <div class="kpi-val" style="color:var(--accent);">${formatInr(k.cash_in_paise)}</div>
            <div class="kpi-sub">Paid Out: ${formatInr(k.cash_out_paise)}</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">Discounts &amp; Returns</div>
            <div class="kpi-val">${formatInr(k.discounts_paise)}</div>
            <div class="kpi-sub">Returns: ${k.returns_count} (${formatInr(k.returns_paise)})</div>
          </div>
        </div>

        <div class="two-col">
          <div class="card">
            <div class="card-head"><h3 class="card-title">Daily Sales Trend</h3></div>
            ${ov.daily_trend.length === 0 ? '<div class="muted">No sales in this period.</div>' : ov.daily_trend.map(row => {
              const pct = Math.max(4, Math.round((row.revenue_paise / maxRev) * 100));
              return `
                <div style="margin-bottom:10px;">
                  <div style="display:flex;justify-content:space-between;font-size:0.82rem;margin-bottom:3px;">
                    <span class="mono">${escapeHtml(row.date)} <span class="muted">(${row.units} sold)</span></span>
                    <span><strong>${formatInr(row.revenue_paise)}</strong> <span class="cost-sensitive muted">· Profit ${formatInr(row.profit_paise)}</span></span>
                  </div>
                  <div style="height:8px;background:var(--surface-3);border-radius:999px;overflow:hidden;">
                    <div style="height:100%;width:${pct}%;background:var(--accent);border-radius:999px;"></div>
                  </div>
                </div>
              `;
            }).join('')}
          </div>

          <div class="card">
            <div class="card-head"><h3 class="card-title">Top Selling Brands</h3></div>
            <div class="table-wrap" style="max-height:320px;">
              <table>
                <thead><tr><th>Brand</th><th class="num">Units</th><th class="num">Revenue</th><th class="num cost-sensitive">Profit</th></tr></thead>
                <tbody>
                  ${ov.top_brands.map(b => `
                    <tr>
                      <td><strong>${escapeHtml(b.brand)}</strong></td>
                      <td class="num">${b.units}</td>
                      <td class="num">${formatInr(b.revenue_paise)}</td>
                      <td class="num cost-sensitive" style="color:var(--accent);font-weight:700;">${formatInr(b.profit_paise)}</td>
                    </tr>
                  `).join('') || '<tr><td colspan="4" class="muted">No sales in this period.</td></tr>'}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      `;
    } else if (kind === 'ageing') {
      const d = await api('/api/reports/balances-ageing');
      box.innerHTML = `<div class="card"><div class="card-head"><h3 class="card-title">Balances Ageing</h3></div><table><thead><tr><th>Contact</th><th>Roles</th><th>Bucket</th><th class="num">Amount to Receive</th><th class="num">Amount to Pay</th></tr></thead><tbody>${d.contacts.map(c => `<tr><td>${escapeHtml(c.name)}</td><td>${escapeHtml(c.roles.join(', '))}</td><td><span class="badge">${escapeHtml(c.ageing_bucket)}</span></td><td class="num" style="color:var(--accent);">${formatInr(c.amount_to_receive_paise)}</td><td class="num" style="color:var(--warn);">${formatInr(c.amount_to_pay_paise)}</td></tr>`).join('') || '<tr><td colspan="5" class="muted">All settled!</td></tr>'}</tbody></table></div>`;
    } else if (kind === 'stock-age') {
      const d = await api('/api/reports/stock-age');
      box.innerHTML = `<div class="card"><div class="card-head"><h3 class="card-title">Stock Age (Alert >= ${d.threshold_days} days)</h3></div><table><thead><tr><th>IMEI / Code</th><th>Phone</th><th class="owner-only">Vendor</th><th class="num">Days in Stock</th></tr></thead><tbody>${d.devices.map(x => `<tr><td class="mono">${escapeHtml(x.imei_1 || x.internal_code)}</td><td>${escapeHtml(x.brand || '')} ${escapeHtml(x.model || '')}</td><td class="owner-only">${escapeHtml(x.original_vendor_name || '-')}</td><td class="num"><span class="badge ${x.days_in_stock >= d.threshold_days ? 'badge-red' : ''}">${x.days_in_stock}d</span></td></tr>`).join('') || '<tr><td colspan="4" class="muted">No stock.</td></tr>'}</tbody></table></div>`;
    } else if (kind === 'profit') {
      const d = await api('/api/reports/profit');
      box.innerHTML = `<div class="card"><div class="card-head"><h3 class="card-title">Profit Report (Returns Excluded)</h3><strong style="color:var(--accent);">Total Profit: ${formatInr(d.total_profit_paise)}</strong></div><table><thead><tr><th>Ref</th><th>Date</th><th>Phone</th><th>Contact</th><th class="num">Price</th><th class="num">Profit</th></tr></thead><tbody>${d.items.map(x => `<tr class="clickable" onclick="openBillModal('${escapeHtml(x.transaction_id)}')"><td class="mono">${escapeHtml(x.transaction_reference)}</td><td>${escapeHtml(x.transaction_date)}</td><td>${escapeHtml(x.brand || '')} ${escapeHtml(x.model || '')}</td><td>${escapeHtml(x.contact_name || '')}</td><td class="num">${formatInr(x.sale_price_paise)}</td><td class="num cost-sensitive"><strong>${formatInr(x.profit_paise)}</strong></td></tr>`).join('') || '<tr><td colspan="6" class="muted">No sales yet.</td></tr>'}</tbody></table></div>`;
    } else if (kind === 'discounts') {
      const d = await api('/api/reports/discounts');
      box.innerHTML = `
        <div class="card">
          <div class="card-head"><h3 class="card-title">Discounts Report</h3><strong style="color:var(--warn);">Total: ${formatInr(d.total_discount_paise)} (Staff: ${formatInr(d.staff_discount_paise)} · Owner: ${formatInr(d.owner_discount_paise)})</strong></div>
          <table>
            <thead><tr><th>Ref</th><th>Date</th><th>Phone / Item</th><th>Contact</th><th class="num">List</th><th class="num">Discount</th><th>Mode</th></tr></thead>
            <tbody>${d.items.map(x => `
              <tr class="clickable" onclick="openBillModal('${escapeHtml(x.transaction_id)}')">
                <td class="mono">${escapeHtml(x.transaction_reference)}</td>
                <td>${escapeHtml(x.transaction_date)}</td>
                <td>${escapeHtml(x.brand || '')} ${escapeHtml(x.model || '')} ${x.imei_1 ? `<span class="mono muted">(${escapeHtml(x.imei_1)})</span>` : ''}</td>
                <td>${escapeHtml(x.contact_name || 'Walk-in')}</td>
                <td class="num">${formatInr(x.list_price_paise)}</td>
                <td class="num"><strong>${formatInr(x.discount_paise)}</strong> (${x.discount_percent}%) ${x.discount_reason ? `<span class="muted">· ${escapeHtml(x.discount_reason)}</span>` : ''}</td>
                <td><span class="badge ${x.given_in_mode === 'STAFF' ? 'badge-amber' : 'badge-green'}">${escapeHtml(x.given_in_mode)}</span>${x.exceeded_threshold ? ' <span class="badge badge-red">ALERT</span>' : ''}</td>
              </tr>
            `).join('') || '<tr><td colspan="7" class="muted">No discounts given yet.</td></tr>'}</tbody>
          </table>
        </div>
      `;
    } else if (kind === 'daily') {
      const d = await api('/api/reports/daily');
      box.innerHTML = `<div class="card"><div class="card-head"><h3 class="card-title">Daily Summary (${escapeHtml(d.date)})</h3></div><table><thead><tr><th>Ref</th><th>Deal Type</th><th>Contact</th><th class="num">Amount</th></tr></thead><tbody>${d.deals.map(x => `<tr class="clickable" onclick="openBillModal('${escapeHtml(x.transaction_id)}')"><td class="mono">${escapeHtml(x.transaction_reference)}</td><td>${escapeHtml(x.transaction_type)}</td><td>${escapeHtml(x.contact_name || '-')}</td><td class="num">${formatInr(txDisplayAmountPaise(x))}</td></tr>`).join('') || '<tr><td colspan="4" class="muted">No deals today.</td></tr>'}</tbody></table></div>`;
    } else if (kind === 'returns') {
      const d = await api('/api/reports/returns');
      box.innerHTML = `<div class="card"><div class="card-head"><h3 class="card-title">Returns Report</h3></div><table><thead><tr><th>Ref</th><th>Type</th><th>Contact</th><th>Phone</th><th class="num">Amount</th></tr></thead><tbody>${d.returns.map(x => `<tr class="clickable" onclick="openBillModal('${escapeHtml(x.transaction_id)}')"><td class="mono">${escapeHtml(x.transaction_reference)}</td><td>${escapeHtml(x.transaction_type)}</td><td>${escapeHtml(x.contact_name || '-')}</td><td>${escapeHtml(x.brand || '')} ${escapeHtml(x.model || '')} (${escapeHtml(x.imei_1 || x.internal_code)})</td><td class="num">${formatInr(x.item_price_paise)}</td></tr>`).join('') || '<tr><td colspan="5" class="muted">No returns recorded.</td></tr>'}</tbody></table></div>`;
    }
  };

  window.runDataHealthCheck = async function () {
    const r = await api('/api/reports/health-check');
    document.getElementById('reportContainer').innerHTML = `
      <h3>Data Health Check: ${r.ok ? '<span style="color:var(--accent);">HEALTHY ✓</span>' : '<span style="color:var(--danger);">ISSUES FOUND</span>'}</h3>
      <p>Contacts: ${r.contacts_checked} · Devices: ${r.devices_checked} · Ledger entries: ${r.ledger_entries_checked}<br>
      Total Amount to Receive: <strong>${formatInr(r.total_amount_to_receive_paise)}</strong> · Total Amount to Pay: <strong>${formatInr(r.total_amount_to_pay_paise)}</strong></p>
      ${r.issues.length === 0 ? '<div class="muted">Zero discrepancies between devices, transactions, and ledger.</div>' : r.issues.map(i => `<div style="color:var(--danger);">[${escapeHtml(i.severity)}] ${escapeHtml(i.message)}</div>`).join('')}
    `;
  };

  window.openCsvImportModal = function () {
    openModal(`
      <div class="modal-head"><h3>Import Stock CSV</h3><button class="btn btn-sm" onclick="closeModal()">Close</button></div>
      <p class="muted">Headers: <span class="mono">imei_1,brand,model,storage,colour,purchase_cost,expected_price,vendor_name,vendor_phone</span></p>
      <textarea id="csvPasteArea" class="inp mono" style="height:120px;margin-bottom:10px;" placeholder="Paste CSV rows..."></textarea>
      <div style="display:flex;gap:8px;margin-bottom:10px;">
        <button class="btn" onclick="previewCsvImport()">Preview &amp; Validate</button>
        <button class="btn btn-primary hidden" id="btnCommitCsv" onclick="commitCsvImport()">Import Valid Rows</button>
      </div>
      <div id="csvPreviewOut" class="muted"></div>
    `);
  };

  window.previewCsvImport = async function () {
    const res = await api('/api/import/preview', { method: 'POST', body: JSON.stringify({ csv_text: document.getElementById('csvPasteArea').value }) });
    csvPreviewRows = res.rows.filter(r => r.valid);
    document.getElementById('btnCommitCsv').classList.toggle('hidden', csvPreviewRows.length === 0);
    document.getElementById('csvPreviewOut').innerHTML = `Total: ${res.total} · Valid: ${res.valid_count} · Invalid: ${res.invalid_count}`;
  };

  window.commitCsvImport = async function () {
    const res = await api('/api/import/commit', { method: 'POST', body: JSON.stringify({ rows: csvPreviewRows }) });
    toast(`Imported ${res.imported_count} phone(s).`);
    window.closeModal();
  };

  async function loadSettings() {
    const [{ profile }, roster, bkp, remoteSt] = await Promise.all([
      api('/api/settings'),
      api('/api/scanner/roster'),
      api('/api/admin/backups'),
      api('/api/remote-owner/status').catch(() => null)
    ]);
    document.getElementById('setShopName').value = profile.shop_name;
    document.getElementById('setShopPhone').value = profile.phone;
    document.getElementById('setShopCity').value = profile.city;
    document.getElementById('setBillPrefix').value = profile.bill_prefix || 'MM';
    document.getElementById('setShopAddress').value = profile.address;
    document.getElementById('setDeadDays').value = profile.dead_stock_threshold_days;
    document.getElementById('setBackupDays').value = profile.backup_retention_days;
    if (document.getElementById('setDealerHoldDays')) document.getElementById('setDealerHoldDays').value = profile.dealer_hold_alert_days || 15;
    if (document.getElementById('setDiscountAlertPct')) document.getElementById('setDiscountAlertPct').value = profile.discount_alert_percent || 0;
    const chgModeEl = document.getElementById('chgMode');
    if (chgModeEl && profile.auth_mode) chgModeEl.value = profile.auth_mode;

    const remoteEl = document.getElementById('settingsRemoteOwnerStatus');
    if (remoteEl && remoteSt) {
      if (!remoteSt.installed) remoteEl.textContent = 'cloudflared not installed yet. Unlock with PIN for setup steps.';
      else if (remoteSt.running && remoteSt.hasUrl) remoteEl.innerHTML = '<span style="color:var(--ok);font-weight:700;">LIVE (View-Only)</span> — Unlock with PIN to view QR or stop.';
      else remoteEl.textContent = 'Stopped — Unlock with PIN to start Owner Phone QR.';
    }

    document.getElementById('settingsScannersList').innerHTML = roster.scanners.length === 0 ? '<div class="muted">No phones paired.</div>' : roster.scanners.map(s => `<div style="display:flex;justify-content:space-between;padding:6px 0;border-bottom:1px solid var(--border);"><div><strong>${escapeHtml(s.name)}</strong> <span class="badge ${s.online ? 'badge-green' : ''}">${s.online ? 'Online' : 'Offline'}</span></div><button class="btn btn-sm btn-danger" onclick="revokeScanner('${escapeHtml(s.id)}')">Revoke</button></div>`).join('');
    document.getElementById('settingsBackupsList').innerHTML = bkp.backups.slice(0, 8).map(b => `<div style="display:flex;justify-content:space-between;padding:5px 0;border-bottom:1px solid var(--border);font-size:0.8rem;"><span class="mono">${escapeHtml(b.filename)}</span><div style="display:flex;gap:6px;"><a class="btn btn-sm" href="/api/admin/backup-download/${encodeURIComponent(b.filename)}">Download</a><button class="btn btn-sm btn-danger" onclick="restoreBackup('${escapeHtml(b.filename)}')">Restore</button></div></div>`).join('');
  }

  window.saveSettings = async function () {
    await api('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({
        shop_name: document.getElementById('setShopName').value,
        phone: document.getElementById('setShopPhone').value,
        city: document.getElementById('setShopCity').value,
        bill_prefix: document.getElementById('setBillPrefix').value,
        address: document.getElementById('setShopAddress').value,
        dead_stock_threshold_days: document.getElementById('setDeadDays').value,
        backup_retention_days: document.getElementById('setBackupDays').value,
        dealer_hold_alert_days: document.getElementById('setDealerHoldDays')?.value || 15,
        discount_alert_percent: document.getElementById('setDiscountAlertPct')?.value || 0
      })
    });
    toast('Settings saved.');
  };

  window.changeOwnerSecret = async function () {
    try {
      const res = await api('/api/auth/change-secret', {
        method: 'POST',
        body: JSON.stringify({
          current_secret: document.getElementById('chgCurSecret').value,
          new_secret: document.getElementById('chgNewSecret').value,
          mode: document.getElementById('chgMode').value
        })
      });
      document.getElementById('chgCurSecret').value = '';
      document.getElementById('chgNewSecret').value = '';
      remoteOwnerUnlockedSecret = '';
      toast(`Owner ${res.auth_mode === 'PIN' ? 'PIN' : 'Password'} updated. Other remote phone sessions signed out.`);
    } catch (err) { toast(err.message, 'err'); }
  };

  window.revokeScanner = async function (id) {
    await api(`/api/scanner/devices/${id}`, { method: 'DELETE' });
    toast('Scanner revoked.', 'warn');
    loadSettings();
  };

  window.triggerManualBackup = async function () {
    const res = await api('/api/admin/backup-now', { method: 'POST' });
    toast(`Backup created: ${res.filename}`);
    loadSettings();
  };

  window.restoreBackup = async function (filename) {
    if (!confirm(`Restore database from ${filename}?`)) return;
    await api('/api/admin/restore-backup', { method: 'POST', body: JSON.stringify({ filename }) });
    toast('Restored! Reloading...');
    setTimeout(() => window.location.reload(), 800);
  };

  window.openClearMockDataModal = function () {
    openModal(`
      <div class="modal-head"><h3>Clear Test / Mock Data</h3><button class="btn btn-sm" onclick="closeModal()">Close</button></div>
      <p class="muted">This removes all <strong>phones, contacts/vendors/dealers, bills, payments, and ledger history</strong> so you can start fresh. Your Shop Profile, Owner PIN, and Paired Scanners stay intact, and an automatic backup is saved first.</p>
      <label class="lbl">Enter Owner PIN / Password to Confirm *</label>
      <input id="clearMockPinInput" type="password" class="inp" style="margin-bottom:12px;" placeholder="Owner PIN or Password" onkeydown="if(event.key==='Enter')submitClearMockData()">
      <button class="btn btn-danger" style="width:100%;" onclick="submitClearMockData()">Save Backup &amp; Clear All Data</button>
    `);
    setTimeout(() => document.getElementById('clearMockPinInput')?.focus(), 50);
  };

  window.submitClearMockData = async function () {
    const secret = document.getElementById('clearMockPinInput')?.value || '';
    if (!secret) { toast('Enter Owner PIN or Password.', 'err'); return; }
    try {
      const res = await api('/api/admin/clear-data', { method: 'POST', body: JSON.stringify({ secret }) });
      window.closeModal();
      toast(`All mock data cleared! Safety backup: ${res.backup_filename}`);
      await Promise.all([refreshContactsCache(), loadHomeDashboard(), loadSettings()]);
    } catch (err) { toast(err.message, 'err'); }
  };

  function renderRemoteOwnerBody(st) {
    if (!st.installed) {
      return `
        <div class="modal-head"><h3>Owner Phone View (QR)</h3><button class="btn btn-sm" onclick="closeModal()">Close</button></div>
        <p class="muted">Let the owner check live stock, balances &amp; recent bills from their phone browser (strictly <strong>View-Only</strong>, works whenever this laptop is ON and online).</p>
        <div class="card" style="background:var(--bg);margin-bottom:12px;">
          <div style="font-weight:700;margin-bottom:6px;">One-Time Setup Required</div>
          <p class="muted" style="margin:0 0 8px;">Install Cloudflare Tunnel (<code>cloudflared</code>) once on this laptop:</p>
          <code style="display:block;padding:8px;border-radius:8px;background:var(--card);font-size:0.82rem;">winget install Cloudflare.cloudflared</code>
          <p class="muted" style="margin:8px 0 0;">Or place <code>cloudflared.exe</code> inside <code>D:\\Minty Mobiles\\engine\\</code>.</p>
        </div>
        <button class="btn btn-primary" style="width:100%;" onclick="unlockRemoteOwnerModal()">Check Again</button>
      `;
    }
    if (st.running && st.url) {
      const wa = `https://wa.me/?text=${encodeURIComponent('Minty Mobiles Owner View (View-Only): ' + st.url)}`;
      return `
        <div class="modal-head"><h3>Owner Phone View (LIVE · View-Only)</h3><button class="btn btn-sm" onclick="closeModal()">Close</button></div>
        <p class="muted" style="margin-top:0;">Scan this QR code with the owner's phone camera (4G/5G/Wi-Fi). Uses your Owner PIN/Password, and blocks all edits.</p>
        <div id="remoteOwnerQrBox" style="display:flex;justify-content:center;padding:12px;background:#fff;border-radius:12px;margin:10px 0;"></div>
        <div style="word-break:break-all;font-size:0.82rem;text-align:center;margin-bottom:12px;">
          <a href="${escapeHtml(st.url)}" target="_blank">${escapeHtml(st.url)}</a>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button class="btn btn-primary" style="flex:1;" onclick="copyRemoteOwnerUrl('${escapeHtml(st.url)}')">Copy Link</button>
          <a class="btn" style="flex:1;text-align:center;" href="${wa}" target="_blank">WhatsApp Link</a>
          <button class="btn btn-danger" onclick="stopRemoteOwnerLink()">Stop</button>
        </div>
      `;
    }
    return `
      <div class="modal-head"><h3>Owner Phone View (QR)</h3><button class="btn btn-sm" onclick="closeModal()">Close</button></div>
      <p class="muted">Generate a temporary HTTPS link &amp; QR code so the owner can view live shop data from their phone anywhere while this laptop is ON and online.</p>
      ${st.error ? `<div style="color:var(--danger);font-size:0.85rem;margin-bottom:10px;">${escapeHtml(st.error)}</div>` : ''}
      <button class="btn btn-primary" style="width:100%;" onclick="startRemoteOwnerLink()">Start Owner QR Link</button>
    `;
  }

  function showRemoteOwnerModal(st) {
    openModal(renderRemoteOwnerBody(st));
    if (st && st.running && st.url) {
      const box = document.getElementById('remoteOwnerQrBox');
      if (box) renderQrSvg(box, st.url, 6);
    }
    if (currentView === 'view-settings') loadSettings().catch(() => { });
  }

  window.openRemoteOwnerModal = function () {
    remoteOwnerUnlockedSecret = '';
    openModal(`
      <div class="modal-head"><h3>Owner PIN Required</h3><button class="btn btn-sm" onclick="closeModal()">Close</button></div>
      <p class="muted">Enter the Owner PIN or Password to access Remote Owner Phone View controls &amp; QR code.</p>
      <label class="lbl">Owner PIN / Password *</label>
      <input id="remoteOwnerPinInput" type="password" class="inp" style="margin-bottom:12px;" placeholder="Enter Owner PIN or Password" onkeydown="if(event.key==='Enter')unlockRemoteOwnerModal()">
      <button class="btn btn-primary" style="width:100%;" onclick="unlockRemoteOwnerModal()">Unlock Owner Phone QR</button>
    `);
    setTimeout(() => document.getElementById('remoteOwnerPinInput')?.focus(), 50);
  };

  window.unlockRemoteOwnerModal = async function () {
    const inp = document.getElementById('remoteOwnerPinInput');
    const secret = inp ? inp.value : remoteOwnerUnlockedSecret;
    if (!secret) { toast('Enter Owner PIN or Password.', 'err'); return; }
    try {
      const st = await api('/api/remote-owner/unlock', {
        method: 'POST',
        body: JSON.stringify({ secret })
      });
      remoteOwnerUnlockedSecret = secret;
      showRemoteOwnerModal(st);
    } catch (err) {
      toast(err.message, 'err');
    }
  };

  window.startRemoteOwnerLink = async function () {
    if (!remoteOwnerUnlockedSecret) { window.openRemoteOwnerModal(); return; }
    openModal('<div class="modal-head"><h3>Owner Phone View (QR)</h3></div><div class="muted">Starting secure HTTPS tunnel... (takes a few seconds)</div>');
    try {
      const st = await api('/api/remote-owner/start', {
        method: 'POST',
        body: JSON.stringify({ secret: remoteOwnerUnlockedSecret })
      });
      showRemoteOwnerModal(st);
    } catch (err) {
      toast(err.message, 'err');
      window.openRemoteOwnerModal();
    }
  };

  window.stopRemoteOwnerLink = async function () {
    if (!remoteOwnerUnlockedSecret) { window.openRemoteOwnerModal(); return; }
    try {
      const st = await api('/api/remote-owner/stop', {
        method: 'POST',
        body: JSON.stringify({ secret: remoteOwnerUnlockedSecret })
      });
      showRemoteOwnerModal(st);
      toast('Owner remote link stopped.');
    } catch (err) {
      toast(err.message, 'err');
    }
  };

  window.copyRemoteOwnerUrl = function (url) {
    navigator.clipboard?.writeText(url).then(() => toast('Owner link copied!')).catch(() => toast(url));
  };

  document.addEventListener('DOMContentLoaded', checkAuthAndBoot);
})();
