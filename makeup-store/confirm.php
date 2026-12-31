<?php
/*
 * Called by confirmation.html after Stripe or PayPal sends the shopper back.
 * Checks with Stripe/PayPal that the payment really went through before the
 * order is marked paid. GET confirm.php?order=SK-...&k=<order key>
 */
declare(strict_types=1);
require __DIR__ . '/lib.php';

$num = (string)($_GET['order'] ?? '');
$key = (string)($_GET['k'] ?? '');
$f = sk_order_file($num);
$fh = fopen($f . '.lock', 'c');
if ($fh) flock($fh, LOCK_EX);
$o = sk_load($num);
if (!$o || !hash_equals($o['key'], $key)) sk_fail(404, 'Order not found');

if ($o['status'] === 'awaiting_payment' && $o['method'] === 'stripe') {
    [$s, $d] = sk_http('GET', sk_stripe_api() . '/v1/checkout/sessions/' . rawurlencode($o['ref']), ['Stripe-Version: 2024-06-20'], null, sk_settings()['stripe'] . ':');
    if ($s === 200 && ($d['payment_status'] ?? '') === 'paid' && ($d['client_reference_id'] ?? '') === $o['number']
        && (int)($d['amount_total'] ?? 0) === (int)round($o['totals']['total'] * 100) && strtoupper((string)($d['currency'] ?? '')) === $o['currency']) {
        $o['status'] = 'paid';
        $o['payment_ref'] = (string)($d['payment_intent'] ?? '');
        sk_record($o);
        sk_save($o);
    }
}

if ($o['status'] === 'awaiting_payment' && $o['method'] === 'paypal') {
    $tok = sk_paypal_token();
    $auth = ['Content-Type: application/json', 'Authorization: Bearer ' . $tok];
    [$s, $d] = sk_http('GET', sk_paypal_api() . '/v2/checkout/orders/' . rawurlencode($o['ref']), $auth);
    $st = $d['status'] ?? '';
    if ($s === 200 && $st === 'APPROVED') {
        [$s, $d] = sk_http('POST', sk_paypal_api() . '/v2/checkout/orders/' . rawurlencode($o['ref']) . '/capture', array_merge($auth, ['PayPal-Request-Id: cap-' . $o['number']]), '{}');
        $st = $d['status'] ?? '';
    }
    $cap = $d['purchase_units'][0]['payments']['captures'][0] ?? null;
    if (in_array($s, [200, 201], true) && $st === 'COMPLETED' && $cap && ($cap['status'] ?? '') === 'COMPLETED'
        && ($cap['amount']['currency_code'] ?? '') === 'USD' && ($cap['amount']['value'] ?? '') === $o['usd']) {
        $o['status'] = 'paid';
        $o['payment_ref'] = (string)$cap['id'];
        sk_record($o);
        sk_save($o);
    }
}

sk_json(['ok' => true, 'order' => sk_public($o)]);
