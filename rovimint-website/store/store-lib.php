<?php
// Shared helpers for Rovimint checkout (Stripe + PayPal). Not a page; it does nothing when opened.
declare(strict_types=1);
if (basename($_SERVER['SCRIPT_FILENAME'] ?? '') === 'store-lib.php') { http_response_code(404); exit; }

const RV_SITE = 'https://rovimint.baatsllc.com';

function rv_fail(int $code, string $msg): void { http_response_code($code); echo json_encode(['error' => $msg]); exit; }

function rv_start(): void {
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: no-store');
    header('X-Content-Type-Options: nosniff');
    if (($_SERVER['REQUEST_METHOD'] ?? '') !== 'POST') rv_fail(405, 'Method not allowed.');
    $origin = $_SERVER['HTTP_ORIGIN'] ?? '';
    if ($origin !== '' && $origin !== RV_SITE && getenv('RV_DEV') !== '1') rv_fail(403, 'Not allowed.');
}

// Private settings live OUTSIDE public_html: /home/<user>/rovimint-private/<name>
function rv_config(string $name): ?array {
    $dir = getenv('RV_PRIVATE_DIR') ?: dirname(__DIR__, 4) . '/rovimint-private';
    $file = $dir . '/' . $name;
    $c = is_file($file) ? require $file : null;
    return is_array($c) ? $c : null;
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

function rv_http(string $method, string $url, array $headers, ?string $body, ?string $userpwd = null): array {
    $ch = curl_init($url);
    $opt = [CURLOPT_CUSTOMREQUEST => $method, CURLOPT_RETURNTRANSFER => true, CURLOPT_TIMEOUT => 20, CURLOPT_HTTPHEADER => $headers];
    if ($body !== null) $opt[CURLOPT_POSTFIELDS] = $body;
    if ($userpwd !== null) $opt[CURLOPT_USERPWD] = $userpwd;
    curl_setopt_array($ch, $opt);
    $res = curl_exec($ch);
    $status = (int)curl_getinfo($ch, CURLINFO_HTTP_CODE);
    curl_close($ch);
    return [$status, is_string($res) ? json_decode($res, true) : null, is_string($res) ? $res : ''];
}
