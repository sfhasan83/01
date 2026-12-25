/* =========================================================
   PRODUCT CATALOGUE
   Edit names, prices, descriptions, variants and shades here.
   `art` picks the illustration drawn for the product
   (swap for real photos later by adding `image: "path.jpg"`).
   ========================================================= */
(function () {
  const SKIN = [
    { name: "Porcelain", hex: "#f6dcc8" }, { name: "Ivory", hex: "#efd0b5" },
    { name: "Sand", hex: "#e2b993" }, { name: "Honey", hex: "#cf9d70" },
    { name: "Caramel", hex: "#b67e52" }, { name: "Amber", hex: "#9a6239" },
    { name: "Espresso", hex: "#6e4127" }, { name: "Ebony", hex: "#4a2a19" }
  ];
  const BLUSH = [
    { name: "Petal", hex: "#f2a7a8" }, { name: "Rosewood", hex: "#c86d72" },
    { name: "Apricot", hex: "#f0a07a" }, { name: "Berry", hex: "#a8445d" },
    { name: "Coral", hex: "#ec7f6d" }
  ];
  const BRONZE = [
    { name: "Sunkissed", hex: "#c88a5a" }, { name: "Terracotta", hex: "#a8613d" },
    { name: "Deep Bronze", hex: "#7c4527" }
  ];
  const CONTOUR = [
    { name: "Light Taupe", hex: "#a98a74" }, { name: "Medium Taupe", hex: "#86664f" },
    { name: "Deep Taupe", hex: "#5e4333" }
  ];
  const GLOW = [
    { name: "Champagne", hex: "#f1dcb6" }, { name: "Rose Gold", hex: "#e8b4a0" },
    { name: "Gilded", hex: "#d9b06a" }, { name: "Moonlight", hex: "#ece8f2" }
  ];
  const CORRECT = [
    { name: "Peach", hex: "#f4b28c" }, { name: "Green", hex: "#b9d3a6" },
    { name: "Lavender", hex: "#cdb8e4" }, { name: "Yellow", hex: "#f2dd8e" }
  ];
  const EYE = [
    { name: "Bare Silk", hex: "#e8cdb9" }, { name: "Bronze Dune", hex: "#a8703f" },
    { name: "Plum Velvet", hex: "#6c3a52" }, { name: "Midnight", hex: "#28304a" },
    { name: "Emerald", hex: "#2f6b55" }, { name: "Gold Leaf", hex: "#c9a25a" }
  ];
  const BROW = [
    { name: "Blonde", hex: "#a98b62" }, { name: "Taupe", hex: "#7d6550" },
    { name: "Soft Brown", hex: "#5d4330" }, { name: "Dark Brown", hex: "#3d2a1e" },
    { name: "Soft Black", hex: "#222" }
  ];
  const LIP = [
    { name: "Nude Silk", hex: "#c98d7c" }, { name: "Rose Petal", hex: "#c46a78" },
    { name: "Classic Red", hex: "#b3112e" }, { name: "Berry Noir", hex: "#6d1d34" },
    { name: "Mauve", hex: "#a2616f" }, { name: "Brick", hex: "#9a3b2c" }
  ];
  const LINER = [
    { name: "Noir", hex: "#141414" }, { name: "Espresso", hex: "#3a2419" },
    { name: "Navy", hex: "#1f2b4d" }, { name: "Forest", hex: "#24463a" }
  ];
  const GLOSS = [
    { name: "Crystal", hex: "#f3dede" }, { name: "Pink Pearl", hex: "#e9a2b4" },
    { name: "Peach Glaze", hex: "#eeac8f" }, { name: "Cherry", hex: "#c22a46" }
  ];
  const POWDER = [
    { name: "Translucent", hex: "#f3ece6" }, { name: "Light", hex: "#ead0b6" },
    { name: "Medium", hex: "#cfa27b" }, { name: "Deep", hex: "#8d5d3c" }
  ];

  window.CATEGORIES = [
    { id: "face", name: "Face & Base", blurb: "Prime, perfect and set a flawless canvas." },
    { id: "cheeks", name: "Cheeks & Sculpting", blurb: "Warmth, dimension and lit-from-within glow." },
    { id: "eyes", name: "Eyes", blurb: "From soft definition to full drama." },
    { id: "brows", name: "Brows", blurb: "Shape, fill and hold, hair by hair." },
    { id: "lips", name: "Lips", blurb: "Care, colour and shine in every finish." },
    { id: "extras", name: "Extras, Prep & Removal", blurb: "Multi-taskers, body glow and gentle cleansing." },
    { id: "tools", name: "Tools & Accessories", blurb: "Professional tools for a flawless finish." }
  ];

  window.PRODUCTS = [
    /* ---------------- FACE & BASE ---------------- */
    { id: "face-primer", cat: "face", name: "Second Skin Face Primer", art: "bottle", color: "#f3e1d6", price: 145,
      tagline: "Hydrating, gripping, blurring or pore-filling", badge: "Bestseller",
      desc: "A weightless primer that preps skin for makeup and helps it last all day. Choose the formula that suits your skin.",
      variantLabel: "Formula", variants: ["Hydrating", "Gripping", "Blurring", "Pore-Filling"] },
    { id: "color-corrector", cat: "face", name: "Perfect Balance Colour Corrector", art: "stick", color: "#f4b28c", price: 95,
      tagline: "Peach, green, lavender or yellow for discolouration",
      desc: "Creamy correctors that neutralise dark circles, redness, sallowness and dullness before foundation.",
      shades: CORRECT },
    { id: "foundation", cat: "face", name: "Silk Veil Foundation", art: "bottle", color: "#e2b993", price: 185, badge: "Signature",
      tagline: "Liquid, cream, stick, serum or powder",
      desc: "Buildable, breathable coverage in five textures and an inclusive shade range. Skin-like finish that lasts 24 hours.",
      variantLabel: "Formula", variants: ["Liquid", "Cream", "Stick", "Serum", "Powder"], shades: SKIN },
    { id: "skin-tint", cat: "face", name: "Glow Tint BB / CC Cream SPF 30", art: "tube", color: "#e7c09d", price: 135,
      tagline: "Sheer-to-light coverage with SPF",
      desc: "A skincare-makeup hybrid that evens tone, hydrates and protects with broad-spectrum SPF 30.",
      variantLabel: "Type", variants: ["Skin Tint", "BB Cream", "CC Cream"], shades: SKIN.slice(0, 6) },
    { id: "concealer", cat: "face", name: "Bright Eyes Concealer", art: "wand", color: "#efd0b5", price: 110,
      tagline: "Brightening under-eye or spot coverage",
      desc: "Creaseless, full-coverage concealer that brightens the under-eye and hides spots without caking.",
      variantLabel: "Use", variants: ["Brightening Under-Eye", "Spot Coverage"], shades: SKIN },
    { id: "setting-powder", cat: "face", name: "Airbrush Setting Powder", art: "jar", color: "#f3ece6", price: 140,
      tagline: "Loose or pressed, translucent or tinted",
      desc: "Ultra-fine milled powder that sets makeup, controls shine and softens the look of pores.",
      variantLabel: "Format", variants: ["Loose", "Pressed"], shades: POWDER },
    { id: "setting-spray", cat: "face", name: "Lock & Glow Setting Spray", art: "spray", color: "#e8eef2", price: 120,
      tagline: "Matte, natural or waterproof for humidity and long wear",
      desc: "A fine mist that melts powders into skin and locks makeup in place through heat and humidity.",
      variantLabel: "Finish", variants: ["Matte", "Natural", "Waterproof"] },

    /* ---------------- CHEEKS & SCULPTING ---------------- */
    { id: "blush", cat: "cheeks", name: "Flush of Colour Blush", art: "compact", color: "#f2a7a8", price: 125, badge: "New",
      tagline: "Powder, cream, liquid, stick or multi-use tint",
      desc: "Silky, blendable colour that gives a natural, healthy flush. Choose your favourite texture.",
      variantLabel: "Texture", variants: ["Powder", "Cream", "Liquid", "Stick", "Multi-Use Tint"], shades: BLUSH },
    { id: "bronzer", cat: "cheeks", name: "Sun Ritual Bronzer", art: "compact", color: "#c88a5a", price: 135,
      tagline: "Matte or shimmer, liquid, cream or powder",
      desc: "Sun-warmed colour for a believable, glowing tan all year round.",
      variantLabel: "Finish & Texture", variants: ["Matte Powder", "Shimmer Powder", "Cream", "Liquid"], shades: BRONZE },
    { id: "contour", cat: "cheeks", name: "Sculpt Contour", art: "stick", color: "#86664f", price: 125,
      tagline: "Cool-toned shadow stick, cream or powder",
      desc: "Cool-toned shades that mimic natural shadow for soft, sculpted definition.",
      variantLabel: "Format", variants: ["Shadow Stick", "Cream", "Powder"], shades: CONTOUR },
    { id: "highlighter", cat: "cheeks", name: "Liquid Light Highlighter", art: "compact", color: "#f1dcb6", price: 130, badge: "Bestseller",
      tagline: "Powder, liquid, balm or stick",
      desc: "Light-reflecting pearls for a lit-from-within glow, from subtle sheen to blinding.",
      variantLabel: "Texture", variants: ["Powder", "Liquid", "Balm", "Stick"], shades: GLOW },

    /* ---------------- EYES ---------------- */
    { id: "eye-primer", cat: "eyes", name: "Eyeshadow Primer Base", art: "wand", color: "#ead3c0", price: 85,
      tagline: "Crease-proof base for vivid, lasting colour",
      desc: "Smooths lids, boosts colour payoff and stops shadow creasing for up to 16 hours." },
    { id: "eyeshadow", cat: "eyes", name: "Velvet Gaze Eyeshadow", art: "palette", color: "#a8703f", price: 95, badge: "Signature",
      tagline: "Singles, quads, palettes, cream shadows, pigments and glitters",
      desc: "Buttery, highly pigmented shadows in mattes, satins and metallics. Build your perfect wardrobe.",
      variantLabel: "Format", variants: ["Single", "Quad", "Palette (12 shades)", "Cream Shadow", "Loose Pigment", "Glitter"],
      variantPrices: { "Quad": 165, "Palette (12 shades)": 265, "Cream Shadow": 105, "Loose Pigment": 95, "Glitter": 90 },
      shades: EYE },
    { id: "eyeliner", cat: "eyes", name: "Precision Eyeliner", art: "pencil", color: "#141414", price: 90,
      tagline: "Liquid, gel pot, felt-tip pen, kohl/kajal or retractable pencil",
      desc: "Intense, smudge-proof definition in the format you love, from razor-sharp wings to smoky kohl.",
      variantLabel: "Format", variants: ["Liquid", "Gel Pot", "Felt-Tip Pen", "Kohl / Kajal Pencil", "Retractable Pencil"], shades: LINER },
    { id: "mascara", cat: "eyes", name: "Lash Couture Mascara", art: "mascara", color: "#1a1a1a", price: 115, badge: "Bestseller",
      tagline: "Lengthening, volumising, tubing or waterproof",
      desc: "Clump-free, feathery lashes that hold their curl all day.",
      variantLabel: "Effect", variants: ["Lengthening", "Volumising", "Tubing", "Waterproof"] },
    { id: "false-lashes", cat: "eyes", name: "Flutter False Lashes & Glue", art: "lashes", color: "#1a1a1a", price: 75,
      tagline: "Strip lashes, individual clusters or magnetic lashes",
      desc: "Featherlight, reusable lashes with a clear, latex-free lash glue included.",
      variantLabel: "Style", variants: ["Strip Lashes", "Individual Clusters", "Magnetic Lashes", "Lash Glue Only"],
      variantPrices: { "Magnetic Lashes": 110, "Lash Glue Only": 40 } },

    /* ---------------- BROWS ---------------- */
    { id: "brow-pencil", cat: "brows", name: "Defined Brow Pencil", art: "pencil", color: "#5d4330", price: 85,
      tagline: "Micro-tip, angled or sharpenable",
      desc: "Draw hair-like strokes and fill sparse areas with a natural, long-wearing finish.",
      variantLabel: "Tip", variants: ["Micro-Tip", "Angled", "Sharpenable"], shades: BROW },
    { id: "brow-gel", cat: "brows", name: "Lift & Hold Brow Gel", art: "mascara", color: "#7d6550", price: 80,
      tagline: "Gel, wax or soap: clear or tinted hold",
      desc: "Brush up, shape and set brows that stay put all day.",
      variantLabel: "Type", variants: ["Clear Gel", "Tinted Gel", "Brow Wax", "Brow Soap"],
      shades: [{ name: "Clear", hex: "#ece6df" }].concat(BROW) },
    { id: "brow-pomade", cat: "brows", name: "Brow Pomade, Powder & Tint", art: "jar", color: "#3d2a1e", price: 95,
      tagline: "Sculpt, fill and tint",
      desc: "Buildable colour for bold, defined or soft, powdery brows.",
      variantLabel: "Format", variants: ["Pomade", "Powder", "Tint"], shades: BROW },

    /* ---------------- LIPS ---------------- */
    { id: "lip-balm", cat: "lips", name: "Velvet Care Lip Balm & Mask", art: "jar", color: "#f2c3c6", price: 70,
      tagline: "Hydrating prep and care",
      desc: "Nourishing shea and hyaluronic care for soft, smooth lips day and night.",
      variantLabel: "Type", variants: ["Lip Balm", "Overnight Lip Mask"] },
    { id: "lip-liner", cat: "lips", name: "Contour Lip Liner", art: "pencil", color: "#c46a78", price: 75,
      tagline: "Creamy, long-wearing definition",
      desc: "Shape, define and prevent feathering with a creamy, waterproof pencil.", shades: LIP },
    { id: "lipstick", cat: "lips", name: "Couture Lipstick", art: "lipstick", color: "#b3112e", price: 125, badge: "Signature",
      tagline: "Bullet, matte, satin, liquid or crayon",
      desc: "Rich, comfortable colour with one-swipe payoff in the finish you love.",
      variantLabel: "Finish", variants: ["Bullet", "Matte", "Satin", "Liquid", "Crayon"], shades: LIP },
    { id: "lip-gloss", cat: "lips", name: "Glass Shine Gloss & Plumper", art: "tube-wand", color: "#e9a2b4", price: 95,
      tagline: "High-shine glosses and plumpers",
      desc: "Non-sticky, mirror shine. The plumper adds a gentle tingle for fuller-looking lips.",
      variantLabel: "Type", variants: ["Lip Gloss", "Lip Plumper"], shades: GLOSS },
    { id: "lip-oil", cat: "lips", name: "Rose Elixir Lip Oil, Tint & Stain", art: "tube-wand", color: "#d46c80", price: 90, badge: "New",
      tagline: "Oil, tint or stain",
      desc: "Sheer, juicy colour that cares for lips. Stains last through coffee and kisses.",
      variantLabel: "Type", variants: ["Lip Oil", "Lip Tint", "Lip Stain"], shades: GLOSS },

    /* ---------------- EXTRAS, PREP & REMOVAL ---------------- */
    { id: "multi-stick", cat: "extras", name: "All-Over Multi-Use Stick", art: "stick", color: "#ec7f6d", price: 115,
      tagline: "Lip-and-cheek or face-and-eye",
      desc: "One creamy stick, endless looks. Swipe on lips, cheeks or eyes for a monochrome finish.",
      variantLabel: "Use", variants: ["Lip & Cheek", "Face & Eye"], shades: BLUSH },
    { id: "body-makeup", cat: "extras", name: "Gilded Body Glow", art: "bottle", color: "#d9a26a", price: 160,
      tagline: "Body bronzer, shimmer oil or leg/body tint",
      desc: "Transfer-resistant body makeup for sculpted, radiant skin from shoulders to legs.",
      variantLabel: "Type", variants: ["Body Bronzer", "Shimmer Oil", "Leg & Body Tint"], shades: BRONZE },
    { id: "makeup-remover", cat: "extras", name: "Pure Melt Makeup Remover", art: "bottle", color: "#eef2ee", price: 85,
      tagline: "Micellar water, cleansing balm, oil cleanser or remover pads",
      desc: "Gently dissolves even waterproof makeup without stripping skin.",
      variantLabel: "Type", variants: ["Micellar Water", "Cleansing Balm", "Oil Cleanser", "Remover Pads"] },

    /* ---------------- TOOLS & ACCESSORIES ---------------- */
    { id: "brushes", cat: "tools", name: "Artistry Brush Collection", art: "brush", color: "#c9a25a", price: 65, badge: "Bestseller",
      tagline: "Every brush for face, eyes and brows",
      desc: "Ultra-soft, cruelty-free synthetic bristles with weighted gold handles. Buy singles or the full set.",
      variantLabel: "Brush", variants: ["Foundation", "Concealer", "Powder", "Blush", "Contour", "Eyeshadow", "Angled Liner / Brow", "Spoolie", "Fan", "Full Set (9 brushes)"],
      variantPrices: { "Spoolie": 30, "Full Set (9 brushes)": 450 } },
    { id: "sponges", cat: "tools", name: "Cloud Blend Sponges & Puffs", art: "sponge", color: "#f2a7a8", price: 55,
      tagline: "Damp blending sponge or velour powder puff",
      desc: "Latex-free sponges for a seamless, airbrushed finish and plush puffs for baking and setting.",
      variantLabel: "Type", variants: ["Blending Sponge", "Velour Powder Puff", "Duo Set"], variantPrices: { "Duo Set": 90 } },
    { id: "lash-tools", cat: "tools", name: "Lash Curler & Applicator", art: "curler", color: "#c9a25a", price: 70,
      tagline: "Eyelash curler and lash applicator / tweezers",
      desc: "A curler shaped for every eye and precision tweezers for perfect lash placement.",
      variantLabel: "Tool", variants: ["Eyelash Curler", "Lash Applicator / Tweezers", "Duo Set"], variantPrices: { "Duo Set": 115 } },
    { id: "accessories", cat: "tools", name: "Beauty Essentials", art: "bag", color: "#e9d6cf", price: 35,
      tagline: "Pencil sharpener, brush cleaner and makeup bag / organiser",
      desc: "Finishing touches to keep your collection clean, sharp and beautifully organised.",
      variantLabel: "Item", variants: ["Pencil Sharpener", "Brush Cleaner", "Makeup Bag", "Organiser"],
      variantPrices: { "Brush Cleaner": 60, "Makeup Bag": 140, "Organiser": 195 } }
  ];

  /* the whole-store switch in config.js; prices above are kept for later */
  if (window.STORE.comingSoon) window.PRODUCTS.forEach((p) => { p.soon = true; });
})();
