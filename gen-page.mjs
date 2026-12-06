// Turns page.html into page.gen.mjs (a JS module exporting the HTML), so both Vercel and Neon load it without fs tricks.
// Run after every change to page.html: npm run gen
import { readFileSync, writeFileSync } from 'node:fs';
const html = readFileSync(new URL('./page.html', import.meta.url), 'utf8');
writeFileSync(new URL('./lib/page.gen.mjs', import.meta.url),
  '// Generated from page.html by gen-page.mjs. Do not edit by hand.\nexport default ' + JSON.stringify(html) + ';\n');
