"""Build an OFL-licensed Chinese webfont from the installed Noto Sans SC font.

Run with the project's optional .tools/font-build Brotli dependency available.
Common simplified Chinese (GB2312), Latin, punctuation and math are retained.
Less common characters use the system font fallback declared in styles.css.
"""
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / '.tools/font-build'))
from fontTools.ttLib import TTFont
from fontTools import subset
from fontTools.varLib.instancer import instantiateVariableFont

source = Path(sys.argv[1]) if len(sys.argv) > 1 else Path('C:/Windows/Fonts/NotoSansSC-VF.ttf')
font = TTFont(source)
characters = set(range(0x20, 0x250))
for high in range(0xA1, 0xF8):
    for low in range(0xA1, 0xFF):
        try:
            characters.update(map(ord, bytes([high, low]).decode('gb2312')))
        except UnicodeDecodeError:
            pass
for start, end in [(0x2000, 0x2070), (0x2100, 0x2300), (0x3000, 0x3040), (0xFF00, 0xFFF0)]:
    characters.update(range(start, end))
options = subset.Options()
options.name_IDs = ['*']
options.name_legacy = True
options.name_languages = ['*']
subsetter = subset.Subsetter(options=options)
subsetter.populate(unicodes=characters)
subsetter.subset(font)
font = instantiateVariableFont(font, {'wght': (400, 400, 600)}, inplace=True)
for record in font['name'].names:
    if record.nameID in (1, 3, 4, 6, 16, 17):
        name = {1: 'Pocket Sans SC', 3: 'Pocket Sans SC 1.0', 4: 'Pocket Sans SC',
                6: 'PocketSansSC', 16: 'Pocket Sans SC', 17: 'Regular'}[record.nameID]
        record.string = name.encode(record.getEncoding())
font.flavor = 'woff2'
destination = ROOT / 'public/fonts/pocket-sans-sc-v1.woff2'
font.save(destination)
print(f'Built {destination.name}: {destination.stat().st_size:,} bytes; {len(font.getBestCmap())} characters')
