import fs from 'node:fs/promises';
import fssync from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parse } from 'parse5';
import sharp from 'sharp';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ASSETS = path.join(ROOT, 'assets');
const ARCHIVE = path.resolve(ROOT, '..', 'travis-kim-original-photos');
const OPTIMIZED = 'assets/optimized';
const SOCIAL = 'assets/optimized-social';
const SITE_HOST = 'tkards.com';
const WIDTHS = [600, 1200, 2000];
const EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.avif', '.bmp', '.tif', '.tiff', '.heic']);
const APPLY = process.argv.includes('--apply');
const HELP = process.argv.includes('--help') || process.argv.includes('-h');

const posix = (value) => value.split(path.sep).join('/');
const encodePath = (value) => value.split('/').map(encodeURIComponent).join('/');
const decodeEntities = (value) => String(value || '').replace(/&amp;/g, '&').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"');

function resolveSitePath(raw, from) {
  if (!raw || raw.startsWith('data:')) return null;
  try {
    const url = new URL(decodeEntities(raw), `https://${SITE_HOST}/${from}`);
    if (![SITE_HOST, `www.${SITE_HOST}`].includes(url.hostname)) return null;
    return path.posix.normalize(decodeURIComponent(url.pathname).replace(/^\/+/, ''));
  } catch {
    return null;
  }
}

async function walk(directory, skipOutputs = false) {
  const files = [];
  async function visit(current) {
    for (const entry of await fs.readdir(current, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) {
        const rel = posix(path.relative(ROOT, absolute));
        if (skipOutputs && ['.git', '.vs', 'node_modules', 'scripts'].includes(entry.name) && current === ROOT) continue;
        if (skipOutputs && (rel === OPTIMIZED || rel === SOCIAL || rel.startsWith(`${OPTIMIZED}/`) || rel.startsWith(`${SOCIAL}/`))) continue;
        await visit(absolute);
      } else files.push(absolute);
    }
  }
  await visit(directory);
  return files;
}

async function loadImages() {
  const paths = (await walk(ASSETS, true)).filter((file) => EXTENSIONS.has(path.extname(file).toLowerCase()));
  const images = [];
  for (const absolute of paths) {
    const key = posix(path.relative(ROOT, absolute));
    const meta = await sharp(absolute, { animated: path.extname(absolute).toLowerCase() === '.gif' }).metadata();
    const rotated = [5, 6, 7, 8].includes(meta.orientation);
    const width = rotated ? meta.height : meta.width;
    const pageHeight = meta.pageHeight || meta.height;
    const height = rotated ? meta.width : pageHeight;
    if (!width || !height) throw new Error(`Missing image dimensions: ${key}`);
    images.push({ key, absolute, bytes: (await fs.stat(absolute)).size, width, height, alpha: Boolean(meta.hasAlpha), animated: path.extname(absolute).toLowerCase() === '.gif', variants: [], social: null });
  }
  return images.sort((a, b) => a.key.localeCompare(b.key));
}

async function sourceFiles() {
  const files = await walk(ROOT, true);
  return files.filter((file) => /\.(html|css|js)$/i.test(file)).map((absolute) => ({ absolute, key: posix(path.relative(ROOT, absolute)) })).sort((a, b) => a.key.localeCompare(b.key));
}

function widthsFor(width) {
  const values = WIDTHS.filter((candidate) => candidate < width);
  if (width <= WIDTHS.at(-1)) values.push(width);
  if (!values.length) values.push(width);
  return [...new Set(values)].sort((a, b) => a - b);
}
function outputPath(key, width) {
  const parsed = path.posix.parse(key.slice('assets/'.length));
  return path.posix.join(OPTIMIZED, parsed.dir, `${parsed.name}-${width}.webp`);
}
function socialPath(key, alpha) {
  const parsed = path.posix.parse(key.slice('assets/'.length));
  return path.posix.join(SOCIAL, parsed.dir, `${parsed.name}${alpha ? '.png' : '.jpg'}`);
}
function urlFrom(target, from) {
  const relative = path.posix.relative(path.posix.dirname(from), target);
  return encodePath(relative || path.posix.basename(target));
}
function largest(info) { return info.variants.at(-1); }
function atLeast(info, width) { return info.variants.find((variant) => variant.width >= width) || largest(info); }
function nodeAttr(node, name) { return node.attrs?.find((attr) => attr.name === name.toLowerCase())?.value ?? null; }

