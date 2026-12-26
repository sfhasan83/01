<?php
/*
 * Silkara checkout endpoint.
 *   GET  order.php  -> which payment methods are switched on
 *   POST order.php  -> place an order (cod, stripe or paypal)
 * Prices are recalculated here from catalog.json. Card details never touch
 * this server: Stripe and PayPal take payment on their own secure pages.
 */
declare(strict_types=1);
require __DIR__ . '/lib.php';

if (($_SERVER['REQUEST_METHOD'] ?? '') === 'GET') sk_json(['ok' => true, 'methods' => sk_methods()]);
if (($_SERVER['REQUEST_METHOD'] ?? '') !== 'POST') sk_fail(405, 'POST only');
if (($o = $_SERVER['HTTP_ORIGIN'] ?? '') !== '' && $o !== sk_site()) sk_fail(403, 'Not allowed');

$in = json_decode((string)file_get_contents('php://input', false, null, 0, 65536), true);
if (!is_array($in)) sk_fail(400, 'Invalid order');

/* ---- customer ---- */
$name  = sk_clean($in['name'] ?? '', 120);
$email = filter_var(sk_clean($in['email'] ?? '', 160), FILTER_VALIDATE_EMAIL) ?: '';
$phone = sk_clean($in['phone'] ?? '', 40);
$addr  = array_values(array_filter(array_slice(array_map(fn($a) => sk_clean($a, 160), (array)($in['address'] ?? [])), 0, 8), 'strlen'));
$notes = sk_clean($in['notes'] ?? '', 500);
if ($name === '' || $email === '' || strlen(preg_replace('/\D/', '', $phone)) < 8 || count($addr) < 3) {
    sk_fail(422, 'Please complete all required fields');
}

$method = (string)($in['payment'] ?? 'cod');
$methods = sk_methods();
if (empty($methods[$method])) sk_fail(422, 'That payment method is not available. Please choose another.');

sk_rate_limit();
$priced = sk_price($in);

$order = [
    'number' => 'SK-' . date('ymd') . '-' . strtoupper(bin2hex(random_bytes(3))),
    'key' => bin2hex(random_bytes(16)),
    'created' => date('c'),
    'method' => $method,
    'payment_label' => ['cod' => 'Cash on delivery', 'stripe' => 'Card (Stripe)', 'paypal' => 'PayPal'][$method],
    'status' => $method === 'cod' ? 'new' : 'awaiting_payment',
    'name' => $name, 'email' => $email, 'phone' => $phone, 'address' => $addr, 'notes' => $notes,
] + $priced;

$back = sk_site() . '/confirmation.html?order=' . $order['number'] . '&k=' . $order['key'];
$total = $order['totals']['total'];

if ($method === 'cod') {
    sk_record($order);
    sk_save($order);
    sk_json(['ok' => true, 'number' => $order['number'], 'order' => sk_public($order)]);
}

if ($method === 'stripe') {
    $cfg = sk_settings();
    $params = [
        'mode' => 'payment',
        'success_url' => $back,
        'cancel_url' => sk_site() . '/checkout.html?cancelled=1',
        'customer_email' => $email,
        'client_reference_id' => $order['number'],
        'metadata[order]' => $order['number'],
        'metadata[store]' => 'silkara',
        'payment_intent_data[description]' => SK_BRAND . ' order ' . $order['number'],
        'payment_intent_data[metadata][order]' => $order['number'],
        'line_items[0][quantity]' => '1',
        'line_items[0][price_data][currency]' => strtolower($order['currency']),
        'line_items[0][price_data][unit_amount]' => (string)(int)round($total * 100),
        'line_items[0][price_data][product_data][name]' => SK_BRAND . ' order ' . $order['number'],
        'line_items[0][price_data][product_data][description]' => mb_substr(implode(', ', array_map(fn($l) => "{$l['qty']} x {$l['name']}", $order['lines'])) . ' (incl. delivery & VAT)', 0, 480),
    ];
    [$s, $d, $raw] = sk_http('POST', sk_stripe_api() . '/v1/checkout/sessions', ['Stripe-Version: 2024-06-20', 'Idempotency-Key: ' . $order['number']], http_build_query($params), $cfg['stripe'] . ':');
    if ($s !== 200 || empty($d['url']) || empty($d['id'])) {
        error_log('Silkara Stripe ' . $s . ' ' . substr($raw, 0, 500));
        sk_fail(502, 'Card payment could not be started. Please try again or choose another method.');
    }
    $order['ref'] = $d['id'];
    sk_save($order);
    sk_json(['ok' => true, 'number' => $order['number'], 'redirect' => $d['url']]);
}

if ($method === 'paypal') {
    $usd = sk_usd($total);
    $body = [
        'intent' => 'CAPTURE',
        'purchase_units' => [[
            'reference_id' => $order['number'],
            'custom_id' => $order['number'],
            'description' => SK_BRAND . ' order ' . $order['number'] . " ({$order['currency']} " . number_format($total, 2) . ')',
            'amount' => ['currency_code' => 'USD', 'value' => $usd],
        ]],
        'payment_source' => ['paypal' => ['experience_context' => [
            'brand_name' => SK_BRAND, 'shipping_preference' => 'NO_SHIPPING', 'user_action' => 'PAY_NOW',
            'return_url' => $back, 'cancel_url' => sk_site() . '/checkout.html?cancelled=1',
        ]]],
    ];
    $tok = sk_paypal_token();
    [$s, $d, $raw] = sk_http('POST', sk_paypal_api() . '/v2/checkout/orders', ['Content-Type: application/json', 'Authorization: Bearer ' . $tok, 'PayPal-Request-Id: ' . $order['number']], json_encode($body));
    $url = '';
    foreach (($d['links'] ?? []) as $lnk) if (in_array($lnk['rel'] ?? '', ['payer-action', 'approve'], true)) $url = (string)$lnk['href'];
    if (($s !== 200 && $s !== 201) || $url === '' || empty($d['id'])) {
        error_log('Silkara PayPal create ' . $s . ' ' . substr($raw, 0, 500));
        sk_fail(502, 'PayPal could not be started. Please try again or choose another method.');
    }
    $order['ref'] = $d['id'];
    $order['usd'] = $usd;
    sk_save($order);
    sk_json(['ok' => true, 'number' => $order['number'], 'redirect' => $url]);
}
