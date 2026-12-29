/**
 * 把 index.js 的每个 import 名字拿去源文件里核对，确认都是真实导出。
 * 可在独立插件仓库中指定酒馆源码目录：
 *   node test/verify-imports.mjs ../SillyTavern-1.20.2
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const stRoot = process.argv[2] ? path.resolve(process.argv[2]) : null;
const installedRoot = stRoot ? path.join(stRoot, 'public/scripts/extensions/third-party/SillyTavern-MesEditGuard') : root;
const src = fs.readFileSync(path.join(root, 'index.js'), 'utf8');

const importRe = /import\s*\{([\s\S]*?)\}\s*from\s*'([^']+)'/g;
let bad = 0;
let checked = 0;

for (const m of src.matchAll(importRe)) {
    const names = m[1].split(',').map(s => s.trim()).filter(Boolean);
    const rel = m[2];
    const target = path.resolve(rel.startsWith('./') ? root : installedRoot, rel);
    if (!fs.existsSync(target)) {
        console.error(`❌ 找不到模块：${rel}`);
        bad++;
        continue;
    }
    const code = fs.readFileSync(target, 'utf8');
    for (const name of names) {
        checked++;
        const patterns = [
            new RegExp(`^export\\s+(?:async\\s+)?(?:function|class|const|let|var)\\s+${name}\\b`, 'm'),
            new RegExp(`^export\\s*\\{[^}]*\\b${name}\\b`, 'm'),
            new RegExp(`\\bas\\s+${name}\\b`),
        ];
        if (patterns.some(p => p.test(code))) {
            console.log(`✅ ${name.padEnd(26)} ← ${rel}`);
        } else {
            console.error(`❌ ${name.padEnd(26)} ← ${rel}  (源文件里找不到这个导出)`);
            bad++;
        }
    }
}

console.log(`\n核对 ${checked} 个导入名，${bad === 0 ? '全部有效' : `${bad} 个有问题`}`);
if (bad > 0) {
    process.exitCode = 1;
}