function missingReference(raw, from, imageMap) {
  const key = resolveSitePath(raw, from);
  if (!key || !key.startsWith('assets/') || !EXTENSIONS.has(path.posix.extname(key).toLowerCase()) || imageMap.has(key)) return null;
  return fssync.existsSync(path.join(ROOT, ...key.split('/'))) ? null : key;
}

function addRef(state, page, raw, kind, from, imageMap) {
  const key = resolveSitePath(raw, from);
  const info = key ? imageMap.get(key) : null;
  if (info) {
    const pageMap = state.usage.get(page);
    pageMap.set(info.key, (pageMap.get(info.key) || new Set()).add(kind));
    if (['og:image', 'twitter:image', 'JSON-LD image'].includes(kind)) state.socialKeys.add(info.key);
    return info;
  }
  const missing = missingReference(raw, from, imageMap);
  if (missing) state.missing.push({ page, path: missing, kind });
  return null;
}

function jsonImageStrings(value, output = []) {
  if (Array.isArray(value)) value.forEach((item) => jsonImageStrings(item, output));
  else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (key.toLowerCase() === 'image' && typeof item === 'string') output.push(item);
      else jsonImageStrings(item, output);
    }
  }
  return output;
}

function selectorAt(css, index) {
  const open = css.lastIndexOf('{', index);
  if (open < 0) return '';
  return css.slice(css.lastIndexOf('}', open) + 1, open).trim().split('\n').filter(Boolean).at(-1)?.trim() || '';
}

