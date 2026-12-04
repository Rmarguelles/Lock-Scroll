#!/usr/bin/env python3
"""
lishi_reference.py - turn the Lishi reference spreadsheet into the
LISHI_REFERENCE constant in index.html.

The app compares that list with the Lishi tools you have (Tools -> Lishi Tools
-> Reference Check): tools on the sheet that are not in your list wait under
"To be reviewed" for you to approve or remove, and tools that are in both are
compared on name, keyways, code series and vehicles.

    pip install openpyxl
    python tools/lishi_reference.py lishi_reference.xlsx            # rewrite index.html
    python tools/lishi_reference.py lishi_reference.xlsx --print    # just print the JS

The workbook needs the "Auto" and "Motorcycle" sheets with the columns:
Lishi model | Auto/Moto | Keyway / blank cross-refs | Code series |
Cuts / positions | Key type | Year span (OLCA index) |
Makes & models with year ranges | Discrepancy notes / tips | Sources |
Owned? (tool_ledger.csv)

A sheet tool counts as already in the app when one of your tools carries one of
its names: the sheet's own name, or one listed for it in SAME_TOOL below (the
names the app's built-in list and keyway defaults use for the same tool).
Names are compared without case, spaces or punctuation, with a trailing
version (" V.3") dropped and the letter O read as zero (DWO4R = DW04R).
"""
import json
import re
import sys
from pathlib import Path

import openpyxl

ROOT = Path(__file__).resolve().parent.parent
INDEX = ROOT / 'index.html'
MARKER = 'const LISHI_REFERENCE = '

# Sheet tool -> other names for the same tool. Built-in tool names and the tool
# names keyway defaults point at come first; the rest are spellings a tool
# typed in by hand is likely to carry. Leave a name out when it is only
# similar (HU162-SC9 could be the 9-cut door or the 9-cut ignition): the
# review card shows look-alikes by themselves, and you decide.
SAME_TOOL = {
    'B106/GM37 (non-warded)': ['B106/GM37', 'B106', 'GM37'],
    'B111 (warded)': ['B111'],
    'CHANGAN': ['CHAANGAN'],
    'DWO4R': ['DW04R V.2', 'DW04R'],
    'DWO5': ['DW05'],
    'H50 (H50/FO14)': ['H50', 'H50/FO14', 'H50/FO14R', 'FO14', 'FO14R'],
    'H51': ['H51/FO6', 'FO6'],
    'H60/FO26': ['H60', 'FO26', 'H54/H60', 'H54/H60/FO26'],
    'HON58R': ['HON58R/HD103', 'HON58'],
    'HON66': ['HO01/HON66', 'HON66/HO01'],
    'HU100 (10-cut) / HU100(10)': ['HU100V3(10 Cut)', 'HU100(10)', 'HU100 10 Cut', 'HU100V3 10 Cut'],
    'HU100 (8-cut)': ['HU100V3(8 Cut)', 'HU100(8)', 'HU100 8 Cut', 'HU100V3 8 Cut', 'HU100'],
    'HU100R': ['HU100R V.3'],
    'HU101 (10-cut)': ['HU101 V.3', 'HU101', 'HU101(10)', 'HU101 10 Cut'],
    'HU101 extended (HU101-PRO V1 / HU101-CO-EXT)': ['HU101-PRO', 'HU101-PRO V1', 'HU101-CO-EXT', 'HU101 Extended'],
    'HU162T (10-cut)': ['HU162-SC10 V.3', 'HU162-SC10', 'HU162 10 CUT', 'HU162T(10)'],
    'HU162T (8-cut)': ['HU162T(8)', 'HU162 8 Cut'],
    'HU162T (9-cut door)': ['HU162T(9) Door', 'HU162 9 Cut Door'],
    'HU162T (9-cut ignition)': ['HU162T(9) Ignition', 'HU162 9 Cut Ignition'],
    'HU198 (FORD2017)': ['FORD 2017', 'HU198', 'FORD2017'],
    'HU64 (HU64-8910)': ['HU64 V.2', 'HU64'],
    'HU66': ['HU66 V.3', 'HU66 Generation 1 & 2', 'HU66 SINGLE LIFTER', 'HU66 TWIN LIFTER'],
    'HU92': ['HU92 SINGLE LIFTER', 'HU92 TWIN LIFTER'],
    'HY22': ['HY22/KIA7'],
    'HYN14R (HY15)': ['HYN14(HY15)', 'HYN14R (HY15)', 'HYN14R'],
    'HYN15 (HY17)': ['HY17(HYN15)', 'HY17', 'HYN15'],
    'K5': ['K5 V.3'],
    'KIA2018': ['KIA 2018'],
    'MAZ24R': ['MAZ24R V.2', 'MAZ24'],
    'MAZ24R-2020-EXT': ['MAZ24R 2020 EXT', 'MAZ24R-EXT'],
    'MIT11 (MIT11R / V2 door, V3 ignition)': ['MIT11R', 'MIT11'],
    'MIT6 (MIT9/MIT6)': ['MIT9/MIT6', 'MIT6', 'MIT9'],
    'NE38': ['NE38 V.2 Boot', 'NE38 Boot'],
    'NE71R': ['NE71R V.2', 'NE71'],
    'TOY 2-TRACK (TOY2T)': ['TOY2', 'TOY2T'],
    'TOY2018': ['TOYOTA 2018'],
    'TOY40': ['TOY40 LONG'],
    'TOY43 (TR47 8-cut)': ['TOY43'],
    'TOY43AT (TR47 10-cut)': ['TOY43AT', 'TOY43AT Dr/Bt', 'TOY43AT Ignition'],
    'TOY48': ['TOY48 SHORT'],
    'VA2T': ['VA2'],
    'BW9MH': ['BM9MH'],
    'HD74': ['HD74/HD75'],
    'HD75': ['HD74/HD75'],
    'HON42/41': ['HON42', 'HON41', 'HON42/HON41'],
    'HON71 (reader)': ['HON71'],
    'KAWI2021': ['KAWASAKI 2021'],
    'KW14/KA34': ['KW14', 'KA34'],
    'SU14 V.2 (reader)': ['SU14'],
    'HS5/H9 (Hongqi)': ['HS5/H9', 'HONGQI'],
}

