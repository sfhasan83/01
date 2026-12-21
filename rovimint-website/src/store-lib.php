<?php
// Shared helpers for Rovimint checkout (Stripe + PayPal). Not a page; it does nothing when opened.
declare(strict_types=1);
if (basename($_SERVER['SCRIPT_FILENAME'] ?? '') === 'store-lib.php') { http_response_code(404); exit; }

const RV_SITE = 'https://rovimint.baatsllc.com';

// Countries we ship to (ISO codes). Override with 'countries' => [...] in the private config.
const RV_COUNTRIES = ['US','CA','MX','GB','IE','FR','DE','NL','BE','LU','AT','CH','IT','ES','PT','DK','SE','NO','FI','IS','PL','CZ','SK','HU','SI','HR','RO','BG','GR','EE','LV','LT','MT','CY','AU','NZ','JP','KR','SG','HK','TW','MY','TH','PH','ID','VN','IN','PK','BD','LK','AE','SA','QA','KW','BH','OM','JO','IL','TR','EG','MA','ZA','NG','KE','BR','AR','CL','CO','PE','UY','CR','PA','DO','PR','JM','TT'];
function rv_countries(array $config): array {
    $list = $config['countries'] ?? RV_COUNTRIES;
    $out = [];
    foreach ((array)$list as $c) { $c = strtoupper((string)$c); if (preg_match('/^[A-Z]{2}$/', $c)) $out[$c] = true; }
    return array_keys($out) ?: RV_COUNTRIES;
}

// Optional shopper details sent by checkout.html. Returns null when none were sent.
function rv_customer($c, array $config): ?array {
    if ($c === null) return null;
    if (!is_array($c)) rv_fail(400, 'Please check your details and try again.');
    $f = [];
    foreach (['email' => 254, 'name' => 100, 'phone' => 30, 'line1' => 120, 'line2' => 120, 'city' => 80, 'state' => 80, 'postal' => 20, 'country' => 2] as $k => $max) {
        $v = trim(preg_replace('/[\x00-\x1F\x7F]+/u', ' ', (string)($c[$k] ?? '')) ?? '');
        if (mb_strlen($v) > $max) rv_fail(400, 'One of your details is too long. Please shorten it and try again.');
        $f[$k] = $v;
    }
    $f['country'] = strtoupper($f['country']);
    if (!filter_var($f['email'], FILTER_VALIDATE_EMAIL)) rv_fail(400, 'Please enter a valid email address.');
    if ($f['name'] === '' || $f['line1'] === '' || $f['city'] === '') rv_fail(400, 'Please fill in your name and shipping address.');
    if (!in_array($f['country'], rv_countries($config), true)) rv_fail(400, 'Sorry, we do not ship to this country yet.');
    if ($f['phone'] !== '' && !preg_match('/^[0-9+().\s-]{5,30}$/', $f['phone'])) rv_fail(400, 'Please enter a valid phone number.');
    return $f;
}

function rv_fail(int $code, string $msg): void { http_response_code($code); echo json_encode(['error' => $msg]); exit; }

// Common checks for our JSON endpoints. $max/$window: per-visitor request limit; $bucket keeps
// separate counters for checkout and the shopping assistant.
function rv_start(int $max = 20, int $window = 600, string $bucket = 'checkout', string $limitMsg = 'Too many checkout attempts. Please wait a few minutes and try again.'): void {
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: no-store');
    header('X-Content-Type-Options: nosniff');
    header("Content-Security-Policy: default-src 'none'; frame-ancestors 'none'");
    if (($_SERVER['REQUEST_METHOD'] ?? '') !== 'POST') rv_fail(405, 'Method not allowed.');
    $dev = getenv('RV_DEV') === '1';
    // Only our own pages may call checkout: browsers send Origin and Sec-Fetch-Site on fetch().
    $origin = $_SERVER['HTTP_ORIGIN'] ?? '';
    if ($origin !== '' && $origin !== RV_SITE && !$dev) rv_reject(403, 'origin');
    $site = $_SERVER['HTTP_SEC_FETCH_SITE'] ?? '';
    if ($site !== '' && $site !== 'same-origin' && !$dev) rv_reject(403, 'fetch-site');
    if (stripos($_SERVER['CONTENT_TYPE'] ?? '', 'application/json') !== 0) rv_reject(415, 'content-type');
    if ((int)($_SERVER['CONTENT_LENGTH'] ?? 0) > 20000) rv_reject(413, 'size');
    rv_rate_limit($max, $window, $bucket, $limitMsg);
}

// Refuses a request that does not look like it came from our checkout page, and logs why.
function rv_reject(int $code, string $why, string $msg = 'Not allowed.'): void {
    error_log('Rovimint checkout: rejected (' . $why . ') from ' . ($_SERVER['REMOTE_ADDR'] ?? '?'));
    rv_fail($code, $msg);
}

