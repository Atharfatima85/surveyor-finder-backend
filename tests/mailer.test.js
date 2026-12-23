'use strict';

// Speaks to a small mail server on this computer; nothing leaves it.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');

let mode;
let connections;
let received;
const sockets = new Set();

const server = net.createServer((socket) => {
  connections += 1;
  sockets.add(socket);
  socket.on('close', () => sockets.delete(socket));
  socket.on('error', () => {});
  if (mode === 'drop-at-once') return socket.destroy();
  let inData = false;
  let buffer = '';
  socket.write('220 test ESMTP\r\n');
  return socket.on('data', (chunk) => {
    buffer += chunk;
    for (let end = buffer.indexOf('\r\n'); end >= 0; end = buffer.indexOf('\r\n')) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      if (inData) {
        received.at(-1).push(line);
        if (line !== '.') continue;
        inData = false;
        if (mode === 'drop-after-data') return socket.destroy();
        socket.write('250 stored\r\n');
      } else if (/^EHLO/.test(line)) socket.write('250-test\r\n250 AUTH PLAIN\r\n');
      else if (/^AUTH/.test(line)) socket.write(mode === 'bad-login' ? '535 wrong login\r\n' : '235 ok\r\n');
      else if (/^RCPT/.test(line)) socket.write(mode === 'refused' ? '550 no such mailbox\r\n' : '250 ok\r\n');
      else if (/^DATA/.test(line)) {
        inData = true;
        received.push([]);
        socket.write('354 go on\r\n');
      } else if (/^QUIT/.test(line)) socket.end('221 bye\r\n');
      else socket.write('250 ok\r\n');
    }
  });
});

let mailer;
let port;
const open = () => new Promise((resolve) => { server.listen(port, '127.0.0.1', resolve); });
const close = () => new Promise((resolve) => {
  server.close(resolve);
  for (const socket of sockets) socket.destroy();
});

before(async () => {
  port = 0;
  await open();
  port = server.address().port;
  Object.assign(process.env, {
    NODE_ENV: 'development', SMTP_HOST: '127.0.0.1', SMTP_PORT: String(port), SMTP_SECURE: 'false', SMTP_USER: 'user', SMTP_PASSWORD: 'secret', MAIL_FROM: 'Nearest Surveyor <from@example.test>',
  });
  mailer = require('../src/services/mailer');
});
after(close);
beforeEach(() => {
  mode = 'ok';
  connections = 0;
  received = [];
});

const send = () => mailer.sendMail({ to: 'ann@example.test', subject: 'Your code', code: '123456', paragraphs: ['Hello <b>Ann</b>,', 'Bye.'] });

test('a message arrives as text and as safe HTML', async () => {
  await send();
  const text = received[0].join('\n');
  assert.equal(connections, 1);
  assert.match(text, /To: ann@example\.test/);
  assert.match(text, /text\/plain[^]*Hello <b>Ann<\/b>,[^]*123456[^]*text\/html[^]*&#60;b&#62;/);
});

test('it tries again when no connection could be made', async (t) => {
  await close();
  const warn = t.mock.method(console, 'warn', () => { if (warn.mock.callCount() === 1) open(); });
  await send();
  assert.equal(warn.mock.callCount(), 2);
  assert.equal(received.length, 1);
});

test('it gives up after three tries', async (t) => {
  await close();
  const warn = t.mock.method(console, 'warn', () => {});
  try {
    await assert.rejects(send(), { syscall: 'connect' });
    assert.equal(warn.mock.callCount(), 2);
  } finally {
    await open();
  }
});

for (const [name, refusal] of [['bad-login', { code: 'EAUTH' }], ['refused', { code: 'EENVELOPE' }], ['drop-at-once', { command: 'CONN' }], ['drop-after-data', { command: 'CONN' }]]) {
  test(`it does not try again once connected (${name})`, async () => {
    mode = name;
    await assert.rejects(send(), refusal);
    assert.equal(connections, 1);
    assert.equal(received.length, name === 'drop-after-data' ? 1 : 0);
  });
}
