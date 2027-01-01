// Builds the deployable site into _site/:
//  - one static, indexable page per project at /work/<id>/
//  - CMS images mirrored off Supabase and resized to WebP variants
//  - a content snapshot inlined into every page so it renders without waiting on Firebase
//  - sitemap.xml and a 404.html that boots the app for any unknown path
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, '_site');
const CACHE = path.join(ROOT, '.cache', 'img');
const SITE = 'https://danielsans.net';
const DB = 'https://danielsans-2b350-default-rtdb.asia-southeast1.firebasedatabase.app/content.json';
const WIDTHS = [640, 1280, 2000];
const MAX_W = 2400;
const SKIP = new Set(['.git', '.github', '.cache', '_site', 'scripts', 'node_modules', 'firebase.json', 'database.rules.json', '.gitignore']);
const IMG_RE = /^https?:\/\/\S+\.(jpe?g|png|webp|avif)(\?\S*)?$/i;

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const stripTags = s => String(s ?? '').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/[ \t]+/g, ' ').trim();
const slugify = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const clip = (s, n) => { s = s.replace(/\s+/g, ' ').trim(); if (s.length <= n) return s; const cut = s.slice(0, n - 1); return cut.slice(0, cut.lastIndexOf(' ') > 60 ? cut.lastIndexOf(' ') : cut.length) + '…'; };
const exists = p => fs.access(p).then(() => true, () => false);

async function loadContent() {
  if (process.env.CONTENT_FILE) return JSON.parse(await fs.readFile(process.env.CONTENT_FILE, 'utf8'));
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(DB + '?t=' + Date.now());
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return await res.json();
    } catch (e) {
      if (attempt >= 4) throw new Error('Could not load CMS content from Firebase: ' + e.message);
      await new Promise(r => setTimeout(r, attempt * 3000));
    }
  }
}

async function copyStatic(src, dst) {
  await fs.mkdir(dst, { recursive: true });
  for (const entry of await fs.readdir(src, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const from = path.join(src, entry.name), to = path.join(dst, entry.name);
    if (entry.isDirectory()) await copyStatic(from, to);
    else await fs.copyFile(from, to);
  }
}

function collectImageUrls(node, out = new Set()) {
  if (typeof node === 'string') { if (IMG_RE.test(node)) out.add(node); }
  else if (Array.isArray(node)) node.forEach(n => collectImageUrls(n, out));
  else if (node && typeof node === 'object') Object.values(node).forEach(n => collectImageUrls(n, out));
  return out;
}

async function download(url, dest) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      await fs.writeFile(dest, Buffer.from(await res.arrayBuffer()));
      return;
    } catch (e) {
      if (attempt >= 3) throw e;
      await new Promise(r => setTimeout(r, attempt * 2000));
    }
  }
}

async function mirrorImage(url) {
  const hash = crypto.createHash('sha1').update(url).digest('hex').slice(0, 16);
  const orig = path.join(CACHE, hash);
  if (!(await exists(orig))) await download(url, orig);
  const meta = await sharp(orig).metadata();
  const turned = (meta.orientation || 1) >= 5;
  const srcW = turned ? meta.height : meta.width;
  const srcH = turned ? meta.width : meta.height;
  const widths = WIDTHS.filter(w => w < srcW);
  if (!widths.length || srcW > widths[widths.length - 1]) widths.push(Math.min(srcW, MAX_W));
  for (const w of widths) {
    const cached = path.join(CACHE, `${hash}-${w}.webp`);
    if (!(await exists(cached))) await sharp(orig).rotate().resize({ width: w }).webp({ quality: 78, effort: 5 }).toFile(cached);
    await fs.copyFile(cached, path.join(OUT, 'img', `${hash}-${w}.webp`));
  }
  const og = path.join(CACHE, `${hash}-og.jpg`);
  if (!(await exists(og))) await sharp(orig).rotate().resize(1200, 630, { fit: 'cover', position: 'attention' }).jpeg({ quality: 82, mozjpeg: true }).toFile(og);
  await fs.copyFile(og, path.join(OUT, 'img', `${hash}-og.jpg`));
  return { p: '/img/' + hash, w: widths, a: `${srcW}/${srcH}`, og: '/img/' + hash + '-og.jpg' };
}

function preloadTag(v, sizes) {
  if (!v) return '';
  const srcset = v.w.map(w => `${v.p}-${w}.webp ${w}w`).join(', ');
  return `<link rel="preload" as="image" type="image/webp" imagesrcset="${srcset}" imagesizes="${sizes}" fetchpriority="high">`;
}

function variantSrc(v, url, w = 1280) {
  if (!v) return url;
  const pick = v.w.find(x => x >= w) ?? v.w[v.w.length - 1];
  return `${v.p}-${pick}.webp`;
}

