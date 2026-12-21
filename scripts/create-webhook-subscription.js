'use strict';
// One-time setup: create the Linq webhook subscription pointing at this
// server. Run it yourself on the deployment host — it needs LINQ_API_KEY
// and prints the signing secret once; put that secret in .env as
// LINQ_WEBHOOK_SECRET and never commit it.
//
// Usage:
//   LINQ_API_KEY=... PUBLIC_BASE_URL=https://your-server.example.com \
//     node scripts/create-webhook-subscription.js

const config = require('../src/config');

async function main() {
  if (!config.linq.apiKey) throw new Error('LINQ_API_KEY is not set.');
  if (!config.publicBaseUrl) throw new Error('PUBLIC_BASE_URL is not set.');

  const targetUrl = `${config.publicBaseUrl}/webhook?version=2026-02-03`;
  const res = await fetch(`${config.linq.baseUrl}/webhook-subscriptions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.linq.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      target_url: targetUrl,
      subscribed_events: ['message.received', 'message.failed'],
    }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Subscription failed ${res.status}: ${text.slice(0, 500)}`);
  const data = JSON.parse(text);
  console.log(`Webhook subscription created for ${targetUrl}`);
  console.log('Add this to .env (shown once, keep it secret):');
  console.log(`LINQ_WEBHOOK_SECRET=${data.signing_secret || '(see full response below)'}`);
  if (!data.signing_secret) console.log(JSON.stringify(data, null, 2));
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
