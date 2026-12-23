import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

export class CaptureError extends Error {
  constructor(kind, message = kind) { super(message); this.kind = kind; }
}

export function cloudConfig(env) {
  const apiKey = env.NSTDATA_API_KEY?.trim();
  if (!apiKey) throw new CaptureError('missing_api_key', 'Set NSTDATA_API_KEY in the local environment.');
  const team = env.NSTDATA_TEAM_ID;
  if (team !== undefined && (!team.trim() || team.trim() !== team)) {
    throw new CaptureError('invalid_team', 'Set a nonempty team identifier or omit it.');
  }
  return { apiKey, team };
}

// Only the documented service origin is used. Credentials never enter a URL or report.
export function apiClient(config, fetcher = fetch) {
  return async (path, method = 'GET', body) => {
    const headers = { 'x-api-key': config.apiKey };
    if (config.team) headers['x-team-id'] = config.team;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let response, result;
    try {
      response = await fetcher(`https://api.nstdata.io/api/v1/cloud-browser${path}`, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'error', signal: AbortSignal.timeout(20_000),
      });
      result = await response.json();
    } catch { throw new CaptureError('api_unavailable'); }
    if (!response.ok || result?.err === true || result?.success === false || !result?.data) {
      throw new CaptureError('api_rejected');
    }
    return result.data;
  };
}

export async function waitFor(api, sessionId, expected, pause = delay, attempts = 40) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const result = await api(`/sessions/${encodeURIComponent(sessionId)}`);
    if (result.state === expected) return;
    if (!['creating', 'unknown', 'ready', 'stopping'].includes(result.state)) {
      throw new CaptureError('unexpected_session_state');
    }
    await pause(1000);
  }
  throw new CaptureError('session_wait_timeout');
}

export async function managedCloud({ config, status, persist, task, api = apiClient(config), pause = delay }) {
  const options = await api('/sessions/options');
  const choose = (items, preferred) => items?.find(item => item.value === preferred)?.value ?? items?.[0]?.value;
  const resourceClass = choose(options.resourceClasses, options.defaults?.resourceClass);
  const proxyCountry = choose(options.proxyCountries, options.defaults?.proxyCountry);
  const ttlSeconds = options.defaults?.ttlSeconds;
  if (!resourceClass || !proxyCountry || !Number.isInteger(ttlSeconds) ||
      ttlSeconds < options.session?.minSeconds || ttlSeconds > options.session?.maxSeconds) {
    throw new CaptureError('invalid_session_options');
  }
  status.request_id = randomUUID();
  status.session_stop = 'not_confirmed';
  await persist();
  let sessionId;
  try {
    // Creation is submitted once. An uncertain response requires manual inspection.
    const created = await api('/sessions', 'POST', {
      requestId: status.request_id, name: 'screenshot-report', resourceClass, proxyCountry,
      ttlSeconds, targetUrl: 'https://example.com/', recording: false,
      captchaSolver: { enabled: false },
    });
    sessionId = created.sessionId;
    if (typeof sessionId !== 'string' || !sessionId) throw new CaptureError('missing_session_id');
    status.session_id = sessionId;
    await persist();
    await waitFor(api, sessionId, 'ready', pause);
    const credential = await api(`/sessions/${encodeURIComponent(sessionId)}/automation-credentials`, 'POST');
    let cdp;
    try { cdp = new URL(credential.cdpUrl); } catch { throw new CaptureError('invalid_cdp_credential'); }
    if (cdp.protocol !== 'wss:' || cdp.username || cdp.password || cdp.hash ||
        credential.sessionId !== sessionId || typeof credential.headerName !== 'string' ||
        !/^[A-Za-z0-9-]+$/.test(credential.headerName) ||
        typeof credential.accessToken !== 'string' || !credential.accessToken ||
        !(Date.parse(credential.expiresAt) > Date.now())) {
      throw new CaptureError('invalid_cdp_credential');
    }
    const headers = { [credential.headerName]: credential.headerName.toLowerCase() === 'authorization'
      ? `Bearer ${credential.accessToken}` : credential.accessToken };
    await task({ cdpUrl: cdp.href, headers });
  } finally {
    if (sessionId) {
      try {
        await api(`/sessions/${encodeURIComponent(sessionId)}`, 'DELETE');
        await waitFor(api, sessionId, 'ended', pause);
        status.session_stop = 'confirmed_ended';
      } catch { status.session_stop = 'unconfirmed'; }
    } else status.session_stop = 'unknown_creation_outcome';
    await persist();
  }
}
