<?php
/*
 * Shared server code for Silkara checkout (orders, Stripe, PayPal).
 * Payment keys are never stored in this folder. They are read from a
 * private settings.json outside public_html:
 *   1. ~/domains/baatsllc.com/silkara-private/settings.json  (Silkara's own, if created)
 *   2. ~/domains/baatsllc.com/thetoys-private/settings.json  (shared with The Toys)
 * settings.json keys: stripe (secret key), paypal (client id), secret (PayPal secret),
 * aed_per_usd_x10000 (e.g. 36725 = 3.6725 AED per USD, used for PayPal in USD).
 */
declare(strict_types=1);
if (basename($_SERVER['SCRIPT_FILENAME'] ?? '') === 'lib.php') { http_response_code(404); exit; }

const SK_BRAND = 'Silkara';
const SK_ORDER_EMAIL = 'ceo@baatsllc.com';
const SK_FROM_EMAIL = 'no-reply@baatsllc.com';

function sk_site(): string { return getenv('SILKARA_SITE') ?: 'https://silkara.baatsllc.com'; }
function sk_stripe_api(): string { return getenv('SILKARA_STRIPE_API') ?: 'https://api.stripe.com'; }
function sk_paypal_api(): string { return getenv('SILKARA_PAYPAL_API') ?: 'https://api-m.paypal.com'; }

function sk_json($data, int $code = 200): void {
    http_response_code($code);
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: no-store');
    header('X-Content-Type-Options: nosniff');
    echo json_encode($data);
    exit;
}
function sk_fail(int $code, string $msg): void { sk_json(['ok' => false, 'error' => $msg], $code); }
function sk_clean($v, int $max = 200): string { return mb_substr(trim(preg_replace('/[\x00-\x1F\x7F]+/u', ' ', (string)$v)), 0, $max); }

/* ---------- storage ---------- */
function sk_dir(): string {
    $home = getenv('SILKARA_HOME') ?: (getenv('HOME') ?: dirname(__DIR__, 4));
    $dir = rtrim($home, '/') . '/silkara-orders';
    if (!is_dir($dir . '/orders') && !@mkdir($dir . '/orders', 0700, true)) sk_fail(500, 'Storage unavailable');
    return $dir;
}
function sk_order_file(string $num): string {
    if (!preg_match('/^SK-\d{6}-[A-F0-9]{6}$/', $num)) sk_fail(400, 'Invalid order');
    return sk_dir() . '/orders/' . $num . '.json';
}
function sk_load(string $num): ?array {
    $f = sk_order_file($num);
    return is_file($f) ? json_decode((string)file_get_contents($f), true) : null;
}
function sk_save(array $o): void {
    $f = sk_order_file($o['number']);
    file_put_contents($f . '.tmp', json_encode($o, JSON_UNESCAPED_UNICODE | JSON_PRETTY_PRINT), LOCK_EX);
    rename($f . '.tmp', $f);
}

/* ---------- payment settings (never sent to the browser) ---------- */
function sk_settings(): array {
    static $cfg = null;
    if ($cfg !== null) return $cfg;
    $base = getenv('SILKARA_PRIVATE_BASE') ?: dirname(__DIR__, 2);   // ~/domains/baatsllc.com
    foreach (['silkara-private', 'thetoys-private'] as $d) {
        $f = $base . '/' . $d . '/settings.json';
        if (is_file($f)) { $c = json_decode((string)file_get_contents($f), true); if (is_array($c)) return $cfg = $c; }
    }
    return $cfg = [];
}
function sk_methods(): array {
    $c = sk_settings();
    $rate = $c['aed_per_usd_x10000'] ?? 0;
    return [
        'stripe' => !empty($c['stripe']) && preg_match('/^(sk|rk)_(test|live)_[A-Za-z0-9]+$/', (string)$c['stripe']) === 1,
        'paypal' => !empty($c['paypal']) && !empty($c['secret']) && is_int($rate) && $rate > 10000 && $rate < 100000,
        'cod' => true,
    ];
}

