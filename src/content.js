/*
 * No Scroll for Shorts — content script
 *
 * Runs on every youtube.com page (declared in manifest.json) but only does
 * anything on /shorts. The lock is built in three layers:
 *
 *   1. CSS freezes the Shorts feed scroller (overflow: hidden).
 *   2. Input guards cancel wheel, touch, vertical scroll keys and middle-click.
 *   3. A scroll guard restores the locked position if anything still moves it.
 *
 * The current Shorts UI uses one player ( #shorts-player ) that is moved
 * between .reel-video-in-sequence-new slots, so the extension locks the slot
 * holding the player. Older ytd-reel-video-renderer[is-active] UIs are kept as
 * fallbacks.
 *
 * Separately, while the extension is enabled, the nss-no-shorts-nav class hides
 * YouTube's Shorts entry in the desktop guide, the mini guide and the mobile
 * bottom bar. That rule is site-wide and independent of the /shorts lock.
 */
(() => {
  'use strict';

  const DEBUG = false;
  const DEFAULT_ENABLED = true;
  const INITIAL_SETTLE_MS = 1400;
  const NAV_SETTLE_MS = 1000;
  const URL_POLL_MS = 900;
  const PIN_CHECK_MS = 250;
  const BLOCKED_KEYS = new Set([
    'ArrowUp',
    'ArrowDown',
    'PageUp',
    'PageDown',
    'Home',
    'End',
  ]);

  const state = {
    enabled: DEFAULT_ENABLED,
    settingLoaded: false,
    running: false,
    root: null,
    scroller: null,
    activeItem: null,
    pinTop: 0,
    pinReady: false,
    settlePending: false,
    settleUntil: 0,
    settleTimer: 0,
    resizeTimer: 0,
    syncQueued: false,
    observer: null,
    inputAbort: null,
    lastHref: location.href,
  };

  const log = (...args) => {
    if (DEBUG) console.debug('[No Scroll for Shorts]', ...args);
  };

  function debugState(label) {
    if (!DEBUG) return;
    try {
      document.documentElement.dataset.nssDebug = JSON.stringify({
        label,
        enabled: state.enabled,
        running: state.running,
        pinReady: state.pinReady,
        settlePending: state.settlePending,
        settleIn: Math.round(state.settleUntil - performance.now()),
        pinTop: state.pinTop,
        scrollTop: state.scroller ? Math.round(state.scroller.scrollTop) : null,
        scroller: state.scroller
          ? state.scroller.id || state.scroller.tagName
          : null,
        active: state.activeItem
          ? state.activeItem.id || state.activeItem.tagName
          : null,
        guards: !!state.inputAbort,
      });
    } catch (error) {
      // debug only
    }
  }

  // Fallback progress bar state (created lazily only when the native bar is
  // clipped by a short viewport).
  let progressEl = null;
  let progressFill = null;
  let progressVideo = null;
  let progressVisible = false;
  let progressDragging = false;
  let noNativeBarSince = 0;

  // Tracks every finger in the current gesture. The mobile carousel reacts to
  // multi-finger swipes too, so a second touchstart must extend the guard
  // instead of resetting it.
  const touchGuard = {
    active: false,
    allowed: false,
    blocked: false,
    contacts: new Map(),
    log: [],
  };

  // The mobile carousel also reacts to pointer events. Track every pointer in
  // the gesture for the same reason.
  const pointerGuard = {
    allowed: false,
    blocked: false,
    pointers: new Map(),
  };

  function gestureAllowed(target, event) {
    return (
      isEditable(target) ||
      inShortsPanel(target) ||
      isPlayerControl(target) ||
      !shouldBlock(target, event)
    );
  }

  // Per-contact start and current positions, keyed by touch identifier or
  // pointer id. Contacts are added as fingers land, so a gesture that starts
  // with one finger and gains another still has a start position for both.
  function updateContacts(contacts, list, idOf) {
    const points = [];
    for (const item of list) {
      const id = idOf(item);
      let contact = contacts.get(id);
      if (!contact) {
        contact = {
          startX: item.clientX,
          startY: item.clientY,
          x: item.clientX,
          y: item.clientY,
        };
        contacts.set(id, contact);
      } else {
        contact.x = item.clientX;
        contact.y = item.clientY;
      }
      points.push(contact);
    }
    return points;
  }

  function rebaseContacts(points) {
    for (const point of points) {
      point.startX = point.x;
      point.startY = point.y;
    }
  }

  function trackContacts(contacts, list, idOf) {
    const before = contacts.size;
    const points = updateContacts(contacts, list, idOf);
    if (contacts.size > before) {
      // A finger joined (or a new gesture started): measure the next
      // movement from here, not from before the extra finger landed.
      rebaseContacts(points);
    }
    return points;
  }

  /*
   * Measures a gesture as the movement of the midpoint of all fingers plus
   * the change in their average distance from that midpoint. A multi-finger
   * swipe moves the midpoint (a pan); a pinch moves the fingers apart or
   * together while the midpoint stays put. This is what lets pinch-zoom keep
   * working while a two-finger vertical swipe is blocked.
   */
  function measureGesture(points) {
    const count = points.length;
    if (!count) return null;

    let startCx = 0;
    let startCy = 0;
    let cx = 0;
    let cy = 0;
    for (const point of points) {
      startCx += point.startX;
      startCy += point.startY;
      cx += point.x;
      cy += point.y;
    }
    startCx /= count;
    startCy /= count;
    cx /= count;
    cy /= count;

    let startSpread = 0;
    let spread = 0;
    for (const point of points) {
      startSpread += Math.hypot(point.startX - startCx, point.startY - startCy);
      spread += Math.hypot(point.x - cx, point.y - cy);
    }
    startSpread /= count;
    spread /= count;

    return {
      count,
      dx: cx - startCx,
      dy: cy - startCy,
      spread: spread - startSpread,
      distance: Math.hypot(cx - startCx, cy - startCy),
    };
  }

  function isPinch(metrics) {
    if (!metrics || metrics.count < 2) return false;
    return (
      Math.abs(metrics.spread) >= 12 &&
      Math.abs(metrics.spread) >= metrics.distance * 0.75
    );
  }

  // Only a vertical drag is a one-finger feed swipe; horizontal drags
  // (seeking) and taps are left alone. With two or more fingers, any
  // coordinated pan is blocked, in any direction, so a two-finger swipe or a
  // diagonal drag cannot slip past. A pinch is never treated as a feed swipe.
  function isFeedPan(metrics) {
    if (!metrics || isPinch(metrics)) return false;
    if (metrics.distance < 12) return false;
    if (metrics.count > 1) return true;
    return Math.abs(metrics.dy) > Math.abs(metrics.dx);
  }

  function blockGestureEvent(event) {
    if (event.cancelable) event.preventDefault();
    event.stopImmediatePropagation();
  }

  function debugTouch(label, extra = {}) {
    if (!DEBUG) return;
    try {
      const entry = {
        label,
        active: touchGuard.active,
        allowed: touchGuard.allowed,
        blocked: touchGuard.blocked,
        fingers: touchGuard.contacts.size,
        ...extra,
      };
      touchGuard.log.push(entry);
      if (touchGuard.log.length > 40) touchGuard.log.shift();
      document.documentElement.dataset.nssTouch = JSON.stringify(entry);
    } catch (error) {
      // debug only
    }
  }

  const shortsPage = () => /^\/shorts(?:\/|$)/.test(location.pathname);

  const toElement = (target) => {
    if (target instanceof Element) return target;
    if (target && target.parentElement instanceof Element) return target.parentElement;
    return null;
  };

  function findRoot() {
    return (
      document.querySelector('ytd-shorts, ytm-shorts, shorts-carousel') ||
      // Mobile YouTube keeps the Shorts player under ytm-app. Using it as a
      // fallback lets the guards start before the carousel has mounted.
      document.querySelector('ytm-app') ||
      null
    );
  }

  function normalizeItem(el) {
    if (!el) return null;
    return (
      el.closest('#carousel-player-slot') ||
      el.closest('.reel-video-in-sequence-new') ||
      el.closest('ytd-reel-video-renderer') ||
      el.closest('ytd-reel-video-renderer-cow') ||
      el.closest('ytm-reel-video-renderer') ||
      el.closest('ytm-shorts-player-renderer') ||
      el
    );
  }

  function findActiveItem(root) {
    if (!root) return null;

    // Current UI: the single live player sits inside the active slot. On
    // mobile web the player is #movie_player, also inside the floating slot.
    const player = root.querySelector(
      '#shorts-player, #movie_player, ytm-shorts-player-renderer'
    );
    if (player) {
      const fromPlayer = normalizeItem(player);
      if (fromPlayer) return fromPlayer;
    }

    // Mobile web: one floating player slot is repositioned over the active
    // carousel item.
    const mobileSlot = root.querySelector('#carousel-player-slot');
    if (mobileSlot) return mobileSlot;

    // Older UI: explicit active marker.
    const marked = root.querySelector(
      'ytd-reel-video-renderer[is-active], ytm-reel-video-renderer[is-active]'
    );
    if (marked) return normalizeItem(marked);

    // New "COW" renderer, even if the player is still initialising.
    const cow = root.querySelector(
      'ytd-reel-video-renderer-cow, ytm-reel-video-renderer-cow'
    );
    if (cow) return normalizeItem(cow);

    // Last resort: the slot closest to the middle of the viewport.
    const items = root.querySelectorAll(
      '.reel-video-in-sequence-new, ytd-reel-video-renderer, ytm-reel-video-renderer'
    );
    if (!items.length) return null;

    const middle = window.innerHeight / 2;
    let best = null;
    let bestDistance = Infinity;
    for (const item of items) {
      const rect = item.getBoundingClientRect();
      if (rect.height <= 0) continue;
      const distance = Math.abs(rect.top + rect.height / 2 - middle);
      if (distance < bestDistance) {
        best = item;
        bestDistance = distance;
      }
    }
    return best;
  }

  function findScroller(root, item) {
    const known = root.querySelector('#shorts-container');
    if (known) return known;

    // Mobile web: the carousel viewport. It moves by transform rather than
    // scrollTop, but it is still the feed element to freeze.
    const carousel = root.querySelector('#carousel-scrollable-wrapper');
    if (carousel) return carousel;

    let node = item || root;
    for (let i = 0; node && node !== document.documentElement && i < 40; i += 1) {
      const style = getComputedStyle(node);
      if (
        /(auto|scroll|overlay)/.test(style.overflowY) &&
        node.scrollHeight > node.clientHeight + 2
      ) {
        return node;
      }
      node = node.parentElement;
    }

    const doc = document.scrollingElement;
    if (doc && doc.scrollHeight > doc.clientHeight + 2) return doc;

    // Last resort: lock the document itself so a late-mounting feed cannot
    // scroll the page underneath the guards.
    return doc || document.body;
  }

  function isDocScroller(scroller) {
    const doc = document.scrollingElement;
    return (
      scroller === doc ||
      scroller === document.body ||
      scroller === document.documentElement
    );
  }

  function getScrollerTop(scroller = state.scroller) {
    if (!scroller) return 0;
    if (isDocScroller(scroller)) {
      const doc = document.scrollingElement;
      return window.scrollY || (doc ? doc.scrollTop : 0);
    }
    return scroller.scrollTop;
  }

  function setScrollerTop(scroller, top) {
    if (!scroller) return;
    if (isDocScroller(scroller)) {
      const doc = document.scrollingElement;
      if (doc) doc.scrollTop = top;
      else window.scrollTo(0, top);
      return;
    }
    scroller.scrollTop = top;
  }

  function computeItemTop(item, scroller) {
    if (!item || !scroller || !item.isConnected) return null;
    const itemRect = item.getBoundingClientRect();
    if (itemRect.height <= 0) return null;

    if (isDocScroller(scroller)) {
      return Math.round(getScrollerTop(scroller) + itemRect.top);
    }

    const scrollerRect = scroller.getBoundingClientRect();
    return Math.round(scroller.scrollTop + itemRect.top - scrollerRect.top);
  }

  function computePinTop() {
    return computeItemTop(state.activeItem, state.scroller);
  }

  function alignToActive() {
    if (!state.running) return;
    const top = computePinTop();
    if (top == null) return;
    state.pinTop = top;
    if (state.scroller && Math.abs(state.scroller.scrollTop - top) > 1) {
      state.scroller.scrollTop = top;
      log('aligned to', top);
    }
    debugState('align');
    updateProgressBar();
  }

  /*
   * During a settle window the scroll guard is paused so YouTube can move the
   * player to a new Short after an intentional navigation. User input stays
   * blocked the whole time; only programmatic movement is allowed.
   */
  function beginSettle(ms) {
    if (!state.running) return;
    const until = Date.now() + ms;
    // Never shorten a settle window that is already running; a later event
    // (for example yt-navigate-finish) can only extend it.
    if (state.settlePending && until <= state.settleUntil) return;
    state.settleUntil = until;
    state.settlePending = true;
    debugState('settle-start');
    window.clearTimeout(state.settleTimer);
    state.settleTimer = window.setTimeout(() => {
      state.settleTimer = 0;
      state.settlePending = false;
      state.settleUntil = 0;
      alignToActive();
      debugState('settle-end');
    }, until - Date.now());
  }

  function queueSync() {
    if (state.syncQueued) return;
    state.syncQueued = true;
    requestAnimationFrame(() => {
      state.syncQueued = false;
      sync();
    });
  }

  function startObserver(root) {
    if (state.observer) state.observer.disconnect();
    state.observer = new MutationObserver(() => queueSync());
    state.observer.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['is-active'],
    });
  }

  function start(root) {
    if (state.running) return;
    state.running = true;
    state.root = root;
    state.pinReady = false;
    state.pinTop = 0;
    document.documentElement.classList.add('nss-active');
    attachInputGuards();
    startObserver(root);
    debugState('start');
    log('started');
  }

  function deactivate() {
    if (state.observer) {
      state.observer.disconnect();
      state.observer = null;
    }
    if (state.inputAbort) {
      state.inputAbort.abort();
      state.inputAbort = null;
    }
    window.clearTimeout(state.settleTimer);
    window.clearTimeout(state.resizeTimer);
    hideProgressBar(true);
    document.documentElement.classList.remove('nss-active', 'nss-doc-lock');
    if (state.scroller) state.scroller.removeAttribute('data-nss-lock');
    resetTouchGuard();
    resetPointerGuard();

    state.running = false;
    state.root = null;
    state.scroller = null;
    state.activeItem = null;
    state.pinTop = 0;
    state.pinReady = false;
    state.settlePending = false;
    state.settleUntil = 0;
    state.settleTimer = 0;
    state.resizeTimer = 0;
    debugState('deactivate');
    log('stopped');
  }

  function syncState() {
    if (!state.settingLoaded) return;
    if (!state.enabled) {
      deactivate();
      return;
    }
    if (!shortsPage()) {
      deactivate();
      return;
    }

    const root = findRoot();
    if (!root) {
      if (!shortsPage()) {
        deactivate();
        return;
      }
      // The Shorts UI may not have mounted yet. Keep the guards active so a
      // swipe during loading cannot escape the lock.
      if (!state.running) start(document.body);
      return;
    }

    if (state.running && root !== state.root) {
      // YouTube replaced its Shorts root; start clean on the new one.
      if (state.scroller) state.scroller.removeAttribute('data-nss-lock');
      if (state.observer) state.observer.disconnect();
      state.root = root;
      state.scroller = null;
      state.activeItem = null;
      state.pinReady = false;
      document.documentElement.classList.remove('nss-doc-lock');
      startObserver(root);
    }

    if (!state.running) start(root);

    const item = findActiveItem(root);
    if (!item) return;

    const scroller = findScroller(root, item);
    if (!scroller) return;

    let changed = false;

    if (scroller !== state.scroller) {
      if (state.scroller) state.scroller.removeAttribute('data-nss-lock');
      state.scroller = scroller;
      scroller.setAttribute('data-nss-lock', '');
      const doc = document.scrollingElement;
      document.documentElement.classList.toggle(
        'nss-doc-lock',
        scroller === doc ||
          scroller === document.body ||
          scroller === document.documentElement
      );
      changed = true;
    }

    if (!state.pinReady) {
      state.activeItem = item;
      state.pinTop = computePinTop() ?? 0;
      state.pinReady = true;
      beginSettle(INITIAL_SETTLE_MS);
      return;
    }

    // Enforce the locked position on every sync, not only on scroll events.
    // The feed can be scrolled before the guards attach, or YouTube can move
    // it programmatically without a scroll event.
    if (!state.settlePending && enforcePin()) return;

    if (item !== state.activeItem) {
      if (!state.settlePending) {
        const top = computeItemTop(item, scroller);
        if (top == null || Math.abs(top - state.pinTop) > 1) {
          setScrollerTop(scroller, state.pinTop);
          debugState('pin-restore');
          return;
        }
      }
      state.activeItem = item;
      changed = true;
    }

    if (!changed) return;

    if (!state.settlePending) {
      const top = computePinTop();
      if (top != null && Math.abs(top - state.pinTop) <= 1) {
        state.pinTop = top;
        alignToActive();
      } else {
        setScrollerTop(scroller, state.pinTop);
        debugState('pin-restore');
      }
    }
  }

  function sync() {
    syncState();
    updateProgressBar();
    debugState('sync');
  }

  function enforcePin() {
    if (
      !state.running ||
      !state.enabled ||
      !state.pinReady ||
      state.settlePending
    ) {
      return false;
    }
    const scroller = state.scroller;
    if (!scroller) return false;
    if (!state.activeItem || !state.activeItem.isConnected) return false;
    if (Math.abs(getScrollerTop(scroller) - state.pinTop) <= 1) return false;
    setScrollerTop(scroller, state.pinTop);
    debugState('pin-restore');
    return true;
  }

  /* ----------------------------------------------------------------------- *
   * Input guards
   * ----------------------------------------------------------------------- */

  function insideShorts(target) {
    const el = toElement(target);
    if (!el) return false;
    if (el === document.body || el === document.documentElement) return true;
    if (
      el.closest(
        'ytd-shorts, ytm-shorts, shorts-carousel, #carousel-scrollable-wrapper, ' +
          '#shorts-container, #movie_player, #player, ' +
          'ytm-shorts-gesture-overlay-controls'
      )
    ) {
      return true;
    }
    if (
      state.scroller &&
      state.scroller !== document.body &&
      state.scroller !== document.documentElement &&
      state.scroller.contains(el)
    ) {
      return true;
    }
    return !!state.activeItem && state.activeItem.contains(el);
  }

  function isEditable(target) {
    const el = toElement(target);
    if (!el) return false;
    if (el.isContentEditable) return true;
    return !!el.closest(
      'input, textarea, select, [contenteditable="true"], [contenteditable="plaintext-only"]'
    );
  }

  function hasInnerScroller(target) {
    const el = toElement(target);
    if (!el) return false;

    let node = el;
    for (let i = 0; node && node !== document.body && i < 50; i += 1) {
      if (node === state.scroller) return false;
      if (
        node.matches(
          '#shorts-container, #carousel-scrollable-wrapper, ytd-shorts, ' +
            'ytm-shorts, shorts-carousel'
        )
      ) {
        return false;
      }
      if (node !== document.documentElement) {
        const style = getComputedStyle(node);
        if (
          /(auto|scroll|overlay)/.test(style.overflowY) &&
          node.scrollHeight > node.clientHeight + 2
        ) {
          return true;
        }
      }
      node = node.parentElement;
    }
    return false;
  }

  function isPlayerControl(target) {
    const el = toElement(target);
    return !!el && !!el.closest(
      '.ytp-chrome-bottom, .ytp-progress-bar-container, .ytp-volume-panel, ' +
        '.ytdReelVideoRendererPlayerControls, #scrubber, [role="slider"]'
    );
  }

  function inShortsPanel(target) {
    const el = toElement(target);
    return !!el && !!el.closest(
      '#shorts-panel-container, #anchored-panel, ' +
        'ytm-bottom-sheet-renderer, bottom-sheet-container, ' +
        'ytm-engagement-panel, [role="dialog"]'
    );
  }

  function shouldBlock(target, event) {
    if (!state.running || !state.enabled) return false;
    if (!insideShorts(target)) return false;
    if (event && (event.ctrlKey || event.metaKey)) return false;
    if (isEditable(target)) return false;
    // Comments, description and other side panels are their own scroll areas.
    if (inShortsPanel(target)) return false;
    if (hasInnerScroller(target)) return false;
    return true;
  }

  function onWheel(event) {
    if (!shouldBlock(event.target, event)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  function resetTouchGuard() {
    touchGuard.active = false;
    touchGuard.allowed = false;
    touchGuard.blocked = false;
    touchGuard.contacts.clear();
  }

  function onTouchStart(event) {
    if (!state.running || !state.enabled) {
      resetTouchGuard();
      return;
    }
    if (!event.touches || event.touches.length === 0) {
      resetTouchGuard();
      return;
    }

    if (!touchGuard.active) {
      touchGuard.active = true;
      touchGuard.allowed = gestureAllowed(event.target, event);
      touchGuard.blocked = false;
    } else if (
      touchGuard.allowed &&
      !gestureAllowed(event.target, event)
    ) {
      // A new finger landed on the feed, not on the control or panel the
      // gesture started on: from here the gesture is lockable again.
      touchGuard.allowed = false;
    }

    trackContacts(
      touchGuard.contacts,
      event.touches,
      (touch) => touch.identifier
    );
    debugTouch('start', {
      target:
        event.target && event.target.tagName
          ? event.target.tagName + '.' + String(event.target.className || '').slice(0, 60)
          : null,
      inPanel: inShortsPanel(event.target),
      inControl: isPlayerControl(event.target),
      shouldBlock: shouldBlock(event.target, event),
      touches: event.touches.length,
    });
  }

  function onTouchMove(event) {
    if (!state.running || !state.enabled) {
      resetTouchGuard();
      return;
    }
    // Never skip multi-touch moves here: the mobile carousel treats a
    // two-finger vertical drag as a feed swipe. Pinch-zoom is exempted by
    // isFeedPan(), not by the number of touches.
    if (!event.touches || event.touches.length === 0) return;

    if (!touchGuard.active) {
      // Synthetic touchmove without a recorded touchstart: start tracking now
      // so a multi-finger swipe is still measured from its first move.
      touchGuard.active = true;
      touchGuard.allowed = gestureAllowed(event.target, event);
      touchGuard.blocked = false;
    }

    const points = trackContacts(
      touchGuard.contacts,
      event.touches,
      (touch) => touch.identifier
    );

    if (touchGuard.allowed) {
      debugTouch('move-allowed');
      return;
    }

    if (touchGuard.blocked) {
      debugTouch('move-blocked');
      blockGestureEvent(event);
      return;
    }

    const metrics = measureGesture(points);
    if (!isFeedPan(metrics)) {
      debugTouch('move-free', {
        dx: Math.round(metrics ? metrics.dx : 0),
        dy: Math.round(metrics ? metrics.dy : 0),
        spread: Math.round(metrics ? metrics.spread : 0),
      });
      return;
    }

    touchGuard.blocked = true;
    debugTouch('move-blocked', {
      dx: Math.round(metrics.dx),
      dy: Math.round(metrics.dy),
      spread: Math.round(metrics.spread),
      fingers: metrics.count,
    });
    blockGestureEvent(event);
  }

  function onTouchEnd(event) {
    if (!touchGuard.active) return;
    const wasBlocked = touchGuard.blocked;
    debugTouch('end', {
      wasBlocked,
      touches: event.touches ? event.touches.length : 0,
    });
    if (wasBlocked) {
      // The mobile carousel decides on touchend as well; stopping it here
      // keeps a blocked swipe from navigating. Stay blocked until every
      // finger is up so lifting one finger does not open the gate.
      blockGestureEvent(event);
    }
    if (event.changedTouches) {
      for (const touch of event.changedTouches) {
        touchGuard.contacts.delete(touch.identifier);
      }
    }
    if (!event.touches || event.touches.length === 0) {
      resetTouchGuard();
    } else {
      // The remaining fingers continue as a fresh gesture. Rebase their start
      // positions so movement before this point cannot mask a swipe.
      rebaseContacts(
        updateContacts(
          touchGuard.contacts,
          event.touches,
          (touch) => touch.identifier
        )
      );
    }
  }

  function onTouchCancel(event) {
    if (!touchGuard.active) return;
    debugTouch('cancel');
    if (event.changedTouches) {
      for (const touch of event.changedTouches) {
        touchGuard.contacts.delete(touch.identifier);
      }
    }
    if (!event.touches || event.touches.length === 0) {
      resetTouchGuard();
    } else {
      rebaseContacts(
        updateContacts(
          touchGuard.contacts,
          event.touches,
          (touch) => touch.identifier
        )
      );
    }
  }

  function resetPointerGuard() {
    pointerGuard.allowed = false;
    pointerGuard.blocked = false;
    pointerGuard.pointers.clear();
  }

  function onPointerDown(event) {
    if (event.pointerType === 'mouse') {
      resetPointerGuard();
      return;
    }
    if (!state.running || !state.enabled) {
      resetPointerGuard();
      return;
    }

    if (pointerGuard.pointers.size === 0) {
      pointerGuard.allowed = gestureAllowed(event.target, event);
      pointerGuard.blocked = false;
    } else if (
      pointerGuard.allowed &&
      !gestureAllowed(event.target, event)
    ) {
      pointerGuard.allowed = false;
    }

    trackContacts(
      pointerGuard.pointers,
      [event],
      (pointer) => pointer.pointerId
    );
  }

  function onPointerMove(event) {
    const contact = pointerGuard.pointers.get(event.pointerId);
    if (!contact) return;
    contact.x = event.clientX;
    contact.y = event.clientY;

    if (pointerGuard.allowed) return;
    if (pointerGuard.blocked) {
      blockGestureEvent(event);
      return;
    }

    const metrics = measureGesture([...pointerGuard.pointers.values()]);
    if (!isFeedPan(metrics)) return;

    pointerGuard.blocked = true;
    blockGestureEvent(event);
  }

  function onPointerUp(event) {
    if (!pointerGuard.pointers.has(event.pointerId)) return;
    if (pointerGuard.blocked) {
      blockGestureEvent(event);
    }
    pointerGuard.pointers.delete(event.pointerId);
    if (pointerGuard.pointers.size === 0) {
      resetPointerGuard();
    } else {
      rebaseContacts([...pointerGuard.pointers.values()]);
    }
  }

  function onPointerCancel(event) {
    if (!pointerGuard.pointers.has(event.pointerId)) return;
    pointerGuard.pointers.delete(event.pointerId);
    if (pointerGuard.pointers.size === 0) {
      resetPointerGuard();
    } else {
      rebaseContacts([...pointerGuard.pointers.values()]);
    }
  }

  function onKeyDown(event) {
    if (!state.running || !state.enabled) return;
    if (!BLOCKED_KEYS.has(event.key)) return;
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (isEditable(event.target)) return;

    const el = toElement(event.target);
    if (!el) return;

    // Do not break menus, listboxes, sliders or other arrow-key widgets.
    if (el.closest(
      '[role="menu"], [role="menuitem"], [role="listbox"], [role="option"], ' +
        '[role="combobox"], [role="slider"], [role="textbox"], ' +
        'tp-yt-paper-listbox, tp-yt-paper-dropdown-menu'
    )) {
      return;
    }

    const pageLevelFocus = el === document.body || el === document.documentElement;
    if (!pageLevelFocus && !insideShorts(el)) return;
    if (inShortsPanel(el)) return;
    if (hasInnerScroller(el)) return;

    event.preventDefault();
    event.stopImmediatePropagation();
  }

  function isSpaceControl(el) {
    if (!el || !(el instanceof Element)) return false;
    return !!el.closest(
      'button, a[href], input, select, textarea, summary, ' +
        '[role="button"]:not(#player-container), [role="menuitem"], ' +
        '[role="checkbox"], [role="switch"], [role="tab"], [role="slider"]'
    );
  }

  function activePlayer() {
    return document.querySelector(
      'ytd-shorts #shorts-player, ytm-shorts-player-renderer, #movie_player, #shorts-player'
    );
  }

  /*
   * Space is the one shortcut the Shorts player does not reliably handle
   * itself (K works, Space often does nothing). Handle it explicitly while
   * the lock is active, but never steal Space from a focused button, link or
   * input.
   */
  function onSpaceKey(event) {
    if (!state.running || !state.enabled) return;
    if (event.code !== 'Space' && event.key !== ' ') return;
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;

    const targetEl = toElement(event.target);
    const activeEl = document.activeElement;
    const focusEl =
      activeEl && activeEl !== document.body && activeEl !== document.documentElement
        ? activeEl
        : targetEl;

    if (!focusEl || isEditable(focusEl)) return;
    if (isSpaceControl(targetEl) || isSpaceControl(focusEl)) return;

    const player = activePlayer();
    if (!player) return;

    const focusInPlayer =
      player === focusEl ||
      player.contains(focusEl) ||
      !!focusEl.closest('#player-container');
    const pageFocus =
      focusEl === document.body || focusEl === document.documentElement;
    if (!focusInPlayer && !pageFocus) return;

    // A dialog or menu above the player should receive Space normally.
    const dialogOpen = [...document.querySelectorAll(
      'tp-yt-paper-dialog[opened], [role="dialog"][aria-modal="true"]'
    )].some((dialog) => {
      const rect = dialog.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    });
    if (dialogOpen) return;

    const video = player.querySelector('video');
    if (!video) return;

    if (event.repeat) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }

    event.preventDefault();
    event.stopImmediatePropagation();

    try {
      if (typeof player.playVideo === 'function' && typeof player.pauseVideo === 'function') {
        if (video.paused) player.playVideo();
        else player.pauseVideo();
      } else if (video.paused) {
        const result = video.play();
        if (result && typeof result.catch === 'function') result.catch(() => {});
      } else {
        video.pause();
      }
    } catch (error) {
      if (video.paused) {
        const result = video.play();
        if (result && typeof result.catch === 'function') result.catch(() => {});
      } else {
        video.pause();
      }
    }

    updateProgressBar();
  }

  /* ----------------------------------------------------------------------- *
   * Fallback progress bar
   * ----------------------------------------------------------------------- */

  function activeVideo() {
    return document.querySelector(
      'ytd-shorts #shorts-player video.html5-main-video, ' +
        'ytd-shorts #shorts-player video, ' +
        '#movie_player video.html5-main-video, #movie_player video, ' +
        '#shorts-player video, ytm-shorts-player-renderer video'
    );
  }

  function nativeProgressVisible() {
    const candidates = document.querySelectorAll(
      '.ytProgressBarLineProgressBarLine, yt-progress-bar, #scrubber, ' +
        '.ytp-progress-bar-container'
    );
    const scroller = state.scroller;
    const scrollerRect = scroller ? scroller.getBoundingClientRect() : null;

    for (const bar of candidates) {
      const rect = bar.getBoundingClientRect();
      if (rect.width < 40 || rect.height <= 0) continue;
      if (rect.top < 0 || rect.bottom > window.innerHeight) continue;
      if (
        scrollerRect &&
        (rect.top < scrollerRect.top || rect.bottom > scrollerRect.bottom + 1)
      ) {
        continue;
      }

      const style = getComputedStyle(bar);
      if (
        style.display === 'none' ||
        style.visibility === 'hidden' ||
        Number(style.opacity) === 0
      ) {
        continue;
      }

      // Make sure the bar is actually on top and not covered by something.
      const topEl = document.elementFromPoint(
        Math.round(rect.left + rect.width / 2),
        Math.round(rect.top + Math.max(1, rect.height / 2))
      );
      if (!topEl) continue;
      if (!(bar === topEl || bar.contains(topEl) || topEl.contains(bar))) continue;

      return true;
    }
    return false;
  }

  function nativeProgressExists() {
    return !!document.querySelector(
      '.ytProgressBarLineProgressBarLine, yt-progress-bar, #scrubber, ' +
        '.ytp-progress-bar-container'
    );
  }

  function ensureProgressElement() {
    if (progressEl && progressEl.isConnected) return;

    progressEl = document.createElement('div');
    progressEl.id = 'nss-progress';
    progressEl.setAttribute('aria-hidden', 'true');

    progressFill = document.createElement('div');
    progressFill.className = 'nss-progress-fill';
    progressEl.appendChild(progressFill);

    (document.body || document.documentElement).appendChild(progressEl);

    progressEl.addEventListener('pointerdown', onProgressPointerDown, {
      passive: false,
    });
    progressEl.addEventListener('pointermove', onProgressPointerMove, {
      passive: false,
    });
    progressEl.addEventListener('pointerup', onProgressPointerUp);
    progressEl.addEventListener('pointercancel', onProgressPointerUp);
  }

  function bindProgressVideo(video) {
    if (progressVideo === video) return;
    if (progressVideo) unbindProgressVideo();
    progressVideo = video;
    if (!progressVideo) return;
    progressVideo.addEventListener('timeupdate', updateProgressFill);
    progressVideo.addEventListener('durationchange', updateProgressFill);
    progressVideo.addEventListener('loadedmetadata', updateProgressFill);
    progressVideo.addEventListener('seeking', updateProgressFill);
    progressVideo.addEventListener('seeked', updateProgressFill);
  }

  function unbindProgressVideo() {
    if (!progressVideo) return;
    progressVideo.removeEventListener('timeupdate', updateProgressFill);
    progressVideo.removeEventListener('durationchange', updateProgressFill);
    progressVideo.removeEventListener('loadedmetadata', updateProgressFill);
    progressVideo.removeEventListener('seeking', updateProgressFill);
    progressVideo.removeEventListener('seeked', updateProgressFill);
    progressVideo = null;
  }

  function updateProgressFill() {
    if (!progressFill || !progressVideo) return;
    const duration = progressVideo.duration;
    const ratio =
      Number.isFinite(duration) && duration > 0
        ? Math.min(1, Math.max(0, progressVideo.currentTime / duration))
        : 0;
    progressFill.style.width = `${(ratio * 100).toFixed(2)}%`;
  }

  function seekProgress(clientX) {
    const video = progressVideo || activeVideo();
    if (!video || !progressEl) return;
    const rect = progressEl.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    if (Number.isFinite(video.duration) && video.duration > 0) {
      video.currentTime = ratio * video.duration;
      updateProgressFill();
    }
  }

  function onProgressPointerDown(event) {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    event.stopPropagation();
    progressDragging = true;
    if (progressEl && progressEl.setPointerCapture) {
      try {
        progressEl.setPointerCapture(event.pointerId);
      } catch (error) {
        // pointer capture can fail if the pointer is already gone
      }
    }
    seekProgress(event.clientX);
  }

  function onProgressPointerMove(event) {
    if (!progressDragging) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    event.stopPropagation();
    seekProgress(event.clientX);
  }

  function onProgressPointerUp(event) {
    if (!progressDragging) return;
    progressDragging = false;
    event.preventDefault();
    event.stopImmediatePropagation();
    event.stopPropagation();
    if (progressEl && progressEl.releasePointerCapture) {
      try {
        progressEl.releasePointerCapture(event.pointerId);
      } catch (error) {
        // ignore
      }
    }
  }

  function hideProgressBar(destroy = false) {
    if (progressEl && progressEl.dataset.visible) delete progressEl.dataset.visible;
    if (progressVisible) {
      progressVisible = false;
      unbindProgressVideo();
    }
    progressDragging = false;
    if (destroy) {
      noNativeBarSince = 0;
      if (progressEl) {
        progressEl.remove();
        progressEl = null;
        progressFill = null;
      }
      unbindProgressVideo();
    }
  }

  function updateProgressBar() {
    if (!state.running || !state.enabled) {
      hideProgressBar(false);
      return;
    }

    const player = activePlayer();
    const video = activeVideo();
    if (!player || !video) {
      hideProgressBar(false);
      return;
    }

    if (nativeProgressVisible()) {
      noNativeBarSince = 0;
      hideProgressBar(false);
      return;
    }

    const rect = player.getBoundingClientRect();
    const scroller = state.scroller;
    const visibleBottom = scroller
      ? Math.min(window.innerHeight, scroller.getBoundingClientRect().bottom)
      : window.innerHeight;
    const playerClipped = rect.bottom > visibleBottom + 1;

    const left = Math.max(0, rect.left);
    const right = Math.min(window.innerWidth, rect.right);
    if (right - left < 80 || rect.height <= 0) {
      hideProgressBar(false);
      return;
    }

    const nativeExists = nativeProgressExists();
    if (!playerClipped && !nativeExists) {
      // The player is fully visible and YouTube has not drawn its progress
      // bar yet. Wait a moment before adding a fallback so a loading page
      // does not flash one.
      if (!noNativeBarSince) noNativeBarSince = performance.now();
      if (performance.now() - noNativeBarSince < 3000) {
        hideProgressBar(false);
        return;
      }
    } else {
      noNativeBarSince = 0;
    }

    ensureProgressElement();
    progressEl.style.left = `${Math.round(left)}px`;
    progressEl.style.width = `${Math.round(right - left)}px`;
    progressEl.dataset.visible = '1';

    if (!progressVisible || progressVideo !== video) {
      progressVisible = true;
      bindProgressVideo(video);
      updateProgressFill();
    }
  }

  function onMouseDown(event) {
    if (event.button !== 1) return;
    if (!shouldBlock(event.target, event)) return;
    const el = toElement(event.target);
    if (el && el.closest('a[href]')) return; // middle-click a link: keep it
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  function onAuxClick(event) {
    if (event.button !== 1) return;
    if (!shouldBlock(event.target, event)) return;
    const el = toElement(event.target);
    if (el && el.closest('a[href]')) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  function onScroll(event) {
    debugState('scroll');
    if (!state.running || !state.enabled) return;
    if (state.settlePending) {
      debugState('scroll-settling');
      return;
    }

    const scroller = state.scroller;
    if (!scroller) return;

    if (isDocScroller(scroller)) {
      if (
        event.target !== document &&
        event.target !== document.documentElement &&
        event.target !== document.body
      ) {
        return;
      }
    } else if (event.target !== scroller) {
      return;
    }

    if (Math.abs(getScrollerTop(scroller) - state.pinTop) <= 1) return;
    setScrollerTop(scroller, state.pinTop);
    debugState('scroll-reset');
    log('snapped back to', state.pinTop);
  }

  function onResize() {
    if (!state.running) return;
    window.clearTimeout(state.resizeTimer);
    state.resizeTimer = window.setTimeout(() => {
      if (!state.running) return;
      beginSettle(350);
      updateProgressBar();
    }, 200);
  }

  function onFullscreenChange() {
    if (!state.running) return;
    beginSettle(500);
    updateProgressBar();
    queueSync();
  }

  function onAnyClick(event) {
    if (!state.running) return;
    const el = toElement(event.target);
    const anchor = el && el.closest('a[href]');
    if (!anchor) return;
    if (!insideShorts(anchor)) return;
    // A clicked link can take a while to load; give the navigation room.
    beginSettle(NAV_SETTLE_MS * 2);
  }

  function attachInputGuards() {
    if (state.inputAbort) return;
    const controller = new AbortController();
    state.inputAbort = controller;
    const { signal } = controller;

    window.addEventListener('wheel', onWheel, {
      capture: true,
      passive: false,
      signal,
    });
    window.addEventListener('touchstart', onTouchStart, {
      capture: true,
      passive: true,
      signal,
    });
    window.addEventListener('touchmove', onTouchMove, {
      capture: true,
      passive: false,
      signal,
    });
    window.addEventListener('touchend', onTouchEnd, {
      capture: true,
      passive: false,
      signal,
    });
    window.addEventListener('touchcancel', onTouchCancel, {
      capture: true,
      passive: true,
      signal,
    });
    window.addEventListener('pointerdown', onPointerDown, {
      capture: true,
      passive: true,
      signal,
    });
    window.addEventListener('pointermove', onPointerMove, {
      capture: true,
      passive: false,
      signal,
    });
    window.addEventListener('pointerup', onPointerUp, {
      capture: true,
      passive: false,
      signal,
    });
    window.addEventListener('pointercancel', onPointerCancel, {
      capture: true,
      passive: false,
      signal,
    });
    window.addEventListener('keydown', onKeyDown, { capture: true, signal });
    window.addEventListener('mousedown', onMouseDown, { capture: true, signal });
    window.addEventListener('auxclick', onAuxClick, { capture: true, signal });
    window.addEventListener('resize', onResize, { signal });
    document.addEventListener('scroll', onScroll, {
      capture: true,
      passive: true,
      signal,
    });
    debugState('guards');
    document.addEventListener('click', onAnyClick, { capture: true, signal });
    document.addEventListener('fullscreenchange', onFullscreenChange, { signal });
  }

  /* ----------------------------------------------------------------------- *
   * SPA lifecycle and settings
   * ----------------------------------------------------------------------- */

  function checkUrl() {
    if (location.href === state.lastHref) return false;
    state.lastHref = location.href;

    if (!shortsPage()) {
      deactivate();
      return true;
    }

    if (state.running) beginSettle(NAV_SETTLE_MS);
    return true;
  }

  function onNavigateStart() {
    if (state.running) beginSettle(NAV_SETTLE_MS);
  }

  function onNavigateFinish() {
    checkUrl();
    if (state.running) beginSettle(NAV_SETTLE_MS);
    queueSync();
  }

  function onPopState() {
    checkUrl();
    if (state.running) beginSettle(NAV_SETTLE_MS);
    queueSync();
  }

  function applyNavigationHiding() {
    // Hiding the Shorts navigation entry is not tied to the current page, so
    // it follows the setting instead of the /shorts lock lifecycle.
    document.documentElement.classList.toggle(
      'nss-no-shorts-nav',
      state.enabled
    );
  }

  function applyEnabled() {
    applyNavigationHiding();
    if (!state.enabled) {
      deactivate();
      return;
    }
    sync();
  }

  function readSetting() {
    try {
      chrome.storage.sync.get({ enabled: DEFAULT_ENABLED }, (data) => {
        const error = chrome.runtime && chrome.runtime.lastError;
        if (!error && data && !state.settingLoaded) {
          state.enabled = data.enabled !== false;
        }
        state.settingLoaded = true;
        applyEnabled();
      });
    } catch (error) {
      if (!state.settingLoaded) {
        state.enabled = DEFAULT_ENABLED;
        state.settingLoaded = true;
      }
      applyEnabled();
    }
  }

  function init() {
    // Add the navigation rule before the asynchronous setting read so the
    // Shorts entry never flashes in the guide. readSetting() removes the class
    // again if the switch is off.
    applyNavigationHiding();
    readSetting();

    try {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'sync' || !changes.enabled) return;
        state.enabled = changes.enabled.newValue !== false;
        state.settingLoaded = true;
        applyEnabled();
      });
    } catch (error) {
      // storage events unavailable; the setting was still read once
    }

    document.addEventListener('yt-navigate-start', onNavigateStart, true);
    document.addEventListener('yt-navigate-finish', onNavigateFinish, true);
    window.addEventListener('popstate', onPopState, true);
    window.addEventListener('keydown', onSpaceKey, true);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) return;
      checkUrl();
      queueSync();
    });

    // Safety net for SPA changes and for the feed appearing after load.
    window.setInterval(() => {
      checkUrl();
      if (state.enabled && shortsPage()) sync();
    }, URL_POLL_MS);

    // Fast safety net for programmatic feed movement that does not emit a
    // scroll event. No-op when the lock is inactive or settling.
    window.setInterval(enforcePin, PIN_CHECK_MS);

    if (DEBUG) {
      globalThis.__nss = { state, touchGuard, sync, deactivate, beginSettle, shouldBlock };
    }
  }

  init();
})();