function projectSeo(p, images, homeName) {
  const name = p.client || p.title;
  const desc = p.descriptor || p.role || 'Brand identity';
  const url = `${SITE}/work/${p.id}/`;
  const summary = clip(p.problem || stripTags(p.caption) || `${name}: ${desc} by ${homeName}, a brand designer and creative director based in Perth, Australia.`, 158);
  const v = images[p.image];
  const ogImage = v ? SITE + v.og : SITE + '/og-image.jpg';
  const title = `${name} ${desc.toLowerCase()} | Brand Designer Perth — ${homeName}`;
  const ld = [
    {
      '@context': 'https://schema.org',
      '@type': 'CreativeWork',
      name: `${name} — ${desc}`,
      headline: `${name} — ${desc}`,
      description: summary,
      url,
      image: ogImage,
      inLanguage: 'en-AU',
      keywords: [desc, 'brand identity', 'brand designer Perth', name].join(', '),
      ...(p.year ? { datePublished: String(p.year) } : {}),
      dateModified: new Date().toISOString().slice(0, 10),
      creator: { '@type': 'Person', name: homeName, url: SITE + '/', jobTitle: 'Brand Designer & Creative Director', address: { '@type': 'PostalAddress', addressLocality: 'Perth', addressRegion: 'WA', addressCountry: 'AU' } },
      ...(p.client ? { sourceOrganization: { '@type': 'Organization', name: p.client } } : {})
    },
    {
      '@context': 'https://schema.org',
      '@type': 'BreadcrumbList',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Work', item: SITE + '/' },
        { '@type': 'ListItem', position: 2, name, item: url }
      ]
    }
  ];
  return `<!--SEO-->
<title>${esc(title)}</title>
<meta name="description" content="${esc(summary)}">
<meta name="author" content="${esc(homeName)}">
<meta name="robots" content="index, follow, max-image-preview:large">
<link rel="canonical" href="${url}">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(summary)}">
<meta property="og:type" content="article">
<meta property="og:url" content="${url}">
<meta property="og:site_name" content="${esc(homeName)}">
<meta property="og:image" content="${ogImage}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:locale" content="en_AU">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${esc(summary)}">
<meta name="twitter:image" content="${ogImage}">
<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, '\\u003c')}</script>
${preloadTag(v, '(max-width:768px) 100vw, 60vw')}
<!--/SEO-->`;
}

function projectSsr(p, all, images, content) {
  const name = p.client || p.title;
  const desc = p.descriptor || p.role || 'Brand identity';
  const v = images[p.image];
  const parts = [`<div id="ssr"><nav><a href="/">${esc(content.name || 'Dan Elliott')}</a></nav><article>`,
    `<h2>${esc(name)}</h2><p>${esc(desc)}</p>`];
  if (p.image && !/\.(mp4|webm|mov|m4v)(\?|$)/i.test(p.image)) parts.push(`<img src="${esc(variantSrc(v, p.image))}" alt="${esc(`${name} — ${desc}`)}">`);
  for (const [f, label] of [['problem', 'The problem'], ['move', 'The move'], ['result', 'The result']]) {
    if (p[f]) parts.push(`<h2>${label}</h2><p>${esc(p[f])}</p>`);
  }
  const metrics = String(p.metrics || '').split('\n').map(l => l.split('|').map(x => x.trim())).filter(a => a[0]);
  if (metrics.length) parts.push('<ul>' + metrics.map(([n, l, src]) => `<li><strong>${esc(n)}</strong> ${esc(l || '')}${/^https?:\/\//.test(src || '') ? ` <a href="${esc(src)}" rel="noopener">Source</a>` : ''}</li>`).join('') + '</ul>');
  if (p.quote) parts.push(`<blockquote><p>${esc(p.quote)}</p>${p.quoteBy ? `<cite>${esc(p.quoteBy)}</cite>` : ''}</blockquote>`);
  if (p.caption) parts.push(`<p>${esc(stripTags(p.caption))}</p>`);
  for (const b of p.blocks || []) {
    if (b.type === 'text' && b.text) parts.push(`<p>${esc(stripTags(b.text))}</p>`);
    if (b.type === 'split') for (const it of b.items || []) if (it && it.src && IMG_RE.test(it.src)) parts.push(`<img src="${esc(variantSrc(images[it.src], it.src))}" alt="${esc(name)} project image" loading="lazy">`);
    if (b.type === 'image' && b.src && !String(b.src).startsWith('data:')) parts.push(`<img src="${esc(variantSrc(images[b.src], b.src))}" alt="${esc(name)} project image" loading="lazy">`);
  }
  parts.push(`<p><a href="mailto:${esc(content.contactEmail || 'contact@danielsans.net')}">Start a project</a></p>`);
  parts.push('<h2>More work</h2><ul>' + all.filter(o => o.id !== p.id).map(o => `<li><a href="/work/${o.id}/">${esc(o.client || o.title)} — ${esc(o.descriptor || o.role || '')}</a></li>`).join('') + '</ul>');
  parts.push('</article></div>');
  return parts.join('\n');
}