/* ---------- prices are always worked out here, never trusted from the browser ---------- */
function sk_catalog(): array {
    $c = json_decode((string)file_get_contents(__DIR__ . '/catalog.json'), true);
    if (!is_array($c)) sk_fail(500, 'Catalogue unavailable');
    return $c;
}
function sk_price(array $in): array {
    $cat = sk_catalog();
    $byId = [];
    foreach ($cat['products'] as $p) $byId[$p['id']] = $p;
    $lines = [];
    $items = (array)($in['lines'] ?? []);
    if (!$items || count($items) > 50) sk_fail(422, 'Your bag is empty');
    foreach ($items as $l) {
        $p = $byId[(string)($l['id'] ?? '')] ?? null;
        if (!$p) sk_fail(422, 'An item in your bag is no longer available. Please refresh the page.');
        $variant = sk_clean($l['variant'] ?? '', 80);
        $shade = sk_clean($l['shade'] ?? '', 80);
        if ($p['variants'] && !in_array($variant, $p['variants'], true)) sk_fail(422, 'Please re-select the options for ' . $p['name']);
        if ($p['shades'] && !in_array($shade, $p['shades'], true)) sk_fail(422, 'Please re-select the shade for ' . $p['name']);
        $qty = (int)($l['qty'] ?? 0);
        if ($qty < 1 || $qty > 20) sk_fail(422, 'Please check the quantities in your bag');
        $unit = (float)($p['variantPrices'][$variant] ?? $p['price']);
        $lines[] = ['id' => $p['id'], 'name' => $p['name'], 'variant' => $variant, 'shade' => $shade, 'qty' => $qty, 'unit' => $unit, 'total' => round($unit * $qty, 2)];
    }
    $subtotal = round(array_sum(array_column($lines, 'total')), 2);
    $code = strtoupper(sk_clean($in['promo'] ?? '', 30));
    $rate = (float)($cat['promoCodes'][$code] ?? 0);
    if (!$rate) $code = '';
    $discount = round($subtotal * $rate, 2);
    $after = $subtotal - $discount;
    $method = isset($cat['shipping'][$in['shipping'] ?? '']) ? $in['shipping'] : 'standard';
    $shipping = (float)$cat['shipping'][$method]['price'];
    if ($method !== 'express' && $after >= $cat['freeShippingOver']) $shipping = 0.0;
    $total = round($after + $shipping, 2);
    $vat = round($total - $total / (1 + $cat['vatRate']), 2);
    return ['lines' => $lines, 'shipping' => $method, 'totals' => compact('subtotal', 'code', 'discount', 'shipping', 'total', 'vat'), 'currency' => $cat['currency']];
}

/* ---------- HTTP ---------- */
function sk_http(string $method, string $url, array $headers, ?string $body = null, ?string $userpwd = null): array {
    $ch = curl_init($url);
    $opt = [CURLOPT_CUSTOMREQUEST => $method, CURLOPT_RETURNTRANSFER => true, CURLOPT_TIMEOUT => 20, CURLOPT_HTTPHEADER => $headers];
    if ($body !== null) $opt[CURLOPT_POSTFIELDS] = $body;
    if ($userpwd !== null) $opt[CURLOPT_USERPWD] = $userpwd;
    curl_setopt_array($ch, $opt);
    $raw = curl_exec($ch);
    $status = (int)curl_getinfo($ch, CURLINFO_HTTP_CODE);
    curl_close($ch);
    return [$status, is_string($raw) ? json_decode($raw, true) : null, is_string($raw) ? $raw : ''];
}
function sk_paypal_token(): string {
    $c = sk_settings();
    [$s, $d, $raw] = sk_http('POST', sk_paypal_api() . '/v1/oauth2/token', ['Accept: application/json'], 'grant_type=client_credentials', $c['paypal'] . ':' . $c['secret']);
    if ($s !== 200 || empty($d['access_token'])) { error_log('Silkara PayPal token ' . $s . ' ' . substr($raw, 0, 300)); sk_fail(502, 'PayPal is not reachable right now. Please try again.'); }
    return (string)$d['access_token'];
}
function sk_usd(float $aed): string {
    $rate = (int)(sk_settings()['aed_per_usd_x10000'] ?? 36725);
    return number_format(ceil($aed * 1000000 / $rate) / 100, 2, '.', '');   // round up to the cent
}

