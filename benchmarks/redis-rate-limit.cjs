const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { Agent, get } = require('node:http');
const { performance } = require('node:perf_hooks');
const { createClient } = require('redis');
const { RedisRateLimitStore } = require('../src/rate-limit-store');

const url = process.env.WEBSCOPE_REDIS_URL;
if (!url) throw new Error('Set WEBSCOPE_REDIS_URL to a dedicated benchmark Redis database.');
Object.assign(process.env, {
  WEBSCOPE_RATE_LIMIT_STORE: 'redis',
  WEBSCOPE_RATE_LIMIT_MAX: '20000',
  WEBSCOPE_RATE_LIMIT_WINDOW_MS: '3600000',
  WEBSCOPE_RATE_LIMIT_PREFIX: 'bench:http:' + randomUUID(),
  WEBSCOPE_AUDIT_LOG: 'false',
});
const { createServer } = require('../src/server');

async function main() {
  const prefix = 'bench:' + randomUUID();
  const stores = Array.from({ length: 2 }, () => new RedisRateLimitStore({ redisUrl: url, windowMs: 30000, prefix }));
  const redis = createClient({ url });
  redis.on('error', error => console.error(error.message));
  const agent = new Agent({ keepAlive: true, maxSockets: 32 });
  const servers = [createServer(), createServer()];
  try {
    await redis.connect();
    const now = Date.now();
    const window = Math.floor(now / 30000) * 30000;
    const key = prefix + ':' + window + ':shared';
    await redis.set(key, '0'); // Simulate a counter left without expiry by an older worker.
    const results = await Promise.all(Array.from({ length: 256 }, (_, i) => stores[i % 2].increment('shared', now)));
    assert.deepEqual(results.map(r => r.count).sort((a, b) => a - b), Array.from({ length: 256 }, (_, i) => i + 1));
    assert.ok(await redis.pTTL(key) > 0);
    assert.equal((await stores[1].increment('shared', window + 30000)).count, 1);
    console.log('256 shared increments, TTL repair and window rollover passed');
    await Promise.all(servers.map(async server => {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
    }));
    async function batch(total) {
      let next = 0;
      const durations = [];
      const start = performance.now();
      await Promise.all(Array.from({ length: 32 }, async () => {
        while (next < total) {
          const server = servers[next++ % 2];
          const t = performance.now();
          await new Promise((resolve, reject) => {
            get({ host: '127.0.0.1', port: server.address().port, path: '/metrics', agent }, res => {
              res.resume();
              res.on('error', reject);
              res.on('end', () => res.statusCode === 200 ? resolve() : reject(new Error('HTTP ' + res.statusCode)));
            }).on('error', reject);
          });
          durations.push(performance.now() - t);
        }
      }));
      const seconds = (performance.now() - start) / 1000;
      durations.sort((a, b) => a - b);
      return { requests: total, requestsPerSecond: Math.round(total / seconds), p95Ms: +durations[Math.ceil(total * .95) - 1].toFixed(2) };
    }
    await batch(512);
    for (let run = 0; run < 3; run++) console.log(JSON.stringify(await batch(4096)));
  } finally {
    agent.destroy();
    await Promise.all(servers.map(s => new Promise(resolve => s.close(resolve))));
    await Promise.all(stores.map(s => s.close()));
    if (redis.isOpen) await redis.quit();
  }
}
main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
