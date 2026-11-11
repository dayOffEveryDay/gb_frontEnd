import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const source = await readFile(new URL('../src/api.js', import.meta.url), 'utf8');

const attemptPrefix = 'line_login_attempt:';

async function loadCallback(search, expectedState, { userAgent = '', attempts = new Map(), locks, BroadcastChannel } = {}) {
  const storage = new Map();
  const navigations = [];
  const popups = [];
  if (expectedState !== null) storage.set('line_login_state', expectedState);
  const location = {
    origin: 'https://example.com',
    hostname: 'example.com',
    pathname: '/inquiries',
    search,
    hash: '',
    assign: (url) => navigations.push(url),
    replace: (url) => navigations.push(url),
  };
  const context = vm.createContext({
    URL,
    URLSearchParams,
    crypto: webcrypto,
    BroadcastChannel,
    setTimeout,
    clearTimeout,
    navigator: { userAgent, locks },
    window: {
      location,
      open: (url) => {
        popups.push(url);
        return { focus() {} };
      },
    },
    sessionStorage: {
      getItem: (key) => storage.get(key) ?? null,
      removeItem: (key) => storage.delete(key),
      setItem: (key, value) => storage.set(key, value),
    },
    localStorage: {
      get length() { return attempts.size; },
      key: (index) => [...attempts.keys()][index] ?? null,
      getItem: (key) => attempts.get(key) ?? null,
      removeItem: (key) => attempts.delete(key),
      setItem: (key, value) => attempts.set(key, value),
    },
  });
  const module = new vm.SourceTextModule(source, {
    context,
    initializeImportMeta: (meta) => { meta.env = { VITE_LINE_CLIENT_ID: '123' }; },
  });
  await module.link(() => { throw new Error('Unexpected import'); });
  await module.evaluate();
  return {
    consume: module.namespace.consumeLineLoginParams,
    createLoginUrl: module.namespace.createLineLoginUrl,
    startLogin: module.namespace.startLineLogin,
    listenForReturn: module.namespace.listenForLineLoginReturn,
    returnToOriginalTab: module.namespace.returnLineLoginToOriginalTab,
    location,
    navigations,
    popups,
    storage,
  };
}

test('Android can complete automatic login in a new tab without sessionStorage state', async () => {
  const attempts = new Map();
  const origin = await loadCallback('?filter=mine', null, {
    userAgent: 'Mozilla/5.0 (Linux; Android 15)',
    attempts,
  });
  origin.startLogin();
  assert.equal(origin.popups.length, 0);
  assert.equal(origin.navigations.length, 1);
  const url = new URL(origin.navigations[0]);
  assert.equal(url.searchParams.has('disable_auto_login'), false);
  const state = url.searchParams.get('state');
  const search = `?code=code&state=${state}`;
  const callback = await loadCallback(search, null, { attempts });
  assert.equal((await callback.consume()).returnTo, '/inquiries?filter=mine');
  assert.equal(attempts.has(attemptPrefix + state), false);
  await assert.rejects(callback.consume(), /LINE 登入 state 驗證失敗/);
});

test('desktop starts LINE login in a popup', async () => {
  const { startLogin, navigations, popups } = await loadCallback('', null);
  startLogin('/');
  assert.equal(navigations.length, 0);
  assert.equal(popups.length, 1);
});

test('a mobile callback can return login to the tab that initiated it', async () => {
  const channels = new Set();
  class TestBroadcastChannel {
    constructor() {
      channels.add(this);
    }

    postMessage(data) {
      for (const channel of channels) {
        if (channel !== this) queueMicrotask(() => channel.onmessage?.({ data }));
      }
    }

    close() {
      channels.delete(this);
    }
  }

  const attempts = new Map();
  const options = { attempts, BroadcastChannel: TestBroadcastChannel };
  const original = await loadCallback('', null, { ...options, userAgent: 'Mozilla/5.0 (Android 15)' });
  const unrelated = await loadCallback('', null, options);
  const stopOriginal = original.listenForReturn();
  const stopUnrelated = unrelated.listenForReturn();
  try {
    original.startLogin('/share/campaigns/42');
    const state = new URL(original.navigations[0]).searchParams.get('state');
    const callback = await loadCallback(`?code=code&state=${state}`, null, options);
    const params = await callback.consume();
    attempts.set('jwt_token', 'jwt');
    assert.equal(await callback.returnToOriginalTab(params.originalTabState, params.returnTo), true);
    assert.deepEqual(original.navigations.slice(1), ['/share/campaigns/42']);
    assert.deepEqual(unrelated.navigations, []);
  } finally {
    stopOriginal();
    stopUnrelated();
  }
});

