import json, html
B='https://rovimint.baatsllc.com/'
P=[
 dict(id='rv-snuffle-mat',slug='dog-snuffle-mat',cat='Pets',name='Dog Snuffle Mat',
  title='Dog Snuffle Mat for Slow Feeding and Enrichment | Rovimint',
  h1='Dog Snuffle Mat',
  sub='A washable fleece foraging mat that turns mealtime into a sniffing game.',
  desc='Dog snuffle mat for slow feeding and nose-work enrichment. Washable fleece, hides kibble or treats. Coming soon from Rovimint, shipped worldwide.',
  body=['Dogs love to use their nose. A snuffle mat taps into that instinct: you scatter kibble or small treats into the fleece strips, and your dog sniffs and forages to find every piece. It is a simple way to make mealtime last longer and to give a busy dog something calm and satisfying to do.',
        'Because each bite has to be found, a snuffle mat can help slow down dogs that gulp their food, and it gives indoor dogs a little mental exercise on rainy days.'],
  hl=['Fleece strips that hide kibble and treats','Helps slow down fast eaters','Nose-work enrichment for dogs of all ages','Machine washable fabric'],
  use=['Scatter a portion of your dog\'s meal or a few treats into the strips.','Let your dog sniff them out, and stay nearby while they use it.','Shake out crumbs and wash the mat regularly.'],
  faq=[('Is a snuffle mat good for fast eaters?','Yes. Dogs have to search for each piece of food, which naturally slows down how quickly they eat.'),('Can I wash it?','Yes. The mat is made to be machine washed. Full care instructions will come with the product.')],
  related=['rv-food-bags','rv-tracker-holder']),
 dict(id='rv-car-kit',slug='car-detailing-kit',cat='Car Care',name='Car Detailing Kit, 16 Pieces',
  title='Car Detailing Kit, 16 Pieces: Interior and Exterior | Rovimint',
  h1='Car Detailing Kit, 16 Pieces',
  sub='Microfiber towels, a wash mitt, detailing brushes and applicator pads in one zip bag.',
  desc='16-piece car detailing kit for interior and exterior: microfiber towels, wash mitt, detailing brushes and pads. No liquids. Coming soon, ships worldwide.',
  body=['Keeping a car clean is easier with the right tools in one place. This 16-piece car detailing kit brings together microfiber towels, a wash mitt, detailing brushes and applicator pads in a zip storage bag that fits in the trunk.',
        'The kit contains no liquids, so you can pair it with the car shampoo, wax or interior cleaner you already trust. It is a good starter kit for washing at home and for detailing the interior: vents, seams, cup holders and dashboards.'],
  hl=['Microfiber towels for washing, drying and buffing','Wash mitt for the exterior','Detailing brushes for vents, seams and wheels','Applicator pads for wax, polish and dressings','Zip storage bag; no liquids included'],
  use=['Wash the exterior with the mitt and your favorite car shampoo.','Dry with a clean microfiber towel.','Use the brushes and pads on the interior, trim and wheels.'],
  faq=[('Does the kit include cleaning products?','No. The kit is tools only, so you can use the cleaners you already have.'),('Is it good for interior detailing?','Yes. The detailing brushes and towels are made for vents, seams, dashboards and other tight spots inside the car.')],
  related=['rv-cable-kit','rv-tracker-holder']),
 dict(id='rv-card-binder',slug='trading-card-binder',cat='Hobbies',name='Trading Card Binder, 9-Pocket',
  title='9-Pocket Trading Card Binder with Side-Loading Pages | Rovimint',
  h1='Trading Card Binder, 9-Pocket',
  sub='A zip-around binder that keeps standard-size trading cards flat, sorted and protected.',
  desc='Zip-around 9-pocket trading card binder with side-loading pages for standard-size cards. Keep your collection flat and sorted. Coming soon, ships worldwide.',
  body=['A good binder makes a collection easy to browse and safe to carry. This zip-around trading card binder uses 9-pocket pages that load from the side, so cards are less likely to slip out when the binder is moved.',
        'It fits standard-size trading cards, making it a tidy home for sports cards, collectible card games and swaps with friends.'],
  hl=['9 pockets per page for standard-size cards','Side-loading pockets help keep cards in place','Zip-around closure for travel','Keeps cards flat and sorted'],
  use=['Slide each card in from the side of the pocket.','Group cards by set, team or rarity.','Zip the binder closed before carrying it.'],
  faq=[('What size cards does it fit?','Standard-size trading cards. Exact page and card counts will be listed when the product launches.'),('Why side-loading pockets?','Cards go in from the side, so they are less likely to fall out than with top-loading pockets.')],
  related=['rv-tracker-holder','rv-cable-kit']),
 dict(id='rv-tracker-holder',slug='airtag-holder',cat='Accessories',name='Tracker Holder for AirTag, 4-Pack',
  title='Tracker Holder for AirTag, 4-Pack: Keys, Bags, Luggage | Rovimint',
  h1='Tracker Holder for AirTag, 4-Pack',
  sub='Slim, scratch-resistant holders that clip an AirTag to keys, bags, luggage or a pet collar.',
  desc='Slim, scratch-resistant AirTag holder 4-pack for keys, bags, luggage and pet collars. AirTag not included. Coming soon from Rovimint, ships worldwide.',
  body=['An AirTag is only useful if it stays attached to the things you care about. These slim holders protect the tracker from scratches and clip it securely to keys, backpacks, suitcases or a pet collar.',
        'The 4-pack means you can tag several items at once, from your travel bag to your dog\'s collar.'],
  hl=['Pack of 4 holders','Slim, scratch-resistant design','Attach to keys, bags, luggage or a pet collar','AirTag not included'],
  use=['Place your AirTag in the holder.','Clip or loop it onto the item you want to track.','Check it is firmly closed before you travel.'],
  faq=[('Is an AirTag included?','No. The pack includes 4 holders only. AirTag is a trademark of Apple Inc.; this holder is not made by Apple.'),('Can I use it on a pet collar?','Yes, it is designed to attach to collars as well as keys and bags.')],
  related=['rv-snuffle-mat','rv-card-binder']),
 dict(id='rv-food-bags',slug='silicone-food-bags',cat='Kitchen',name='Reusable Silicone Food Bags, Set of 6',
  title='Reusable Silicone Food Bags, Set of 6 (3 Sizes) | Rovimint',
  h1='Reusable Silicone Food Bags, Set of 6',
  sub='Leak-resistant, food-grade silicone bags in three sizes for snacks, leftovers and meal prep.',
  desc='Set of 6 reusable silicone food bags in 3 sizes: leak-resistant, food-grade and dishwasher safe. For snacks, leftovers and meal prep. Coming soon.',
  body=['Reusable silicone food bags are an easy swap for single-use plastic. This set of 6 comes in three sizes, so there is a bag for a handful of snacks, a sandwich, or a portion of leftovers.',
        'The bags are made from food-grade silicone, resist leaks and go in the dishwasher when you are done.'],
  hl=['6 bags in 3 sizes','Food-grade silicone','Leak-resistant closure','Dishwasher safe and reusable'],
  use=['Fill with snacks, leftovers or prepped ingredients.','Seal the closure fully before storing.','Wash by hand or in the dishwasher and let dry open.'],
  faq=[('Are they dishwasher safe?','Yes. The bags can be washed in the dishwasher.'),('What can I store in them?','Snacks, sandwiches, leftovers and meal-prep portions. Full care and temperature guidance will come with the product.')],
  related=['rv-snuffle-mat','rv-cable-kit']),
 dict(id='rv-cable-kit',slug='cable-management-kit',cat='Home Office',name='Cable Management Kit',
  title='Cable Management Kit for Desk, TV and Nightstand | Rovimint',
  h1='Cable Management Kit',
  sub='Adhesive clips, reusable cable ties and a cord sleeve to tidy the cables behind your desk.',
  desc='Cable management kit with adhesive clips, reusable cable ties and a cord sleeve to tidy cables behind your desk, TV or nightstand. Coming soon.',
  body=['Tangled cables make any space feel messy. This cable management kit gives you three simple tools to fix it: adhesive clips to route cables along a desk or wall, reusable ties to bundle them, and a cord sleeve to hide a group of cables in one neat run.',
        'Use it behind a home office desk, a TV stand or a bedside table to keep chargers and power cords in their place.'],
  hl=['Adhesive cable clips','Reusable cable ties','Cord sleeve to bundle and hide cables','For desks, TVs and nightstands'],
  use=['Unplug devices and group cables by where they go.','Bundle them with the ties and slide them into the sleeve.','Stick clips to a clean, dry surface to route the cables.'],
  faq=[('Will the clips stick to any surface?','They work best on clean, smooth, dry surfaces. Surface guidance will come with the product.'),('Are the ties reusable?','Yes. The cable ties can be opened and reused.')],
  related=['rv-car-kit','rv-card-binder']),
]
byid={p['id']:p for p in P}
e=html.escape
CSS='''[hidden]{display:none!important}*{box-sizing:border-box}body{margin:0;background:#f8f9f5;color:#142d24;font:16px/1.65 Inter,ui-sans-serif,-apple-system,BlinkMacSystemFont,"Segoe UI",Arial,sans-serif;-webkit-font-smoothing:antialiased}a{color:inherit}:focus-visible{outline:3px solid #54b58b;outline-offset:3px}
.wrap{width:min(calc(100% - 48px),1180px);margin-inline:auto}.announce{background:#112f25;color:#e8f9ec;text-align:center;padding:9px 15px;font-size:11px;font-weight:650;letter-spacing:.13em;text-transform:uppercase}
header{background:#0d241c;color:#f5f8f1}header .wrap{min-height:74px;display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap}.brand{display:flex;align-items:center;gap:10px;text-decoration:none;font-size:26px;font-weight:800;letter-spacing:-.06em}.brand b{color:#a8e6cf}.brand svg{width:34px;height:34px;color:#a8e6cf}
nav.top{display:flex;gap:26px;flex-wrap:wrap;font-size:12px;font-weight:700;letter-spacing:.16em;text-transform:uppercase}nav.top a{color:#c9dcd1;text-decoration:none;white-space:nowrap}nav.top a:hover{color:#a8e6cf}
.crumbs{font-size:13px;color:#53685f;margin:26px 0 18px}.crumbs a{text-decoration:none}.crumbs a:hover{text-decoration:underline}
.prod{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:48px;align-items:start;padding-bottom:40px}
.media{aspect-ratio:1;border-radius:24px;background:#e4f5ea;display:grid;place-items:center;border:1px solid #d9e2dc}.media svg{width:42%;height:42%;color:#174938;opacity:.8}
.kicker{font-size:12px;font-weight:800;letter-spacing:.16em;text-transform:uppercase;color:#3d7a62}h1{font-size:clamp(32px,4.4vw,52px);line-height:1.06;letter-spacing:-.045em;margin:8px 0 12px}.sub{font-size:18px;color:#53685f;margin:0 0 18px}
.price{font-size:22px;font-weight:800;margin:0 0 16px}.badge{display:inline-block;background:#e9efe9;color:#53685f;border-radius:999px;padding:6px 14px;font-size:13px;font-weight:700;margin-bottom:16px}
.btns{display:flex;gap:10px;flex-wrap:wrap;margin:0 0 18px}.btn{display:inline-flex;align-items:center;justify-content:center;height:50px;padding:0 22px;border-radius:10px;border:1px solid #174938;background:#174938;color:#f8f9f5;font-weight:800;font-size:15px;text-decoration:none;cursor:pointer}.btn.outline{background:none;color:#174938}.btn[hidden]{display:none}
ul.hl{padding-left:20px;margin:0 0 18px}ul.hl li{margin:6px 0}.facts{display:grid;gap:8px;font-size:14px;color:#53685f;border-top:1px solid #d9e2dc;padding-top:16px}
section.more{max-width:820px;padding:10px 0 30px}section.more h2{font-size:26px;letter-spacing:-.03em;margin:28px 0 10px}section.more p{margin:0 0 14px}ol{padding-left:20px}
details{border-bottom:1px solid #d9e2dc;padding:14px 0}summary{font-weight:700;cursor:pointer}details p{color:#53685f;margin:8px 0 0}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:18px;padding-bottom:60px}.card{display:block;background:#fff;border:1px solid #d9e2dc;border-radius:18px;padding:20px;text-decoration:none}.card:hover{border-color:#174938}.card .k{font-size:11px;font-weight:800;letter-spacing:.14em;text-transform:uppercase;color:#3d7a62}.card h3{margin:6px 0;font-size:18px;line-height:1.25}.card p{margin:0;color:#53685f;font-size:14px}.card .s{display:inline-block;margin-top:10px;font-size:12px;font-weight:700;color:#53685f}
footer{background:#102c22;color:#e8f9ec;padding:28px 0;font-size:13px}footer .wrap{display:flex;justify-content:space-between;gap:16px;flex-wrap:wrap}footer a{margin-right:14px}
.toast{position:fixed;left:50%;bottom:24px;transform:translateX(-50%);background:#0d241c;color:#fff;padding:12px 18px;border-radius:10px;font-size:14px}
@media(max-width:820px){.prod{grid-template-columns:1fr;gap:24px}.media{max-width:420px}}'''
ICON='<svg xmlns="http://www.w3.org/2000/svg" style="display:none" aria-hidden="true"><defs><symbol id="logo" viewBox="0 0 40 40"><rect width="40" height="40" rx="11" fill="currentColor"/><path d="M11 29V10h10c5.7 0 9 3 9 7.5S27 25 21.8 25h-1l9.3 5.8h-7L16 25v4zm5-14v5.3h5c2.4 0 4-1 4-2.7S23.4 15 21 15z" fill="#0d241c"/></symbol><symbol id="box" viewBox="0 0 24 24"><path d="m3 7 9-4 9 4v10l-9 4-9-4zm0 0 9 4 9-4m-9 4v10m-4.5-16 9 4"/></symbol></defs></svg>'
def head(title,desc,url,ld):
    return f'''<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="theme-color" content="#0d241c"><title>{e(title)}</title><meta name="description" content="{e(desc)}"><meta name="robots" content="index, follow, max-image-preview:large"><link rel="canonical" href="{url}"><meta property="og:type" content="website"><meta property="og:site_name" content="Rovimint"><meta property="og:url" content="{url}"><meta property="og:title" content="{e(title)}"><meta property="og:description" content="{e(desc)}"><meta name="twitter:card" content="summary"><link rel="icon" href="../logo.svg" type="image/svg+xml">
<script type="application/ld+json">{json.dumps(ld,ensure_ascii=False,separators=(",",":"))}</script>
<link rel="stylesheet" href="style.css"></head><body>{ICON}
<div class="announce">Shipping worldwide &nbsp;·&nbsp; Prices in USD</div>
<header><div class="wrap"><a class="brand" href="../" aria-label="Rovimint home"><svg><use href="#logo"/></svg><span>rovimint<b>.</b></span></a><nav class="top" aria-label="Main navigation"><a href="../">Home</a><a href="./">Products</a><a href="../#about">Our story</a><a href="../#contact">Contact</a><a href="../checkout.html">Checkout</a></nav></div></header>
'''
FOOT='''<footer><div class="wrap"><span>© 2026 Baats LLC, trading as Rovimint.</span><span><a href="../shipping-policy.html">Shipping</a><a href="../refund-policy.html">Returns &amp; Refunds</a><a href="../terms-and-conditions.html">Terms</a><a href="../#contact">Contact</a></span></div></footer>
'''
def crumbs(items):
    return {"@type":"BreadcrumbList","itemListElement":[{"@type":"ListItem","position":i+1,"name":n,"item":u} for i,(n,u) in enumerate(items)]}
