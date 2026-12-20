// One place for everything the build and the server rules share.
export const SITE_HOST = 'rovimint.baatsllc.com';
export const SITE_ORIGIN = `https://${SITE_HOST}`;

// Content-Security-Policy. Scripts may only come from this site and Google Analytics
// (loaded only after the visitor accepts analytics). No inline scripts, no eval.
// Inline <style> stays allowed: CSS cannot run code, and the pages use it heavily.
export const CSP = [
  "default-src 'self'",
  "script-src 'self' https://*.googletagmanager.com",
  "connect-src 'self' https://*.google-analytics.com https://*.analytics.google.com https://*.googletagmanager.com",
  "img-src 'self' data: https:",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' data:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self' https://checkout.stripe.com https://www.paypal.com https://www.sandbox.paypal.com",
  "frame-ancestors 'none'",
  "upgrade-insecure-requests",
].join('; ');

export const SECURITY_HEADERS = {
  'Content-Security-Policy': CSP,
  'Strict-Transport-Security': 'max-age=31536000',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), usb=(), serial=(), bluetooth=(), browsing-topics=(), payment=(self)',
  'Cross-Origin-Opener-Policy': 'same-origin',
};

// Sites allowed to show our images (hotlink protection). Visitors with no Referer
// (direct visits, most crawlers, social previews) are always allowed.
export const HOTLINK_ALLOW = [
  'baatsllc\\.com', 'google\\.', 'bing\\.com', 'duckduckgo\\.com', 'yahoo\\.', 'yandex\\.', 'baidu\\.com',
  'facebook\\.com', 'instagram\\.com', 'pinterest\\.', 'x\\.com', 'twitter\\.com', 'linkedin\\.com',
  'whatsapp\\.', 'telegram\\.', 'chatgpt\\.com', 'openai\\.com', 'perplexity\\.ai', 'claude\\.ai', 'amazon\\.',
];

// Obfuscation settings. Chosen to make the code hard to read and to rewrite, while
// staying fast and working under the strict CSP above (target browser-no-eval).
export const OBFUSCATOR = {
  target: 'browser-no-eval',
  compact: true,
  simplify: true,
  identifierNamesGenerator: 'hexadecimal',
  renameGlobals: false,
  stringArray: true,
  stringArrayThreshold: 0.8,
  stringArrayEncoding: ['base64'],
  stringArrayRotate: true,
  stringArrayShuffle: true,
  stringArrayWrappersCount: 2,
  stringArrayWrappersType: 'function',
  splitStrings: true,
  splitStringsChunkLength: 8,
  controlFlowFlattening: true,
  controlFlowFlatteningThreshold: 0.4,
  deadCodeInjection: true,
  deadCodeInjectionThreshold: 0.2,
  numbersToExpressions: true,
  transformObjectKeys: false,
  selfDefending: true,
  debugProtection: false,
  disableConsoleOutput: false,
  unicodeEscapeSequence: false,
  sourceMap: false,
  domainLock: [SITE_HOST],
  domainLockRedirectUrl: `${SITE_ORIGIN}/`,
};