test('LINE in-app browser uses automatic login in the current WebView and preserves the share path', async () => {
  const attempts = new Map();
  const { startLogin, navigations, popups } = await loadCallback('', null, {
    userAgent: 'Mozilla/5.0 (Linux; Android 15) Line/26.17.1',
    attempts,
  });
  const returnTo = '/share/campaigns/42?source=line#details';
  startLogin(returnTo);
  assert.equal(popups.length, 0);
  assert.equal(navigations.length, 1);
  const url = new URL(navigations[0]);
  assert.equal(url.origin + url.pathname, 'https://access.line.me/oauth2/v2.1/authorize');
  assert.equal(url.searchParams.has('openExternalBrowser'), false);
  assert.equal(url.searchParams.has('disable_auto_login'), false);
  const callback = await loadCallback(`?code=code&state=${url.searchParams.get('state')}`, null, { attempts });
  assert.equal((await callback.consume()).returnTo, returnTo);
});

test('retry keeps automatic login available and issues a fresh state', async () => {
  const attempts = new Map();
  const { createLoginUrl } = await loadCallback('', null, { attempts });
  const normalUrl = new URL(createLoginUrl());
  const retryUrl = new URL(createLoginUrl({ returnTo: '/' }));
  const retryState = retryUrl.searchParams.get('state');
  assert.equal(retryUrl.searchParams.has('disable_auto_login'), false);
  assert.notEqual(retryState, normalUrl.searchParams.get('state'));
  assert.equal(attempts.has(attemptPrefix + retryState), true);
});

test('expired attempts are rejected and removed', async () => {
  const key = attemptPrefix + 'expired';
  const attempts = new Map([[key, JSON.stringify({ expiresAt: Date.now() - 1, returnTo: '/' })]]);
  const { consume } = await loadCallback('?code=code&state=expired', null, { attempts });
  await assert.rejects(consume(), /LINE 登入 state 驗證失敗/);
  assert.equal(attempts.has(key), false);
});

test('concurrent callbacks request the same lock and only one consumes the state', async () => {
  const attempts = new Map();
  const { createLoginUrl } = await loadCallback('', null, { attempts });
  const state = new URL(createLoginUrl()).searchParams.get('state');
  const search = `?code=code&state=${state}`;
  const requests = [];
  let queue = Promise.resolve();
  const locks = {
    request: (key, run) => {
      requests.push(key);
      const next = queue.then(run);
      queue = next.catch(() => {});
      return next;
    },
  };
  const first = await loadCallback(search, null, { attempts, locks });
  const second = await loadCallback(search, null, { attempts, locks });
  const results = await Promise.allSettled([first.consume(), second.consume()]);
  assert.deepEqual(requests, [attemptPrefix + state, attemptPrefix + state]);
  assert.deepEqual(results.map(({ status }) => status), ['fulfilled', 'rejected']);
});

for (const [name, search, saved] of [
  ['missing stored state', '?code=code&state=valid', null],
  ['empty stored state', '?code=code&state=valid', ''],
  ['missing callback state', '?code=code', 'valid'],
  ['empty callback state', '?code=code&state=', 'valid'],
  ['both states missing', '?code=code', null],
  ['mismatched state', '?code=code&state=other', 'valid'],
]) {
  test(`rejects ${name}`, async () => {
    const { consume } = await loadCallback(search, saved);
    await assert.rejects(consume(), /LINE 登入 state 驗證失敗/);
  });
}

test('matching state returns exchange parameters and cannot be reused', async () => {
  const { consume, storage } = await loadCallback('?code=code&state=valid', 'valid');
  const result = await consume();
  assert.equal(result.code, 'code');
  assert.equal(result.redirectUri, 'https://example.com/login/callback');
  assert.equal(storage.has('line_login_state'), false);
  await assert.rejects(consume(), /LINE 登入 state 驗證失敗/);
});

async function mountCallback({
  consume, lineLogin, scheduleTimeout = setTimeout, inLineBrowser = false,
  opener, close = () => {}, returnToOriginalTab = async () => false,
}) {
  const callbackSource = await readFile(new URL('../src/LineCallbackPage.jsx', import.meta.url), 'utf8');
  let effect;
  let storedAuth;
  let destination;
  let canRetry = false;
  let returnTo = '/';
  let returnedToOriginalTab = false;
  const errors = [];
  let stateIndex = 0;
  const setters = [() => {}, (error) => errors.push(error), (value) => { canRetry = value; },
    (value) => { returnTo = value; }, (value) => { returnedToOriginalTab = value; }];
  const context = vm.createContext({
    AbortController,
    setTimeout: scheduleTimeout,
    clearTimeout,
    useState: (initialValue) => [initialValue, setters[stateIndex++]],
    useEffect: (fn) => { effect = fn; },
    consumeLineLoginParams: consume,
    lineLogin,
    returnLineLoginToOriginalTab: returnToOriginalTab,
    isLineInAppBrowser: () => inLineBrowser,
    getFrontendBaseUrl: () => 'https://example.com',
    LINE_LOGIN_SUCCESS_MESSAGE: 'line-login-success',
    setStoredAuth: (auth) => { storedAuth = auth; },
    clearLineLoginParams: () => {},
    window: {
      opener,
      close,
      location: { replace: (path) => { destination = path; } },
    },
  });
  // Run the component logic without its imports or JSX presentation.
  const logic = callbackSource.slice(callbackSource.indexOf('const LINE_LOGIN_TIMEOUT_MS'), callbackSource.lastIndexOf('  return ('));
  vm.runInContext(`${logic}\n}\nLineCallbackPage();`, context);
  const cleanup = effect();
  cleanup();
  effect();
  await new Promise((resolve) => setImmediate(resolve));
  return { storedAuth, destination, errors, canRetry, returnTo, returnedToOriginalTab };
}

