import fs from 'node:fs';
const files = fs.readdirSync('.translate').filter(f => /^part-\d+\.md$/.test(f)).sort();
const terms = ['agent','agents','body','bodies','card','cards','baseline','candidate','record','records','claim','claimable','turn','turns','skill','skills','memory','store','proposal','proposals','replay','hook','hooks','adapter','adapters','kernel','gate','batch','batchs','scope','queue','counter','wiring'];
const strip = (line) => line.replace(/`[^`]*`/g, ' ');
const counts = new Map();
for (const f of files) {
  const lines = fs.readFileSync('.translate/' + f, 'utf8').split('\n');
  let inFence = false;
  for (const raw of lines) {
    if (raw.startsWith('```')) { inFence = !inFence; continue; }
    if (inFence) continue;
    const line = strip(raw);
    for (const t of terms) {
      const re = new RegExp(`(?<![A-Za-z0-9_@/-])${t}(?![A-Za-z0-9_@/-])`, 'g');
      const n = (line.match(re) || []).length;
      if (n) counts.set(t, (counts.get(t) || 0) + n);
    }
  }
}
console.log([...counts].sort((a,b)=>b[1]-a[1]).map(([k,v])=>`${k}:${v}`).join(' '));
