import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { CaptureError, cloudConfig, managedCloud } from './cloud-session.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const now = () => new Date().toISOString();
export const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[char]);

export function validateTargets(input, localOrigin) {
  if (!Array.isArray(input) || input.length < 1 || input.length > 10) {
    throw new CaptureError('invalid_targets', 'Supply between 1 and 10 targets.');
  }
  const seen = new Set();
  return input.map(target => {
    let url;
    if (typeof target?.url !== 'string' || /[\s\x00-\x1f]/.test(target.url)) throw new CaptureError('invalid_url');
    try { url = new URL(target?.url); } catch { throw new CaptureError('invalid_url'); }
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash ||
        [...url.searchParams.keys()].some(key => /token|secret|api.?key|password|authorization/i.test(key)) ||
        (!localOrigin && (host === 'localhost' || host.endsWith('.localhost') ||
          host.endsWith('.local') || !host.includes('.') || /^[\d.]+$/.test(host) || host.includes(':'))) ||
        (localOrigin && url.origin !== localOrigin)) {
      throw new CaptureError('invalid_url', 'Use public HTTP(S) URLs without credentials or secret query parameters.');
    }
    if (target.selector !== undefined && (typeof target.selector !== 'string' || !target.selector.trim())) {
      throw new CaptureError('invalid_selector');
    }
    if (seen.has(url.href)) throw new CaptureError('duplicate_url');
    seen.add(url.href);
    return { url: url.href, selector: target.selector ?? null };
  });
}

