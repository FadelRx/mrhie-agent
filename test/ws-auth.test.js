const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const mysql = require('mysql2/promise');

test('WS authentication uses the canonical HOSxP account and only returns public result fields',
  { timeout: 5000 }, async t => {
    const pwmd5 = 'a'.repeat(32);
    const row = {
      loginname: '  Test.Operator  ', name: 'Synthetic operator', passweb: pwmd5, account_disable: 'N',
    };
    let dbError = false;
    const queries = [];
    t.mock.method(mysql, 'createConnection', async () => ({
      on() {}, async ping() {}, async end() {},
      async query(sql, params) {
        if (sql.startsWith('SET SESSION')) return [];
        queries.push({ sql, params });
        if (dbError) throw new Error('synthetic database details ' + row.loginname);
        return [[row]];
      },
    }));

    // Simulate a socket in memory. Invoke the real message handler, never connect to a Hub.
    const transport = require('../src/transport');
    t.mock.method(transport, 'clientOptions', () => ({}));
    t.mock.method(transport, 'device', () => ({scopes:['auth','socket']}));
    t.mock.method(require('../src/socket-codec'),'clientSocket',()=>({
      read:async raw=>JSON.parse(raw.toString()),result:async m=>m,
    }));
    let socket;
    const realWs = require('ws');
    const wsModule = require.cache[require.resolve('ws')];
    wsModule.exports = class extends EventEmitter {
      constructor() { super(); socket = this; }
      terminate() { this.emit('close'); }
      send(message) { this.emit('reply', JSON.parse(message)); }
    };
    t.after(() => {
      wsModule.exports = realWs;
      delete require.cache[require.resolve('../src/wsclient')];
      delete require.cache[require.resolve('../src/ondemand')];
    });
    const { startWsClient } = require('../src/wsclient');
    const client = startWsClient({ hospitalCode: 'TEST', hosxp: {}, hub: { url: 'https://hub.invalid', apiKey: 'test' } });
    t.after(() => client.stop());
    async function auth(loginname) {
      const reply = once(socket, 'reply');
      socket.emit('message', Buffer.from(JSON.stringify({ t: 'auth', rid: 'test-request', loginname, pwmd5 })));
      return (await reply)[0];
    }

    const expected = { t: 'result', rid: 'test-request', ok: true, name: row.name, loginname: 'Test.Operator' };
    assert.deepEqual(await auth(' test.operator '), expected);
    assert.deepEqual(await auth('TEST.OPERATOR'), expected);
    assert.match(queries[0].sql, /SELECT\s+loginname,/i);
    assert.deepEqual(queries.map(q => q.params), [['test.operator'], ['TEST.OPERATOR']]);

    row.name = null;
    assert.deepEqual(await auth('test.operator'), { ...expected, name: expected.loginname });
    const denied = { t: 'result', rid: 'test-request', ok: false };
    row.account_disable = 'Y';
    assert.deepEqual(await auth('test.operator'), { ...denied, disabled: true });
    row.account_disable = 'N';
    for (const blank of ['', '   ', null, undefined]) {
      row.loginname = blank;
      assert.deepEqual(await auth('test.operator'), denied);
    }

    dbError = true;
    row.loginname = 'Test.Operator';
    const errors = t.mock.method(console, 'error', () => {});
    assert.deepEqual(await auth('test.operator'), { t: 'error', rid: 'test-request', error: 'auth failed' });
    assert.deepEqual(errors.mock.calls.map(call => call.arguments), [['[ws] auth failed']]);
  });
