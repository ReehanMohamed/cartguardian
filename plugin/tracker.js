/**
 * CartGuardian — plugin/tracker.js
 * Injectable client-side plugin.
 *
 * Add to ANY website with one <script> tag:
 *
 *   <script
 *     src="http://YOUR_SERVER:PORT/plugin/tracker.js"
 *     data-server="ws://YOUR_SERVER:PORT"
 *     data-api-key="YOUR_API_KEY_FROM_DASHBOARD">
 *   </script>
 *
 * All config is supplied via data-* attributes on the script tag.
 * No values are hardcoded in this file.
 *
 * data-api-key   Your API key from the CartGuardian dashboard (required)
 * data-server    WebSocket server URL (required)
 *
 * Public API (call from your store JS):
 *   CartGuardian.updateCart(value, items, email)  — call when cart changes
 *   CartGuardian.trackConversion()               — call on purchase success
 *   CartGuardian.triggerEvent(eventType)         — manual test trigger
 *   CartGuardian.setConfig(overrides)            — override config at runtime
 */

(function (window, document) {
  'use strict';

  // ── Read config from script tag data attributes ──────────────
  // These are the ONLY place values are set — no hardcoded fallbacks
  // for server or tenant. Both are required and must be supplied by
  // the website operator via data-* attributes.

  function getScriptTag() {
    return (
      document.currentScript ||
      document.querySelector('script[data-server]') ||
      document.querySelector('script[src*="tracker.js"]')
    );
  }

  function readConfig() {
    const tag = getScriptTag();
    if (!tag) {
      console.warn('[CartGuardian] Could not find own script tag. Pass data-server and data-api-key.');
      return null;
    }

    const server = tag.dataset.server;
    const apiKey = tag.dataset.apiKey || tag.dataset.apikey;

    if (!server) { console.error('[CartGuardian] data-server attribute is required'); return null; }
    if (!tenant) { console.error('[CartGuardian] data-api-key attribute is required'); return null; }

    return {
      serverUrl:        server.trim(),
      apiKey:           apiKey.trim(),
      // Optional overrides — all have safe defaults
      reconnectMaxTries: parseInt(tag.dataset.reconnectMax    || '5'),
      reconnectBaseMs:   parseInt(tag.dataset.reconnectBaseMs || '2000'),
      idleTimeoutMs:     parseInt(tag.dataset.idleTimeoutMs   || '20000'),
      exitIntentCoolMs:  parseInt(tag.dataset.exitCoolMs      || '30000'),
      cardDismissSecs:   parseInt(tag.dataset.cardDismissSecs || '30'),
    };
  }

  const CONFIG = readConfig();
  if (!CONFIG) return; // Required config missing — bail out silently

  // ── State ─────────────────────────────────────────────────────
  let ws, sessionId;
  let reconnectAttempts = 0;
  let idleTimer, exitIntentTimer;
  let exitIntentFired = false;

  let cartState = {
    cartValue:      0,
    cartItems:      [],
    customer_email: null,
  };

  // ── WebSocket ─────────────────────────────────────────────────

  function connect() {
    try {
      ws = new WebSocket(CONFIG.serverUrl + '?apiKey=' + encodeURIComponent(CONFIG.apiKey));
    } catch (e) {
      console.warn('[CartGuardian] WebSocket connection failed:', e.message);
      scheduleReconnect();
      return;
    }

    ws.onopen = () => {
      reconnectAttempts = 0;
      console.log('[CartGuardian] ✅ Connected');
    };

    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data);
        handleServerMessage(msg);
      } catch (e) {
        // Ignore malformed messages
      }
    };

    ws.onclose = () => {
      console.log('[CartGuardian] Disconnected');
      scheduleReconnect();
    };

    ws.onerror = () => {
      // onclose fires after onerror — handled there
    };
  }

  function scheduleReconnect() {
    if (reconnectAttempts >= CONFIG.reconnectMaxTries) return;
    const delay = CONFIG.reconnectBaseMs * Math.pow(2, reconnectAttempts);
    reconnectAttempts++;
    setTimeout(connect, delay);
  }

  function sendEvent(eventType, extraData) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const payload = {
      type:      'event',
      eventType,
      data:      Object.assign({}, cartState, extraData || {}),
    };
    ws.send(JSON.stringify(payload));
    if (window.__CG_DEBUG__) {
      console.log(`[CartGuardian] 📡 ${eventType}`, payload.data);
    }
  }

  function handleServerMessage(msg) {
    if (msg.type === 'session_started') {
      sessionId = msg.sessionId;
      console.log(`[CartGuardian] Session: ${sessionId.slice(0, 8)}... | group: ${msg.group}`);
      // Emit custom event so the host page can read session info if needed
      window.dispatchEvent(new CustomEvent('cg:session', { detail: msg }));
    }

    if (msg.type === 'intervention') {
      console.log('[CartGuardian] 🎯 Intervention:', msg.action);
      showInterventionCard(msg);
      window.dispatchEvent(new CustomEvent('cg:intervention', { detail: msg }));
    }
  }

  // ── Behaviour tracking ────────────────────────────────────────

  // Exit intent — mouse moves toward top of page
  document.addEventListener('mousemove', (e) => {
    if (exitIntentFired) return;
    if (e.clientY < 20 && e.movementY < -5) {
      exitIntentFired = true;
      sendEvent('exit_intent');
      exitIntentTimer = setTimeout(() => { exitIntentFired = false; }, CONFIG.exitIntentCoolMs);
    }
  });

  // Tab switch / background
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) sendEvent('tab_switch');
  });

  // Idle detection
  function resetIdleTimer() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => sendEvent('idle'), CONFIG.idleTimeoutMs);
  }
  ['mousemove', 'keydown', 'scroll', 'click', 'touchstart'].forEach(evt => {
    document.addEventListener(evt, resetIdleTimer, { passive: true });
  });
  resetIdleTimer();

  // Scroll depth (negative score — engaged visitors)
  let maxScrollPct = 0;
  window.addEventListener('scroll', () => {
    const docH = document.body.scrollHeight - window.innerHeight;
    if (docH <= 0) return;
    const pct = Math.round((window.scrollY / docH) * 100);
    if (pct > maxScrollPct + 25) {
      maxScrollPct = pct;
      if (pct >= 80) sendEvent('scroll_depth_down');
    }
  }, { passive: true });

  // Hover watchers — attach after DOM is ready
  function attachHoverWatchers() {
    watchHover('[class*="price"],[data-price],[id*="price"]',    'price_hover');
    watchHover('[class*="return"],[href*="return"],[id*="return"]', 'returns_hover');
    watchHover('[class*="shipping"],[href*="shipping"]',         'price_hover');
    watchHover('[class*="size"],[name*="size"],[id*="size"]',    'size_confusion');
    watchHover('[class*="payment"],[id*="payment"]',             'payment_stall');
  }

  function watchHover(selector, eventType) {
    document.querySelectorAll(selector).forEach(el => {
      el.addEventListener('mouseenter', () => sendEvent(eventType), { once: true, passive: true });
    });
  }

  // ── Public API ────────────────────────────────────────────────

  window.CartGuardian = {
    /**
     * Call when cart changes.
     * @param {number}   value  - Cart total
     * @param {Array}    items  - Array of { name, price, qty }
     * @param {string}   email  - Customer email (optional)
     */
    updateCart: function (value, items, email) {
      cartState.cartValue      = parseFloat(value) || 0;
      cartState.cartItems      = Array.isArray(items) ? items : [];
      cartState.customer_email = email || null;
      sendEvent('add_to_cart', cartState);
    },

    /**
     * Call when customer completes a purchase.
     * Signals Agent 4 to record a recovery.
     */
    trackConversion: function () {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'converted', sessionId }));
      }
    },

    /**
     * Manually trigger any event (for testing via browser console or Debug Panel).
     * @param {string} eventType - Any event from the allowed list
     */
    triggerEvent: function (eventType) {
      sendEvent(eventType);
    },

    /**
     * Override config values at runtime.
     * @param {object} overrides - e.g. { idleTimeoutMs: 10000 }
     */
    setConfig: function (overrides) {
      Object.assign(CONFIG, overrides);
    },

    /** Read current session ID */
    getSessionId: function () { return sessionId; },
  };

  // ══════════════════════════════════════════════════════════════
  // ── Intervention Card UI ──────────────────────────────────────
  // ══════════════════════════════════════════════════════════════

  function injectStyles() {
    if (document.getElementById('__cg_styles__')) return;
    const style    = document.createElement('style');
    style.id       = '__cg_styles__';
    style.textContent = `
      /* CartGuardian — Intervention Card */
      #__cg_wrap__ *{box-sizing:border-box;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;margin:0;padding:0}
      #__cg_card__{
        position:fixed;bottom:24px;right:24px;width:340px;max-width:calc(100vw - 32px);
        background:#fff;border-radius:20px;
        box-shadow:0 24px 64px rgba(0,0,0,.18),0 4px 16px rgba(0,0,0,.08);
        transform:translateY(140%);opacity:0;
        transition:transform .45s cubic-bezier(.34,1.56,.64,1),opacity .3s ease;
        z-index:2147483647;overflow:hidden
      }
      #__cg_card__.cg-in{transform:translateY(0);opacity:1}
      #__cg_card__.cg-out{transform:translateY(140%);opacity:0;transition:transform .3s ease,opacity .3s ease}
      .cg-header{
        background:linear-gradient(135deg,#6366f1 0%,#8b5cf6 100%);
        padding:14px 16px;display:flex;align-items:center;justify-content:space-between
      }
      .cg-badge{display:flex;align-items:center;gap:8px}
      .cg-icon{width:28px;height:28px;background:rgba(255,255,255,.2);border-radius:8px;display:flex;align-items:center;justify-content:center;font-size:14px}
      .cg-brand{color:#fff;font-size:12px;font-weight:600;letter-spacing:.3px;opacity:.9}
      .cg-close{background:rgba(255,255,255,.2);border:none;color:#fff;cursor:pointer;width:28px;height:28px;border-radius:50%;font-size:14px;font-weight:600;display:flex;align-items:center;justify-content:center;transition:background .2s;line-height:1}
      .cg-close:hover{background:rgba(255,255,255,.35)}
      .cg-body{padding:20px 18px 16px}
      .cg-message{font-size:14.5px;color:#1a1a2e;line-height:1.55;font-weight:500;margin-bottom:16px}
      .cg-offer{background:linear-gradient(135deg,#f0fdf4,#dcfce7);border:1.5px dashed #22c55e;border-radius:12px;padding:12px 14px;margin-bottom:16px;display:flex;align-items:center;justify-content:space-between}
      .cg-offer-label{font-size:11px;color:#16a34a;font-weight:600;text-transform:uppercase;letter-spacing:.5px}
      .cg-offer-code{font-size:18px;color:#15803d;font-weight:800;letter-spacing:2px;font-family:monospace}
      .cg-copy{background:#22c55e;color:#fff;border:none;border-radius:8px;padding:6px 12px;font-size:12px;font-weight:600;cursor:pointer;transition:background .2s;white-space:nowrap}
      .cg-copy:hover{background:#16a34a}
      .cg-copy.done{background:#15803d}
      .cg-actions{display:flex;flex-direction:column;gap:8px}
      .cg-btn-primary{background:linear-gradient(135deg,#6366f1,#8b5cf6);color:#fff;border:none;border-radius:12px;padding:13px;font-size:14px;font-weight:700;cursor:pointer;transition:transform .15s,box-shadow .15s;width:100%;text-align:center;box-shadow:0 4px 12px rgba(99,102,241,.35)}
      .cg-btn-primary:hover{transform:translateY(-1px);box-shadow:0 6px 20px rgba(99,102,241,.45)}
      .cg-btn-secondary{background:transparent;color:#6b7280;border:1px solid #e5e7eb;border-radius:12px;padding:10px;font-size:13px;cursor:pointer;transition:background .2s,color .2s;width:100%}
      .cg-btn-secondary:hover{background:#f9fafb;color:#374151}
      .cg-progress{height:3px;background:#e5e7eb;margin-top:14px;border-radius:2px;overflow:hidden}
      .cg-progress-bar{height:100%;background:linear-gradient(90deg,#6366f1,#8b5cf6);width:100%;border-radius:2px;transition:width 1s linear}
      .cg-footer{padding:8px 18px 10px;text-align:center}
      .cg-footer-text{font-size:10px;color:#d1d5db}
      @media(max-width:400px){#__cg_card__{bottom:0;right:0;left:0;width:100%;border-radius:20px 20px 0 0}}
    `;
    document.head.appendChild(style);
  }

  let dismissInterval;

  function showInterventionCard(msg) {
    injectStyles();

    // Remove any existing card
    const existing = document.getElementById('__cg_wrap__');
    if (existing) { clearInterval(dismissInterval); existing.remove(); }

    const { message, offerCode, offerValue } = msg;
    const dismissSecs = CONFIG.cardDismissSecs;

    const wrap = document.createElement('div');
    wrap.id = '__cg_wrap__';

    const card = document.createElement('div');
    card.id = '__cg_card__';
    card.innerHTML = `
      <div class="cg-header">
        <div class="cg-badge">
          <div class="cg-icon">🛒</div>
          <span class="cg-brand">Just for you</span>
        </div>
        <button class="cg-close" id="__cg_close__" aria-label="Close">✕</button>
      </div>
      <div class="cg-body">
        <p class="cg-message">${esc(message)}</p>
        ${offerCode ? `
        <div class="cg-offer">
          <div>
            <div class="cg-offer-label">${offerValue ? offerValue + '% off — use code' : 'Your code'}</div>
            <div class="cg-offer-code" id="__cg_code__">${esc(offerCode)}</div>
          </div>
          <button class="cg-copy" id="__cg_copy__">Copy</button>
        </div>` : ''}
        <div class="cg-actions">
          <button class="cg-btn-primary" id="__cg_primary__">
            ${offerCode ? '🎉 Claim My Discount' : '✅ Got It — Keep Shopping'}
          </button>
          <button class="cg-btn-secondary" id="__cg_dismiss__">Maybe later</button>
        </div>
        <div class="cg-progress">
          <div class="cg-progress-bar" id="__cg_bar__"></div>
        </div>
      </div>
      <div class="cg-footer"><span class="cg-footer-text">Powered by CartGuardian</span></div>
    `;

    wrap.appendChild(card);
    document.body.appendChild(wrap);

    // Animate in
    requestAnimationFrame(() => requestAnimationFrame(() => card.classList.add('cg-in')));

    // Countdown progress bar
    let timeLeft = dismissSecs;
    const bar    = card.querySelector('#__cg_bar__');
    dismissInterval = setInterval(() => {
      timeLeft--;
      if (bar) bar.style.width = `${Math.max(0, (timeLeft / dismissSecs) * 100)}%`;
      if (timeLeft <= 0) { clearInterval(dismissInterval); dismissCard(); }
    }, 1000);

    // Event bindings
    card.querySelector('#__cg_close__').addEventListener('click', dismissCard);
    card.querySelector('#__cg_dismiss__').addEventListener('click', dismissCard);

    card.querySelector('#__cg_primary__').addEventListener('click', () => {
      if (offerCode) {
        copyText(offerCode);
        card.querySelector('#__cg_primary__').textContent = '✅ Code copied — applying!';
      }
      setTimeout(dismissCard, 1200);
    });

    if (offerCode) {
      card.querySelector('#__cg_copy__').addEventListener('click', function () {
        copyText(offerCode);
        this.textContent = '✓ Done';
        this.classList.add('done');
        setTimeout(() => { this.textContent = 'Copy'; this.classList.remove('done'); }, 2000);
      });
    }
  }

  function dismissCard() {
    clearInterval(dismissInterval);
    const card = document.getElementById('__cg_card__');
    if (!card) return;
    card.classList.remove('cg-in');
    card.classList.add('cg-out');
    setTimeout(() => {
      const wrap = document.getElementById('__cg_wrap__');
      if (wrap) wrap.remove();
    }, 350);
  }

  function copyText(text) {
    if (navigator.clipboard) {
      navigator.clipboard.writeText(text).catch(() => legacyCopy(text));
    } else {
      legacyCopy(text);
    }
  }

  function legacyCopy(text) {
    const el = Object.assign(document.createElement('textarea'), {
      value: text, style: { position: 'fixed', opacity: '0' }
    });
    document.body.appendChild(el);
    el.select();
    try { document.execCommand('copy'); } catch (_) {}
    document.body.removeChild(el);
  }

  function esc(str) {
    return String(str || '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  // ── Initialise ────────────────────────────────────────────────
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => { connect(); attachHoverWatchers(); });
  } else {
    connect();
    attachHoverWatchers();
  }

})(window, document);
