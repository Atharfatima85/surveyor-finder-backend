'use strict';

// npm run make-admin -- person@example.com     (the person signs up and confirms the e-mail address first)
const db = require('../src/db/pool');

async function main() {
  const email = String(process.argv[2] || '').trim().toLowerCase();
  if (!email) throw new Error('Usage: npm run make-admin -- person@example.com');
  const [user] = await db.query('SELECT id, email_verified_at FROM users WHERE email = ?', [email]);
  if (!user) throw new Error('No account has this e-mail address. Sign up on the website first.');
  if (!user.email_verified_at) throw new Error('This account has not confirmed its e-mail address yet.');
  await db.query("UPDATE users SET role = 'admin' WHERE id = ?", [user.id]);
  console.log('Done: this account is now an administrator.');
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
}).finally(() => db.close());
