<?php
/*
 * Silkara order receiver.
 * Checkout posts each order here. The order is saved outside the public
 * web folder (in ~/silkara-orders/) and, if ORDER_EMAIL is set, emailed to
 * the shop owner. No card details are ever sent or stored.
 */

const ORDER_EMAIL = 'ceo@baatsllc.com';                               // where new-order emails go, e.g. 'orders@example.com'
const FROM_EMAIL  = 'no-reply@baatsllc.com';
const BRAND       = 'Silkara';
const MAX_PER_HOUR_PER_IP = 10;

header('Content-Type: application/json; charset=utf-8');
header('X-Content-Type-Options: nosniff');

function fail($code, $msg) { http_response_code($code); echo json_encode(['ok' => false, 'error' => $msg]); exit; }
function clean($v, $max = 200) { return mb_substr(trim(preg_replace('/[\x00-\x1F\x7F]+/u', ' ', (string)$v)), 0, $max); }

if ($_SERVER['REQUEST_METHOD'] !== 'POST') fail(405, 'POST only');

$raw = file_get_contents('php://input', false, null, 0, 65536);
$in = json_decode($raw, true);
if (!is_array($in)) fail(400, 'Invalid order');

/* ---- storage folder outside public_html ---- */
$home = getenv('HOME') ?: dirname(__DIR__, 4);
$dir = rtrim($home, '/') . '/silkara-orders';
if (!is_dir($dir) && !mkdir($dir, 0700, true)) fail(500, 'Storage unavailable');

/* ---- simple rate limit ---- */
$ip = $_SERVER['REMOTE_ADDR'] ?? 'unknown';
$rlFile = $dir . '/ratelimit.json';
$rl = is_file($rlFile) ? (json_decode(file_get_contents($rlFile), true) ?: []) : [];
$now = time();
foreach ($rl as $k => $times) { $rl[$k] = array_values(array_filter($times, fn($t) => $t > $now - 3600)); if (!$rl[$k]) unset($rl[$k]); }
$key = hash('sha256', $ip);
if (count($rl[$key] ?? []) >= MAX_PER_HOUR_PER_IP) fail(429, 'Too many orders, please try again later');
$rl[$key][] = $now;
file_put_contents($rlFile, json_encode($rl), LOCK_EX);

/* ---- validate ---- */
$name  = clean($in['name'] ?? '', 120);
$email = filter_var(clean($in['email'] ?? '', 160), FILTER_VALIDATE_EMAIL) ?: '';
$phone = clean($in['phone'] ?? '', 40);
$addr  = array_slice(array_map(fn($a) => clean($a, 160), (array)($in['address'] ?? [])), 0, 8);
$notes = clean($in['notes'] ?? '', 500);
$ship  = in_array($in['shipping'] ?? '', ['standard', 'express'], true) ? $in['shipping'] : 'standard';
$lines = [];
foreach (array_slice((array)($in['lines'] ?? []), 0, 50) as $l) {
    $qty = max(1, min(20, (int)($l['qty'] ?? 1)));
    $lines[] = [
        'id' => clean($l['id'] ?? '', 60), 'name' => clean($l['name'] ?? '', 120),
        'variant' => clean($l['variant'] ?? '', 80), 'shade' => clean($l['shade'] ?? '', 80),
        'qty' => $qty, 'unit' => round((float)($l['unit'] ?? 0), 2), 'total' => round((float)($l['unit'] ?? 0) * $qty, 2),
    ];
}
$t = (array)($in['totals'] ?? []);
$totals = [];
foreach (['subtotal', 'discount', 'shipping', 'total', 'vat'] as $k) $totals[$k] = round((float)($t[$k] ?? 0), 2);
$totals['code'] = clean($t['code'] ?? '', 30);

if ($name === '' || $email === '' || strlen(preg_replace('/\D/', '', $phone)) < 8 || count($addr) < 3 || !$lines) {
    fail(422, 'Please complete all required fields');
}

/* ---- save ---- */
$number = 'SK-' . date('ymd') . '-' . strtoupper(bin2hex(random_bytes(2)));
$order = [
    'number' => $number, 'received' => date('c'), 'status' => 'new',
    'name' => $name, 'email' => $email, 'phone' => $phone, 'address' => $addr, 'notes' => $notes,
    'shipping' => $ship, 'payment' => 'Cash on delivery', 'lines' => $lines, 'totals' => $totals,
];
file_put_contents($dir . '/orders.jsonl', json_encode($order, JSON_UNESCAPED_UNICODE) . "\n", FILE_APPEND | LOCK_EX);

$csv = $dir . '/orders.csv';
$isNew = !is_file($csv);
$fh = fopen($csv, 'a');
if ($fh) {
    flock($fh, LOCK_EX);
    if ($isNew) fputcsv($fh, ['Order', 'Received', 'Name', 'Phone', 'Email', 'Address', 'Items', 'Delivery', 'Promo', 'Total (incl. VAT)', 'Notes']);
    $items = implode('; ', array_map(fn($l) => "{$l['qty']} x {$l['name']}" . ($l['variant'] ? " ({$l['variant']})" : '') . ($l['shade'] ? " [{$l['shade']}]" : ''), $lines));
    fputcsv($fh, [$number, date('Y-m-d H:i'), $name, $phone, $email, implode(', ', $addr), $items, $ship, $totals['code'], $totals['total'], $notes]);
    flock($fh, LOCK_UN);
    fclose($fh);
}

/* ---- email ---- */
$body = "New order {$number}\n\n" .
    "Customer: {$name}\nPhone: {$phone}\nEmail: {$email}\nAddress: " . implode(', ', $addr) . "\n" .
    ($notes ? "Notes: {$notes}\n" : '') . "Delivery: {$ship}\nPayment: Cash on delivery\n\nItems:\n";
foreach ($lines as $l) $body .= "- {$l['qty']} x {$l['name']}" . ($l['variant'] ? " ({$l['variant']})" : '') . ($l['shade'] ? " [{$l['shade']}]" : '') . " = {$l['total']}\n";
$body .= "\nSubtotal: {$totals['subtotal']}\nDiscount: {$totals['discount']}" . ($totals['code'] ? " ({$totals['code']})" : '') .
    "\nDelivery: {$totals['shipping']}\nTOTAL: {$totals['total']} (incl. VAT {$totals['vat']})\n\n" .
    "Please check prices against the catalogue when you call to confirm.\n";

if (ORDER_EMAIL) {
    $headers = "From: " . BRAND . " Orders <" . FROM_EMAIL . ">\r\nReply-To: {$email}\r\nContent-Type: text/plain; charset=utf-8";
    @mail(ORDER_EMAIL, "New order {$number} - {$name}", $body, $headers);

    $cust = "Hi {$name},\n\nThank you for shopping with " . BRAND . ". We've received your order {$number} and will call you on {$phone} to confirm delivery.\n\n" .
        substr($body, strpos($body, "Items:")) . "\nWith love,\n" . BRAND;
    @mail($email, BRAND . " order {$number} received", $cust, "From: " . BRAND . " <" . FROM_EMAIL . ">\r\nReply-To: " . ORDER_EMAIL . "\r\nContent-Type: text/plain; charset=utf-8");
}

echo json_encode(['ok' => true, 'number' => $number]);
