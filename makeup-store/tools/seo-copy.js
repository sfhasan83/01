/*
 * Search copy for the static product and category pages (used by tools/build-pages.js).
 * Keywords come from OpenSEO research for the UAE, Dec 2026: shoppers search by
 * product type ("concealer", "lip gloss", "makeup brushes"), rarely by "luxury" or
 * "cruelty-free". Each page leads with its product-type term and mentions UAE delivery.
 *   title: <title> tag (keep under ~62 characters)
 *   about: paragraphs shown under the product, in an "About" section
 */
const DELIVERY = "Delivered across the UAE, including Dubai, Abu Dhabi and Sharjah, with free standard delivery on orders over AED 1,000, next-day express and cash on delivery.";

module.exports = {
  delivery: DELIVERY,

  categories: {
    skincare: { title: "Skincare: Cleansers, Serums & Moisturisers | Silkara UAE", intro: "Skincare from first cleanse to night cream: gentle face washes, toners, vitamin C and retinol serums, masks, eye creams and moisturisers for every skin type." },
    hair: { title: "Hair Care: Rosemary Mint Shampoo & Oils | Silkara UAE", intro: "Hair care with rosemary and mint: shampoo, conditioner, hair mask and scalp oil, plus a root cover-up powder and a gel stick for sleek styles." },
    body: { title: "Body Care: Body Butter, Scrubs & Hand Cream | Silkara", intro: "Body care for soft skin all over: body wash, scrubs, body butter, body milk, hand cream and after-sun lotion." },
    personal: { title: "Personal Care: Mists & Essential Oils | Silkara UAE", intro: "Everyday personal care: calming and energising mists, essential oils and carrier oils, and gentle cleansers." },
    tanning: { title: "Self-Tanning Mousse, Drops & Water | Silkara UAE", intro: "Self-tanning mousse, drops and water for a natural-looking glow, with a velvety mitt for an even finish. Self-tanners contain no sunscreen and do not protect against sunburn." },
    mens: { title: "Beard Oil, Shaving Gel & Men's Grooming | Silkara UAE", intro: "Grooming for men: shaving gel and lotion, cooling after shave, and beard oil, balm, wash, comb and brush." },
    face: {
      title: "Foundation, Concealer & Primer in the UAE | Silkara",
      intro: "Build a flawless base with Silkara face makeup: a breathable foundation in five textures and eight shades, a creaseless concealer, face primers for every skin type, colour correctors, a BB and CC cream with SPF 30, setting powder and a setting spray made for UAE heat and humidity."
    },
    cheeks: {
      title: "Blush, Bronzer, Contour & Highlighter UAE | Silkara",
      intro: "Add warmth and dimension with Silkara cheek makeup: blush in powder, cream, liquid and stick, a sun-warmed bronzer, a cool-toned contour for soft sculpting and a light-reflecting highlighter, from subtle sheen to full glow."
    },
    eyes: {
      title: "Mascara, Eyeliner & Eyeshadow Palettes UAE | Silkara",
      intro: "Define your eyes with Silkara eye makeup: clump-free mascara including a waterproof formula, smudge-proof eyeliner from liquid wings to kohl, highly pigmented eyeshadow singles and palettes, a crease-proof eye primer and featherlight false lashes with glue."
    },
    brows: {
      title: "Eyebrow Pencil, Brow Gel & Pomade in UAE | Silkara",
      intro: "Shape, fill and set your brows with Silkara: a fine eyebrow pencil for hair-like strokes, a clear or tinted brow gel that holds all day, and a brow pomade, powder and tint for anything from soft to sculpted."
    },
    lips: {
      title: "Lipstick, Lip Gloss, Lip Liner & Lip Balm UAE | Silkara",
      intro: "Find your shade in Silkara lip makeup: comfortable lipstick in matte, satin, liquid and bullet finishes, non-sticky lip gloss and plumper, a waterproof lip liner, a nourishing lip balm and lip oils, tints and stains."
    },
    extras: {
      title: "Makeup Remover, Body Shimmer & Multi-Sticks UAE | Silkara",
      intro: "The finishing touches: a gentle makeup remover that dissolves even waterproof makeup, transfer-resistant body shimmer and body bronzer, and a creamy multi-use stick for lips, cheeks and eyes."
    },
    tools: {
      title: "Makeup Brushes, Sponges & Makeup Bags in UAE | Silkara",
      intro: "Professional makeup tools: a soft synthetic makeup brush set or single brushes, latex-free blending sponges and powder puffs, an eyelash curler, and a makeup bag, organiser, sharpener and brush cleaner to keep your collection in order."
    }
  },

  products: {
    "face-primer": {
      title: "Face Primer: Hydrating, Blurring & Gripping | Silkara UAE",
      about: ["Second Skin is a weightless face primer in four formulas, so you can match it to your skin: Hydrating for dry skin, Gripping to make foundation last, Blurring to soften texture and Pore-Filling for a smooth, even base.", "Apply a thin layer after skincare and before foundation. In the UAE's heat, a gripping or pore-filling primer helps makeup stay in place for longer."]
    },
    "color-corrector": {
      title: "Colour Corrector for Dark Circles & Redness | Silkara UAE",
      about: ["A creamy colour corrector in four shades. Peach cancels dark circles on light to medium skin, green neutralises redness, lavender brightens sallowness and yellow evens out dullness and mild discolouration.", "Tap a little onto the area with a fingertip or small brush, blend the edges, then apply foundation or concealer on top."]
    },
    foundation: {
      title: "Silk Veil Foundation: Liquid, Cream & Powder | Silkara UAE",
      about: ["Silk Veil is a buildable, breathable foundation with a skin-like finish that lasts up to 24 hours. Choose liquid foundation, cream, stick, serum or powder, in eight shades from Porcelain to Ebony.", "Start with a thin layer and build where you need more coverage. For long, hot days in the UAE, set with Airbrush Setting Powder and Lock & Glow Setting Spray."]
    },
    "skin-tint": {
      title: "BB Cream, CC Cream & Skin Tint SPF 30 | Silkara UAE",
      about: ["A sheer-to-light skin tint, BB cream or CC cream with broad-spectrum SPF 30. It evens skin tone and hydrates while protecting from the sun: an easy everyday base for UAE weather.", "Smooth on with fingertips as the last step of your morning skincare. Reapply sunscreen through the day when you're outdoors."]
    },
    concealer: {
      title: "Full-Coverage Concealer for Under-Eyes & Spots | Silkara UAE",
      about: ["Bright Eyes is a creaseless, full-coverage concealer in eight shades. Choose Brightening Under-Eye to lift dark circles, or Spot Coverage to hide blemishes and redness without caking.", "Dot it on where needed, tap to blend, and set lightly with powder so it stays smooth all day."]
    },
    "setting-powder": {
      title: "Setting Powder, Loose or Pressed | Silkara UAE",
      about: ["An ultra-fine setting powder that locks foundation and concealer in place, controls shine and softens the look of pores. Choose loose powder for baking and setting, or pressed powder for touch-ups on the go.", "Press it on with a velour puff or sweep it over with a fluffy brush. It's a good match for oily skin and humid days."]
    },
    "setting-spray": {
      title: "Makeup Setting Spray: Matte, Natural & Waterproof | Silkara UAE",
      about: ["Lock & Glow is a fine-mist makeup setting spray that melts powders into skin and keeps makeup in place through heat and humidity. Choose a matte, natural or waterproof finish.", "Mist over your face from arm's length as the last step of your makeup, and again during the day to refresh."]
    },
    blush: {
      title: "Blush in Powder, Cream & Liquid | Silkara UAE",
      about: ["Flush of Colour is a silky, blendable blush in five textures: powder, cream blush, liquid blush, stick and a multi-use tint. Five shades, from soft Petal to deep Berry, give a natural, healthy flush.", "Smile and blend onto the apples of your cheeks, sweeping up towards the temples. Build slowly for more colour."]
    },
    bronzer: {
      title: "Bronzer: Matte, Shimmer, Cream & Liquid | Silkara UAE",
      about: ["Sun Ritual bronzer adds sun-warmed colour for a believable, glowing tan all year round. Choose matte or shimmer powder, cream or liquid, in three shades from Sunkissed to Deep Bronze.", "Sweep it where the sun naturally hits: forehead, cheekbones and jawline."]
    },
    contour: {
      title: "Contour Stick, Cream & Powder | Silkara UAE",
      about: ["Sculpt Contour comes in cool-toned shades that mimic natural shadow, for soft, sculpted definition. Choose a shadow stick, cream or powder in Light, Medium or Deep Taupe.", "Apply under the cheekbones, along the jaw and at the sides of the nose, then blend well for a natural finish."]
    },
    highlighter: {
      title: "Highlighter in Powder, Liquid & Stick | Silkara UAE",
      about: ["Liquid Light highlighter uses light-reflecting pearls for a lit-from-within glow, from a subtle sheen to a bold shine. Choose powder, liquid, balm or stick in Champagne, Rose Gold, Gilded or Moonlight.", "Apply to the high points of the face: cheekbones, brow bone, the bridge of the nose and the cupid's bow."]
    },
    "eye-primer": {
      title: "Eye Primer & Eyeshadow Base | Silkara UAE",
      about: ["An eye primer that smooths lids, boosts colour payoff and stops eyeshadow creasing for up to 16 hours, which helps on hot UAE days.", "Tap a thin layer over clean lids, let it set for a few seconds, then apply your eyeshadow."]
    },
    eyeshadow: {
      title: "Eyeshadow Palettes, Singles & Glitters | Silkara UAE",
      about: ["Velvet Gaze eyeshadow is buttery and highly pigmented, in mattes, satins and metallics. Build your own wardrobe with singles and quads, or choose a 12-shade eyeshadow palette, cream shadows, loose pigments or glitters.", "Use a matte shade in the crease, a shimmer on the lid and a deeper shade at the outer corner for an easy, defined look."]
    },
    eyeliner: {
      title: "Eyeliner: Liquid, Gel, Kohl & Kajal Pencil | Silkara UAE",
      about: ["Precision eyeliner gives intense, smudge-proof definition in five formats: liquid eyeliner, gel pot, felt-tip pen, kohl and kajal pencil, or retractable pencil. Draw a razor-sharp wing or a soft, smoky line.", "For a classic Gulf-inspired look, line the waterline with kohl and smudge it slightly along the lash line."]
    },
    mascara: {
      title: "Mascara: Volumising, Lengthening & Waterproof | Silkara UAE",
      about: ["Lash Couture mascara gives clump-free, feathery lashes that hold their curl all day. Choose lengthening, volumising, tubing or waterproof mascara.", "Wiggle the brush from root to tip and add a second coat while the first is still wet. Remove with Pure Melt Makeup Remover."]
    },
    "false-lashes": {
      title: "False Eyelashes, Magnetic Lashes & Lash Glue | Silkara UAE",
      about: ["Featherlight, reusable false eyelashes: strip lashes, individual clusters or magnetic lashes, with a clear, latex-free eyelash glue included. You can also buy the lash glue on its own.", "Trim strip lashes to fit your eye, apply a thin line of glue, wait a few seconds until tacky, then press on close to your natural lashes."]
    },
    "brow-pencil": {
      title: "Eyebrow Pencil: Micro-Tip, Angled & Sharpenable | Silkara UAE",
      about: ["The Defined Brow Pencil draws hair-like strokes and fills sparse areas with a natural, long-wearing finish. Choose a micro-tip, angled or sharpenable eyebrow pencil.", "Use light, upward strokes in the direction of hair growth, then brush through with a spoolie to soften."]
    },
    "brow-gel": {
      title: "Eyebrow Gel, Brow Wax & Brow Soap | Silkara UAE",
      about: ["Lift & Hold brow gel brushes up, shapes and sets brows that stay put all day. Choose clear or tinted eyebrow gel, brow wax or brow soap for a fluffy, laminated look.", "Brush brows upwards and outwards, then press the hairs into place."]
    },
    "brow-pomade": {
      title: "Brow Pomade, Brow Powder & Brow Tint | Silkara UAE",
      about: ["Buildable brow colour for bold, defined or soft, powdery brows. Choose a brow pomade for sculpted definition, a brow powder for a soft fill, or a tint for longer-lasting colour.", "Apply with an angled brush, starting lighter at the front of the brow and building towards the tail."]
    },
    "lip-balm": {
      title: "Lip Balm & Overnight Lip Mask | Silkara UAE",
      about: ["Velvet Care is a nourishing lip balm and overnight lip mask with shea and hyaluronic care, for soft, smooth lips day and night, even in dry, air-conditioned rooms.", "Use the balm under lipstick as a smooth base, and apply the mask generously before bed."]
    },
    "lip-liner": {
      title: "Waterproof Lip Liner Pencil | Silkara UAE",
      about: ["A creamy, waterproof lip liner that shapes, defines and stops lipstick from feathering. It comes in the same shades as Couture Lipstick, so you can match or go one shade deeper.", "Line the lips, then fill them in lightly with the liner to help your lipstick last longer."]
    },
    lipstick: {
      title: "Lipstick: Matte, Satin, Liquid & Nude Shades | Silkara UAE",
      about: ["Couture lipstick gives rich, comfortable colour with one-swipe payoff, from nude lipstick shades to a classic red. Choose bullet, matte, satin, liquid or crayon.", "For long-lasting lipstick, line first with Contour Lip Liner, apply, blot and apply a second layer."]
    },
    "lip-gloss": {
      title: "Lip Gloss & Lip Plumper | Silkara UAE",
      about: ["Glass Shine lip gloss gives a non-sticky, mirror shine. The lip plumper adds a gentle tingle for fuller-looking lips.", "Wear it alone for a glossy finish, or over lipstick to add shine."]
    },
    "lip-oil": {
      title: "Lip Oil, Lip Tint & Lip Stain | Silkara UAE",
      about: ["Rose Elixir gives sheer, juicy colour that cares for lips. Choose a lip oil for shine, a lip tint for a natural flush, or a lip stain that lasts through coffee and kisses.", "Apply straight from the wand and build up the colour as you like."]
    },
    "multi-stick": {
      title: "Multi-Use Stick for Lips, Cheeks & Eyes | Silkara UAE",
      about: ["One creamy multi-use stick, endless looks. Swipe it on lips, cheeks or eyes for a matching, monochrome finish. Choose Lip & Cheek or Face & Eye.", "Dab it on and blend with your fingertips. It's easy to carry for touch-ups during the day."]
    },
    "body-makeup": {
      title: "Body Shimmer, Body Bronzer & Leg Tint | Silkara UAE",
      about: ["Gilded Body Glow is transfer-resistant body makeup for sculpted, radiant skin from shoulders to legs. Choose a body bronzer, body shimmer oil or leg and body tint.", "Smooth it over clean, moisturised skin and let it dry before dressing."]
    },
    "makeup-remover": {
      title: "Makeup Remover: Micellar Water & Cleansing Balm | Silkara UAE",
      about: ["Pure Melt makeup remover gently dissolves even waterproof makeup without stripping the skin. Choose micellar water, a cleansing balm, an oil cleanser or ready-to-use remover pads.", "Massage over dry skin or sweep on with a cotton pad, then rinse and follow with your usual skincare."]
    },
    brushes: {
      title: "Makeup Brushes & Makeup Brush Set | Silkara UAE",
      about: ["Artistry makeup brushes have ultra-soft, cruelty-free synthetic bristles and weighted gold handles. Buy single brushes for foundation, concealer, powder, blush, contour, eyeshadow, liner and brows, or the full 9-piece makeup brush set.", "Wash brushes weekly with the Silkara brush cleaner to keep them soft and hygienic."]
    },
    sponges: {
      title: "Makeup Sponge & Velour Powder Puff | Silkara UAE",
      about: ["Latex-free makeup sponges for a seamless, airbrushed finish, and plush velour powder puffs for baking and setting. Buy them singly or as a duo set.", "Dampen the sponge and squeeze out the water before bouncing foundation or concealer onto the skin."]
    },
    "lash-tools": {
      title: "Eyelash Curler & Lash Applicator | Silkara UAE",
      about: ["An eyelash curler shaped to fit every eye and precision lash applicator tweezers for perfect false-lash placement. Buy them singly or as a duo set.", "Curl clean lashes before mascara, holding for a few seconds at the base."]
    },
    accessories: {
      title: "Makeup Bag, Organiser & Brush Cleaner | Silkara UAE",
      about: ["Beauty essentials to keep your collection clean, sharp and organised: a makeup bag, a makeup organiser, a brush cleaner and a pencil sharpener.", "The makeup bag fits your daily essentials. The organiser keeps your full collection tidy on your dressing table."]
    }
  }
};
