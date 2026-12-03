(function () {
  'use strict';

  const {
    normalizeDigits,
    luhnCheck,
    classifyScannedCode,
    extractImeisFromText,
    formatInr,
    escapeHtml,
    uuid,
    playFeedback,
    OfflineScanQueue,
    ImeiCameraEngine
  } = window.MintyClient;

  let mode = 'REMOTE'; // 'REMOTE' | 'STANDALONE'
  let ws = null;
  let sse = null;
  let reconnectTimer = null;
  let activeSession = null;
  let scanCount = 0;
  let cameraEngine = null;
  let cameraRunning = false;
  let saFillingImei = false;

  const TOKEN_KEY = 'minty_scanner_token';
  const ID_KEY = 'minty_scanner_id';
  const NAME_KEY = 'minty_scanner_name';

  function getScannerToken() { return localStorage.getItem(TOKEN_KEY) || ''; }
  function getScannerName() { return localStorage.getItem(NAME_KEY) || 'Work Phone'; }

  function setConnState(state, label) {
    const pill = document.getElementById('connPill');
    const txt = document.getElementById('connLabel');
    if (pill) pill.className = 'conn-pill ' + state;
    if (txt) txt.textContent = label;
  }

  function showTipsIfFirstTime() {
    if (localStorage.getItem('minty_scanner_tips_dismissed') !== '1') {
      document.getElementById('tipsBanner')?.classList.remove('hidden');
    }
  }
  window.dismissTips = function () {
    localStorage.setItem('minty_scanner_tips_dismissed', '1');
    document.getElementById('tipsBanner')?.classList.add('hidden');
  };

  async function init() {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    }

    const params = new URLSearchParams(window.location.search);
    const pairParam = params.get('pair');
    if (pairParam) {
      document.getElementById('pairTokenInput').value = pairParam;
      showPairView();
      return;
    }

    if (!getScannerToken()) {
      showPairView();
      return;
    }

    document.getElementById('hdrScannerName').textContent = getScannerName();
    showRemoteView();
    showTipsIfFirstTime();
    connectRealtime();
    refreshOfflineQueueCount();

    window.addEventListener('online', () => {
      connectRealtime();
      flushOfflineQueue();
    });
    window.addEventListener('offline', () => setConnState('offline', 'Offline'));
  }

  function showPairView() {
    document.getElementById('viewPair').classList.remove('hidden');
    document.getElementById('viewRemote').classList.add('hidden');
    document.getElementById('viewStandalone').classList.add('hidden');
    setConnState('offline', 'Not Paired');
  }

  function showRemoteView() {
    mode = 'REMOTE';
    document.getElementById('viewPair').classList.add('hidden');
    document.getElementById('viewRemote').classList.remove('hidden');
    document.getElementById('viewStandalone').classList.add('hidden');
    document.getElementById('btnModeSwitch').textContent = 'Standalone';
  }

  window.toggleAppMode = async function () {
    if (mode === 'REMOTE') {
      if (cameraRunning && cameraEngine) {
        await cameraEngine.stop();
        cameraRunning = false;
        document.getElementById('btnToggleCam').textContent = 'Start Camera';
      }
      mode = 'STANDALONE';
      document.getElementById('viewRemote').classList.add('hidden');
      document.getElementById('viewStandalone').classList.remove('hidden');
      document.getElementById('btnModeSwitch').textContent = 'Remote Scan';
      checkStandaloneAuth();
    } else {
      showRemoteView();
    }
  };

  window.completePairing = async function () {
    const pairToken = document.getElementById('pairTokenInput').value.trim();
    const name = document.getElementById('pairDeviceName').value.trim() || 'Office Phone';
    const errEl = document.getElementById('pairError');
    errEl.textContent = '';

    try {
      const res = await fetch('/api/scanner/pair', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pair_token: pairToken,
          name,
          platform: navigator.userAgent.includes('iPhone') ? 'iPhone' : navigator.userAgent.includes('Android') ? 'Android' : 'Mobile'
        })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Pairing failed');

      localStorage.setItem(TOKEN_KEY, data.device_token);
      localStorage.setItem(ID_KEY, data.scanner_id);
      localStorage.setItem(NAME_KEY, data.name);

      window.history.replaceState({}, '', '/scanner');
      document.getElementById('hdrScannerName').textContent = data.name;
      showRemoteView();
      showTipsIfFirstTime();
      connectRealtime();
    } catch (err) {
      errEl.textContent = err.message;
    }
  };

  function connectRealtime() {
    const token = getScannerToken();
    if (!token) return;

    if (ws) { try { ws.close(); } catch {} ws = null; }
    if (sse) { try { sse.close(); } catch {} sse = null; }

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${proto}//${window.location.host}/ws/scanner?token=${encodeURIComponent(token)}`;

    try {
      ws = new WebSocket(wsUrl);
      ws.onopen = () => {
        setConnState('online', 'Connected (Live)');
        flushOfflineQueue();
      };
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data);
          handleServerRealtime(msg.event, msg.payload);
        } catch {}
      };
      ws.onclose = (ev) => {
        if (ev.code === 4003 || ev.code === 4001) {
          localStorage.removeItem(TOKEN_KEY);
          showPairView();
          return;
        }
        setConnState('offline', 'Reconnecting...');
        startSseFallback();
        scheduleReconnect();
      };
      ws.onerror = () => {
        setConnState('offline', 'WS Error');
      };
    } catch {
      startSseFallback();
    }
  }

  function startSseFallback() {
    const token = getScannerToken();
    if (!token || sse) return;
    try {
      sse = new EventSource(`/api/scanner/events?token=${encodeURIComponent(token)}`);
      sse.addEventListener('hello', (e) => {
        setConnState('online', 'Connected (SSE)');
        updateSessionBanner(JSON.parse(e.data).active_session);
      });
      sse.addEventListener('session_updated', (e) => {
        updateSessionBanner(JSON.parse(e.data).session);
      });
      sse.onerror = () => {
        setConnState('offline', 'Offline');
      };
    } catch {}
  }

  function scheduleReconnect() {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connectRealtime, 2500);
  }

  function handleServerRealtime(event, payload) {
    if (event === 'hello') {
      updateSessionBanner(payload.active_session);
      if (payload.active_scanner_source) updateSourceLockBanner(payload.active_scanner_source);
    } else if (event === 'scanner_source_updated') {
      updateSourceLockBanner(payload.active_scanner_source);
    } else if (event === 'session_updated') {
      updateSessionBanner(payload.session);
    } else if (event === 'scan_ack') {
      renderScanResult(payload);
    } else if (event === 'revoked') {
      localStorage.removeItem(TOKEN_KEY);
      alert(payload.message || 'Scanner revoked.');
      showPairView();
    }
  }

  function updateSourceLockBanner(source) {
    if (source === 'GUN') {
      renderScanResult({
        status: 'duplicate',
        message: 'Desktop switched to Hardware Scanner Gun — enter owner passcode on PC to switch back to Phone.'
      });
    } else {
      const box = document.getElementById('lastResultBox');
      if (box && box.textContent.includes('Hardware Scanner Gun')) {
        box.className = 'result-banner accepted';
        box.textContent = 'Phone Scanner active — ready to scan.';
      }
    }
  }

  function updateSessionBanner(sess) {
    activeSession = sess || null;
    const banner = document.getElementById('sessionBanner');
    const typeEl = document.getElementById('sessTypeLabel');
    const titleEl = document.getElementById('sessTitleLabel');
    if (!banner) return;

    if (activeSession) {
      banner.classList.remove('idle');
      const sideBadge = activeSession.active_side ? ` · Phones ${activeSession.active_side}` : '';
      typeEl.textContent = `Open Deal${sideBadge}`;
      titleEl.textContent = activeSession.title;
    } else {
      banner.classList.add('idle');
      typeEl.textContent = 'Instant Lookup Mode';
      titleEl.textContent = 'Scan any IMEI to view on desktop';
    }
  }

  function renderScanResult(res) {
    const box = document.getElementById('lastResultBox');
    if (!box) return;
    box.className = 'result-banner';

    if (res.status === 'accepted' || res.status === 'not_found') {
      box.classList.add('accepted');
      playFeedback('success');
      scanCount++;
      document.getElementById('scanCounter').textContent = String(scanCount);
    } else if (res.status === 'duplicate' || res.status === 'queued_pending') {
      box.classList.add('duplicate');
      playFeedback('duplicate');
    } else {
      box.classList.add('invalid');
      playFeedback('error');
    }

    const imeiTxt = res.imei1 ? `<div class="mono" style="font-size:0.86rem;margin-top:4px;">IMEI: ${escapeHtml(res.imei1)}${res.imei2 ? ' / ' + escapeHtml(res.imei2) : ''}</div>` : '';
    box.innerHTML = `<div>${escapeHtml(res.message || res.status)}</div>${imeiTxt}`;
  }

  async function dispatchScan(rawValue, imei2Candidate = null, symbology = 'CODE_128') {
    if (saFillingImei) {
      saFillingImei = false;
      document.getElementById('saAddImei1').value = rawValue;
      playFeedback('success');
      await toggleAppMode();
      return;
    }

    const cls = classifyScannedCode(rawValue);
    if (!cls.valid) {
      renderScanResult({ status: 'invalid', message: cls.reason });
      return;
    }

    const eventPayload = {
      scan_id: uuid(),
      session_id: activeSession ? activeSession.id : null,
      raw_value: cls.imei,
      imei_2_candidate: imei2Candidate,
      symbology,
      timestamp: new Date().toISOString(),
      device_id: localStorage.getItem(ID_KEY) || null
    };

    if (ws && ws.readyState === 1) {
      ws.send(JSON.stringify({ type: 'scan', payload: eventPayload }));
      return;
    }

    // Try HTTP fallback; if offline, store in IndexedDB queue
    try {
      const res = await fetch('/api/scanner/scan', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + getScannerToken()
        },
        body: JSON.stringify(eventPayload)
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      renderScanResult(data);
    } catch {
      await OfflineScanQueue.add(eventPayload);
      await refreshOfflineQueueCount();
      renderScanResult({
        status: 'queued_pending',
        imei1: cls.imei,
        message: 'Pending — Saved locally (offline, not confirmed)'
      });
    }
  }

  async function refreshOfflineQueueCount() {
    const all = await OfflineScanQueue.getAll();
    const card = document.getElementById('offlineQueueCard');
    const cnt = document.getElementById('pendingQueueCount');
    if (cnt) cnt.textContent = String(all.length);
    if (card) card.classList.toggle('hidden', all.length === 0);
  }

  window.flushOfflineQueue = async function () {
    const items = await OfflineScanQueue.getAll();
    if (items.length === 0) return;

    try {
      const res = await fetch('/api/scanner/scan', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + getScannerToken()
        },
        body: JSON.stringify({ scans: items })
      });
      if (!res.ok) return;
      const data = await res.json();
      for (const item of items) {
        await OfflineScanQueue.remove(item.scan_id);
      }
      await refreshOfflineQueueCount();
      if (data.results && data.results.length > 0) {
        renderScanResult(data.results[data.results.length - 1]);
      }
    } catch {}
  };

  // Camera controls
  window.toggleCamera = async function () {
    const btn = document.getElementById('btnToggleCam');
    if (cameraRunning && cameraEngine) {
      await cameraEngine.stop();
      cameraRunning = false;
      btn.textContent = 'Start Camera';
      return;
    }

    try {
      if (!cameraEngine) {
        cameraEngine = new ImeiCameraEngine({
          videoEl: document.getElementById('remoteVideo'),
          onImeiDetected: ({ imei1, imei2, symbology }) => dispatchScan(imei1, imei2, symbology),
          onError: (msg) => renderScanResult({ status: 'invalid', message: msg })
        });
      }
      await cameraEngine.start();
      cameraRunning = true;
      btn.textContent = 'Stop Camera';
    } catch (err) {
      renderScanResult({ status: 'invalid', message: err.message });
    }
  };

  window.toggleTorch = async function () {
    if (cameraEngine) await cameraEngine.toggleTorch();
  };

  window.switchCamera = async function () {
    if (cameraEngine) await cameraEngine.switchCamera();
  };

  window.validateManualPreview = function () {
    const val = normalizeDigits(document.getElementById('manualImeiInput').value);
    document.getElementById('manualImeiInput').value = val;
    const st = document.getElementById('manualImeiStatus');
    if (val.length === 0) { st.textContent = 'Enter 15 digits (Luhn checked live)'; st.style.color = ''; return; }
    if (val.length < 15) { st.textContent = `${val.length}/15 digits...`; st.style.color = '#fbbf24'; return; }
    if (luhnCheck(val)) { st.textContent = '✓ Valid 15-digit IMEI'; st.style.color = '#34d399'; }
    else { st.textContent = '✗ Invalid Luhn checksum'; st.style.color = '#fca5a5'; }
  };

  window.submitManualImei = function () {
    const val = document.getElementById('manualImeiInput').value;
    dispatchScan(val, null, 'MANUAL');
    document.getElementById('manualImeiInput').value = '';
    window.validateManualPreview();
  };

  window.pasteExtractImei = async function () {
    try {
      const txt = await navigator.clipboard.readText();
      const imeis = extractImeisFromText(txt);
      if (imeis.length === 0) {
        renderScanResult({ status: 'invalid', message: 'No valid 15-digit Luhn IMEI found in clipboard text.' });
        return;
      }
      dispatchScan(imeis[0], imeis[1] || null, 'OCR');
    } catch {
      renderScanResult({ status: 'invalid', message: 'Clipboard read blocked — paste directly into input box.' });
    }
  };

  // ==========================================
  // STANDALONE MODE LOGIC
  // ==========================================
  async function checkStandaloneAuth() {
    const res = await fetch('/api/auth/status');
    const st = await res.json();
    if (st.authenticated) {
      document.getElementById('saAuthCard').classList.add('hidden');
      document.getElementById('saWorkspace').classList.remove('hidden');
      loadStandaloneHome();
      loadStandalonePeople();
    } else {
      document.getElementById('saAuthCard').classList.remove('hidden');
      document.getElementById('saWorkspace').classList.add('hidden');
    }
  }

  window.loginStandalone = async function () {
    const secret = document.getElementById('saPinInput').value;
    const errEl = document.getElementById('saAuthErr');
    errEl.textContent = '';
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret, label: 'Phone Standalone' })
    });
    const data = await res.json();
    if (!res.ok) { errEl.textContent = data.error || 'Login failed'; return; }
    checkStandaloneAuth();
  };

  window.showSaTab = function (tabId) {
    ['saTabHome', 'saTabScan', 'saTabPeople', 'saTabSearch'].forEach(id => {
      document.getElementById(id)?.classList.toggle('hidden', id !== tabId);
    });
    document.getElementById('navSaHome').classList.toggle('active', tabId === 'saTabHome');
    document.getElementById('navSaPeople').classList.toggle('active', tabId === 'saTabPeople');
    document.getElementById('navSaSearch').classList.toggle('active', tabId === 'saTabSearch');
    if (tabId === 'saTabHome') loadStandaloneHome();
    if (tabId === 'saTabPeople' || tabId === 'saTabScan') loadStandalonePeople();
  };

  window.fillSaImeiFromCamera = async function () {
    saFillingImei = true;
    showRemoteView();
    if (!cameraRunning) await window.toggleCamera();
  };

  let saRoleFilter = 'ALL';
  window.filterSaPeople = function (role, btn) {
    saRoleFilter = role;
    btn.parentElement.querySelectorAll('button').forEach(b => b.classList.toggle('btn-primary', b === btn));
    loadStandalonePeople();
  };

  async function loadStandaloneHome() {
    try {
      const res = await fetch('/api/dashboard/home');
      if (!res.ok) return;
      const d = await res.json();
      document.getElementById('saKpiStock').textContent = d.stock.in_stock_count;
      document.getElementById('saKpiDealers').textContent = d.stock.with_dealer_count;
      document.getElementById('saKpiRec').textContent = formatInr(d.financials.amount_to_receive_paise);
      document.getElementById('saKpiPay').textContent = formatInr(d.financials.amount_to_pay_paise);
    } catch {}
  }

  async function loadStandalonePeople() {
    try {
      const res = await fetch(`/api/contacts?role=${encodeURIComponent(saRoleFilter)}`);
      if (!res.ok) return;
      const data = await res.json();
      const contacts = data.contacts || [];
      const allRes = await fetch('/api/contacts');
      const allContacts = allRes.ok ? (await allRes.json()).contacts : contacts;

      const s1 = document.getElementById('saAddVendor');
      const s2 = document.getElementById('saPayContact');
      if (s1) {
        s1.innerHTML = '<option value="">-- No Vendor / Unknown --</option>' +
          allContacts.map(c => `<option value="${escapeHtml(c.contact_id)}">${escapeHtml(c.name)}</option>`).join('');
      }
      if (s2) {
        s2.innerHTML = allContacts.map(c => `<option value="${escapeHtml(c.contact_id)}">${escapeHtml(c.name)} (${escapeHtml(c.phone_number || '')})</option>`).join('') || '<option value="">No contacts yet</option>';
      }

      const listEl = document.getElementById('saPeopleList');
      if (listEl) {
        listEl.innerHTML = contacts.slice(0, 20).map(c => `
          <div class="list-item">
            <div>
              <div style="font-weight:700;">${escapeHtml(c.name)}</div>
              <div class="muted">${escapeHtml(c.roles.join(', '))} · ${escapeHtml(c.phone_number || '')}</div>
            </div>
            <div style="text-align:right;font-size:0.82rem;">
              ${c.amount_to_receive_paise > 0 ? `<div style="color:#34d399;font-weight:800;">Rec: ${formatInr(c.amount_to_receive_paise)}</div>` : ''}
              ${c.amount_to_pay_paise > 0 ? `<div style="color:#fbbf24;font-weight:800;">Pay: ${formatInr(c.amount_to_pay_paise)}</div>` : ''}
            </div>
          </div>
        `).join('') || '<div class="muted">No contacts yet.</div>';
      }
    } catch {}
  }

  window.submitSaAddStock = async function () {
    const msg = document.getElementById('saAddMsg');
    msg.textContent = 'Saving...';
    const payload = {
      deal_type: 'Add Stock (Vendor)',
      contact_id: document.getElementById('saAddVendor').value || null,
      money_amount_inr: document.getElementById('saAddPaid').value || 0,
      money_direction: 'OUT',
      idempotency_key: uuid(),
      phones_in: [{
        imei_1: document.getElementById('saAddImei1').value || null,
        brand: document.getElementById('saAddBrand').value || null,
        model: document.getElementById('saAddModel').value || null,
        storage: document.getElementById('saAddStorage').value || null,
        colour: document.getElementById('saAddColor').value || null,
        price_inr: document.getElementById('saAddCost').value || ''
      }]
    };
    const res = await fetch('/api/deals', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (!res.ok) { msg.textContent = data.error || 'Error'; msg.style.color = '#fca5a5'; return; }
    msg.textContent = `Saved (${data.transaction.transaction_reference})!`;
    msg.style.color = '#34d399';
    document.getElementById('saAddImei1').value = '';
    loadStandaloneHome();
  };

  window.submitSaPayment = async function () {
    const msg = document.getElementById('saPayMsg');
    msg.textContent = 'Recording...';
    const dealType = document.getElementById('saPayType').value;
    const res = await fetch('/api/deals', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deal_type: dealType,
        contact_id: document.getElementById('saPayContact').value,
        money_amount_inr: document.getElementById('saPayAmount').value,
        money_direction: dealType === 'Receive Payment' ? 'IN' : 'OUT',
        payment_mode: document.getElementById('saPayMode').value,
        idempotency_key: uuid()
      })
    });
    const data = await res.json();
    if (!res.ok) { msg.textContent = data.error || 'Error'; msg.style.color = '#fca5a5'; return; }
    msg.textContent = `✓ Payment saved! Rec: ${formatInr(data.balances.amount_to_receive_paise)} · Pay: ${formatInr(data.balances.amount_to_pay_paise)}`;
    msg.style.color = '#34d399';
    document.getElementById('saPayAmount').value = '';
    loadStandalonePeople();
    loadStandaloneHome();
  };

  window.runSaSearch = async function () {
    const q = document.getElementById('saSearchQ').value.trim();
    const res = await fetch(`/api/search?q=${encodeURIComponent(q)}&limit=20`);
    if (!res.ok) return;
    const data = await res.json();
    const el = document.getElementById('saSearchResults');
    el.innerHTML = data.devices.map(d => `
      <div class="list-item">
        <div>
          <div style="font-weight:700;">${escapeHtml(d.brand || 'Draft')} ${escapeHtml(d.model || '')} (${escapeHtml(d.storage || '')})</div>
          <div class="mono muted">${escapeHtml(d.imei_1 || d.internal_code)} · ${escapeHtml(d.current_status)}</div>
          <div class="muted">${d.current_holder_name ? 'Holder: ' + escapeHtml(d.current_holder_name) : 'Vendor: ' + escapeHtml(d.original_vendor_name || '-')}</div>
        </div>
        <div style="text-align:right;font-weight:800;">${formatInr(d.expected_price_paise ?? d.purchase_cost_paise ?? 0)}</div>
      </div>
    `).join('') || '<div class="muted">No matching phones.</div>';
  };

  document.addEventListener('DOMContentLoaded', init);
})();
