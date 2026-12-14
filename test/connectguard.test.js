import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { BlockedAddressError, addressIsPublic, guardConnections } from '../lib/netguard.js';

async function startServer(onConnection) {
  const server = net.createServer(onConnection).listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server;
}

const outcome = (socket) => new Promise((resolve) => {
  socket.on('connect', () => resolve('connected'));
  socket.on('error', resolve);
});

test('every way of opening a connection to a private address is refused', async () => {
  let reached = 0;
  const server = await startServer((socket) => { reached++; socket.destroy(); });
  const { port } = server.address();
  const restore = guardConnections({ maxBytes: 1000 });
  try {
    const attempts = [
      net.connect(port, '127.0.0.1'),
      net.connect({ port, host: '127.0.0.1' }),
      net.connect(port),
      net.connect({ port, host: 'localhost' }),
      new net.Socket().connect(port, '127.0.0.1'),
      new net.Socket().connect({ port, host: '::ffff:127.0.0.1' }),
      net.connect({ port, host: 'rebinding.example', lookup: (name, options, done) => done(null, options.all ? [{ address: '127.0.0.1', family: 4 }] : '127.0.0.1', 4) }),
      net.connect({ path: '/tmp/some.sock' }),
    ];
    for (const result of await Promise.all(attempts.map(outcome))) assert.ok(result instanceof BlockedAddressError, String(result));
    assert.equal(reached, 0);
  } finally {
    restore();
    server.close();
  }
});

test('an allowed connection works, and is cut off when the answer is too large', async () => {
  const server = await startServer((socket) => {
    socket.on('error', () => {});
    socket.write(Buffer.alloc(500));
    socket.once('data', () => socket.write(Buffer.alloc(5000)));
  });
  const restore = guardConnections({ maxBytes: 1000, isAllowed: () => true });
  try {
    const socket = net.connect(server.address().port, '127.0.0.1');
    await once(socket, 'data');
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(socket.destroyed, false);
    socket.resume();
    socket.write('more');
    const [error] = await once(socket, 'error');
    assert.match(error.message, /too large/);
  } finally {
    restore();
    server.close();
  }
});

test('IPv6 addresses that carry an IPv4 address inside are not public', () => {
  for (const ip of ['2002:7f00:1::', '2001:0:1::1', '::7f00:1']) assert.equal(addressIsPublic(ip), false, ip);
});

test('the public website refuses unencrypted and internal connections, and limits each visitor', async () => {
  const app = spawn(process.execPath, ['server.js'], { env: { ...process.env, APP_MODE: 'public', PUBLIC_HOST: 'app.example', PORT: '5899', DATA_DIR: 'data/test-public' } });
  try {
    await once(app.stdout, 'data');
    const connect = async (body, ip) => {
      const response = await fetch('http://127.0.0.1:5899/api/connect', {
        method: 'POST',
        headers: { Origin: 'https://app.example', 'CF-Connecting-IP': ip, 'X-Forwarded-For': String(Math.random()) },
        body: JSON.stringify({ type: 'postgres', server: '127.0.0.1', port: 5432, user: 'u', password: 'p', encrypt: true, ...body }),
      });
      return { status: response.status, hsts: response.headers.get('strict-transport-security'), ...(await response.json()) };
    };
    assert.match((await connect({ encrypt: false }, '1.1.1.1')).error, /only connects with encryption/);
    assert.match((await connect({}, '1.1.1.1')).error, /private or internal/);
    assert.match((await connect({ type: 'oracle', database: 'x?a=(b)' }, '1.1.1.1')).error, /not allowed/);
    assert.ok((await connect({}, '1.1.1.1')).hsts);

    // A made-up X-Forwarded-For does not get around the limit.
    const statuses = [];
    for (let i = 0; i < 16; i++) statuses.push((await connect({}, '2.2.2.2')).status);
    assert.deepEqual([statuses[0], statuses.at(-1)], [400, 429]);
    assert.equal((await connect({}, '3.3.3.3')).status, 400);
  } finally {
    app.kill();
  }
});
