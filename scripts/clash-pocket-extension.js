// CODEX Pocket: persistent extension for the current Clash Verge subscription.
// Share the regional URL test while keeping separate manual selectors and the tunnel on DIRECT.
function main(config) {
  const group = 'CODEX-Pocket';
  const autoGroup = 'CODEX-Pocket-Auto';
  // Optional values for this subscription. Leave empty to keep the existing selectors and routes.
  const localGroup = '';
  const preferred = '';
  const cloudflaredPath = '';
  const nodes = (config.proxies || [])
    .filter(p => p && typeof p.name === 'string' && !/官网地址|剩余流量|套餐到期|若没有节点|客户端下载/.test(p.name))
    .map(p => p.name);
  if (!nodes.length) throw new Error('CODEX Pocket: no proxy nodes found in subscription');
  if (preferred && nodes.includes(preferred)) nodes.splice(nodes.indexOf(preferred), 1), nodes.unshift(preferred);
  const candidates = [...new Set(nodes.filter(name => /新加坡|日本|台[湾灣]|Singapore|Japan|Taiwan|🇸🇬|🇯🇵|🇹🇼/i.test(name)))];
  config['proxy-groups'] = (config['proxy-groups'] || []).filter(p => p.name !== group && p.name !== autoGroup);
  if (candidates.length) {
    config['proxy-groups'].push({
      name: autoGroup, type: 'url-test', proxies: candidates,
      url: 'https://www.gstatic.com/generate_204', 'expected-status': 204,
      interval: 300, tolerance: 50, lazy: true,
    });
  }
  const localSelector = localGroup && config['proxy-groups'].find(entry => entry.name === localGroup && entry.type === 'select');
  if (localSelector && Array.isArray(localSelector.proxies)) {
    const manualChoices = localSelector.proxies.filter(name => name !== autoGroup);
    localSelector.proxies = candidates.length ? [autoGroup, ...manualChoices] : manualChoices;
  }
  const choices = candidates.length ? [autoGroup, ...nodes] : nodes;
  config['proxy-groups'].push({ name: group, type: 'select', proxies: [...new Set(choices)] });
  config.listeners = (config.listeners || []).filter(p => p.name !== 'codex-pocket-http');
  if (config.listeners.some(p => Number(p.port) === 7898)) throw new Error('CODEX Pocket: port 7898 belongs to another listener');
  config.listeners.push({ name: 'codex-pocket-http', type: 'http', listen: '127.0.0.1', port: 7898, proxy: group, users: [] });
  const rules = [
    'IP-CIDR,127.0.0.0/8,DIRECT,no-resolve',
    'IP-CIDR6,::1/128,DIRECT,no-resolve',
  ];
  if (cloudflaredPath) rules.unshift('PROCESS-PATH,' + cloudflaredPath + ',DIRECT');
  config.rules = [...rules, ...(config.rules || []).filter(rule => !rules.includes(rule))];
  config.profile = { ...(config.profile || {}), 'store-selected': true };
  return config;
}