/* ---------- notifications ---------- */
function sk_summary(array $o): string {
    $b = "Order {$o['number']}\nStatus: {$o['status']}\nPayment: {$o['payment_label']}\n\n" .
        "Customer: {$o['name']}\nPhone: {$o['phone']}\nEmail: {$o['email']}\nAddress: " . implode(', ', $o['address']) . "\n" .
        ($o['notes'] ? "Notes: {$o['notes']}\n" : '') . "Delivery: {$o['shipping']}\n\nItems:\n";
    foreach ($o['lines'] as $l) $b .= "- {$l['qty']} x {$l['name']}" . ($l['variant'] ? " ({$l['variant']})" : '') . ($l['shade'] ? " [{$l['shade']}]" : '') . " = {$l['total']}\n";
    $t = $o['totals'];
    return $b . "\nSubtotal: {$t['subtotal']}\nDiscount: {$t['discount']}" . ($t['code'] ? " ({$t['code']})" : '') .
        "\nDelivery: {$t['shipping']}\nTOTAL: {$o['currency']} {$t['total']} (incl. VAT {$t['vat']})\n";
}
function sk_record(array &$o): void {
    if (!empty($o['recorded'])) return;
    $csv = sk_dir() . '/orders.csv';
    $new = !is_file($csv);
    if ($fh = fopen($csv, 'a')) {
        flock($fh, LOCK_EX);
        if ($new) fputcsv($fh, ['Order', 'Received', 'Status', 'Payment', 'Name', 'Phone', 'Email', 'Address', 'Items', 'Delivery', 'Promo', 'Total (incl. VAT)', 'Notes']);
        $items = implode('; ', array_map(fn($l) => "{$l['qty']} x {$l['name']}" . ($l['variant'] ? " ({$l['variant']})" : '') . ($l['shade'] ? " [{$l['shade']}]" : ''), $o['lines']));
        fputcsv($fh, [$o['number'], date('Y-m-d H:i'), $o['status'], $o['payment_label'], $o['name'], $o['phone'], $o['email'], implode(', ', $o['address']), $items, $o['shipping'], $o['totals']['code'], $o['totals']['total'], $o['notes']]);
        flock($fh, LOCK_UN); fclose($fh);
    }
    $sum = sk_summary($o);
    @mail(SK_ORDER_EMAIL, "New " . SK_BRAND . " order {$o['number']} - {$o['payment_label']}", $sum,
        "From: " . SK_BRAND . " Orders <" . SK_FROM_EMAIL . ">\r\nReply-To: {$o['email']}\r\nContent-Type: text/plain; charset=utf-8");
    $next = $o['method'] === 'cod' ? "We'll call you on {$o['phone']} to confirm delivery." : "Your payment has been received and we're preparing your order.";
    @mail($o['email'], SK_BRAND . " order {$o['number']}", "Hi {$o['name']},\n\nThank you for shopping with " . SK_BRAND . ". $next\n\n" . substr($sum, strpos($sum, 'Items:')) . "\nWith love,\n" . SK_BRAND,
        "From: " . SK_BRAND . " <" . SK_FROM_EMAIL . ">\r\nReply-To: " . SK_ORDER_EMAIL . "\r\nContent-Type: text/plain; charset=utf-8");
    $o['recorded'] = true;
}

/* public view of an order for the confirmation page */
function sk_public(array $o): array {
    return ['number' => $o['number'], 'status' => $o['status'], 'name' => $o['name'], 'email' => $o['email'], 'phone' => $o['phone'],
        'address' => $o['address'], 'shipping' => $o['shipping'], 'payment' => $o['payment_label'], 'lines' => $o['lines'], 'totals' => $o['totals'], 'currency' => $o['currency']];
}

/* simple per-IP rate limit */
function sk_rate_limit(int $max = 15): void {
    $f = sk_dir() . '/ratelimit.json';
    $fh = fopen($f, 'c+'); if (!$fh) return;
    flock($fh, LOCK_EX);
    $all = json_decode((string)stream_get_contents($fh), true) ?: [];
    $now = time(); $key = hash('sha256', $_SERVER['REMOTE_ADDR'] ?? '');
    foreach ($all as $k => $t) { $all[$k] = array_values(array_filter((array)$t, fn($x) => $x > $now - 3600)); if (!$all[$k]) unset($all[$k]); }
    $over = count($all[$key] ?? []) >= $max;
    if (!$over) $all[$key][] = $now;
    ftruncate($fh, 0); rewind($fh); fwrite($fh, json_encode($all)); flock($fh, LOCK_UN); fclose($fh);
    if ($over) sk_fail(429, 'Too many attempts. Please try again later.');
}
