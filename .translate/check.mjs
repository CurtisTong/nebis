import fs from 'node:fs';

const en = fs.readFileSync('README.md', 'utf8').split('\n');
const zh = fs.readFileSync('README.zh-CN.md', 'utf8').split('\n');

const problems = [];
const note = (msg) => problems.push(msg);

function fences(lines) {
  const out = [];
  let cur = null;
  for (const line of lines) {
    if (line.startsWith('```')) {
      if (cur) { out.push(cur); cur = null; } else { cur = []; }
      continue;
    }
    if (cur) cur.push(line);
  }
  return out;
}

const enF = fences(en);
const zhF = fences(zh);
// The Commands listing is prose inside a fence and is translated on purpose.
const isCommandList = (block) => block.length > 5 && block[0].trim().startsWith('init') && block[0].includes('create the store');
const enKeep = enF.filter((b) => !isCommandList(b));
const zhKeep = zhF.filter((b) => !isCommandList(b));

if (enKeep.length !== zhKeep.length) note(`fenced blocks: en=${enKeep.length} zh=${zhKeep.length}`);
enKeep.forEach((block, i) => {
  const other = zhKeep[i] ?? [];
  if (block.join('\n') !== other.join('\n') && !(block[0].startsWith('init') || other[0]?.startsWith('init'))) {
    const diffAt = block.findIndex((l, j) => l !== other[j]);
    note(`fence #${i + 1} differs at line ${diffAt + 1}: ${JSON.stringify(block[diffAt]?.slice(0, 60))} vs ${JSON.stringify(other[diffAt]?.slice(0, 60))}`);
  }
});

const inline = (lines) => {
  const set = new Set();
  for (const line of lines) for (const m of line.matchAll(/`([^`\n]+)`/g)) set.add(m[1]);
  return set;
};
const enI = inline(en);
const zhI = inline(zh);
const missing = [...enI].filter((t) => !zhI.has(t) && !t.includes(' '));
if (missing.length) note(`inline code missing (${missing.length}): ${missing.slice(0, 12).join(' | ')}`);

const count = (lines, re) => lines.filter((l) => re.test(l)).length;
const headings = (lines) => lines.filter((l) => /^#{1,3} /.test(l)).map((l) => l.replace(/^#+ /, ''));
const enH = headings(en), zhH = headings(zh);
if (enH.length !== zhH.length) note(`headings: en=${enH.length} zh=${zhH.length}`);
if (count(en, /^\|/) !== count(zh, /^\|/)) note(`table rows: en=${count(en, /^\|/)} zh=${count(zh, /^\|/)}`);
if (count(en, /^\s*- /) !== count(zh, /^\s*- /)) note(`list items: en=${count(en, /^\s*- /)} zh=${count(zh, /^\s*- /)}`);
if (count(en, /^    /) !== count(zh, /^    /)) note(`indented-block lines: en=${count(en, /^    /)} zh=${count(zh, /^    /)}`);

// Every English heading should map to a different (translated) Chinese heading.
const same = enH.filter((h, i) => h === zhH[i] && !/^(# |@nebis|nebis$)/.test(h));
if (same.length) note(`untranslated headings: ${same.join(' | ')}`);

// Anchor for the one internal link must exist in the Chinese file.
if (en.join('\n').includes('](#windows-written-never-executed)')) {
  if (!zh.join('\n').includes('name="windows-written-never-executed"')) note('missing anchor for #windows-written-never-executed');
}

// Unbalanced fences.
for (const [name, lines] of [['en', en], ['zh', zh]]) {
  const n = lines.filter((l) => l.startsWith('```')).length;
  if (n % 2) note(`${name}: odd number of fence lines (${n})`);
}

if (problems.length === 0) {
  console.log(`OK  headings=${enH.length} fences=${zhF.length} tables=${count(zh, /^\|/)} inline=${zhI.size} lines=${zh.length}`);
} else {
  console.log(`PROBLEMS ${problems.length}`);
  for (const p of problems) console.log(' - ' + p);
  process.exitCode = 1;
}
