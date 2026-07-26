// test/dom-stub.js
//
// A minimal, hand-written DOM stub sufficient to drive public/app.js's
// rendering layer under plain Node (no browser, no jsdom dependency --
// this repo stays zero-dependency). Only implements what app.js actually
// touches: createElement/createElementNS, appendChild/removeChild,
// firstChild, className/classList, setAttribute/getAttribute, dataset,
// getBoundingClientRect (always a zero rect, matching the spec'd headless
// no-op behavior), scrollLeft/scrollTop, addEventListener/removeEventListener
// (with a matching dispatchEvent for tests to simulate input), plus
// querySelector/querySelectorAll (by #id or .class, for test assertions)
// and getElementById.
//
// Also exports stub EventSource and fetch, and counting wrappers for
// setInterval/clearInterval, so tests can assert the "exactly one timer /
// exactly one open stream" invariants mechanically. Also installs a stub
// `Notification` (permission state + `requestPermission()` + an
// `instances` list of fired notifications) so the opt-in browser
// notification feature can be exercised without a real Notification API.

class StubNode {
  constructor(tagName) {
    this.tagName = tagName;
    this.children = [];
    this.parentNode = null;
    this.attributes = {};
    this.dataset = {};
    this._classes = new Set();
    this._listeners = new Map();
    this.scrollLeft = 0;
    this.scrollTop = 0;
    this.hidden = false;
    this._id = '';
    this.ownerDocument = null;
    this._text = '';
  }

  get id() {
    return this._id;
  }

  set id(value) {
    if (this.ownerDocument && this._id) {
      this.ownerDocument._registry.delete(this._id);
    }
    this._id = value;
    this.attributes.id = value;
    if (this.ownerDocument && value) {
      this.ownerDocument._registry.set(value, this);
    }
  }

