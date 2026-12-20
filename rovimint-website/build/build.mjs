// Rovimint production build.
//   src/  readable source (what you edit)
//   dist/ hardened copy (what you upload to public_html/rovimint)
//
// What it does:
//   1. Moves every inline <script> into its own file, so the strict CSP can forbid inline code.
//   2. Minifies JS with Terser (comments, console.log and local names stripped), then obfuscates it
//      (string encryption, control-flow flattening, self-defending code, lock to the real domain).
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
import JavaScriptObfuscator from 'javascript-obfuscator';
import { SITE_HOST, SECURITY_HEADERS, HOTLINK_ALLOW, OBFUSCATOR } from './config.mjs';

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

let prefixCount = 0;
async function protectJs(code, name) {
  const min = await terser(code, {
    ecma: 2020,
    compress: { passes: 2, pure_funcs: ['console.log', 'console.debug', 'console.info'] },
    mangle: true, // local names only: page scripts share globals with each other
    format: { comments: false },
    sourceMap: false,
  });
  if (min.code === undefined) throw new Error(`terser failed on ${name}`);
  // Each file gets its own prefix so helper names never clash between scripts on one page.
  const prefix = '_r' + (prefixCount++).toString(36);
  return JavaScriptObfuscator.obfuscate(min.code, { ...OBFUSCATOR, identifiersPrefix: prefix, seed: short(Buffer.from(name)).slice(0, 8) }).getObfuscatedCode();
}

const isExecutable = (attrs) => {
  if (/\bsrc\s*=/.test(attrs)) return false;
  const t = /\btype\s*=\s*["']?([^"'\s>]+)/i.exec(attrs);
  return !t || /^(text\/javascript|application\/javascript|module)$/i.test(t[1]);
};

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
      // 1. Inline scripts -> protected external files.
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
      fs.writeFileSync(target, html);
    } else if (ext === '.php') {
      // php -w: same code, no comments, no extra whitespace.
      fs.writeFileSync(target, execFileSync('php', ['-w', f]));
      execFileSync('php', ['-l', target], { stdio: 'pipe' });
    } else if (ext !== '.js' && ext !== '.css') {
      fs.copyFileSync(f, target);
    }
  }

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