SOURCE_LABELS = [
    (r'^AKS Lishi Reference Guide 2024 (p\.\s*\S+)', lambda m: 'AKS 2024 guide ' + m.group(1)),
    (r'^Original Lishi Canada vehicle lookup', lambda m: 'Original Lishi Canada lookup'),
    (r'^Original Lishi Canada tool cards', lambda m: 'Original Lishi Canada tool card'),
    (r'^originallishi\.com full tool list', lambda m: 'originallishi.com list (2018)'),
    (r'^Lockpickmall', lambda m: 'Lockpickmall'),
    (r'^2026 Lishi compatibility chart', lambda m: '2026 Lishi chart'),
]

MISSING = {'', 'not found', 'not captured', 'unknown (aks)', 'none'}

# A keyway / blank code: letters then digits, e.g. B106, HU101, S60HF-P, DWO4R
KEYWAY_CODE = re.compile(r'\b[A-Z]{1,6}\d{1,4}[A-Z]{0,3}(?:-[A-Z]{1,2})?\b')
VEHICLE_ITEM = re.compile(r'^(.+?)(?:\s+((?:19|20)\d\d)(?:\s*-\s*(\d{2}|\d{4}))?(\+)?)?$')


def text(v):
    s = '' if v is None else str(v).strip()
    return '' if s.lower() in MISSING else s


def keyway_codes(s):
    seen = []
    for code in KEYWAY_CODE.findall(s.upper()):
        if code not in seen:
            seen.append(code)
    return seen


def code_series(s):
    s = text(s)
    if not s:
        return []
    # "10100-12283 (as printed by AKS)" / "A-B-C-D-E series (ex: 101A501)" stay whole
    if '(' in s:
        return [s]
    return [p.strip() for p in s.split(',') if p.strip()]


