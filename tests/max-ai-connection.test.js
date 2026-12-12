'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const moduleUrl = pathToFileURL(path.join(__dirname, '..', 'assets', 'js', 'max-ai-connection.js')).href;
const token = 'mx_' + 'A'.repeat(43);
let importNumber = 0;

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function fixture(options = {}) {
  const nodes = new Map();
  for (const id of ['max-ai-generate', 'max-ai-revoke', 'max-ai-copy', 'max-ai-key-wrap', 'max-ai-key', 'max-ai-status', 'max-ai-connection-card']) {
    nodes.set(id, {
      id, value: '', textContent: '', hidden: id === 'max-ai-key-wrap', disabled: false,
      style: {}, dataset: {}, onclick: null,
      focus() {}, select() {}, setAttribute() {}, removeAttribute() {},
    });
  }
  const calls = [];
  const copied = [];
  const storage = {
    getItem() { assert.fail('Connection keys must not be read from browser storage'); },
    setItem() { assert.fail('Connection keys must not be saved to browser storage'); },
    removeItem() { assert.fail('Connection keys must not need browser storage'); },
  };
  const previous = new Map();
  const globals = {
    window: {
      _sb: {
        auth: { getUser: options.getUser || (async () => ({ data: { user: { id: 'owner-id' } }, error: null })) },
        rpc: async (...args) => {
          calls.push(args);
          return options.rpc ? options.rpc(...args) : { data: args[1].revoke_access ? 'revoked' : token, error: null };
        },
      },
      localStorage: storage,
      sessionStorage: storage,
    },
    document: { getElementById: id => nodes.get(id) || null },
    navigator: {
      clipboard: { writeText: async value => {
        if (options.copyError) throw options.copyError;
        copied.push(value);
      } },
    },
    localStorage: storage,
    sessionStorage: storage,
  };
  for (const [name, value] of Object.entries(globals)) {
    previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  }
  const connection = await import(moduleUrl + '?fixture=' + ++importNumber);
  connection.initMaxAIConnection();
  return {
    connection, nodes, calls, copied,
    click: id => nodes.get(id).onclick(),
    restore() {
      connection.clearMaxAIConnection();
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else delete globalThis[name];
      }
    },
  };
}

test('Max connection key is generated through the signed-in source client without browser persistence', async () => {
  const f = await fixture();
  try {
    await f.click('max-ai-generate');
    assert.deepEqual(f.calls, [['max_stayops_pair', { revoke_access: false }]]);
    assert.equal(f.nodes.get('max-ai-key').value, token);
    assert.equal(f.nodes.get('max-ai-key-wrap').hidden, false);
    assert.equal(f.nodes.get('max-ai-status').textContent.includes(token), false);
  } finally { f.restore(); }
});

test('copying the key clears the one-time display only after clipboard success', async () => {
  const f = await fixture();
  try {
    await f.click('max-ai-generate');
    await f.click('max-ai-copy');
    assert.deepEqual(f.copied, [token]);
    assert.equal(f.nodes.get('max-ai-key').value, '');
    assert.equal(f.nodes.get('max-ai-key-wrap').hidden, true);
    assert.match(f.nodes.get('max-ai-status').textContent, /copied/i);
  } finally { f.restore(); }
});

test('clipboard failure preserves the key so the owner can copy it manually', async () => {
  const f = await fixture({ copyError: new Error('Permission denied') });
  try {
    await f.click('max-ai-generate');
    await f.click('max-ai-copy');
    assert.equal(f.nodes.get('max-ai-key').value, token);
    assert.equal(f.nodes.get('max-ai-key-wrap').hidden, false);
    assert.match(f.nodes.get('max-ai-status').textContent, /copy|clipboard/i);
    assert.equal(f.nodes.get('max-ai-status').textContent.includes(token), false);
  } finally { f.restore(); }
});

test('the signed-out screen cannot request a source connection key', async () => {
  const f = await fixture({ getUser: async () => ({ data: { user: null }, error: null }) });
  try {
    await f.click('max-ai-generate');
    assert.equal(f.calls.length, 0);
    assert.equal(f.nodes.get('max-ai-key').value, '');
    assert.match(f.nodes.get('max-ai-status').textContent, /sign in/i);
  } finally { f.restore(); }
});

test('missing source adapter produces setup guidance instead of displaying a key', async () => {
  for (const code of ['PGRST202', '42883']) {
    const f = await fixture({ rpc: async () => ({ data: null, error: { code, message: 'Raw database error' } }) });
    try {
      await f.click('max-ai-generate');
      assert.equal(f.nodes.get('max-ai-key').value, '');
      assert.match(f.nodes.get('max-ai-status').textContent, /setup|install|available/i);
      assert.doesNotMatch(f.nodes.get('max-ai-status').textContent, /Raw database error/);
    } finally { f.restore(); }
  }
});

test('leaving settings clears the secret and late RPC responses cannot restore it', async () => {
  const pending = deferred();
  const f = await fixture({ rpc: () => pending.promise });
  try {
    const generating = f.click('max-ai-generate');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.calls.length, 1);
    f.connection.clearMaxAIConnection();
    pending.resolve({ data: token, error: null });
    await generating;
    assert.equal(f.nodes.get('max-ai-key').value, '');
    assert.equal(f.nodes.get('max-ai-key-wrap').hidden, true);
    assert.equal(f.nodes.get('max-ai-status').textContent, '');
  } finally { f.restore(); }
});

test('a pending key rotation cannot be started twice or reordered after leaving settings', async () => {
  const pending = deferred();
  const f = await fixture({ rpc: () => pending.promise });
  try {
    const generating = f.click('max-ai-generate');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.nodes.get('max-ai-generate').disabled, true);
    assert.equal(f.nodes.get('max-ai-revoke').disabled, true);
    f.connection.clearMaxAIConnection();
    f.connection.initMaxAIConnection();
    await f.click('max-ai-generate');
    assert.equal(f.calls.length, 1);
    pending.resolve({ data: token, error: null });
    await generating;
    assert.equal(f.nodes.get('max-ai-generate').disabled, false);
    assert.equal(f.nodes.get('max-ai-key').value, '');
  } finally { f.restore(); }
});

test('revoking access uses the owner RPC and removes any visible key', async () => {
  const f = await fixture();
  try {
    await f.click('max-ai-generate');
    await f.click('max-ai-revoke');
    assert.deepEqual(f.calls[1], ['max_stayops_pair', { revoke_access: true }]);
    assert.equal(f.nodes.get('max-ai-key').value, '');
    assert.equal(f.nodes.get('max-ai-key-wrap').hidden, true);
    assert.match(f.nodes.get('max-ai-status').textContent, /revoked/i);
  } finally { f.restore(); }
});
