<?php
// Rovimint card checkout: creates a Stripe Checkout Session from the cart.
// Secret key: /home/<user>/rovimint-private/stripe-config.php (outside public_html).
declare(strict_types=1);
require __DIR__ . '/store-lib.php';
rv_start();

$config = rv_config('stripe-config.php');
if (!$config || !preg_match('/^(sk|rk)_(test|live)_[A-Za-z0-9]+$/', (string)($config['secret_key'] ?? ''))) {
    rv_fail(503, 'Card checkout opens soon. You can also buy on Amazon.');
}
$body = rv_body();
$lines = rv_cart_lines($body['items'] ?? null);
$cust = rv_customer($body['customer'] ?? null, $config);
$api = getenv('RV_STRIPE_API') ?: 'https://api.stripe.com';

$params = [
    'mode' => 'payment',
    'success_url' => RV_SITE . '/order-success.html?session_id={CHECKOUT_SESSION_ID}',
    'cancel_url' => RV_SITE . ($cust ? '/checkout.html?checkout=cancelled' : '/?checkout=cancelled#shop'),
    'phone_number_collection[enabled]' => 'true',
    'billing_address_collection' => 'auto',
    'locale' => 'en',
    'custom_text[submit][message]' => 'By paying you agree to the Rovimint Terms and Returns Policy at rovimint.baatsllc.com.',
    'metadata[store]' => 'rovimint-website',
];
foreach (($cust ? [$cust['country']] : rv_countries($config)) as $ci => $cc) $params["shipping_address_collection[allowed_countries][$ci]"] = $cc;
if ($cust) {
    // Save the shopper's details as a Stripe customer so the payment page opens with them filled in.
    $c = ['email' => $cust['email'], 'name' => $cust['name'], 'metadata[store]' => 'rovimint-website',
          'shipping[name]' => $cust['name'], 'shipping[address][line1]' => $cust['line1'], 'shipping[address][city]' => $cust['city'],
          'shipping[address][country]' => $cust['country']];
    foreach (['line2' => 'line2', 'state' => 'state', 'postal' => 'postal_code'] as $from => $to) if ($cust[$from] !== '') $c["shipping[address][$to]"] = $cust[$from];
    if ($cust['phone'] !== '') { $c['phone'] = $cust['phone']; $c['shipping[phone]'] = $cust['phone']; }
    [$cs, $cd] = rv_http('POST', $api . '/v1/customers', ['Stripe-Version: 2024-06-20'], http_build_query($c), $config['secret_key'] . ':');
    if ($cs === 200 && !empty($cd['id'])) { $params['customer'] = (string)$cd['id']; $params['customer_update[shipping]'] = 'auto'; $params['customer_update[name]'] = 'auto'; }
    else $params['customer_email'] = $cust['email'];
}
foreach ($lines as $i => $l) {
    $p = $l['p']; $k = "line_items[$i]";
    $params["{$k}[price_data][currency]"] = 'usd';
    $params["{$k}[price_data][unit_amount]"] = (string)$l['cents'];
    $params["{$k}[price_data][product_data][name]"] = mb_substr((string)$p['name'], 0, 250);
    if (!empty($p['description'])) $params["{$k}[price_data][product_data][description]"] = mb_substr((string)$p['description'], 0, 500);
    if (!empty($p['image']) && preg_match('#^https://#', (string)$p['image'])) $params["{$k}[price_data][product_data][images][0]"] = (string)$p['image'];
    $params["{$k}[price_data][product_data][metadata][sku]"] = (string)($p['sku'] ?? $l['id']);
    $params["{$k}[quantity]"] = (string)$l['qty'];
}
foreach (array_values($config['shipping'] ?? []) as $s => $opt) {
    if ($s >= 5) break;
    $k = "shipping_options[$s][shipping_rate_data]";
    $params["{$k}[type]"] = 'fixed_amount';
    $params["{$k}[display_name]"] = (string)$opt['name'];
    $params["{$k}[fixed_amount][amount]"] = (string)(int)round(((float)$opt['amount']) * 100);
    $params["{$k}[fixed_amount][currency]"] = 'usd';
    if (!empty($opt['min_days'])) { $params["{$k}[delivery_estimate][minimum][unit]"] = 'business_day'; $params["{$k}[delivery_estimate][minimum][value]"] = (string)(int)$opt['min_days']; }
    if (!empty($opt['max_days'])) { $params["{$k}[delivery_estimate][maximum][unit]"] = 'business_day'; $params["{$k}[delivery_estimate][maximum][value]"] = (string)(int)$opt['max_days']; }
}
if (!empty($config['automatic_tax'])) $params['automatic_tax[enabled]'] = 'true';

[$status, $data, $raw] = rv_http('POST', $api . '/v1/checkout/sessions',
    ['Stripe-Version: 2024-06-20'], http_build_query($params), $config['secret_key'] . ':');
if ($status !== 200 || !is_array($data) || empty($data['url'])) {
    error_log('Rovimint checkout: Stripe error ' . $status . ' ' . substr($raw, 0, 500));
    rv_fail(502, 'Checkout could not be started. Please try again in a moment.');
}
echo json_encode(['url' => $data['url']]);