  get firstChild() {
    return this.children.length > 0 ? this.children[0] : null;
  }

  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  removeChild(child) {
    const idx = this.children.indexOf(child);
    if (idx !== -1) this.children.splice(idx, 1);
    child.parentNode = null;
    return child;
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value);
    if (name === 'id') {
      this.id = String(value);
    } else if (name === 'class') {
      this.className = String(value);
    }
  }

  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
  }

  get className() {
    return Array.from(this._classes).join(' ');
  }

  set className(value) {
    this._classes = new Set(String(value).split(/\s+/).filter(Boolean));
    this.attributes.class = this.className;
  }

  get classList() {
    const self = this;
    return {
      add(...names) {
        for (const n of names) self._classes.add(n);
      },
      remove(...names) {
        for (const n of names) self._classes.delete(n);
      },
      contains(n) {
        return self._classes.has(n);
      },
    };
  }

  get textContent() {
    if (this.tagName === '#text') return this._text;
    return this.children.map((c) => c.textContent).join('');
  }

  set textContent(value) {
    this.children = [];
    this._text = String(value ?? '');
  }

  addEventListener(type, handler) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(handler);
  }

  removeEventListener(type, handler) {
    const list = this._listeners.get(type);
    if (!list) return;
    const idx = list.indexOf(handler);
    if (idx !== -1) list.splice(idx, 1);
  }

  dispatchEvent(type, eventObj = {}) {
    if (typeof eventObj.stopPropagation !== 'function') {
      eventObj.stopPropagation = () => {
        eventObj._propagationStopped = true;
      };
    }
    let node = this;
    while (node) {
      const list = node._listeners.get(type) || [];
      for (const handler of list.slice()) handler(eventObj);
      if (eventObj._propagationStopped) break;
      node = node.parentNode;
    }
  }

  getBoundingClientRect() {
    return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 };
  }

  _matchesSimpleSelector(selector) {
    if (selector.startsWith('#')) return this._id === selector.slice(1);
    if (selector.startsWith('.')) {
      // Support compound class selectors, e.g. ".chip-tool.status-error".
      const classes = selector.split('.').filter(Boolean);
      return classes.every((c) => this._classes.has(c));
    }
    return this.tagName === selector;
  }

  querySelectorAll(selector) {
    const results = [];
    const visit = (node) => {
      for (const child of node.children) {
        if (child.tagName !== '#text' && child._matchesSimpleSelector(selector)) {
          results.push(child);
        }
        visit(child);
      }
    };
    visit(this);
    return results;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

class StubDocument {
  constructor() {
    this._registry = new Map();
  }

  createElement(tagName) {
    const node = new StubNode(tagName);
    node.ownerDocument = this;
    return node;
  }

  createElementNS(_ns, tagName) {
    const node = new StubNode(tagName);
    node.ownerDocument = this;
    node.isSVG = true;
    return node;
  }

  createTextNode(value) {
    const node = new StubNode('#text');
    node.ownerDocument = this;
    node._text = String(value ?? '');
    node.children = [];
    return node;
  }

  getElementById(id) {
    return this._registry.get(id) || null;
  }
}

/**
 * Minimal Map-backed localStorage stub (getItem/setItem/removeItem/clear),
 * string-keyed and string-valued like the real thing.
 */
class StubLocalStorage {
  constructor() {
    this._map = new Map();
  }

  getItem(key) {
    return this._map.has(key) ? this._map.get(key) : null;
  }

  setItem(key, value) {
    this._map.set(String(key), String(value));
  }

  removeItem(key) {
    this._map.delete(key);
  }

  clear() {
    this._map.clear();
  }
}

/**
 * Stub EventSource. Test-controlled: construction is recorded, close()
 * flips `.closed` and is counted, and the test can push frames in by
 * calling `.emit(data)` / `.triggerOpen()` / `.triggerError()`.
 */
export class StubEventSource {
  constructor(url) {
    this.url = url;
    this.closed = false;
    this.onopen = null;
    this.onerror = null;
    this.onmessage = null;
    StubEventSource.instances.push(this);
    StubEventSource.openCount += 1;
  }

  emit(data) {
    if (this.onmessage) this.onmessage({ data: typeof data === 'string' ? data : JSON.stringify(data) });
  }

  triggerOpen() {
    if (this.onopen) this.onopen();
  }

  triggerError() {
    if (this.onerror) this.onerror();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    StubEventSource.closeCount += 1;
  }
}
StubEventSource.instances = [];
StubEventSource.openCount = 0;
StubEventSource.closeCount = 0;

/**
 * Stub `Notification`. Test-controlled: `.permission` starts `'default'`;
 * `requestPermission()` resolves it to `'granted'` (set
 * `StubNotification._nextPermission` beforehand to simulate a denial) and
 * returns that value as a Promise, matching the real API. Every
 * construction is recorded as `{title, options}` in `.instances` so tests
 * can assert exactly how many (and which) notifications fired. `_reset()`
 * restores the class to its initial state between tests.
 */
export class StubNotification {
  constructor(title, options) {
    this.title = title;
    this.options = options;
    StubNotification.instances.push({ title, options });
  }

  static requestPermission() {
    StubNotification.permission = StubNotification._nextPermission;
    return Promise.resolve(StubNotification.permission);
  }

  static _reset() {
    StubNotification.permission = 'default';
    StubNotification._nextPermission = 'granted';
    StubNotification.instances = [];
  }
}
StubNotification._reset();

/**
 * Install a fresh DOM stub (document + window) on globalThis, plus a
 * counting fetch stub returning `sessionsResponse` and the StubEventSource
 * class. Also wraps setInterval/clearInterval with counters so tests can
 * assert every created interval was cleared.
 * @param {{sessionsResponse?: Array<object>}} [opts]
 * @returns {object} handles for assertions + a restore() to undo the install
 */
export function installDomStub(opts = {}) {
  const document = new StubDocument();
  const localStorage = new StubLocalStorage();

  const hashState = { value: '' };
  const windowListeners = new Map();
  const window = {
    localStorage,
    get location() {
      return {
        get hash() {
          return hashState.value;
        },
        set hash(v) {
          hashState.value = v.startsWith('#') ? v : `#${v}`;
          const list = windowListeners.get('hashchange') || [];
          for (const handler of list.slice()) handler();
        },
      };
    },
    addEventListener(type, handler) {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(handler);
    },
    removeEventListener(type, handler) {
      const list = windowListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(handler);
      if (idx !== -1) list.splice(idx, 1);
    },
  };

  StubEventSource.instances = [];
  StubEventSource.openCount = 0;
  StubEventSource.closeCount = 0;

  let sessionsResponse = opts.sessionsResponse || [];
  const fetchCalls = [];
  const fetchStub = async (url) => {
    fetchCalls.push(url);
    return {
      json: async () => sessionsResponse,
    };
  };

  const intervalCounters = { created: 0, cleared: 0, active: new Set() };
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  const countingSetInterval = (fn, ms) => {
    const id = realSetInterval(fn, ms);
    intervalCounters.created += 1;
    intervalCounters.active.add(id);
    return id;
  };
  const countingClearInterval = (id) => {
    if (intervalCounters.active.has(id)) {
      intervalCounters.cleared += 1;
      intervalCounters.active.delete(id);
    }
    realClearInterval(id);
  };

  StubNotification._reset();

  const previous = {
    document: globalThis.document,
    window: globalThis.window,
    EventSource: globalThis.EventSource,
    Notification: globalThis.Notification,
    fetch: globalThis.fetch,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
    requestAnimationFrame: globalThis.requestAnimationFrame,
  };

  globalThis.document = document;
  globalThis.window = window;
  globalThis.EventSource = StubEventSource;
  globalThis.Notification = StubNotification;
  globalThis.fetch = fetchStub;
  globalThis.setInterval = countingSetInterval;
  globalThis.clearInterval = countingClearInterval;
  globalThis.requestAnimationFrame = (fn) => {
    fn();
    return 0;
  };

  return {
    document,
    window,
    localStorage,
    EventSource: StubEventSource,
    Notification: StubNotification,
    fetchCalls,
    setSessionsResponse(next) {
      sessionsResponse = next;
    },
    intervalCounters,
    restore() {
      globalThis.document = previous.document;
      globalThis.window = previous.window;
      globalThis.EventSource = previous.EventSource;
      globalThis.Notification = previous.Notification;
      globalThis.fetch = previous.fetch;
      globalThis.setInterval = previous.setInterval;
      globalThis.clearInterval = previous.clearInterval;
      globalThis.requestAnimationFrame = previous.requestAnimationFrame;
      for (const id of intervalCounters.active) {
        realClearInterval(id);
      }
    },
  };
}
