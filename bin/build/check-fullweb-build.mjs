import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('../../', import.meta.url));
const dist = path.join(root, 'apps/web/dist/fullweb');
const read = (name) => readFileSync(path.join(dist, name), 'utf8');
const manifest = JSON.parse(read('.vite/manifest.json'));
const graph = JSON.parse(read('.vite/chunk-graph.json'));
const entry = Object.values(manifest).find((item) => item.isEntry);
assert(entry, 'Full Web entry missing');
assert(
  Object.values(manifest).some((item) => item.isDynamicEntry),
  'lazy route missing'
);
const initial = new Set();
function walk(file) {
  if (initial.has(file)) return;
  initial.add(file);
  for (const dependency of graph[file].imports) walk(dependency);
}
walk(entry.file);
const initialModules = [...initial].flatMap((file) => graph[file].modules);
assert(
  !initialModules.some((id) => /ConsoleCarrier|\/features\/|codemirror|\/yaml\/|echarts/i.test(id)),
  'Bootstrap eagerly imports Console/heavy code'
);
assert(
  Object.values(graph).some((chunk) =>
    chunk.modules.some((id) => id.includes('ConsoleCarrier.tsx'))
  ),
  'Console seam not in same build'
);
const emitted = readdirSync(path.join(dist, 'assets'));
assert(emitted.filter((name) => name.endsWith('.js')).length >= 2, 'JS not split');
assert(emitted.filter((name) => name.endsWith('.css')).length >= 2, 'CSS not split');
assert(
  emitted.some((name) => name.endsWith('.svg')),
  'static asset not split'
);
assert(read('index.html').includes('./assets/'), 'HTML must reference external assets');
assert(!read('index.html').includes('data:image'), 'Full Web assets were inlined');
const fullWebHtml = read('index.html');
const fullWebLinks = fullWebHtml.match(/<link\b[^>]*>/gi) || [];
const fullWebSvgFaviconLink = fullWebLinks.find(
  (tag) => /\brel=["']icon["']/i.test(tag) && /\btype=["']image\/svg\+xml["']/i.test(tag)
);
const fullWebSvgFaviconHref = fullWebSvgFaviconLink?.match(
  /\bhref="(\.\/assets\/favicon-[A-Za-z0-9_-]{8,}\.svg)"/
)?.[1];
assert(
  fullWebSvgFaviconHref,
  'Full Web must link a double-quoted hashed ./assets/favicon-<hash>.svg'
);
const fullWebSvgFaviconPath = path.join(dist, fullWebSvgFaviconHref.replace(/^\.\//, ''));
assert(
  existsSync(fullWebSvgFaviconPath),
  `missing Full Web SVG favicon asset ${fullWebSvgFaviconHref}`
);
const canonicalFaviconSvg = readFileSync(
  path.join(root, 'apps/web/src/assets/brand/favicon.svg')
);
assert.equal(
  Buffer.compare(readFileSync(fullWebSvgFaviconPath), canonicalFaviconSvg),
  0,
  'Full Web SVG favicon must match canonical apps/web/src/assets/brand/favicon.svg'
);
const fullWebIcoFaviconLink = fullWebLinks.find(
  (tag) =>
    /\brel=["']icon["']/i.test(tag) &&
    /\bhref=["']\/favicon\.ico(?:\?[^"']*)?["']/i.test(tag)
);
assert(fullWebIcoFaviconLink, 'Full Web must keep /favicon.ico fallback link');
for (const item of Object.values(manifest)) {
  for (const file of [item.file, ...(item.css || []), ...(item.assets || [])])
    assert(existsSync(path.join(dist, file)), `missing dist resource ${file}`);
}
const panelDir = path.join(root, 'apps/web/dist/panel');
const panel = readFileSync(path.join(panelDir, 'management.html'), 'utf8');
assert.deepEqual(
  readdirSync(panelDir),
  ['management.html'],
  'Panel Lite must be one HTML artifact'
);
assert(
  !/(?:src|href)=["'](?:\.\/)?assets\//.test(panel),
  'Panel references runtime sibling resources'
);
assert(panel.includes('<script') && panel.includes('<style'), 'Panel JS/CSS missing');

// Panel Lite must remain portable to a CPA host that does not own CPAMP's
// fixed root brand routes. Bind the embedded iOS icon to the canonical PNG.
const appleTouchIcon = readFileSync(
  path.join(root, 'apps/manager-server/internal/httpapi/web/apple-touch-icon.png')
);
const touchLinks = (panel.match(/<link\b[^>]*>/gi) || []).filter((tag) =>
  /\brel=["']apple-touch-icon["']/i.test(tag)
);
assert.equal(touchLinks.length, 1, 'Panel must declare exactly one Apple touch icon');
assert(
  /\bsizes=["']180x180["']/i.test(touchLinks[0]),
  'Panel Apple touch icon size is missing'
);
const touchHref = touchLinks[0].match(/\bhref=["']([^"']+)["']/i)?.[1];
assert.equal(
  touchHref,
  'data:image/png;base64,' + appleTouchIcon.toString('base64'),
  'Panel Apple touch icon must embed the canonical PNG'
);
const faviconIco = readFileSync(
  path.join(root, 'apps/manager-server/internal/httpapi/web/favicon.ico')
);
const iconLinks = (panel.match(/<link\b[^>]*>/gi) || []).filter((tag) =>
  /\brel=["']icon["']/i.test(tag)
);
const svgIconLink = iconLinks.find((tag) => /\btype=["']image\/svg\+xml["']/i.test(tag));
const icoIconLink = iconLinks.find((tag) => /\btype=["']image\/x-icon["']/i.test(tag));
assert(svgIconLink, 'Panel must declare an SVG favicon');
assert.equal(
  svgIconLink.match(/\bhref=["']([^"']+)["']/i)?.[1],
  'data:image/svg+xml;base64,' + canonicalFaviconSvg.toString('base64'),
  'Panel SVG favicon must embed the canonical favicon.svg'
);
assert(icoIconLink, 'Panel must declare an ICO fallback favicon');
assert.equal(
  icoIconLink.match(/\bhref=["']([^"']+)["']/i)?.[1],
  'data:image/x-icon;base64,' + faviconIco.toString('base64'),
  'Panel ICO favicon must embed the canonical favicon.ico'
);
assert(
  !panel.includes('/usage-service/updates') && !panel.includes('/usage-service/runtime/updates'),
  'Panel retained Manager update transport'
);
console.log(
  JSON.stringify(
    {
      fullWebEntry: entry.file,
      lazyRoutes: Object.values(manifest)
        .filter((item) => item.isDynamicEntry)
        .map((item) => item.file),
      assets: emitted,
      initialModuleCount: initialModules.length,
      panel: 'single-file management.html',
    },
    null,
    2
  )
);
