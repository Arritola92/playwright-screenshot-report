import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { capturePages, disconnectBrowser, escapeHtml, renderReport, run, validateTargets } from '../capture.mjs';
import { apiClient, cloudConfig, managedCloud, waitFor } from '../cloud-session.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const noPause = async () => {};
async function temporary(task) {
  const directory = await mkdtemp(path.join(tmpdir(), 'screenshot-report-'));
  try { await task(directory); } finally { await rm(directory, { recursive: true, force: true }); }
}
function fakeApi({ createFails = false, stopFails = false } = {}) {
  const calls = [];
  const api = async (route, method = 'GET') => {
    calls.push([route, method]);
    if (route === '/sessions/options') return {
      resourceClasses: [{ value: 'small' }], proxyCountries: [{ value: 'us' }],
      defaults: { resourceClass: 'small', proxyCountry: 'us', ttlSeconds: 60 },
      session: { minSeconds: 30, maxSeconds: 120 },
    };
    if (route === '/sessions' && method === 'POST') {
      if (createFails) throw new Error('private provider message');
      return { sessionId: 'fixture-session' };
    }
    if (route.endsWith('/automation-credentials')) return {
      sessionId: 'fixture-session', cdpUrl: 'wss://browser.example.com/session',
      headerName: 'Authorization', accessToken: 'fictional-secret',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    if (method === 'DELETE') {
      if (stopFails) throw new Error('private stop error');
      return {};
    }
    return { state: calls.some(([, action]) => action === 'DELETE') ? 'ended' : 'ready' };
  };
  return { api, calls };
}

test('target validation keeps a small explicit public URL set', () => {
  assert.deepEqual(validateTargets([{ url: 'https://example.com/', selector: 'main' }]), [{ url: 'https://example.com/', selector: 'main' }]);
  for (const input of [[], Array.from({ length: 11 }, (_, n) => ({ url: `https://example.com/${n}` })),
    [{ url: 'file:///private' }], [{ url: 'https://user:password@example.com' }],
    [{ url: 'http://127.0.0.1/' }], [{ url: 'http://localhost/' }], [{ url: 'https://example.com/?token=private' }],
    [{ url: 'https://example.com', selector: '' }], [{ url: 'https://example.com' }, { url: 'https://example.com/' }]]) {
    assert.throws(() => validateTargets(input));
  }
});

test('local demo permits only its own server origin', () => {
  assert.equal(validateTargets([{ url: 'http://127.0.0.1:9999/start' }], 'http://127.0.0.1:9999').length, 1);
  assert.throws(() => validateTargets([{ url: 'http://127.0.0.1:9998/start' }], 'http://127.0.0.1:9999'));
});

test('report escapes page-controlled titles and URL attributes', () => {
  const html = renderReport({ mode: 'cloud', created_at: 'fixture', lifecycle: {}, pages: [{
    title: '<script>alert(1)</script>', url: 'https://example.com/?q="<img>', status: 'failed', http_status: 404,
  }] });
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(html.includes('&quot;&lt;img&gt;'));
  assert.equal(escapeHtml("&<>'\""), '&amp;&lt;&gt;&#39;&quot;');
});

test('HTTP failures never produce a successful screenshot', async () => {
  let closed = false;
  const page = { setViewportSize: async () => {}, goto: async () => ({ status: () => 404 }),
    screenshot: async () => assert.fail('Error pages must not be captured'), close: async () => { closed = true; } };
  const report = { pages: [{ status: 'pending' }] };
  await capturePages({ newPage: async () => page }, [{ url: 'https://example.com/missing' }], '/unused', report, async () => {});
  assert.equal(report.pages[0].status, 'failed');
  assert.equal(report.pages[0].error_kind, 'page_http_error');
  assert.equal(closed, true);
});

test('successful page records full and selected screenshots with local paths', async () => {
  const files = [];
  const locator = { first() { return this; }, waitFor: async () => {}, count: async () => 1,
    screenshot: async options => { files.push(options.path); } };
  let closed = false;
  const page = { setViewportSize: async () => {}, goto: async () => ({ status: () => 200 }),
    locator: () => locator, title: async () => 'Fixture page', screenshot: async options => { files.push(options.path); },
    close: async () => { closed = true; } };
  const report = { pages: [{}] };
  await capturePages({ newPage: async () => page }, [{ url: 'https://example.com/', selector: 'main' }], '/output', report, async () => {});
  assert.equal(report.pages[0].status, 'captured');
  assert.equal(report.pages[0].full_page, 'screenshots/01-full.png');
  assert.equal(report.pages[0].element, 'screenshots/01-element.png');
  assert.equal(files.length, 2);
  assert.equal(closed, true);
});

test('ambiguous selectors are explicit failures', async () => {
  const locator = { first() { return this; }, waitFor: async () => {}, count: async () => 2 };
  const page = { setViewportSize: async () => {}, goto: async () => ({ status: () => 200 }), locator: () => locator,
    screenshot: async () => assert.fail('An ambiguous capture must fail'), close: async () => {} };
  const report = { pages: [{}] };
  await capturePages({ newPage: async () => page }, [{ url: 'https://example.com/', selector: 'main' }], '/unused', report, async () => {});
  assert.equal(report.pages[0].error_kind, 'ambiguous_selector');
});

test('browser disconnect outcome is recorded separately', async () => {
  const lifecycle = {};
  await disconnectBrowser({ close: async () => {} }, lifecycle);
  assert.equal(lifecycle.browser_disconnected, true);
  await disconnectBrowser({ close: async () => { throw new Error('failure'); } }, lifecycle);
  assert.equal(lifecycle.browser_disconnected, false);
});

test('managed cloud stops its session even when the task fails', async () => {
  const { api, calls } = fakeApi();
  const status = {};
  await assert.rejects(managedCloud({ config: {}, status, api, pause: noPause, persist: async () => {}, task: async ({ headers }) => {
    assert.equal(headers.Authorization, 'Bearer fictional-secret');
    throw new Error('task failure');
  } }));
  assert.ok(calls.some(([, method]) => method === 'DELETE'));
  assert.equal(status.session_stop, 'confirmed_ended');
  assert.ok(!JSON.stringify(status).includes('fictional-secret'));
});

test('uncertain creation is submitted once and retains request identity', async () => {
  const { api, calls } = fakeApi({ createFails: true });
  const status = {};
  await assert.rejects(managedCloud({ config: {}, status, api, pause: noPause, persist: async () => {}, task: async () => {} }));
  assert.equal(calls.filter(([route]) => route === '/sessions').length, 1);
  assert.equal(typeof status.request_id, 'string');
  assert.equal(status.session_stop, 'unknown_creation_outcome');
});

test('unconfirmed cloud stop does not claim successful shutdown', async () => {
  const { api } = fakeApi({ stopFails: true });
  const status = {};
  await managedCloud({ config: {}, status, api, pause: noPause, persist: async () => {}, task: async () => {} });
  assert.equal(status.session_stop, 'unconfirmed');
});

test('session polling is bounded', async () => {
  let calls = 0;
  await assert.rejects(waitFor(async () => { calls++; return { state: 'creating' }; }, 'fixture', 'ready', noPause, 2));
  assert.equal(calls, 2);
});

test('API failure does not expose provider messages', async () => {
  const api = apiClient({ apiKey: 'local-test-key' }, async () => ({ ok: false, json: async () => ({ data: {}, msg: 'secret-upstream-content' }) }));
  await assert.rejects(api('/sessions/options'), error => error.kind === 'api_rejected' && !error.message.includes('secret-upstream-content'));
});

test('an existing output directory is preserved', async () => temporary(async directory => {
  const out = path.join(directory, 'existing');
  await mkdir(out);
  await writeFile(path.join(out, 'keep.txt'), 'keep');
  await assert.rejects(run({ mode: 'local-demo', out, targets: [], browserFactory: { launch: async () => assert.fail('must not launch') } }));
  assert.equal(await readFile(path.join(out, 'keep.txt'), 'utf8'), 'keep');
}));

test('missing cloud credentials create no output', async () => temporary(async directory => {
  const out = path.join(directory, 'cloud');
  const result = spawnSync(process.execPath, [path.join(root, 'capture.mjs'), 'cloud', '--out', out], { env: { PATH: process.env.PATH }, encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /NSTDATA_API_KEY/);
  await assert.rejects(readFile(path.join(out, 'report.json')));
  assert.throws(() => cloudConfig({ NSTDATA_API_KEY: 'key', NSTDATA_TEAM_ID: '' }));
}));
