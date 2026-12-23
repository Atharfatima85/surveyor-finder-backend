'use strict';

const nodemailer = require('nodemailer');
const { getConfig } = require('../config/env');
const { inBackground } = require('./background');

const MAX_ATTEMPTS = 3;

let transport;
const outbox = []; // filled in tests only

const escapeHtml = (value) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

function toHtml({ paragraphs, code }) {
  const body = paragraphs.map((text) => `<p style="margin:0 0 16px">${escapeHtml(text)}</p>`);
  if (code) body.splice(1, 0, `<p style="margin:0 0 16px;font-size:32px;font-weight:700;letter-spacing:6px">${code}</p>`);
  return `<div style="font-family:Arial,sans-serif;font-size:16px;line-height:1.5;color:#16302b;max-width:480px;padding:24px">
<p style="margin:0 0 24px;font-weight:700">Nearest Surveyor</p>${body.join('')}</div>`;
}

/** message: { to, subject, paragraphs: string[], code? } */
async function sendMail({ to, subject, paragraphs, code }) {
  const { mail, env } = getConfig();
  const lines = [...paragraphs];
  if (code) lines.splice(1, 0, code);
  const text = lines.join('\n\n');
  if (env === 'test') {
    outbox.push({ to, subject, text, code });
    return;
  }
  if (!mail.smtp) {
    console.log(`\n[mail] to ${to}: ${subject}\n${text}\n`);
    return;
  }
  transport ||= nodemailer.createTransport({ dnsTimeout: 5000, connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 20000, ...mail.smtp });
  const message = { from: mail.from, to, subject, text, html: toHtml({ paragraphs, code }) };
  for (let attempt = 1; ; attempt += 1) {
    try {
      await transport.sendMail(message);
      return;
    } catch (error) {
      // Nothing was sent yet when the connection could not be made, so trying again cannot send it twice.
      // (error.command is 'CONN' for a connection lost later on as well, even after the whole message.)
      const notConnected = error.code === 'EDNS' || error.syscall === 'connect' || error.timeoutType === 'CONNECT_TIMEOUT';
      if (!notConnected || attempt >= MAX_ATTEMPTS) throw error;
      console.warn(`[mail] could not connect (${error.code}), trying again`);
      await new Promise((resolve) => { setTimeout(resolve, 1000); });
    }
  }
}

/** For mail that must not fail or delay the request. */
function sendInBackground(message) {
  inBackground(sendMail(message).catch((error) => console.error(`[mail] could not send "${message.subject}": ${error.message}`)));
}

module.exports = { sendMail, sendInBackground, outbox };
