import os, re, io, collections
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
root = str(ROOT / 'src')
pat = re.compile(r'(TODO|FIXME|HACK|XXX)[:\s]')
items = []
for dirpath, _d, files in os.walk(root):
    for fn in files:
        if not fn.endswith('.ts'):
            continue
        p = os.path.join(dirpath, fn)
        try:
            lines = io.open(p, encoding='utf-8', errors='replace').read().split('\n')
        except OSError:
            continue
        rel = os.path.relpath(p, root).replace(os.sep, '/')
        for i, l in enumerate(lines, 1):
            m = pat.search(l)
            if m:
                comment = l[m.start():].strip().rstrip('*/ ').strip()
                items.append((rel, i, m.group(1), comment[:120]))

by_module = collections.Counter(
    '/'.join(rel.split('/')[:2]) for rel, _, _, _ in items
)

out = ['# TODO / FIXME 台账（自动生成）', '',
       f'生成时间：2026-11-25 ｜ 范围：src/**/*.ts ｜ 共 {len(items)} 条 / {len(set(i[0] for i in items))} 个文件', '',
       '## 按模块分布', '']
for mod, n in by_module.most_common():
    out.append(f'- `{mod}/`：{n} 条')
out += ['', '## 明细', '']
for rel, ln, kind, comment in items:
    out.append(f'- [{kind}] `{rel}:{ln}` — {comment}')
io.open(str(ROOT / 'docs' / 'TODO_LEDGER.md'),
        'w', encoding='utf-8', newline='\n').write('\n'.join(out) + '\n')
print('ledger items:', len(items))
