/* =========================================================
   STORE SETTINGS — change these to rebrand the whole site.
   Site: silkara.baatsllc.com
   ========================================================= */
window.STORE = {
  brand: "SILKARA",
  tagline: "Luxury colour, made to be worn",
  comingSoon: true,                // true: every product shows "Coming soon" and nothing can be bought
  currency: "AED",                 // e.g. "AED", "SAR", "USD"
  locale: "en-AE",
  freeShippingOver: 1000,          // order value for free standard delivery
  shipping: {
    standard: { label: "Standard delivery", eta: "2–4 business days", price: 20 },
    express:  { label: "Express delivery",  eta: "Next business day", price: 35 }
  },
  vatRate: 0.05,                   // prices shown include VAT at this rate
  promoCodes: { WELCOME10: 0.10 }, // code: discount fraction
  // Where checkout sends orders. order.php checks prices, saves orders on
  // the server, and starts Stripe or PayPal payment. Which payment methods
  // show is decided on the server by which keys are set up.
  orderEndpoint: "order.php",
  company: "BAATS LLC",
  address: "1001 S Main St, Suite 500, Kalispell, MT 59901-1498, USA",
  email: "ceo@baatsllc.com",
  phone: "+1 (802) 965-0326"
};