function scanCss(css, cssPath, page, state, imageMap) {
  const regex = /url\(\s*(['"]?)(.*?)\1\s*\)/gi;
  let match;
  while ((match = regex.exec(css))) {
    const info = addRef(state, page, match[2].trim(), 'CSS background', cssPath, imageMap);
    if (info) state.css.push({ cssPath, key: info.key, selector: selectorAt(css, match.index) });
  }
}
function scanJs(js, jsPath, page, state, imageMap) {
  const regex = /["'`]([^"'`]+\.(?:jpg|jpeg|png|gif|webp|avif|bmp|tif|tiff|heic)(?:\?[^"'`]*)?)["'`]/gi;
  let match;
  while ((match = regex.exec(js))) addRef(state, page, match[1], 'JavaScript image reference', jsPath, imageMap);
}

async function audit(files, imageMap) {
  const state = { usage: new Map(), socialKeys: new Set(), missing: [], css: [] };
  for (const file of files.filter((entry) => entry.key.endsWith('.html'))) {
    const html = await fs.readFile(file.absolute, 'utf8');
    const tree = parse(html, { sourceCodeLocationInfo: true });
    state.usage.set(file.key, new Map());
    const styles = new Set();
    const scripts = new Set();
    walkTree(tree, (node) => {
      if (!node.tagName) return;
      const tag = node.tagName;
      const attrs = new Map((node.attrs || []).map((attr) => [attr.name, attr.value]));
      if (tag === 'img' || tag === 'source') {
        if (attrs.has('src')) addRef(state, file.key, attrs.get('src'), `${tag} src`, file.key, imageMap);
        for (const candidate of (attrs.get('srcset') || '').split(',').map((part) => part.trim().split(/\s+/)[0]).filter(Boolean)) addRef(state, file.key, candidate, `${tag} srcset`, file.key, imageMap);
        for (const name of ['data-src', 'data-original', 'data-lazy-src']) if (attrs.has(name)) addRef(state, file.key, attrs.get(name), 'lazy image attribute', file.key, imageMap);
      }
      if (tag === 'video' && attrs.has('poster')) addRef(state, file.key, attrs.get('poster'), 'video poster', file.key, imageMap);
      if (tag === 'a' && attrs.has('href')) addRef(state, file.key, attrs.get('href'), 'gallery image link', file.key, imageMap);
      if (tag === 'meta') {
        const name = (attrs.get('property') || attrs.get('name') || '').toLowerCase();
        if (['og:image', 'twitter:image', 'image'].includes(name) && attrs.has('content')) addRef(state, file.key, attrs.get('content'), name, file.key, imageMap);
      }
      if (tag === 'link' && (attrs.get('rel') || '').toLowerCase().split(/\s+/).includes('stylesheet')) {
        const css = resolveSitePath(attrs.get('href'), file.key);
        if (css?.endsWith('.css') && fssync.existsSync(path.join(ROOT, ...css.split('/')))) styles.add(css);
      }
      if (tag === 'style') scanCss((node.childNodes || []).map((child) => child.value || '').join(''), file.key, file.key, state, imageMap);
      if (tag === 'script') {
        if (attrs.has('src')) {
          const js = resolveSitePath(attrs.get('src'), file.key);
          if (js?.endsWith('.js') && fssync.existsSync(path.join(ROOT, ...js.split('/')))) scripts.add(js);
        } else if ((attrs.get('type') || '').toLowerCase() === 'application/ld+json') {
          try { for (const item of jsonImageStrings(JSON.parse((node.childNodes || []).map((child) => child.value || '').join('')))) addRef(state, file.key, item, 'JSON-LD image', file.key, imageMap); } catch { /* leave malformed JSON-LD unchanged */ }
        } else scanJs((node.childNodes || []).map((child) => child.value || '').join(''), file.key, file.key, state, imageMap);
      }
      if (attrs.has('style')) scanCss(attrs.get('style'), file.key, file.key, state, imageMap);
    });
    for (const css of styles) scanCss(await fs.readFile(path.join(ROOT, ...css.split('/')), 'utf8'), css, file.key, state, imageMap);
    for (const js of scripts) scanJs(await fs.readFile(path.join(ROOT, ...js.split('/')), 'utf8'), js, file.key, state, imageMap);
  }
  return state;
}

function walkTree(node, visit, ancestors = []) {
  visit(node, ancestors);
  for (const child of node.childNodes || []) walkTree(child, visit, node.tagName ? [...ancestors, node] : ancestors);
  if (node.content) walkTree(node.content, visit, node.tagName ? [...ancestors, node] : ancestors);
}

function classesFor(node, ancestors) { return [...ancestors, node].flatMap((element) => (nodeAttr(element, 'class') || '').split(/\s+/)).filter(Boolean); }
function sizesFor(page, classes) {
  if (classes.some((name) => name.includes('corporate-logo') || name.includes('recognition-logo'))) return '(max-width: 767px) 115px, 135px';
  if (page === 'gallery.html') return '(max-width: 600px) 100vw, (max-width: 900px) 50vw, 25vw';
  if (classes.includes('press-photo')) return '(max-width: 599px) calc(100vw - 3rem), (max-width: 900px) 50vw, 33vw';
  if (classes.some((name) => ['experience-photo-card', 'corporate-benefit', 'recognition-card-media'].includes(name))) return '(max-width: 767px) calc(100vw - 2.5rem), 33vw';
  if (classes.includes('corporate-about')) return '(max-width: 767px) calc(100vw - 2.5rem), 40vw';
  if (classes.includes('private-option-image')) return '(max-width: 767px) calc(100vw - 2.5rem), 50vw';
  if (classes.includes('booking-image')) return '(max-width: 767px) 100vw, 50vw';
  return '100vw';
}
function isAboveFold(page, classes, index) { return classes.some((name) => ['hero-image', 'private-hero-image', 'booking-image'].includes(name)) || (page === 'gallery.html' && index === 0); }
function attrEdits(text, node, changes, edits) {
  const tag = node.sourceCodeLocation?.startTag;
  if (!tag) return;
  const additions = [];
  for (const [name, value] of changes) {
    const loc = tag.attrs?.[name];
    const rendered = `${name}="${String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"`;
    if (loc) {
      if (text.slice(loc.startOffset, loc.endOffset) !== rendered) edits.push({ start: loc.startOffset, end: loc.endOffset, value: rendered });
    } else additions.push(rendered);
  }
  if (additions.length) {
    const markup = text.slice(tag.startOffset, tag.endOffset);
    const offset = tag.endOffset - (/\/>\s*$/.test(markup) ? 2 : 1);
    edits.push({ start: offset, end: offset, value: ` ${additions.join(' ')}` });
  }
}
function applyEdits(text, edits) {
  edits.sort((a, b) => b.start - a.start || b.end - a.end);
  for (const edit of edits) text = text.slice(0, edit.start) + edit.value + text.slice(edit.end);
  return text;
}
function resolveOriginal(raw, from, infoMap) { const key = resolveSitePath(raw, from); return key ? infoMap.get(key) || null : null; }

function transformHtml(text, page, infoMap, socialMap) {
  const tree = parse(text, { sourceCodeLocationInfo: true });
  const edits = [];
  let imgIndex = 0;
  walkTree(tree, (node, ancestors) => {
    if (!node.tagName) return;
    const attrs = new Map((node.attrs || []).map((attr) => [attr.name, attr.value]));
    const tag = node.tagName;
    if (attrs.has('style')) {
      const style = attrs.get('style').replace(/url\(\s*(['"]?)(.*?)\1\s*\)/gi, (whole, quote, raw) => {
        const info = resolveOriginal(raw.trim(), page, infoMap);
        return info ? `url("${urlFrom(largest(info).path, page)}")` : whole;
      });
      if (style !== attrs.get('style')) attrEdits(text, node, new Map([['style', style]]), edits);
    }
    if (tag === 'style' && node.sourceCodeLocation?.startTag && node.sourceCodeLocation?.endTag) {
      const start = node.sourceCodeLocation.startTag.endOffset;
      const end = node.sourceCodeLocation.endTag.startOffset;
      const before = text.slice(start, end);
      const after = transformCss(before, page, infoMap);
      if (after !== before) edits.push({ start, end, value: after });
    }
    if (tag === 'img') {
      const lazyAttr = ['data-src', 'data-original', 'data-lazy-src'].find((name) => attrs.has(name));
      const info = resolveOriginal(attrs.get('src') || (lazyAttr && attrs.get(lazyAttr)), page, infoMap);
      if (info) {
        const classes = classesFor(node, ancestors);
        const priority = isAboveFold(page, classes, imgIndex);
        const changes = new Map([
          ['src', urlFrom(largest(info).path, page)],
          ['srcset', info.variants.map((item) => `${urlFrom(item.path, page)} ${item.width}w`).join(', ')],
          ['sizes', sizesFor(page, classes)], ['width', info.width], ['height', info.height],
          ['loading', priority ? 'eager' : 'lazy'], ...(priority ? [['fetchpriority', 'high']] : []),
        ]);
        for (const name of ['data-src', 'data-original', 'data-lazy-src']) if (attrs.has(name)) changes.set(name, urlFrom(largest(info).path, page));
        attrEdits(text, node, changes, edits);
      }
      imgIndex++;
    } else if (tag === 'source') {
      const first = (attrs.get('srcset') || '').split(',')[0]?.trim().split(/\s+/)[0] || attrs.get('src');
      const info = resolveOriginal(first, page, infoMap);
      if (info) attrEdits(text, node, new Map([
        ['srcset', info.variants.map((item) => `${urlFrom(item.path, page)} ${item.width}w`).join(', ')],
        ['sizes', sizesFor(page, classesFor(node, ancestors))],
      ]), edits);
    } else if (tag === 'a') {
      const info = resolveOriginal(attrs.get('href'), page, infoMap);
      if (info) attrEdits(text, node, new Map([['href', urlFrom(largest(info).path, page)]]), edits);
    } else if (tag === 'video') {
      const info = resolveOriginal(attrs.get('poster'), page, infoMap);
      if (info) attrEdits(text, node, new Map([['poster', urlFrom(atLeast(info, 1200).path, page)]]), edits);
    } else if (tag === 'meta') {
      const name = (attrs.get('property') || attrs.get('name') || '').toLowerCase();
      const key = resolveSitePath(attrs.get('content'), page);
      if (['og:image', 'twitter:image'].includes(name) && key && socialMap.has(key)) attrEdits(text, node, new Map([['content', `https://${SITE_HOST}/${encodePath(socialMap.get(key))}`]]), edits);
    } else if (tag === 'script' && (attrs.get('type') || '').toLowerCase() === 'application/ld+json') {
      try {
        const data = JSON.parse((node.childNodes || []).map((child) => child.value || '').join(''));
        let changed = false;
        const rewrite = (value, key = '') => {
          if (Array.isArray(value)) return value.map((item) => rewrite(item, key));
          if (value && typeof value === 'object') { for (const childKey of Object.keys(value)) value[childKey] = rewrite(value[childKey], childKey); return value; }
          if (key.toLowerCase() === 'image' && typeof value === 'string') {
            const imageKey = resolveSitePath(value, page);
            if (imageKey && socialMap.has(imageKey)) { changed = true; return `https://${SITE_HOST}/${encodePath(socialMap.get(imageKey))}`; }
          }
          return value;
        };
        const result = rewrite(data);
        if (changed && node.sourceCodeLocation?.startTag && node.sourceCodeLocation?.endTag) edits.push({ start: node.sourceCodeLocation.startTag.endOffset, end: node.sourceCodeLocation.endTag.startOffset, value: `\n${JSON.stringify(result, null, 2)}\n` });
      } catch { /* leave malformed JSON-LD unchanged */ }
    }
  });
  return applyEdits(text, edits);
}

function transformCss(text, cssPath, infoMap) {
  const found = [];
  const result = text.replace(/url\(\s*(['"]?)(.*?)\1\s*\)/gi, (whole, quote, raw, offset) => {
    const info = resolveOriginal(raw.trim(), cssPath, infoMap);
    if (!info) return whole;
    found.push({ selector: selectorAt(text, offset), info });
    return `url("${urlFrom(largest(info).path, cssPath)}")`;
  });
  const unique = new Map(found.map((item) => [`${item.selector}|${item.info.key}`, item]));
  let output = result;
  for (const { selector, info } of unique.values()) {
    if (!selector) continue;
    const small = urlFrom(atLeast(info, 600).path, cssPath);
    const medium = urlFrom(atLeast(info, 1200).path, cssPath);
    const large = urlFrom(atLeast(info, 2000).path, cssPath);
    output += `\n\n@media (max-width: 600px) { ${selector} { background-image: url("${small}"); } }`;
    output += `\n@media (min-width: 601px) and (max-width: 1199px) { ${selector} { background-image: url("${medium}"); } }`;
    output += `\n@media (min-width: 1200px) { ${selector} { background-image: url("${large}"); } }\n`;
  }
  return output;
}
function transformJs(text, jsPath, infoMap) {
  return text.replace(/(["'`])([^"'`]+\.(?:jpg|jpeg|png|gif|webp|avif|bmp|tif|tiff|heic)(?:\?[^"'`]*)?)\1/gi, (whole, quote, raw) => {
    const info = resolveOriginal(raw, jsPath, infoMap);
    return info ? `${quote}${urlFrom(largest(info).path, jsPath)}${quote}` : whole;
  });
}

async function sha256(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fssync.createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}
async function archiveOriginals(images) {
  await fs.mkdir(ARCHIVE, { recursive: true });
  for (const image of images) {
    const destination = path.join(ARCHIVE, ...image.key.slice('assets/'.length).split('/'));
    await fs.mkdir(path.dirname(destination), { recursive: true });
    if (fssync.existsSync(destination)) {
      if (await sha256(destination) !== await sha256(image.absolute)) throw new Error(`Archive file differs from source; refusing overwrite: ${destination}`);
    } else await fs.copyFile(image.absolute, destination, fssync.constants.COPYFILE_EXCL);
    if (await sha256(destination) !== await sha256(image.absolute)) throw new Error(`Archive verification failed: ${image.key}`);
  }
}
async function generate(info) {
  let input = info.absolute;
  let temporaryDirectory;
  if (path.extname(info.absolute).toLowerCase() === '.heic') {
    temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'site-image-'));
    input = path.join(temporaryDirectory, 'source.png');
    execFileSync('/usr/bin/sips', ['-s', 'format', 'png', info.absolute, '--out', input], { stdio: 'ignore' });
  }
  try {
    for (const width of widthsFor(info.width)) {
      const relative = outputPath(info.key, width);
      const absolute = path.join(ROOT, ...relative.split('/'));
      await fs.mkdir(path.dirname(absolute), { recursive: true });
      const result = await sharp(input, { animated: info.animated }).rotate().resize({ width, fit: 'inside', withoutEnlargement: true }).webp({ quality: 80, alphaQuality: 100, effort: 5 }).toFile(absolute);
      info.variants.push({ path: relative, width: result.width, height: result.height, bytes: result.size });
    }
    if (info.socialPath) {
      const absolute = path.join(ROOT, ...info.socialPath.split('/'));
      await fs.mkdir(path.dirname(absolute), { recursive: true });
      let pipeline = sharp(input).rotate().resize({ width: 1200, fit: 'inside', withoutEnlargement: true });
      pipeline = info.alpha ? pipeline.png({ compressionLevel: 9, palette: false }) : pipeline.jpeg({ quality: 85, mozjpeg: true });
      const result = await pipeline.toFile(absolute);
      info.social = { path: info.socialPath, width: result.width, height: result.height, bytes: result.size };
    }
  } finally {
    if (temporaryDirectory) await fs.rm(temporaryDirectory, { recursive: true, force: true });
  }
}

async function verify(files, imageMap) {
  const checked = await audit(files, imageMap);
  if (checked.missing.length) throw new Error(`Broken image paths remain:\n${checked.missing.map((item) => `${item.page}: ${item.path}`).join('\n')}`);
  const originalRefs = [...checked.usage.values()].flatMap((page) => [...page.keys()].filter((key) => imageMap.has(key)));
  if (originalRefs.length) throw new Error(`References to archived originals remain:\n${[...new Set(originalRefs)].join('\n')}`);
}
function byteLabel(value) { return `${value.toLocaleString()} B (${(value / 1048576).toFixed(2)} MiB)`; }

async function writeReport(images, usage, files, outputs) {
  const originalBytes = images.reduce((sum, image) => sum + image.bytes, 0);
  const outputBytes = outputs.reduce((sum, output) => sum + output.bytes, 0);
  const oversized = outputs.filter((file) => file.bytes > 300_000).sort((a, b) => b.bytes - a.bytes);
  const report = [
    '# Image Optimization Final Report', '',
    'Original raster files were archived byte-for-byte in the sibling `travis-kim-original-photos` folder and removed from the public `assets/` tree. SVG favicon was unchanged.', '',
    `- Original files processed: **${images.length}** (${byteLabel(originalBytes)})`,
    `- Optimized WebP and social files generated: **${outputs.length}** (${byteLabel(outputBytes)})`,
    `- Generated files over 300 KB: **${oversized.length}**`,
    '- Social preview derivatives use JPEG or PNG.', '',
    'Per-page before totals count each referenced original once. After totals use the largest WebP candidate; mobile browsers usually select smaller `srcset` candidates.', '',
    '## Per-page', ''
  ];
  for (const file of files.filter((entry) => entry.key.endsWith('.html'))) {
    const page = usage.get(file.key) || new Map();
    const imagesForPage = [...page.keys()].map((key) => images.find((image) => image.key === key)).filter(Boolean);
    const before = imagesForPage.reduce((sum, image) => sum + image.bytes, 0);
    const after = imagesForPage.reduce((sum, image) => sum + largest(image).bytes, 0);
    report.push(`- /${file.key}: ${imagesForPage.length} unique images; ${byteLabel(before)} before; ${byteLabel(after)} after.`);
  }
  report.push('', '## Remaining Files Over 300 KB', '');
  if (!oversized.length) report.push('- None.');
  else for (const file of oversized) report.push(`- /${file.path}: ${file.bytes.toLocaleString()} B.`);
  await fs.writeFile(path.join(ROOT, '.vs', 'IMAGE_OPTIMIZATION_FINAL_REPORT.md'), `${report.join('\n')}\n`, 'utf8');
}

async function main() {
  if (HELP) {
    console.log('Usage: npm run images:optimize -- [--dry-run|--apply]');
    console.log('Dry-run is the default. --apply archives originals, writes derivatives and references, verifies them, then removes originals from public assets/.');
    return;
  }
  const images = await loadImages();
  if (!images.length) {
    console.log('No source raster originals remain in public assets/. The site is already in the optimized state.');
    console.log(`Derivative assets are present in ${path.join(ROOT, OPTIMIZED)} and ${path.join(ROOT, SOCIAL)}.`);
    return;
  }
  const imageMap = new Map(images.map((image) => [image.key, image]));
  const files = await sourceFiles();
  const state = await audit(files, imageMap);
  if (state.missing.length) {
    console.error('Broken local image references found; fix before optimization:');
    for (const item of state.missing) console.error(`- ${item.page}: ${item.path} (${item.kind})`);
    process.exitCode = 1;
    return;
  }
  const socialMap = new Map();
  for (const key of state.socialKeys) {
    const info = imageMap.get(key);
    if (info) {
      info.socialPath = socialPath(key, info.alpha);
      socialMap.set(key, info.socialPath);
    }
  }
  const used = new Set([...state.usage.values()].flatMap((page) => [...page.keys()]));
  const originalBytes = images.reduce((sum, image) => sum + image.bytes, 0);
  console.log(`Source images: ${images.length}, ${byteLabel(originalBytes)}; referenced: ${used.size}; unreferenced: ${images.length - used.size}.`);
  console.log(`Social previews: ${state.socialKeys.size}; archive target: ${ARCHIVE}.`);
  if (!APPLY) {
    console.log('DRY RUN ONLY. No files written, copied, or removed. Pass --apply to execute.');
    return;
  }
  await archiveOriginals(images);
  for (let index = 0; index < images.length; index++) {
    const info = images[index];
    await generate(info);
    if ((index + 1) % 20 === 0 || index + 1 === images.length) console.log(`Generated variants for ${index + 1}/${images.length} originals.`);
  }
  const pending = [];
  for (const file of files) {
    const before = await fs.readFile(file.absolute, 'utf8');
    let after = before;
    if (file.key.endsWith('.html')) after = transformHtml(before, file.key, imageMap, socialMap);
    else if (file.key.endsWith('.css')) after = transformCss(before, file.key, imageMap);
    else if (file.key.endsWith('.js')) after = transformJs(before, file.key, imageMap);
    if (after !== before) pending.push({ ...file, before, after });
  }
  for (const file of pending) await fs.writeFile(file.absolute, file.after, 'utf8');
  await verify(files, imageMap);
  for (const image of images) await fs.unlink(image.absolute);
  const outputs = images.flatMap((image) => [...image.variants, ...(image.social ? [image.social] : [])]);
  await writeReport(images, state.usage, files, outputs);
  console.log(`Updated ${pending.filter((file) => file.key.endsWith('.html')).length} HTML, ${pending.filter((file) => file.key.endsWith('.css')).length} CSS, and ${pending.filter((file) => file.key.endsWith('.js')).length} JS files.`);
  console.log('Archive byte verification passed; public originals were removed.');
  console.log('Report: .vs/IMAGE_OPTIMIZATION_FINAL_REPORT.md');
}

main().catch((error) => { console.error(error.stack || error); process.exitCode = 1; });
