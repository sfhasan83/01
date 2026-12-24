<?php
// Rovimint PayPal checkout (PayPal Orders v2).
//   POST paypal.php?action=create  {items:[{id,qty}]} -> {url}  (send the shopper to PayPal)
//   POST paypal.php?action=capture {orderId}          -> {status:"COMPLETED"} (after the shopper approves)
// Keys: /home/<user>/rovimint-private/paypal-config.php (outside public_html).
declare(strict_types=1);
require __DIR__ . '/store-lib.php';
rv_start();

$config = rv_config('paypal-config.php');
$mode = ($config['mode'] ?? 'sandbox') === 'live' ? 'live' : 'sandbox';
if (!$config || !preg_match('/^[A-Za-z0-9_-]{20,}$/', (string)($config['client_id'] ?? '')) || !preg_match('/^[A-Za-z0-9_-]{20,}$/', (string)($config['client_secret'] ?? ''))) {
    rv_fail(503, 'PayPal checkout opens soon. You can also buy on Amazon.');
}
$api = getenv('RV_PAYPAL_API') ?: ($mode === 'live' ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com');

function pp_token(string $api, array $config): string {
    [$s, $d, $raw] = rv_http('POST', $api . '/v1/oauth2/token', ['Accept: application/json'], 'grant_type=client_credentials', $config['client_id'] . ':' . $config['client_secret']);
    if ($s !== 200 || empty($d['access_token'])) { error_log('Rovimint PayPal: token error ' . $s . ' ' . substr($raw, 0, 300)); rv_fail(502, 'PayPal is not reachable right now. Please try again in a moment.'); }
    return (string)$d['access_token'];
}
function money2(int $cents): string { return number_format($cents / 100, 2, '.', ''); }

$action = $_GET['action'] ?? '';
$body = rv_body();

if ($action === 'create') {
    $lines = rv_cart_lines($body['items'] ?? null);
    $cust = rv_customer($body['customer'] ?? null, $config);
    $items = []; $itemTotal = 0;
    foreach ($lines as $l) {
        $itemTotal += $l['cents'] * $l['qty'];
        $items[] = ['name' => mb_substr((string)$l['p']['name'], 0, 127), 'quantity' => (string)$l['qty'], 'sku' => mb_substr((string)($l['p']['sku'] ?? $l['id']), 0, 127),
                    'category' => 'PHYSICAL_GOODS', 'unit_amount' => ['currency_code' => 'USD', 'value' => money2($l['cents'])]];
    }
    $ship = (int)round(((float)($config['shipping'] ?? 0)) * 100);
    $order = [
        'intent' => 'CAPTURE',
        'purchase_units' => [[
            'custom_id' => 'rovimint-website',
            'description' => 'Rovimint order',
            'items' => $items,
            'amount' => ['currency_code' => 'USD', 'value' => money2($itemTotal + $ship),
                         'breakdown' => ['item_total' => ['currency_code' => 'USD', 'value' => money2($itemTotal)],
                                         'shipping' => ['currency_code' => 'USD', 'value' => money2($ship)]]],
        ]],
        'payment_source' => ['paypal' => ['experience_context' => [
            'brand_name' => 'Rovimint', 'locale' => 'en-US', 'shipping_preference' => $cust ? 'SET_PROVIDED_ADDRESS' : 'GET_FROM_FILE', 'user_action' => 'PAY_NOW',
            'return_url' => RV_SITE . '/order-success.html?paypal=1', 'cancel_url' => RV_SITE . ($cust ? '/checkout.html?checkout=cancelled' : '/?checkout=cancelled#shop'),
        ]]],
    ];
    if ($cust) {
        $addr = ['address_line_1' => $cust['line1'], 'admin_area_2' => $cust['city'], 'country_code' => $cust['country']];
        if ($cust['line2'] !== '') $addr['address_line_2'] = $cust['line2'];
        if ($cust['state'] !== '') $addr['admin_area_1'] = $cust['state'];
        if ($cust['postal'] !== '') $addr['postal_code'] = $cust['postal'];
        $order['purchase_units'][0]['shipping'] = ['type' => 'SHIPPING', 'name' => ['full_name' => $cust['name']], 'address' => $addr];
        $order['payment_source']['paypal']['email_address'] = $cust['email'];
    }
    $tok = pp_token($api, $config);
    [$s, $d, $raw] = rv_http('POST', $api . '/v2/checkout/orders', ['Content-Type: application/json', 'Authorization: Bearer ' . $tok, 'PayPal-Request-Id: rv-' . bin2hex(random_bytes(12))], json_encode($order));
    $url = '';
    foreach (($d['links'] ?? []) as $lnk) if (in_array($lnk['rel'] ?? '', ['payer-action', 'approve'], true)) $url = (string)$lnk['href'];
    if (($s !== 200 && $s !== 201) || $url === '') { error_log('Rovimint PayPal: create error ' . $s . ' ' . substr($raw, 0, 500)); rv_fail(502, 'PayPal checkout could not be started. Please try again in a moment.'); }
    echo json_encode(['url' => $url]);
    exit;
}

if ($action === 'capture') {
    $id = (string)($body['orderId'] ?? '');
    if (!preg_match('/^[A-Z0-9]{8,36}$/', $id)) rv_fail(400, 'Invalid order.');
    $tok = pp_token($api, $config);
    $auth = ['Content-Type: application/json', 'Authorization: Bearer ' . $tok];
    [$s, $d] = rv_http('GET', $api . '/v2/checkout/orders/' . $id, $auth, null);
    if ($s !== 200 || !is_array($d)) rv_fail(404, 'We could not find this PayPal order.');
    $pu = $d['purchase_units'][0] ?? [];
    if (($pu['custom_id'] ?? '') !== 'rovimint-website') rv_fail(400, 'Invalid order.');
    if (($d['status'] ?? '') === 'COMPLETED') { echo json_encode(['status' => 'COMPLETED']); exit; }
    if (($d['status'] ?? '') !== 'APPROVED') rv_fail(409, 'This PayPal payment was not approved.');
    $country = $pu['shipping']['address']['country_code'] ?? '';
    if (!in_array($country, rv_countries($config), true)) rv_fail(400, 'Sorry, we do not ship to this country yet. You have not been charged.');
    [$s, $d, $raw] = rv_http('POST', $api . '/v2/checkout/orders/' . $id . '/capture', array_merge($auth, ['PayPal-Request-Id: rv-cap-' . $id]), '{}');
    $st = $d['status'] ?? '';
    if (($s !== 200 && $s !== 201) || $st !== 'COMPLETED') { error_log('Rovimint PayPal: capture error ' . $s . ' ' . substr($raw, 0, 500)); rv_fail(502, 'Your PayPal payment could not be completed. You have not been charged.'); }
    echo json_encode(['status' => 'COMPLETED']);
    exit;
}
rv_fail(400, 'Unknown action.');
