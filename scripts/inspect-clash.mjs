import http from 'node:http';
const socketPath = String.raw`\\.\pipe\verge-mihomo`;
function request(path) {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path, method: 'GET', timeout: 4000 }, res => {
      let body = '';
      res.on('data', x => { body += x; });
      res.on('end', () => { try { resolve(JSON.parse(body)); } catch { reject(new Error('Invalid response')); } });
    });
    req.on('error', reject); req.on('timeout', () => req.destroy(new Error('Timeout'))); req.end();
  });
}
const [config, data] = await Promise.all([request('/configs'), request('/proxies')]);
console.log(JSON.stringify({ mode: config.mode, mixedPort: config['mixed-port'], groups: Object.entries(data.proxies).filter(([, p]) => p.all).map(([name, p]) => ({ name, type: p.type, now: p.now, count: p.all.length, members: name === 'GLOBAL' ? p.all : undefined })), proxies: Object.entries(data.proxies).filter(([, p]) => !p.all && !['Direct', 'Reject', 'Compatible'].includes(p.type)).map(([name,p])=>({name,type:p.type})).slice(0,8) }));
