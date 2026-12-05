# KSF marketing tools

Scripts used by the KSF scheduled marketing tasks (copied from the KSF Foods project files so runs outside the project can use them).

- `tools/pouch_truckart.py`: builds flat pouch fronts and a mockup board (Python/PIL with raqm). Needs `ksf-website/assets/ksf-collection.jpg`, `ksf-website/assets/ksf-logo.webp` and Google fonts from raw.githubusercontent.com/google/fonts.
- `tools/make_covers.py`: Urdu daily social covers (Noto Nastaliq Urdu).

Outputs of scheduled runs go under `ksf-marketing/campaigns/`, `ksf-marketing/pouch-concepts/` and `ksf-marketing/reports/`.
