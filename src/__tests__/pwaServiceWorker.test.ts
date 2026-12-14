import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  collectLoadedShellUrls,
  isAppShellUrl,
  registerOfflineServiceWorker,
} from '../pwa/registerSw.js';

/** Minimal Service Worker runtime harness to exercise public/sw.js behavior directly. */
function loadSwRuntime(origin = 'https://ripple99.pages.dev') {
  const swPath = path.resolve(process.cwd(), 'public', 'sw.js');
  const swSource = readFileSync(swPath, 'utf8');

  const listeners = new Map<string, (event: unknown) => void>();
  const cacheStores = new Map<string, Map<string, Response>>();
  const getStore = (name: string) => {
    let store = cacheStores.get(name);
    if (!store) {
      store = new Map();
      cacheStores.set(name, store);
    }
    return store;
  };
  const cacheKey = (req: string | Request) =>
    new URL(typeof req === 'string' ? req : req.url, origin).href;

  const mockCaches = {
    open: vi.fn(async (name: string) => {
      const store = getStore(name);
      return {
        match: vi.fn(async (req: string | Request) => store.get(cacheKey(req))),
        put: vi.fn(async (req: string | Request, res: Response) => {
          store.set(cacheKey(req), res);
        }),
      };
    }),
    keys: vi.fn(async () => Array.from(cacheStores.keys())),
    delete: vi.fn(async (name: string) => cacheStores.delete(name)),
  };

  const mockFetch = vi.fn(async (input: string | Request) => {
    const url = typeof input === 'string' ? input : input.url;
    const res = new Response(`body:${url}`, { status: 200 });
    Object.defineProperty(res, 'type', { value: 'basic' });
    return res;
  });

  const mockSelf = {
    location: { origin },
    skipWaiting: vi.fn(async () => {}),
    clients: { claim: vi.fn(async () => {}) },
    addEventListener: (type: string, cb: (event: unknown) => void) => {
      listeners.set(type, cb);
    },
  };

  const fn = new Function('self', 'caches', 'fetch', swSource);
  fn(mockSelf, mockCaches, mockFetch);

  return { listeners, cacheStores, mockCaches, mockFetch, mockSelf };
}