function homeSsr(all, content) {
  return `<div id="ssr"><h2>${esc(content.name || 'Dan Elliott')}</h2>
<p>${esc(stripTags(content.homeIntro))}</p>
<h2>Selected work</h2><ul>${all.map(p => `<li><a href="/work/${p.id}/">${esc(p.client || p.title)} — ${esc(p.descriptor || p.role || '')}</a></li>`).join('')}</ul>
<p>${esc(stripTags(content.bio))}</p>
${(content.clients || []).length ? `<h2>Clients</h2><ul>${content.clients.map(c => `<li>${esc(c)}</li>`).join('')}</ul>` : ''}
${(content.capabilities || []).length ? `<h2>Capabilities</h2><ul>${content.capabilities.map(c => `<li>${esc(c)}</li>`).join('')}</ul>` : ''}
<p><a href="mailto:${esc(content.contactEmail || 'contact@danielsans.net')}">Start a project</a></p></div>`;
}

function inject(html, { seo, ssr, data }) {
  if (!/<!--SEO-->[\s\S]*?<!--\/SEO-->/.test(html) || !html.includes('<!--SSR-->') || !html.includes('<!--BUILD_DATA-->')) {
    throw new Error('index.html is missing a build marker (SEO, SSR or BUILD_DATA)');
  }
  if (seo) html = html.replace(/<!--SEO-->[\s\S]*?<!--\/SEO-->/, () => seo);
  return html.replace('<!--SSR-->', () => ssr).replace('<!--BUILD_DATA-->', () => `<script>window.__BUILD__=${data}</script>`);
}