JS='''<script>
(function(){'use strict';var id=document.body.dataset.product,B='https://rovimint.baatsllc.com/';
function read(k,d){try{var v=JSON.parse(localStorage.getItem(k));return v==null?d:v}catch(e){return d}}function write(k,v){try{localStorage.setItem(k,JSON.stringify(v))}catch(e){}}
fetch('../index.html',{cache:'no-cache'}).then(function(r){return r.text()}).then(function(t){var el=new DOMParser().parseFromString(t,'text/html').getElementById('catalog-data'),list=[];try{list=JSON.parse(el.textContent)}catch(e){}
var p=(Array.isArray(list)?list:[]).filter(function(x){return x&&String(x.id)===id})[0];if(!p)return;var price=Number(p.price);
if(p.price!==''&&p.price!=null&&price>0){document.getElementById('price').textContent=new Intl.NumberFormat('en-US',{style:'currency',currency:'USD'}).format(price);document.getElementById('price').hidden=false;document.getElementById('soon').hidden=true;document.getElementById('add').hidden=false;document.getElementById('notify').hidden=true;
var s=document.createElement('script');s.type='application/ld+json';s.text=JSON.stringify({'@context':'https://schema.org','@type':'Product',name:p.name,sku:String(p.sku||p.id),description:p.description,brand:{'@type':'Brand',name:'Rovimint'},category:p.category,image:p.image?new URL(p.image,B).href:undefined,offers:{'@type':'Offer',url:location.href.split('#')[0],price:price.toFixed(2),priceCurrency:'USD',availability:'https://schema.org/'+(/out/i.test(p.availability||'')?'OutOfStock':'InStock'),itemCondition:'https://schema.org/NewCondition',seller:{'@id':B+'#organization'},hasMerchantReturnPolicy:{'@id':B+'#returnpolicy'}}});document.head.appendChild(s)}
if(p.amazonUrl&&/^https:\\/\\/([a-z0-9-]+\\.)*amazon\\.com\\//.test(p.amazonUrl)){var a=document.getElementById('amazon');a.href=p.amazonUrl;a.hidden=false}
}).catch(function(){});
document.getElementById('add').addEventListener('click',function(){var bag=read('rovimint-bag',[]),q=read('rovimint-qty',{});if(bag.indexOf(id)<0){bag.push(id);q[id]=1}else q[id]=Math.min(10,(parseInt(q[id])||1)+1);write('rovimint-bag',bag);write('rovimint-qty',q);var t=document.getElementById('toast');t.hidden=false;setTimeout(function(){t.hidden=true},2500)});
})();
</script>'''
def product(p):
    url=f'{B}products/{p["slug"]}.html'
    ld={"@context":"https://schema.org","@graph":[{"@type":"WebPage","@id":url+"#webpage","url":url,"name":p['title'],"description":p['desc'],"inLanguage":"en","isPartOf":{"@id":B+"#website"},"publisher":{"@id":B+"#organization"},"dateModified":"2026-12-16","breadcrumb":crumbs([("Home",B),("Products",B+"products/"),(p['name'],url)])}]}
    rel=''.join(f'<a class="card" href="{byid[r]["slug"]}.html"><span class="k">{e(byid[r]["cat"])}</span><h3>{e(byid[r]["name"])}</h3><p>{e(byid[r]["sub"])}</p><span class="s">Coming soon</span></a>' for r in p['related'])
    subject=f'Notify me: {p["name"]}'
    mail='mailto:ceo@baatsllc.com?subject='+subject.replace(' ','%20').replace(',','%2C').replace(':','%3A')
    return head(p['title'],p['desc'],url,ld).replace('<body>',f'<body data-product="{p["id"]}">')+f'''<main class="wrap">
<nav class="crumbs" aria-label="Breadcrumb"><a href="../">Home</a> / <a href="./">Products</a> / <span>{e(p["name"])}</span></nav>
<div class="prod"><div class="media" role="img" aria-label="Product photo coming soon"><svg fill="none" stroke="currentColor" stroke-width="1.2"><use href="#box"/></svg></div>
<div><div class="kicker">{e(p["cat"])}</div><h1>{e(p["h1"])}</h1><p class="sub">{e(p["sub"])}</p>
<p class="price" id="price" hidden></p><span class="badge" id="soon">Coming soon</span>
<div class="btns"><button class="btn" type="button" id="add" hidden>Add to cart</button><a class="btn" id="notify" href="{mail}">Email me when it launches</a><a class="btn outline" id="amazon" hidden target="_blank" rel="noopener noreferrer">Buy on Amazon</a><a class="btn outline" href="./">See all products</a></div>
<ul class="hl">{''.join(f"<li>{e(h)}</li>" for h in p["hl"])}</ul>
<div class="facts"><div>Ships worldwide. Prices in USD; any import duties are paid on delivery. <a href="../shipping-policy.html">Shipping information</a></div><div>30-day returns on eligible website orders. <a href="../refund-policy.html">Returns policy</a></div><div>SKU: {e(next(x for x in [p["id"]]) and SKU[p["id"]])}</div></div></div></div>
<section class="more"><h2>About the {e(p["name"].split(",")[0].lower() if not p["name"].startswith("Tracker") else "tracker holder")}</h2>{''.join(f"<p>{e(b)}</p>" for b in p["body"])}
<h2>How to use it</h2><ol>{''.join(f"<li>{e(u)}</li>" for u in p["use"])}</ol>
<h2>Questions</h2>{''.join(f"<details><summary>{e(q)}</summary><p>{e(a)}</p></details>" for q,a in p["faq"])}<details><summary>When will it be available?</summary><p>This product is part of Rovimint's first collection and is coming soon. Email us and we will let you know when it launches.</p></details></section>
<h2 style="font-size:26px;letter-spacing:-.03em">You may also like</h2><div class="grid">{rel}</div>
</main><div class="toast" id="toast" hidden role="status">Added to your cart. <a href="../checkout.html">Checkout</a></div>
'''+FOOT+'<script src="product.js" defer></script></body></html>\n'
SKU={'rv-snuffle-mat':'RV-PET-001','rv-car-kit':'RV-CAR-001','rv-card-binder':'RV-HOB-001','rv-tracker-holder':'RV-ACC-001','rv-food-bags':'RV-KIT-001','rv-cable-kit':'RV-OFF-001'}
for p in P:
    open(f'/home/claude/store/seo/products/{p["slug"]}.html','w').write(product(p))
