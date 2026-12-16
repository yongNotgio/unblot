import { isIP } from 'node:net';

const ACTION_TABLES = {
  poem_submit: 'poems',
  comment_submit: 'comments',
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function send(res, status, body) {
  res.setHeader('Cache-Control', 'no-store');
  return res.status(status).json(body);
}

function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') {
    try {
      return JSON.parse(req.body);
    } catch {
      return null;
    }
  }
  return null;
}

function clientIp(req) {
  const forwarded = req.headers?.['x-forwarded-for'];
  if (typeof forwarded !== 'string') return undefined;
  const addresses = forwarded.split(',').map((address) => address.trim());
  const address = addresses.reverse().find((candidate) => isIP(candidate));
  return address;
}

function expectedHostnames() {
  return new Set(
    (process.env.TURNSTILE_HOSTNAMES || '')
      .split(',')
      .map((hostname) => hostname.trim().toLowerCase())
      .filter(Boolean)
  );
}

function buildRow(action, payload, userId) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;

  if (action === 'poem_submit') {
    if (typeof payload.title !== 'string' || !payload.title.trim()) return null;
    if (typeof payload.content !== 'string' || !payload.content.trim()) return null;
    if (!Array.isArray(payload.tags) || !payload.tags.every((tag) => typeof tag === 'string')) return null;

    const row = {
      title: payload.title.trim(),
      content: payload.content.trim(),
      tags: payload.tags,
      user_id: userId,
    };
    for (const field of ['image', 'original_image', 'aspect_ratio', 'prompt_date', 'prompt_title']) {
      if (typeof payload[field] === 'string' && payload[field]) row[field] = payload[field];
    }
    return row;
  }

  if (
    action === 'comment_submit' &&
    typeof payload.poem_id === 'string' &&
    UUID_PATTERN.test(payload.poem_id) &&
    typeof payload.comment_text === 'string' &&
    payload.comment_text.trim()
  ) {
    return {
      poem_id: payload.poem_id,
      user_id: userId,
      comment_text: payload.comment_text.trim(),
    };
  }

  return null;
}

async function getAuthenticatedUser(accessToken, supabaseUrl, anonKey) {
  const response = await fetch(`${supabaseUrl}/auth/v1/user`, {
    headers: {
      apikey: anonKey,
      Authorization: `Bearer ${accessToken}`,
    },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) return null;
  const user = await response.json();
  return typeof user.id === 'string' ? user : null;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return send(res, 405, { error: 'Method not allowed.' });
  }

  const secret = process.env.TURNSTILE_SECRET;
  const hostnames = expectedHostnames();
  const supabaseUrl = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  const anonKey = process.env.SUPABASE_ANON_KEY || '';
  if (!secret || !secret.trim() || !hostnames.size || !supabaseUrl || !anonKey) {
    return send(res, 503, { error: 'Protected submissions are not configured.' });
  }
  if (
    process.env.VERCEL_ENV === 'production' &&
    (hostnames.has('localhost') || hostnames.has('127.0.0.1') || hostnames.has('::1'))
  ) {
    return send(res, 503, { error: 'Protected submissions are not configured.' });
  }

  const body = readBody(req);
  const action = body?.action;
  const token = body?.token;
  const table = typeof action === 'string' && Object.hasOwn(ACTION_TABLES, action)
    ? ACTION_TABLES[action]
    : null;
  if (
    !table ||
    typeof token !== 'string' ||
    token.trim().length === 0 ||
    token.length > 2048
  ) {
    return send(res, 403, { error: 'Verification required.' });
  }

  const authorization = req.headers?.authorization;
  const bearer = typeof authorization === 'string'
    ? authorization.match(/^Bearer ([A-Za-z0-9._~-]{1,8192})$/)
    : null;
  if (!bearer) return send(res, 401, { error: 'Please sign in again before submitting.' });

  let result;
  try {
    const ip = clientIp(req);
    const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      signal: AbortSignal.timeout(10_000),
      body: new URLSearchParams({
        secret,
        response: token,
        ...(ip ? { remoteip: ip } : {}),
      }),
    });
    if (!response.ok) throw new Error(`Turnstile siteverify returned ${response.status}.`);
    result = await response.json();
  } catch (error) {
    console.error('[api/protected-write] Turnstile siteverify failed:', error);
    return send(res, 403, { error: 'Verification could not be completed. Please try again.' });
  }

  if (
    result?.success !== true ||
    result.action !== action ||
    typeof result.hostname !== 'string' ||
    !hostnames.has(result.hostname.toLowerCase())
  ) {
    return send(res, 403, { error: 'Verification failed. Please try again.' });
  }

  const row = buildRow(action, body.payload, null);
  if (!row) return send(res, 400, { error: 'The submission is invalid.' });

  let user;
  try {
    user = await getAuthenticatedUser(bearer[1], supabaseUrl, anonKey);
  } catch (error) {
    console.error('[api/protected-write] Supabase authentication failed:', error);
    return send(res, 502, { error: 'Your session could not be verified. Please try again.' });
  }
  if (!user) return send(res, 401, { error: 'Please sign in again before submitting.' });
  row.user_id = user.id;

  let insertResponse;
  try {
    insertResponse = await fetch(`${supabaseUrl}/rest/v1/${table}?select=*`, {
      method: 'POST',
      headers: {
        apikey: anonKey,
        Authorization: `Bearer ${bearer[1]}`,
        'Content-Type': 'application/json',
        Prefer: 'return=representation',
      },
      body: JSON.stringify([row]),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    console.error('[api/protected-write] Supabase insert failed:', error);
    return send(res, 502, { error: 'The submission could not be saved. Please try again.' });
  }
  if (!insertResponse.ok) {
    const status = insertResponse.status === 401 || insertResponse.status === 403 ? 403 : 400;
    console.error('[api/protected-write] Supabase insert rejected:', insertResponse.status);
    return send(res, status, { error: 'The submission could not be saved.' });
  }

  let rows;
  try {
    rows = await insertResponse.json();
  } catch (error) {
    console.error('[api/protected-write] Supabase returned an invalid insert response:', error);
    return send(res, 502, { error: 'The submission could not be saved. Please try again.' });
  }
  if (!Array.isArray(rows) || !rows[0]) {
    return send(res, 502, { error: 'The submission could not be saved. Please try again.' });
  }
  return send(res, 201, { data: rows[0] });
}
