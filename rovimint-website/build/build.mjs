// Rovimint production build.
//   src/  readable source (what you edit)
//   dist/ hardened copy (what you upload to public_html/rovimint)
//
// What it does:
//   1. Moves every inline <script> into its own file, so the strict CSP can forbid inline code.
//   2. Minifies JS with Terser: comments, console.log calls and local variable names are stripped.
//      No source maps are produced, so the readable code stays in src/ only.
//   3. Minifies CSS and HTML. Page text, JSON-LD schema and the product catalog stay readable,
//      so search engines and AI assistants see exactly the same content.
//   4. Gives every JS/CSS file a content-hash name and an SRI integrity hash (tamper evidence:
//      the browser refuses a file that was changed after the build).
//   5. Strips comments and whitespace from the PHP files.
//   6. Writes .htaccess with security headers, HTTPS/one-domain redirects, hotlink protection
//      and blocked paths.
//   7. Writes build-manifest.json (SHA-384 of every output file) for later integrity checks.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { minify as terser } from 'terser';
import { minify as minifyHtml } from 'html-minifier-terser';
import CleanCSS from 'clean-css';
import { SITE_HOST, SECURITY_HEADERS, HOTLINK_ALLOW } from './config.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'src');
const DIST = path.join(ROOT, 'dist');
// Never shipped: templates with placeholder keys (the real ones live outside public_html).
const SKIP = new Set(['stripe-config.example.php', 'paypal-config.example.php']);

const sha = (buf, alg = 'sha384') => createHash(alg).update(buf).digest();
const sri = (buf) => 'sha384-' + sha(buf).toString('base64');
const short = (buf) => sha(buf, 'sha256').toString('hex').slice(0, 10);
const rel = (fromFile, toFile) => path.relative(path.dirname(fromFile), toFile).split(path.sep).join('/');
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
  e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]);

async function protectJs(code, name) {
  const min = await terser(code, {
    ecma: 2020,
    compress: { passes: 2, pure_funcs: ['console.log', 'console.debug', 'console.info'] },
    mangle: true, // local names only: page scripts share global names with each other
    format: { comments: false },
    sourceMap: false,
  });
  if (min.code === undefined) throw new Error(`terser failed on ${name}`);
  return min.code;
}