describe('Offline App-Shell Service Worker helpers', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('executes public/sw.js install, activate, CACHE_SHELL_URLS, and fetch bypass/caching strategies', async () => {
    const swPath = path.resolve(process.cwd(), 'public', 'sw.js');
    expect(existsSync(swPath)).toBe(true);

    const { listeners, cacheStores, mockFetch, mockSelf } = loadSwRuntime();

    // 1. install precaches PRECACHE_URLS and calls skipWaiting
    let installPromise: Promise<unknown> | undefined;
    listeners.get('install')!({
      waitUntil: (p: Promise<unknown>) => {
        installPromise = p;
      },
    });
    await installPromise;
    expect(mockSelf.skipWaiting).toHaveBeenCalledTimes(1);
    const activeCache = cacheStores.get('ripple99-shell-v1')!;
    expect(activeCache.has('https://ripple99.pages.dev/')).toBe(true);
    expect(activeCache.has('https://ripple99.pages.dev/favicon.svg')).toBe(true);

    // 2. activate purges old ripple99-shell-* caches while keeping current and non-shell caches
    cacheStores.set('ripple99-shell-v0', new Map());
    cacheStores.set('other-app-cache', new Map());
    let activatePromise: Promise<unknown> | undefined;
    listeners.get('activate')!({
      waitUntil: (p: Promise<unknown>) => {
        activatePromise = p;
      },
    });
    await activatePromise;
    expect(cacheStores.has('ripple99-shell-v0')).toBe(false);
    expect(cacheStores.has('ripple99-shell-v1')).toBe(true);
    expect(cacheStores.has('other-app-cache')).toBe(true);
    expect(mockSelf.clients.claim).toHaveBeenCalledTimes(1);

    // 3. message CACHE_SHELL_URLS caches allowed shell assets and skips /data/ and /scanner-data/
    let msgPromise: Promise<unknown> | undefined;
    listeners.get('message')!({
      data: {
        type: 'CACHE_SHELL_URLS',
        urls: [
          '/assets/app-123.js',
          '/data/cards.min.json',
          '/scanner-data/scanner-manifest.json',
          'https://cards.scryfall.io/normal/front/sol.jpg',
        ],
      },
      waitUntil: (p: Promise<unknown>) => {
        msgPromise = p;
      },
    });
    await msgPromise;
    expect(activeCache.has('https://ripple99.pages.dev/assets/app-123.js')).toBe(true);
    expect(activeCache.has('https://ripple99.pages.dev/data/cards.min.json')).toBe(false);
    expect(activeCache.has('https://ripple99.pages.dev/scanner-data/scanner-manifest.json')).toBe(false);

    // 4. fetch bypasses POST, /data/, /scanner-data/, /sw.js, and cross-origin requests
    const fetchListener = listeners.get('fetch')!;
    for (const bypassed of [
      { method: 'POST', url: 'https://ripple99.pages.dev/', mode: 'cors' },
      { method: 'GET', url: 'https://ripple99.pages.dev/data/cards.min.json', mode: 'cors' },
      { method: 'GET', url: 'https://ripple99.pages.dev/scanner-data/index.bin', mode: 'cors' },
      { method: 'GET', url: 'https://ripple99.pages.dev/sw.js', mode: 'cors' },
      { method: 'GET', url: 'https://cards.scryfall.io/a.jpg', mode: 'cors' },
    ]) {
      const respondWith = vi.fn();
      fetchListener({ request: bypassed, respondWith });
      expect(respondWith).not.toHaveBeenCalled();
    }

    // 5. Navigation offline falls back to cached root shell; immutable /assets/* serves cache-first
    mockFetch.mockRejectedValueOnce(new TypeError('offline'));
    let navResp: Promise<Response> | undefined;
    fetchListener({
      request: { method: 'GET', url: 'https://ripple99.pages.dev/', mode: 'navigate' },
      respondWith: (p: Promise<Response>) => {
        navResp = p;
      },
    });
    const offlineNav = await navResp!;
    expect(offlineNav.status).toBe(200);

    mockFetch.mockClear();
    let assetResp: Promise<Response> | undefined;
    fetchListener({
      request: { method: 'GET', url: 'https://ripple99.pages.dev/assets/app-123.js', mode: 'cors' },
      respondWith: (p: Promise<Response>) => {
        assetResp = p;
      },
    });
    await assetResp!;
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('filters app-shell URLs strictly to same-origin static shell routes', () => {
    const origin = 'https://ripple99.pages.dev';
    expect(isAppShellUrl('/', origin)).toBe('https://ripple99.pages.dev/');
    expect(isAppShellUrl('/assets/index-123.js', origin)).toBe(
      'https://ripple99.pages.dev/assets/index-123.js',
    );
    expect(isAppShellUrl('/favicon.svg', origin)).toBe('https://ripple99.pages.dev/favicon.svg');

    expect(isAppShellUrl('/data/cards.min.json', origin)).toBeNull();
    expect(isAppShellUrl('/data/manifest.json', origin)).toBeNull();
    expect(isAppShellUrl('/scanner-data/scanner-manifest.json', origin)).toBeNull();
    expect(isAppShellUrl('/api/decks', origin)).toBeNull();
    expect(isAppShellUrl('/__/auth/handler', origin)).toBeNull();
    expect(isAppShellUrl('/cdn-cgi/trace', origin)).toBeNull();
    expect(isAppShellUrl('/sw.js', origin)).toBeNull();
    expect(isAppShellUrl('https://cards.scryfall.io/normal/front/sol.jpg', origin)).toBeNull();
    expect(isAppShellUrl('https://firestore.googleapis.com/v1/projects', origin)).toBeNull();
    expect(isAppShellUrl('//evil.example/a.js', origin)).toBeNull();
    expect(isAppShellUrl('http://[invalid-url', origin)).toBeNull();
  });

  it('collects deduplicated shell URLs from DOM tags and resource performance entries', () => {
    const makeEl = (attr: 'src' | 'href', value: string) => ({
      getAttribute: (name: string) => (name === attr ? value : null),
    });

    const mockDoc = {
      querySelectorAll: (selector: string) => {
        if (selector === 'script[src]') {
          return [
            makeEl('src', '/assets/index-abc.js'),
            makeEl('src', 'https://static.cloudflareinsights.com/beacon.min.js'),
          ] as unknown as NodeListOf<Element>;
        }
        return [
          makeEl('href', '/assets/index-abc.css'),
          makeEl('href', '/favicon.svg'),
        ] as unknown as NodeListOf<Element>;
      },
    };

    const mockPerf = {
      getEntriesByType: () =>
        [
          { name: 'https://example.test/assets/searchWorker-xyz.js' },
          { name: 'https://example.test/data/manifest.json' },
          { name: 'https://example.test/assets/index-abc.js' },
          { name: 'https://cards.scryfall.io/small/front/a.jpg' },
        ] as unknown as PerformanceEntryList,
    };

    const collected = collectLoadedShellUrls(mockDoc, mockPerf, 'https://example.test');
    expect(collected).toEqual([
      'https://example.test/',
      'https://example.test/assets/index-abc.js',
      'https://example.test/assets/index-abc.css',
      'https://example.test/favicon.svg',
      'https://example.test/assets/searchWorker-xyz.js',
    ]);

    // Missing origin returns empty array safely
    expect(collectLoadedShellUrls(mockDoc, mockPerf, '')).toEqual([]);
  });

  it('registers /sw.js safely, posts shell URLs via active or ready worker, and ignores errors', async () => {
    // Skipped cleanly in SSR / worker / non-prod environments unless window + force: true
    expect(await registerOfflineServiceWorker()).toBeNull();
    expect(await registerOfflineServiceWorker({ force: true })).toBeNull();

    const postMessageMock = vi.fn();
    const fakeReg = {
      active: { postMessage: postMessageMock } as unknown as ServiceWorker,
    } as unknown as ServiceWorkerRegistration;
    const registerMock = vi.fn(async () => fakeReg);

    vi.stubGlobal('window', {
      location: { origin: 'https://ripple99.pages.dev' },
    });
    const originalSw = Object.getOwnPropertyDescriptor(globalThis.navigator, 'serviceWorker');
    Object.defineProperty(globalThis.navigator, 'serviceWorker', {
      configurable: true,
      value: {
        register: registerMock,
        ready: Promise.resolve(fakeReg),
      },
    });

    try {
      expect(await registerOfflineServiceWorker()).toBeNull();

      const reg = await registerOfflineServiceWorker({ force: true });
      expect(reg).toBe(fakeReg);
      expect(registerMock).toHaveBeenCalledWith('/sw.js', {
        scope: '/',
        updateViaCache: 'none',
      });
      expect(postMessageMock).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'CACHE_SHELL_URLS',
          urls: expect.arrayContaining(['https://ripple99.pages.dev/']),
        }),
      );

      // First-install path: registration.active is null -> falls back to navigator.serviceWorker.ready
      postMessageMock.mockClear();
      registerMock.mockResolvedValueOnce({ active: null } as unknown as ServiceWorkerRegistration);
      await registerOfflineServiceWorker({ force: true });
      await Promise.resolve();
      expect(postMessageMock).toHaveBeenCalledTimes(1);

      // Throwing postMessage is caught cleanly without rejecting registration
      postMessageMock.mockImplementationOnce(() => {
        throw new Error('postMessage failed');
      });
      expect(await registerOfflineServiceWorker({ force: true })).toBe(fakeReg);

      registerMock.mockRejectedValueOnce(new Error('SW blocked'));
      expect(await registerOfflineServiceWorker({ force: true })).toBeNull();
    } finally {
      vi.unstubAllGlobals();
      if (originalSw) {
        Object.defineProperty(globalThis.navigator, 'serviceWorker', originalSw);
      } else {
        delete (globalThis.navigator as unknown as Record<string, unknown>).serviceWorker;
      }
    }
  });
});
