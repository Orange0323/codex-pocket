import http from 'node:http';
const request = path => new Promise((resolve, reject) => {
  const req = http.get({ socketPath: String.raw`\\.\pipe\verge-mihomo`, path, timeout: 4000 }, res => {
    let body = ''; res.on('data', chunk => body += chunk); res.on('end', () => { try { resolve(JSON.parse(body)); } catch { reject(new Error('Invalid controller response')); } });
  });
  req.on('error', reject); req.on('timeout', () => req.destroy(new Error('Timeout')));
});
const [connections, rules] = await Promise.all([request('/connections'), request('/rules')]);
console.log(JSON.stringify({
  routes: (connections.connections || []).filter(c => /cloudflared/i.test(c.metadata?.processPath || '') || c.chains?.includes('CODEX-Pocket')).map(c => ({ process: c.metadata.process, host: c.metadata.host, destinationPort: c.metadata.destinationPort, chains: c.chains, rule: c.rule, rulePayload: c.rulePayload })),
  firstRules: (rules.rules || []).slice(0, 3).map(({ type, payload, proxy }) => ({ type, payload, proxy })),
}));