export function renderReport(report) {
  const cards = report.pages.map(page => `<article><h2>${escapeHtml(page.title || page.url)}</h2>
    <p><a href="${escapeHtml(page.url)}" rel="noreferrer">${escapeHtml(page.url)}</a></p>
    <p>Status: <strong>${escapeHtml(page.status)}</strong> · HTTP: ${escapeHtml(page.http_status ?? 'unknown')}</p>
    ${page.error_kind ? `<p>Reason: ${escapeHtml(page.error_kind)}</p>` : ''}
    ${page.full_page ? `<h3>Full page</h3><a href="${escapeHtml(page.full_page)}"><img src="${escapeHtml(page.full_page)}" alt="Full-page screenshot"></a>` : ''}
    ${page.element ? `<h3>Selected element</h3><img src="${escapeHtml(page.element)}" alt="Selected element screenshot">` : ''}</article>`).join('\n');
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Screenshot report</title>
    <style>body{font:16px/1.5 system-ui;background:#f5f7fb;color:#183047;margin:32px auto;max-width:1100px;padding:0 20px}article{background:white;border:1px solid #d9e1ec;border-radius:12px;padding:24px;margin:24px 0}img{max-width:100%;border:1px solid #d9e1ec}a{color:#265ea1;overflow-wrap:anywhere}</style>
    <h1>Screenshot report</h1><p>Mode: <strong>${escapeHtml(report.mode)}</strong> · ${escapeHtml(report.created_at)}</p>
    <p>${report.mode === 'local-demo' ? 'Actual local Chromium screenshots of original fictional HTML fixtures. No cloud service was contacted.' : 'Remote screenshots from the configured URL list. Review each page result.'}</p>
    <p>Browser disconnected: ${escapeHtml(report.lifecycle.browser_disconnected)} · Cloud session stop: ${escapeHtml(report.lifecycle.session_stop)}</p>
    ${report.error_kind ? `<p>Run result: ${escapeHtml(report.error_kind)}</p>` : ''}${cards}</html>`;
}

export async function capturePages(context, targets, out, report, persist, localOrigin) {
  for (const [index, target] of targets.entries()) {
    const row = report.pages[index];
    row.status = 'in_progress';
    await persist();
    let page;
    try {
      page = await context.newPage();
      await page.setViewportSize({ width: 1280, height: 900 });
      if (localOrigin) await page.route('**/*', route => new URL(route.request().url()).origin === localOrigin ? route.continue() : route.abort());
      const response = await page.goto(target.url, { waitUntil: 'domcontentloaded', timeout: 20_000 });
      row.http_status = response?.status() ?? null;
      if (row.http_status === null || row.http_status < 200 || row.http_status >= 400) throw new CaptureError('page_http_error');
      await page.locator('body').waitFor({ state: 'visible', timeout: 5000 });
      let element;
      if (target.selector) {
        element = page.locator(target.selector);
        await element.first().waitFor({ state: 'visible', timeout: 5000 });
        if (await element.count() !== 1) throw new CaptureError('ambiguous_selector');
      }
      row.title = await page.title();
      const stem = String(index + 1).padStart(2, '0');
      const full = `screenshots/${stem}-full.png`;
      await page.screenshot({ path: path.join(out, full), fullPage: true, timeout: 10_000 });
      row.full_page = full;
      if (element) {
        const selected = `screenshots/${stem}-element.png`;
        await element.screenshot({ path: path.join(out, selected), timeout: 10_000 });
        row.element = selected;
      }
      row.status = 'captured';
    } catch (error) {
      row.status = 'failed';
      row.error_kind = error instanceof CaptureError ? error.kind : 'page_capture_failed';
    } finally {
      row.finished_at = now();
      if (page) await page.close().catch(() => {});
      await persist();
    }
  }
}

export async function disconnectBrowser(browser, lifecycle) {
  try { await browser.close(); lifecycle.browser_disconnected = true; }
  catch { lifecycle.browser_disconnected = false; }
}

async function fixtureServer() {
  const contents = new Map([
    ['/start', await readFile(path.join(here, 'fixtures/start.html'))],
    ['/export', await readFile(path.join(here, 'fixtures/export.html'))],
  ]);
  const server = createServer((request, response) => {
    const body = contents.get(new URL(request.url, 'http://localhost').pathname);
    response.writeHead(body ? 200 : 404, { 'Content-Type': 'text/html; charset=utf-8' });
    response.end(body ?? '<!doctype html><title>Missing local fixture</title><h1>Not found</h1>');
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
}

export async function run({ mode, out, targets, config, browserFactory = chromium, cloudRunner = managedCloud, localOrigin }) {
  await mkdir(out, { recursive: false });
  await mkdir(path.join(out, 'screenshots'));
  const report = { schema_version: 1, mode, created_at: now(), viewport: { width: 1280, height: 900 },
    lifecycle: { browser_disconnected: false, session_stop: mode === 'local-demo' ? 'not_applicable' : 'not_started' },
    pages: targets.map(target => ({ ...target, title: null, status: 'pending', http_status: null, full_page: null, element: null, error_kind: null })) };
  const persist = async () => {
    await writeFile(path.join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n');
    await writeFile(path.join(out, 'report.html'), renderReport(report));
  };
  await persist();
  try {
    if (mode === 'local-demo') {
      const browser = await browserFactory.launch({ headless: true,
        executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
      try {
        const context = await browser.newContext({ viewport: report.viewport });
        await capturePages(context, targets, out, report, persist, localOrigin);
      } finally { await disconnectBrowser(browser, report.lifecycle); }
    } else {
      await cloudRunner({ config, status: report.lifecycle, persist, task: async ({ cdpUrl, headers }) => {
        const browser = await browserFactory.connectOverCDP(cdpUrl, { headers, timeout: 30_000 });
        try {
          const context = browser.contexts()[0];
          if (!context) throw new CaptureError('missing_browser_context');
          await capturePages(context, targets, out, report, persist);
        } finally { await disconnectBrowser(browser, report.lifecycle); }
      } });
    }
  } catch (error) {
    report.error_kind = error instanceof CaptureError ? error.kind : 'run_failed';
  }
  report.finished_at = now();
  await persist();
  return report;
}

function parseArgs(argv) {
  const [mode, ...rest] = argv;
  if (!['demo', 'cloud'].includes(mode)) throw new CaptureError('usage', 'Use demo or cloud, with --out and optional --targets.');
  const options = { mode };
  for (let index = 0; index < rest.length; index += 2) {
    if (!['--out', '--targets'].includes(rest[index]) || !rest[index + 1]) throw new CaptureError('usage');
    options[rest[index].slice(2)] = rest[index + 1];
  }
  if (!options.out) throw new CaptureError('usage', 'Choose a new output directory with --out.');
  return options;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const out = path.resolve(args.out);
  let local;
  try {
    let targets, config;
    if (args.mode === 'demo') {
      local = await fixtureServer();
      targets = validateTargets([
        { url: `${local.origin}/start`, selector: 'main' },
        { url: `${local.origin}/export`, selector: '.example' },
        { url: `${local.origin}/missing` },
      ], local.origin);
    } else {
      config = cloudConfig(process.env);
      targets = validateTargets(JSON.parse(await readFile(args.targets || 'targets.json', 'utf8')));
    }
    await mkdir(path.dirname(out), { recursive: true });
    const report = await run({ mode: args.mode === 'demo' ? 'local-demo' : 'cloud', out, targets, config, localOrigin: local?.origin });
    const captured = report.pages.filter(page => page.status === 'captured').length;
    console.log(JSON.stringify({ captured, failed: report.pages.length - captured, mode: report.mode }));
    console.log(`Report: ${path.join(args.out, 'report.html')}`);
    if (report.error_kind || !report.lifecycle.browser_disconnected ||
        (report.mode === 'cloud' && report.lifecycle.session_stop !== 'confirmed_ended')) return 1;
    return args.mode === 'demo' || captured === report.pages.length ? 0 : 2;
  } finally { if (local) await new Promise(resolve => local.server.close(resolve)); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(code => { process.exitCode = code; }).catch(error => {
    console.error(error instanceof CaptureError ? error.message : 'Unable to finish. Check the input, browser installation and a new output directory.');
    process.exitCode = 1;
  });
}
