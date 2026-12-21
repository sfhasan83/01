/* =========================================================
   STORE SETTINGS — change these to rebrand the whole site.
   Site: silkara.baatsllc.com
   ========================================================= */
window.STORE = {
  brand: "SILKARA",
  tagline: "Luxury colour, made to be worn",
  currency: "AED",                 // e.g. "AED", "SAR", "USD"
  locale: "en-AE",
  freeShippingOver: 200,           // order value for free standard delivery
  shipping: {
    standard: { label: "Standard delivery", eta: "2–4 business days", price: 20 },
    express:  { label: "Express delivery",  eta: "Next business day", price: 35 }
  },
  vatRate: 0.05,                   // prices shown include VAT at this rate
  promoCodes: { WELCOME10: 0.10 }, // code: discount fraction
  // Payment methods offered at checkout. Card stays off until a payment
  // provider (e.g. Stripe, PayTabs, Telr) is connected.
  payments: { card: false, cod: true },
  // Where checkout sends orders (order.php saves them on the server and
  // emails them). Set to "" to run checkout in demo mode with no server.
  orderEndpoint: "order.php",
  company: "BAATS LLC",
  address: "1001 S Main St, Suite 500, Kalispell, MT 59901-1498, USA",
  email: "ceo@baatsllc.com",
  phone: "+1 (802) 965-0326"
};
