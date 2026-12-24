<?php
// Copy this file to:  /home/<your-hostinger-user>/rovimint-private/paypal-config.php
// (OUTSIDE public_html, so nobody can download it). Never put these keys in index.html.
return [
    // developer.paypal.com > Apps & Credentials > your app. Use Sandbox keys first, then Live keys.
    'client_id' => 'REPLACE_ME',
    'client_secret' => 'REPLACE_ME',
    'mode' => 'sandbox', // change to 'live' when you switch to Live keys
    // Flat US shipping charge in USD for PayPal orders. Keep it the same as the Stripe shipping amount.
    'shipping' => 5.99,
];
