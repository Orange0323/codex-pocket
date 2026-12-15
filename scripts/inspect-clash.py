import json, os
from pathlib import Path
import yaml

root = Path(os.environ['APPDATA']) / 'io.github.clash-verge-rev.clash-verge-rev'
profiles = yaml.safe_load((root / 'profiles.yaml').read_text(encoding='utf-8-sig'))
print(json.dumps({'current': profiles.get('current'), 'chain': profiles.get('chain'), 'valid': profiles.get('valid'), 'items': [{k: item.get(k) for k in ('uid', 'type', 'name', 'file', 'option')} for item in profiles.get('items', [])]}, ensure_ascii=False))
for name in ('config.yaml', 'verge.yaml', 'clash-verge.yaml'):
    config = yaml.safe_load((root / name).read_text(encoding='utf-8-sig'))
    selected = {k: config.get(k) for k in ('mode', 'mixed-port', 'external-controller', 'external-controller-pipe', 'enable_tun_mode', 'enable_system_proxy', 'clash_core', 'enable_builtin_enhanced') if k in config}
    if 'tun' in config: selected['tun'] = {k: config['tun'].get(k) for k in ('enable', 'auto-route', 'strict-route')}
    if 'proxy-groups' in config: selected['groups'] = [{k: g.get(k) for k in ('name', 'type', 'proxies', 'use')} for g in config['proxy-groups']]
    if 'rules' in config: selected['rules_count'] = len(config['rules']); selected['rules_first'] = config['rules'][:12]; selected['rules_last'] = config['rules'][-3:]
    print(name + ' ' + json.dumps(selected, ensure_ascii=False))
