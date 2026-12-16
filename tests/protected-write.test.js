import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import handler from '../api/protected-write.js';

const originalFetch = globalThis.fetch;
const originalEnv = {
  TURNSTILE_SECRET: process.env.TURNSTILE_SECRET,
  TURNSTILE_HOSTNAMES: process.env.TURNSTILE_HOSTNAMES,
  SUPABASE_URL: process.env.SUPABASE_URL,
  SUPABASE_ANON_KEY: process.env.SUPABASE_ANON_KEY,
  VERCEL_ENV: process.env.VERCEL_ENV,
};

function configureEnvironment() {
  process.env.TURNSTILE_SECRET = 'test-secret';
  process.env.TURNSTILE_HOSTNAMES = 'unblot.app,www.unblot.app';
  process.env.SUPABASE_URL = 'https://supabase.example';
  process.env.SUPABASE_ANON_KEY = 'test-anon-key';
  process.env.VERCEL_ENV = 'preview';
}

function makeResponse(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
  };
}

async function invoke(body, fetchMock, headers = { authorization: 'Bearer test-access-token' }) {
  configureEnvironment();
  globalThis.fetch = fetchMock;
  const res = {
    statusCode: 200,
    headers: {},
    setHeader(name, value) {
      this.headers[name] = value;
    },
    status(statusCode) {
      this.statusCode = statusCode;
      return this;
    },
    json(data) {
      this.body = data;
      return this;
    },
  };
  await handler({ method: 'POST', headers, body }, res);
  return res;
}

after(() => {
  globalThis.fetch = originalFetch;
  for (const [name, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

test('validates Turnstile before inserting with the authenticated Supabase user', async () => {
  const calls = [];
  const res = await invoke(
    {
      action: 'poem_submit',
      token: 'single-use-token',
      payload: {
        title: 'A poem',
        content: 'A few lines',
        tags: ['nature'],
        user_id: 'attacker-controlled-id',
      },
    },
    async (url, options) => {
      calls.push({ url, options });
      if (url.includes('/siteverify')) {
        const parameters = new URLSearchParams(options.body);
        assert.equal(parameters.get('secret'), 'test-secret');
        assert.equal(parameters.get('response'), 'single-use-token');
        return makeResponse({ success: true, action: 'poem_submit', hostname: 'www.unblot.app' });
      }
      if (url.endsWith('/auth/v1/user')) return makeResponse({ id: 'authenticated-user-id' });
      if (url.includes('/rest/v1/poems')) {
        const rows = JSON.parse(options.body);
        assert.equal(rows[0].user_id, 'authenticated-user-id');
        assert.equal(options.headers.Authorization, 'Bearer test-access-token');
        return makeResponse([{ id: 'created-poem' }], 201);
      }
      throw new Error(`Unexpected request: ${url}`);
    }
  );

  assert.equal(res.statusCode, 201);
  assert.equal(res.body.data.id, 'created-poem');
  assert.ok(calls[0].url.endsWith('/siteverify'));
  assert.ok(calls[1].url.endsWith('/auth/v1/user'));
  assert.ok(calls[2].url.includes('/rest/v1/poems?select=*'));
});

test('rejects failed Turnstile verification before reaching Supabase', async () => {
  let supabaseWasCalled = false;
  const res = await invoke(
    {
      action: 'comment_submit',
      token: 'replayed-token',
      payload: {
        poem_id: '11111111-1111-4111-8111-111111111111',
        comment_text: 'A comment',
      },
    },
    async (url) => {
      if (url.includes('/siteverify')) {
        return makeResponse({ success: false, action: 'comment_submit', hostname: 'unblot.app' });
      }
      supabaseWasCalled = true;
      throw new Error('Supabase must not be called for a rejected token.');
    }
  );

  assert.equal(res.statusCode, 403);
  assert.equal(supabaseWasCalled, false);
});

test('creates comments through the same verified server path', async () => {
  let insertedTable = null;
  const res = await invoke(
    {
      action: 'comment_submit',
      token: 'single-use-token',
      payload: {
        poem_id: '11111111-1111-4111-8111-111111111111',
        comment_text: 'A comment',
      },
    },
    async (url, options) => {
      if (url.includes('/siteverify')) {
        return makeResponse({ success: true, action: 'comment_submit', hostname: 'unblot.app' });
      }
      if (url.endsWith('/auth/v1/user')) return makeResponse({ id: 'authenticated-user-id' });
      if (url.includes('/rest/v1/comments')) {
        insertedTable = 'comments';
        const [row] = JSON.parse(options.body);
        assert.equal(row.user_id, 'authenticated-user-id');
        assert.equal(row.poem_id, '11111111-1111-4111-8111-111111111111');
        return makeResponse([{ id: 'created-comment' }], 201);
      }
      throw new Error(`Unexpected request: ${url}`);
    }
  );

  assert.equal(res.statusCode, 201);
  assert.equal(res.body.data.id, 'created-comment');
  assert.equal(insertedTable, 'comments');
});

test('rejects a valid token for an unexpected action or hostname', async () => {
  for (const result of [
    { success: true, action: 'other_action', hostname: 'unblot.app' },
    { success: true, action: 'comment_submit', hostname: 'attacker.example' },
  ]) {
    let supabaseWasCalled = false;
    const res = await invoke(
      {
        action: 'comment_submit',
        token: 'single-use-token',
        payload: {
          poem_id: '11111111-1111-4111-8111-111111111111',
          comment_text: 'A comment',
        },
      },
      async (url) => {
        if (url.includes('/siteverify')) return makeResponse(result);
        supabaseWasCalled = true;
        throw new Error('Supabase must not be called for mismatched verification metadata.');
      }
    );

    assert.equal(res.statusCode, 403);
    assert.equal(supabaseWasCalled, false);
  }
});

test('fails closed when Turnstile is not configured', async () => {
  configureEnvironment();
  delete process.env.TURNSTILE_SECRET;
  let networkWasCalled = false;
  globalThis.fetch = async () => {
    networkWasCalled = true;
    throw new Error('No external call expected.');
  };
  const res = {
    status(statusCode) {
      this.statusCode = statusCode;
      return this;
    },
    setHeader(name, value) {
      this.headers ||= {};
      this.headers[name] = value;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };

  await handler({
    method: 'POST',
    headers: { authorization: 'Bearer test-access-token' },
    body: { action: 'comment_submit', token: 'token', payload: {} },
  }, res);

  assert.equal(res.statusCode, 503);
  assert.equal(networkWasCalled, false);
});