test('StrictMode effect replay exchanges the code once and completes login', async () => {
  const { consume } = await loadCallback('?code=code&state=valid', 'valid');
  let exchanges = 0;
  const { storedAuth, destination, errors } = await mountCallback({
    consume,
    lineLogin: async () => {
      exchanges++;
      return { token: 'jwt', user: { id: 1 } };
    },
  });
  assert.equal(exchanges, 1);
  assert.equal(storedAuth.token, 'jwt');
  assert.equal(destination, '/');
  assert.deepEqual(errors, []);
});

test('a stalled LINE exchange times out and keeps the original page for retry', async () => {
  const returnTo = '/share/campaigns/42';
  const result = await mountCallback({
    consume: async () => ({ code: 'code', redirectUri: 'https://example.com/login/callback', returnTo }),
    scheduleTimeout: (run, delay) => {
      assert.equal(delay, 15_000);
      queueMicrotask(run);
    },
    lineLogin: (_payload, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }),
  });
  assert.deepEqual(result.errors, ['LINE 登入等待逾時，請重新登入。']);
  assert.equal(result.canRetry, true);
  assert.equal(result.returnTo, returnTo);
  assert.equal(result.storedAuth, undefined);
});

test('successful LINE WebView login loads the original share page even when an opener exists', async () => {
  let attemptedClose = false;
  const result = await mountCallback({
    inLineBrowser: true,
    opener: { closed: false, postMessage() { throw new Error('Unexpected opener notification'); } },
    close: () => { attemptedClose = true; },
    consume: async () => ({ code: 'code', redirectUri: 'https://example.com/login/callback', returnTo: '/share/campaigns/42' }),
    lineLogin: async () => ({ token: 'jwt', user: { id: 1 } }),
  });
  assert.equal(result.storedAuth.token, 'jwt');
  assert.equal(result.destination, '/share/campaigns/42');
  assert.equal(attemptedClose, false);
  assert.deepEqual(result.errors, []);
});

test('a popup that ignores window.close still leaves the callback page after login', async () => {
  const messages = [];
  const result = await mountCallback({
    opener: { closed: false, postMessage: (data) => messages.push(data) },
    consume: async () => ({ code: 'code', redirectUri: 'https://example.com/login/callback', returnTo: null }),
    lineLogin: async () => ({ token: 'jwt', user: { id: 1 } }),
  });
  assert.equal(result.storedAuth.token, 'jwt');
  assert.equal(messages.length, 1);
  assert.equal(result.destination, '/');
  assert.deepEqual(result.errors, []);
});

test('opener notification failure cannot strand an authenticated user on the callback page', async () => {
  const result = await mountCallback({
    opener: { closed: false, postMessage() { throw new Error('Opener unavailable'); } },
    consume: async () => ({ code: 'code', redirectUri: 'https://example.com/login/callback', returnTo: null }),
    lineLogin: async () => ({ token: 'jwt', user: { id: 1 } }),
  });
  assert.equal(result.storedAuth.token, 'jwt');
  assert.equal(result.destination, '/');
  assert.deepEqual(result.errors, []);
});

test('a mobile callback closes only after the original tab accepts the login', async () => {
  for (const accepted of [true, false]) {
    let closeCount = 0;
    const path = '/share/campaigns/42';
    const result = await mountCallback({
      consume: async () => ({ code: 'code', returnTo: path, originalTabState: 'valid' }),
      lineLogin: async () => ({ token: 'jwt', user: { id: 1 } }),
      returnToOriginalTab: async (state, returnTo) => {
        assert.equal(state, 'valid');
        assert.equal(returnTo, path);
        return accepted;
      },
      close: () => { closeCount++; },
    });
    assert.equal(closeCount, Number(accepted));
    assert.equal(result.returnedToOriginalTab, accepted);
    assert.equal(result.destination, accepted ? undefined : path);
    assert.deepEqual(result.errors, []);
  }
});