async function main() {
  const content = await loadContent();
  if (!content || !Array.isArray(content.projects)) throw new Error('CMS content has no projects');
  for (const p of content.projects) {
    const slug = slugify(p.title);
    if (slug) p.id = slug;
  }

  await fs.rm(OUT, { recursive: true, force: true });
  await fs.mkdir(path.join(OUT, 'img'), { recursive: true });
  await fs.mkdir(CACHE, { recursive: true });
  await copyStatic(ROOT, OUT);

  const images = {};
  const urls = [...collectImageUrls(content)];
  let ok = 0;
  for (const url of urls) {
    try { images[url] = await mirrorImage(url); ok++; }
    catch (e) { console.warn(`! image skipped (${e.message}): ${url}`); }
  }
  console.log(`images: ${ok}/${urls.length} mirrored`);

  const snapshot = JSON.parse(JSON.stringify(content));
  delete snapshot.editPassword;
  for (const p of snapshot.projects) {
    if (String(p.image || '').startsWith('data:')) p.image = null;
    for (const b of p.blocks || []) if (String(b.src || '').startsWith('data:')) b.src = null;
  }
  const manifest = Object.fromEntries(Object.entries(images).map(([k, v]) => [k, { p: v.p, w: v.w, a: v.a }]));
  const data = JSON.stringify({ content: snapshot, images: manifest, builtAt: new Date().toISOString() }).replace(/</g, '\\u003c');

  const template = await fs.readFile(path.join(ROOT, 'index.html'), 'utf8');
  const visible = content.projects.filter(p => !p.hidden && p.id);
  const homeName = content.name || 'Dan Elliott';

  const first = visible.find(p => images[p.image]);
  let homeSeo = template.match(/<!--SEO-->[\s\S]*?<!--\/SEO-->/)[0];
  if (first) homeSeo = homeSeo.replace(/https:\/\/danielsans\.net\/og-image\.jpg/g, SITE + images[first.image].og);
  const itemList = { '@context': 'https://schema.org', '@type': 'ItemList', name: 'Selected work', itemListElement: visible.map((p, i) => ({ '@type': 'ListItem', position: i + 1, url: `${SITE}/work/${p.id}/`, name: p.client || p.title })) };
  homeSeo = homeSeo.replace('<!--/SEO-->', `<script type="application/ld+json">${JSON.stringify(itemList).replace(/</g, '\\u003c')}</script>\n${first ? preloadTag(images[first.image], '40vw') : ''}\n<!--/SEO-->`);
  const homeHtml = inject(template, { seo: homeSeo, ssr: homeSsr(visible, content), data });
  await fs.writeFile(path.join(OUT, 'index.html'), homeHtml);
  await fs.writeFile(path.join(OUT, '404.html'), homeHtml.replace('<meta name="robots" content="index, follow">', '<meta name="robots" content="noindex">'));

  // /book/ permalink: same app shell, opens the booking panel on load.
  await fs.mkdir(path.join(OUT, 'book'), { recursive: true });
  await fs.writeFile(path.join(OUT, 'book', 'index.html'), homeHtml
    .replace(/<title>[^<]*<\/title>/, `<title>Book a call | Brand Designer Perth — ${esc(homeName)}</title>`)
    .replace(/(<meta property="og:title" content=")[^"]*/, `$1Book a call — ${esc(homeName)}`)
    .replace(/<link rel="canonical" href="[^"]*">/, `<link rel="canonical" href="${SITE}/book/">`)
    .replace(/(<meta name="description" content=")[^"]*/, `$1Book a 15, 30 or 60 minute call with ${esc(homeName)}, a Perth brand designer and creative director, to talk through your brand or project.`)
    .replace(/(<meta property="og:description" content=")[^"]*/, `$1Book a call with ${esc(homeName)}, a Perth brand designer and creative director.`)
    .replace(/(<meta property="og:url" content=")[^"]*/, `$1${SITE}/book/`));

  for (const [i, p] of visible.entries()) {
    const dir = path.join(OUT, 'work', p.id);
    await fs.mkdir(dir, { recursive: true });
    const prev = visible[(i - 1 + visible.length) % visible.length], next = visible[(i + 1) % visible.length];
    const name = p.client || p.title;
    let html = inject(template, { seo: projectSeo(p, images, homeName), ssr: projectSsr(p, visible, images, content), data });
    html = html
      .replace(/<h1 id="site-title">([\s\S]*?)<\/h1>/, (m, inner) => `<div id="site-title">${inner}</div>`)
      .replace(/<h2 id="proj-title"([^>]*)><\/h2>/, (m, attrs) => `<h1 id="proj-title"${attrs}>${esc(p.title || name)}</h1>`)
      .replace('<a id="proj-prev" href="/"', () => `<a id="proj-prev" href="/work/${prev.id}/"`)
      .replace('<a id="proj-next" href="/"', () => `<a id="proj-next" href="/work/${next.id}/"`)
      .replace('<span id="proj-prev-title"', '<span id="proj-prev-title" data-x').replace(/(<span id="proj-prev-title" data-x[^>]*>)<\/span>/, (m, o) => o.replace(' data-x', '') + esc(prev.title) + '</span>')
      .replace('<span id="proj-next-title"', '<span id="proj-next-title" data-x').replace(/(<span id="proj-next-title" data-x[^>]*>)<\/span>/, (m, o) => o.replace(' data-x', '') + esc(next.title) + '</span>')
      .replace('<img id="proj-hero-img" alt="Project image"', () => `<img id="proj-hero-img" alt="${esc(name)} — ${esc(p.descriptor || p.role || 'brand identity')} by ${esc(homeName)}"`);
    await fs.writeFile(path.join(dir, 'index.html'), html);
  }

  const today = new Date().toISOString().slice(0, 10);
  const urlsXml = [`${SITE}/`, `${SITE}/book/`, ...visible.map(p => `${SITE}/work/${p.id}/`)]
    .map((u, i) => `  <url>\n    <loc>${u}</loc>\n    <lastmod>${today}</lastmod>\n    <changefreq>monthly</changefreq>\n    <priority>${i ? '0.8' : '1.0'}</priority>\n  </url>`).join('\n');
  // llms.txt: a plain-text summary for AI search tools
  const llms = [`# ${homeName}`, '', `> ${stripTags(content.homeIntro)}`, '',
    stripTags(content.bio).split('\n').map(l => l.trim()).filter(Boolean).join('\n\n'), '',
    '## Work', ...visible.map(p => `- [${p.title || p.client}: ${p.descriptor || p.role || ''}](${SITE}/work/${p.id}/)${p.year ? ` (${p.year})` : ''}`), '',
    '## Clients', (content.clients || []).join(', '), '',
    '## Capabilities', (content.capabilities || []).join(', '), '',
    '## Contact', `- Email: ${content.contactEmail || 'contact@danielsans.net'}`, `- Book a call: ${SITE}/book/`,
    ...(content.socials || []).map(s => `- ${s.label}: ${s.url}`), ''].join('\n');
  await fs.writeFile(path.join(OUT, 'llms.txt'), llms);
  await fs.writeFile(path.join(OUT, 'sitemap.xml'), `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urlsXml}\n</urlset>\n`);

  console.log(`stats: ${visible.filter(p => String(p.metrics || '').trim()).map(p => `${p.id} (${String(p.metrics).trim().split('\n').length})`).join(', ') || 'none'}`);
  console.log(`pages: home + ${visible.length} projects (${visible.map(p => p.id).join(', ')})`);
}

main().catch(e => { console.error(e); process.exit(1); });