def parse_vehicles(s):
    """'Buick: Enclave 2008-2017, LaCrosse 2005-2009; Honda [moto]: Rebel 1996+'
    -> [{make, model, from, to, moto}], or None when the text is free-form."""
    s = text(s)
    if not s or ':' not in s:
        return None
    out = []
    for group in s.split('; '):
        if ':' not in group:
            return None
        make, rest = group.split(':', 1)
        make = make.strip()
        moto = '[moto]' in make
        make = make.replace('[moto]', '').strip()
        for item in rest.split(', '):
            # "Golf Variant 2015+ (Chart)": the trailing note names a source
            item = re.sub(r'\s*\((?:Chart|AKS|OLCA[^)]*|Lockpickmall[^)]*)\)$', '', item.strip())
            if not item:
                continue
            m = VEHICLE_ITEM.match(item)
            model, start, end, plus = m.group(1).strip(), m.group(2), m.group(3), m.group(4)
            start = int(start) if start else None
            if end and len(end) == 2:
                end = (start // 100) * 100 + int(end)
            end = int(end) if end else (None if plus or not start else start)
            mk, md = make, model
            if mk == 'Savanna' and md == 'Van':  # the sheet's spelling of the GMC Savana
                mk, md = 'GMC', 'Savana'
            v = {'make': mk, 'model': md, 'from': start, 'to': end}
            if moto:
                v['moto'] = True
            out.append(v)
    return out


def sources(s):
    out = []
    for part in text(s).split(' ; '):
        label = part.split(' <')[0].strip()
        if not label:
            continue
        for pat, fn in SOURCE_LABELS:
            m = re.match(pat, label)
            if m:
                label = fn(m)
                break
        if label not in out:
            out.append(label)
    return out


def owned(s):
    s = text(s)
    if not s or s.lower().startswith('no'):
        return None
    m = re.match(r'^Yes(?:\s*x(\d+))?\s*(?:\((.*)\))?$', s, re.S)
    if not m:
        return {'qty': 1, 'note': s}
    return {'qty': int(m.group(1) or 1), 'note': (m.group(2) or '').strip()}


def build(xlsx):
    wb = openpyxl.load_workbook(xlsx, data_only=True)
    rows = []
    for sheet in ('Auto', 'Motorcycle'):
        ws = wb[sheet]
        data = list(ws.iter_rows(values_only=True))
        head = [str(h or '').strip() for h in data[0]]
        col = {h: i for i, h in enumerate(head)}

        def get(r, name):
            return r[col[name]] if name in col and col[name] < len(r) else None

        for r in data[1:]:
            name = text(get(r, 'Lishi model'))
            if not name:
                continue
            kw_text = text(get(r, 'Keyway / blank cross-refs'))
            veh_raw = text(get(r, 'Makes & models with year ranges'))
            vehicles = parse_vehicles(veh_raw)
            row = {
                'name': name,
                'kind': 'moto' if str(get(r, 'Auto/Moto') or '').lower().startswith('moto') else 'auto',
                'keywayText': kw_text,
                'keyways': keyway_codes(kw_text),
                'codeSeries': code_series(get(r, 'Code series')),
                'cuts': text(get(r, 'Cuts / positions')),
                'keyType': text(get(r, 'Key type')),
                'years': text(get(r, 'Year span (OLCA index)')),
                'vehicles': vehicles or [],
                'vehiclesText': '' if vehicles else veh_raw,
                'notes': text(get(r, 'Discrepancy notes / tips')),
                'sources': sources(get(r, 'Sources')),
                'owned': owned(get(r, 'Owned? (tool_ledger.csv)')),
                'sameAs': SAME_TOOL.get(name, []),
            }
            rows.append({k: v for k, v in row.items() if v not in ('', [], None)})
    unknown = set(SAME_TOOL) - {r['name'] for r in rows}
    if unknown:
        sys.exit('SAME_TOOL names not on the sheet: ' + ', '.join(sorted(unknown)))
    return {'sheet': Path(xlsx).name, 'rows': rows}


def main():
    args = [a for a in sys.argv[1:] if not a.startswith('--')]
    if not args:
        sys.exit(__doc__)
    ref = build(args[0])
    line = MARKER + json.dumps(ref, ensure_ascii=False, separators=(',', ':')) + ';'
    if '--print' in sys.argv:
        print(line)
        return
    html = INDEX.read_text(encoding='utf-8').split('\n')
    at = [i for i, l in enumerate(html) if l.startswith(MARKER)]
    if len(at) != 1:
        sys.exit('index.html must hold exactly one line starting with ' + MARKER)
    html[at[0]] = line
    INDEX.write_text('\n'.join(html), encoding='utf-8')
    print(f'{len(ref["rows"])} tools written to {INDEX.name}')


if __name__ == '__main__':
    main()
