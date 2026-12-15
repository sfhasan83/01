<?php
// Copy this file to:  /home/<your-hostinger-user>/rovimint-private/stripe-config.php
// (OUTSIDE public_html, so nobody can download it). Never put this key in index.html.
return [
    // Stripe Dashboard > Developers > API keys > Secret key. Start with sk_test_..., switch to sk_live_... when ready.
    'secret_key' => 'sk_test_REPLACE_ME',
    // Shipping choices shown at checkout (US only). Amount in USD. Use 'amount' => 0 for free shipping. Up to 5 options.
    'shipping' => [
        ['name' => 'Standard shipping (5-8 business days)', 'amount' => 5.99, 'min_days' => 5, 'max_days' => 8],
    ],
    // true = Stripe Tax calculates US sales tax (turn on Stripe Tax in your Stripe Dashboard first).
    'automatic_tax' => false,
];
