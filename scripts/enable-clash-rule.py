"""Change only the persisted base mode; extension is applied by Verge on restart."""
import os, re
from pathlib import Path
import yaml

path = Path(os.environ['APPDATA']) / 'io.github.clash-verge-rev.clash-verge-rev' / 'config.yaml'
source = path.read_text(encoding='utf-8-sig')
current = yaml.safe_load(source)
if current.get('mode') not in ('global', 'rule'):
    raise SystemExit('Unexpected Clash mode; inspect before changing it')
updated, count = re.subn(r'(?m)^mode:.*$', 'mode: rule', source)
if count != 1:
    raise SystemExit('Expected one mode property')
assert yaml.safe_load(updated)['mode'] == 'rule'
path.write_text(updated, encoding='utf-8')
print('Persisted Clash mode: rule')