// Simple per-visitor limit: at most $max checkout requests per $window seconds from one IP address.
// Counters are kept in the private folder (outside public_html), or the system temp folder if that is not writable.
function rv_rate_limit(int $max, int $window, string $bucket = 'checkout', string $msg = 'Too many checkout attempts. Please wait a few minutes and try again.'): void {
    $ip = (string)($_SERVER['REMOTE_ADDR'] ?? '');
    if ($ip === '') return;
    $base = getenv('RV_PRIVATE_DIR') ?: dirname(__DIR__, 4) . '/rovimint-private';
    $dir = (is_dir($base) && is_writable($base) ? $base : sys_get_temp_dir()) . '/rv-rate';
    if (!is_dir($dir) && !@mkdir($dir, 0700, true)) return;
    $file = $dir . '/' . hash('sha256', $ip . '|' . __DIR__ . ($bucket === 'checkout' ? '' : '|' . $bucket)) . '.json';
    $now = time();
    $fh = @fopen($file, 'c+');
    if (!$fh) return;
    flock($fh, LOCK_EX);
    $hits = json_decode((string)stream_get_contents($fh), true);
    $hits = array_values(array_filter(is_array($hits) ? $hits : [], fn($t) => is_int($t) && $t > $now - $window));
    $over = count($hits) >= $max;
    if (!$over) $hits[] = $now;
    ftruncate($fh, 0); rewind($fh); fwrite($fh, json_encode($hits));
    flock($fh, LOCK_UN); fclose($fh);
    if ($over) { header('Retry-After: ' . $window); rv_reject(429, 'rate', $msg); }
}

// Private settings live OUTSIDE public_html: /home/<user>/rovimint-private/<name>
function rv_config(string $name): ?array {
    $dir = getenv('RV_PRIVATE_DIR') ?: dirname(__DIR__, 4) . '/rovimint-private';
    $file = $dir . '/' . $name;
    $c = is_file($file) ? require $file : null;
    if (is_array($c)) return $c;
    return rv_shared_payment_config($name);
}

// Fallback: reuse the live Stripe and PayPal keys of the owner's other store (The Toys), read at run time
// from its private settings file OUTSIDE public_html, so no key is copied into Rovimint's files or the repo.
// A rovimint-private/<name> file, when present, always wins over this.
function rv_shared_payment_config(string $name): ?array {
    $file = getenv('RV_SHARED_SETTINGS') ?: dirname(__DIR__, 2) . '/thetoys-private/settings.json';
    if (!is_file($file)) return null;
    $s = json_decode((string)file_get_contents($file), true);
    if (!is_array($s)) return null;
    $shipUsd = 5.99; // flat worldwide shipping, same for card and PayPal
    if ($name === 'stripe-config.php' && !empty($s['stripe'])) {
        return ['secret_key' => (string)$s['stripe'], 'automatic_tax' => false,
                'shipping' => [['name' => 'Standard worldwide shipping', 'amount' => $shipUsd]]];
    }
    if ($name === 'paypal-config.php' && !empty($s['paypal']) && !empty($s['secret'])) {
        return ['client_id' => (string)$s['paypal'], 'client_secret' => (string)$s['secret'], 'mode' => 'live', 'shipping' => $shipUsd];
    }
    return null;
}

function rv_body(): array {
    $b = json_decode((string)file_get_contents('php://input', false, null, 0, 20000), true);
    return is_array($b) ? $b : [];
}

// Turns [{id,qty}] from the browser into priced lines, using prices from the catalog in index.html only.
function rv_cart_lines($items): array {
    if (!is_array($items) || count($items) < 1 || count($items) > 25) rv_fail(400, 'Your cart is empty or invalid.');
    $html = (string)file_get_contents(__DIR__ . '/index.html');
    if (!preg_match('#<script type="application/json" id="catalog-data">(.*?)</script>#s', $html, $m)) rv_fail(500, 'Catalog unavailable.');
    $catalog = json_decode($m[1], true);
    if (!is_array($catalog)) rv_fail(500, 'Catalog unavailable.');
    $byId = [];
    foreach ($catalog as $p) { if (is_array($p) && isset($p['id'], $p['name'])) $byId[(string)$p['id']] = $p; }
    $lines = []; $seen = [];
    foreach ($items as $item) {
        $id = is_array($item) ? (string)($item['id'] ?? '') : '';
        $qty = is_array($item) ? (int)($item['qty'] ?? 0) : 0;
        if ($id === '' || isset($seen[$id]) || !isset($byId[$id]) || $qty < 1 || $qty > 10) rv_fail(400, 'An item in your cart is no longer available. Please refresh the page.');
        $seen[$id] = true;
        $p = $byId[$id];
        $price = isset($p['price']) && is_numeric($p['price']) ? (float)$p['price'] : 0.0;
        if ($price <= 0 || $price > 10000) rv_fail(400, 'An item in your cart cannot be bought online yet.');
        if (isset($p['availability']) && preg_match('/out\s*of\s*stock|discontinued/i', (string)$p['availability'])) rv_fail(400, $p['name'] . ' is out of stock.');
        $lines[] = ['p' => $p, 'id' => $id, 'cents' => (int)round($price * 100), 'qty' => $qty];
    }
    return $lines;
}

function rv_http(string $method, string $url, array $headers, ?string $body, ?string $userpwd = null, int $timeout = 20): array {
    $ch = curl_init($url);
    $opt = [CURLOPT_CUSTOMREQUEST => $method, CURLOPT_RETURNTRANSFER => true, CURLOPT_TIMEOUT => $timeout, CURLOPT_HTTPHEADER => $headers];
    if ($body !== null) $opt[CURLOPT_POSTFIELDS] = $body;
    if ($userpwd !== null) $opt[CURLOPT_USERPWD] = $userpwd;
    curl_setopt_array($ch, $opt);
    $res = curl_exec($ch);
    $status = (int)curl_getinfo($ch, CURLINFO_HTTP_CODE);
    curl_close($ch);
    return [$status, is_string($res) ? json_decode($res, true) : null, is_string($res) ? $res : ''];
}