const isExecutable = (attrs) => {
  if (/\bsrc\s*=/.test(attrs)) return false;
  const t = /\btype\s*=\s*["']?([^"'\s>]+)/i.exec(attrs);
  return !t || /^(text\/javascript|application\/javascript|module)$/i.test(t[1]);
};

// Readable text of a page for the assistant: no scripts, styles, icons or cookie banner.
function pageText(html) {
  const ents = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '…', mdash: '—', ndash: '–', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', copy: '©' };
  return html
    .replace(/<(script|style|svg|noscript|template|head)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<aside id="rv-cookie-banner"[\s\S]*?<\/aside>/gi, ' ')
    .replace(/<a\b[^>]*href="(https?:[^"]+|mailto:[^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (all, href, t) => `${t} (${href.replace(/^mailto:/, '')})`)
    .replace(/<\/?(p|div|section|article|header|footer|main|nav|h[1-6]|li|ul|ol|tr|table|br|details|summary|dt|dd|blockquote)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(#x?[0-9a-f]+|\w+);/gi, (all, e) => e[0] === '#' ? String.fromCodePoint(parseInt(e.slice(1).replace(/^x/i, ''), /^#x/i.test(e) ? 16 : 10)) : (ents[e.toLowerCase()] ?? all))
    .replace(/[ \t\r\f\v]+/g, ' ')
    .replace(/ *\n[ \n]*/g, '\n')
    .trim();
}

async function main() {
  fs.rmSync(DIST, { recursive: true, force: true });
  fs.mkdirSync(DIST, { recursive: true });
  const files = walk(SRC).filter((f) => !SKIP.has(path.basename(f)));
  const renamed = new Map(); // src-relative path of a JS/CSS file -> { out, integrity }

  // External JS and CSS first, so pages can point at their hashed names.
  for (const f of files) {
    const r = path.relative(SRC, f);
    const ext = path.extname(f);
    if (ext !== '.js' && ext !== '.css') continue;
    const text = fs.readFileSync(f, 'utf8');
    const out = ext === '.js'
      ? await protectJs(text, r)
      : new CleanCSS({ level: 2, returnPromise: false }).minify(text).styles;
    const buf = Buffer.from(out);
    const outRel = r.replace(/\.(js|css)$/, `.${short(buf)}.$1`);
    fs.mkdirSync(path.dirname(path.join(DIST, outRel)), { recursive: true });
    fs.writeFileSync(path.join(DIST, outRel), buf);
    renamed.set(r.split(path.sep).join('/'), { out: outRel.split(path.sep).join('/'), integrity: sri(buf) });
  }

  for (const f of files) {
    const r = path.relative(SRC, f);
    const ext = path.extname(f);
    const target = path.join(DIST, r);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (ext === '.html') {
      let html = fs.readFileSync(f, 'utf8');
      const base = r.replace(/\.html$/, '').split(path.sep).join('-');
      let n = 0;
      // 1. Inline scripts -> minified external files.
      const parts = [];
      const re = /<script(\s[^>]*)?>([\s\S]*?)<\/script>/gi;
      let last = 0, m;
      while ((m = re.exec(html))) {
        parts.push(html.slice(last, m.index));
        last = re.lastIndex;
        const attrs = m[1] || '';
        if (!isExecutable(attrs) || !m[2].trim()) { parts.push(m[0]); continue; }
        const js = await protectJs(m[2], `${r}#${n}`);
        const buf = Buffer.from(js);
        const outRel = path.join('assets', 'js', `${base}-${n++}.${short(buf)}.js`);
        fs.mkdirSync(path.dirname(path.join(DIST, outRel)), { recursive: true });
        fs.writeFileSync(path.join(DIST, outRel), buf);
        parts.push(`<script${attrs} src="${rel(target, path.join(DIST, outRel))}" integrity="${sri(buf)}"></script>`);
      }
      parts.push(html.slice(last));
      html = parts.join('');
      // 2. Point at hashed JS/CSS and add integrity.
      html = html.replace(/<(script|link)(\s[^>]*?)(src|href)="([^":]+?\.(?:js|css))"([^>]*)>/gi, (all, tag, a, attr, url, b) => {
        const key = path.relative(SRC, path.resolve(path.dirname(f), url)).split(path.sep).join('/');
        const hit = renamed.get(key);
        if (!hit) return all;
        return `<${tag}${a}${attr}="${rel(target, path.join(DIST, hit.out))}"${b} integrity="${hit.integrity}">`;
      });
      // 3. Minify. Quotes and attribute order are kept on purpose: checkout.php finds the
      //    catalog with the exact text <script type="application/json" id="catalog-data">.
      html = await minifyHtml(html, {
        collapseWhitespace: true,
        conservativeCollapse: true,
        removeComments: true,
        minifyCSS: { level: 2 },
        minifyJS: false,
        removeAttributeQuotes: false,
        sortAttributes: false,
        removeRedundantAttributes: false,
        keepClosingSlash: true,
      });
      // 4. The site sits behind Cloudflare, whose Email Address Obfuscation rewrites every
      //    mailto link into /cdn-cgi/l/email-protection. Search engines crawl that address
      //    and report it as a 404, so the whole page body is marked email_off.
      html = html.replace(/<body([^>]*)>/i, '<body$1><!--email_off-->').replace(/<\/body>/i, '<!--/email_off--></body>');
      fs.writeFileSync(target, html);
    } else if (ext === '.php') {
      // php -w: same code, no comments, no extra whitespace.
      fs.writeFileSync(target, execFileSync('php', ['-w', f]));
      execFileSync('php', ['-l', target], { stdio: 'pipe' });
    } else if (ext !== '.js' && ext !== '.css') {
      fs.copyFileSync(f, target);
    }
  }

  // Knowledge for the shopping assistant (assistant.php): the visible text of the main pages, so its
  // answers follow the same wording as the site. The live catalog and llms.txt are read at request time.
  const KB_PAGES = ['index.html', 'products/index.html', 'shipping-policy.html', 'refund-policy.html', 'terms-and-conditions.html'];
  const kb = KB_PAGES.filter((p) => fs.existsSync(path.join(SRC, p))).map((p) =>
    `--- ${p === 'index.html' ? 'home page' : p} (https://${SITE_HOST}/${p === 'index.html' ? '' : p}) ---\n${pageText(fs.readFileSync(path.join(SRC, p), 'utf8'))}`).join('\n\n');
  const phpStr = (t) => "'" + t.replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'";
  fs.writeFileSync(path.join(DIST, 'assistant-kb.php'),
    `<?php\nif (basename($_SERVER['SCRIPT_FILENAME'] ?? '') === 'assistant-kb.php') { http_response_code(404); exit; }\nreturn ${phpStr(kb)};\n`);
  execFileSync('php', ['-l', path.join(DIST, 'assistant-kb.php')], { stdio: 'pipe' });

  // .htaccess from config, so the test server and Apache/LiteSpeed send the same headers.
  const esc = (v) => v.replace(/"/g, '\\"');
  const headers = Object.entries(SECURITY_HEADERS).map(([k, v]) => `  Header always set ${k} "${esc(v)}"`).join('\n');
  const htaccess = fs.readFileSync(path.join(ROOT, 'build', 'htaccess.template'), 'utf8')
    .replaceAll('@@HEADERS@@', headers)
    .replaceAll('@@HOST_RE@@', SITE_HOST.replace(/\./g, '\\.'))
    .replaceAll('@@HOST@@', SITE_HOST)
    .replaceAll('@@HOTLINK@@', HOTLINK_ALLOW.join('|'));
  fs.writeFileSync(path.join(DIST, '.htaccess'), htaccess);

  const manifest = {};
  for (const f of walk(DIST).sort()) manifest[path.relative(DIST, f).split(path.sep).join('/')] = sri(fs.readFileSync(f));
  fs.writeFileSync(path.join(ROOT, 'build-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  console.log(`Built ${Object.keys(manifest).length} files into dist/`);
}

main().catch((e) => { console.error(e); process.exit(1); });