# collection page
url=B+'products/'
title='Shop Everyday Essentials: Pet, Car, Kitchen and Home | Rovimint'
desc='Browse the Rovimint collection: dog snuffle mats, car detailing kits, card binders, AirTag holders, silicone food bags and cable organizers. Ships worldwide.'
ld={"@context":"https://schema.org","@graph":[{"@type":"CollectionPage","@id":url+"#webpage","url":url,"name":title,"description":desc,"inLanguage":"en","isPartOf":{"@id":B+"#website"},"publisher":{"@id":B+"#organization"},"dateModified":"2026-12-16","breadcrumb":crumbs([("Home",B),("Products",url)]),"mainEntity":{"@type":"ItemList","itemListElement":[{"@type":"ListItem","position":i+1,"url":f"{B}products/{p['slug']}.html","name":p['name']} for i,p in enumerate(P)]}}]}
cards=''.join(f'<a class="card" href="{p["slug"]}.html"><span class="k">{e(p["cat"])}</span><h3>{e(p["name"])}</h3><p>{e(p["sub"])}</p><span class="s">Coming soon</span></a>' for p in P)
page=head(title,desc,url,ld).replace('href="./">Products','href="./" aria-current="page">Products')+f'''<main class="wrap"><nav class="crumbs" aria-label="Breadcrumb"><a href="../">Home</a> / <span>Products</span></nav>
<div class="kicker">The Rovimint collection</div><h1>Everyday essentials, shipped worldwide</h1><p class="sub" style="max-width:720px">Useful, thoughtfully chosen products for pets, cars, hobbies, the kitchen and the home office. Our first collection is coming soon; open any product to learn more or to ask us to email you when it launches.</p>
<div class="grid" style="margin-top:26px">{cards}</div></main>
'''+FOOT+'</body></html>\n'
open('/home/claude/store/seo/products/index.html','w').write(page)
open('/home/claude/store/seo/products/style.css','w').write(CSS+'\n')
open('/home/claude/store/seo/products/product.js','w').write(JS.replace('<script>\n','').replace('\n</script>','\n'))
print('ok')
