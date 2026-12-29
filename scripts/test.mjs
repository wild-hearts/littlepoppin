// test.mjs. Regression suite for the Little Poppin shop.  Run: npm test
//
// No framework, no dependencies: this has to stay runnable in a year by whoever opens
// the repo next. Every check here exists because the thing it checks actually broke
// during development. This is a net under the specific holes we fell through, not a
// box-ticking exercise. If a check fails, read the message: it says what broke and why
// it matters, not just "expected true".
//
// Covers: catalogue integrity, Print Club rotation rules, personalisation rendering,
// Blob link TTLs, page/asset links, JSON-LD validity, price agreement between code and
// copy, and the cron endpoint's fail-closed auth.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(REPO);
process.env.STRIPE_SECRET_KEY ||= 'sk_test_dummy_for_tests';

let passed = 0;
const failures = [];
let currentGroup = '';

const group = (name) => { currentGroup = name; console.log(`\n${name}`); };
function check(what, ok, detail = '') {
  if (ok) { passed++; console.log(`  ✓ ${what}`); }
  else { failures.push(`${currentGroup} → ${what}${detail ? `\n      ${detail}` : ''}`); console.log(`  ✗ ${what}${detail ? `\n      ${detail}` : ''}`); }
}

const { DIGITAL_PRODUCTS, getDigital, isDeliverable, CUSTOM_PRODUCTS } = await import('../lib/products.js');
const { GENERATED_DIGITAL_PRODUCTS } = await import('../lib/digital-products.generated.js');
const { rotationOrder, picksForMonth, PRINT_CLUB } = await import('../lib/printclub.js');
const { MAX_TTL_MS } = await import('../lib/blob-link.js');
const personalise = await import('../lib/personalise.js');
const { FREE_PRINT } = await import('../lib/freeprint.js');

// ---------------------------------------------------------------------------
group('Catalogue');

const prints = Object.values(GENERATED_DIGITAL_PRODUCTS);
const withFile = prints.filter((p) => p.file && !p.items);
check(`${withFile.length} prints have a Blob file path`, withFile.length >= 93,
  'A rebuild that resets `file` to null silently blocks checkout on every print.');

// A product without a private file may exist in the catalogue (the photorealistic
// series are listed before their originals are uploaded), but it must be marked
// unavailable and must never get a buy button: not on prints.html, not on its own page.
const undeliverable = Object.values(DIGITAL_PRODUCTS).filter((p) => !isDeliverable(p));
const catalogue = JSON.parse(fs.readFileSync('data/prints.json', 'utf8'));
const availableBySku = Object.fromEntries(catalogue.prints.concat(catalogue.sets).map((p) => [p.sku, p.available]));
const printsHtml = fs.readFileSync('prints.html', 'utf8');
const leaks = undeliverable.filter((p) => {
  const page = p.items ? `set/${p.sku.replace(/^(set|bundle)-/, p.sku.startsWith('bundle') ? 'bundle-' : '')}.html` : `print/${p.sku.replace(/^print-/, '')}.html`;
  const own = fs.existsSync(page) ? fs.readFileSync(page, 'utf8') : '';
  return availableBySku[p.sku] !== false || printsHtml.includes(`data-sku="${p.sku}"`) || own.includes(`data-sku="${p.sku}"`);
});
check(`${undeliverable.length} products without a file are hidden from checkout (coming soon)`, leaks.length === 0,
  leaks.map((p) => p.sku).join(', '));

const setsMissingParts = Object.values(DIGITAL_PRODUCTS)
  .filter((p) => p.items)
  .filter((p) => p.items.some((sku) => !getDigital(sku)?.file));
check('every set/bundle has all its component files', setsMissingParts.length === 0,
  setsMissingParts.map((p) => p.sku).join(', '));

const dupPrices = Object.values(DIGITAL_PRODUCTS).filter((p) => typeof p.price !== 'number' || p.price <= 0);
check('every product has a positive price', dupPrices.length === 0, dupPrices.map((p) => p.sku).join(', '));

check('free welcome print exists and is deliverable',
  !!getDigital(FREE_PRINT.sku)?.file, `${FREE_PRINT.sku} has no file`);

// ---------------------------------------------------------------------------
group('Print Club rotation');

const rot = rotationOrder(DIGITAL_PRODUCTS);
check('rotation is non-empty', rot.length > 0);
check('rotation excludes printables (colouring books etc.)', !rot.some((s) => s.startsWith('extra-')),
  'Extras carry no `section`; without an explicit section check they group under "undefined" and get mailed as the month\'s print.');
check('rotation excludes sets and bundles',
  !rot.some((s) => s.startsWith('set-') || s.startsWith('bundle-')));
check('rotation excludes festive prints',
  !rot.some((s) => DIGITAL_PRODUCTS[s]?.section === 'festive'),
  'Festive is held back for December; a Christmas robin arriving in May reads as a bug.');

// Structural checks over the horizon: right count, no duplicate inside a month, only real
// prints, and festive strictly in December.
let rotationProblems = [];
const festivePool = Object.values(DIGITAL_PRODUCTS).filter((p) => !p.items && p.file && p.section === 'festive');
const seenOrdinary = new Map();
const seenFestive = new Map();
let ordinaryMonths = 0;
let decembers = 0;

// A finite catalogue must eventually cycle. What matters is that it uses EVERY print
// before reusing any. The rotation should exhaust the pool, not orbit a subset. So we
// assert uniqueness only up to capacity, and separately that capacity is actually reached.
const ordinaryCapacity = Math.floor(rot.length / PRINT_CLUB.printsPerMonth);
const festiveCapacity = Math.floor(festivePool.length / PRINT_CLUB.printsPerMonth);
// Enough months to send every ordinary print once (11 ordinary months a year), so the
// exhaustion check below scales with the catalogue instead of a fixed three years.
const HORIZON = Math.max(36, Math.ceil(ordinaryCapacity * 12 / 11) + 2);

for (let i = 0; i < HORIZON; i++) {
  const d = new Date(Date.UTC(2026, 7 + i, 1));
  const picks = picksForMonth(DIGITAL_PRODUCTS, d);
  const isDec = d.getUTCMonth() + 1 === 12;
  if (picks.length !== PRINT_CLUB.printsPerMonth) rotationProblems.push(`month ${i}: ${picks.length} picks`);
  if (new Set(picks).size !== picks.length) rotationProblems.push(`month ${i}: duplicate within the month`);
  for (const sku of picks) {
    const p = DIGITAL_PRODUCTS[sku];
    if (!p || !p.section || p.items) rotationProblems.push(`month ${i}: bad pick ${sku}`);
    if (isDec !== (p?.section === 'festive')) rotationProblems.push(`month ${i}: festive/December mismatch (${sku})`);
  }
  const bucket = isDec ? seenFestive : seenOrdinary;
  const withinCapacity = isDec ? decembers < festiveCapacity : ordinaryMonths < ordinaryCapacity;
  for (const sku of picks) {
    if (withinCapacity && bucket.has(sku)) {
      rotationProblems.push(`month ${i}: early repeat of ${sku} (first sent month ${bucket.get(sku)}). The pool should be exhausted first`);
    }
    bucket.set(sku, i);
  }
  if (isDec) decembers++; else ordinaryMonths++;
}
check(`${HORIZON} months of picks are well-formed and seasonal`, rotationProblems.length === 0,
  rotationProblems.slice(0, 5).join('\n      '));
check(`no print repeats before the catalogue is exhausted (~${ordinaryCapacity} months of unique picks)`,
  !rotationProblems.some((p) => p.includes('early repeat')));
check('the rotation uses the whole catalogue, not a subset',
  seenOrdinary.size >= Math.min(rot.length, ordinaryCapacity * PRINT_CLUB.printsPerMonth),
  `only ${seenOrdinary.size} distinct prints used across ${ordinaryMonths} ordinary months`);

const a = picksForMonth(DIGITAL_PRODUCTS, new Date(Date.UTC(2027, 2, 1)));
const b = picksForMonth(DIGITAL_PRODUCTS, new Date(Date.UTC(2027, 2, 28)));
check('a given month always resolves to the same prints', JSON.stringify(a) === JSON.stringify(b),
  'A retry after a partial send must re-send the same prints, not a different set.');

check('no picks before the club launch date',
  picksForMonth(DIGITAL_PRODUCTS, new Date(Date.UTC(2026, 0, 1))).length === 0);

// ---------------------------------------------------------------------------
group('Print Club pricing');

check('price is a positive whole number of cents',
  Number.isInteger(PRINT_CLUB.price) && PRINT_CLUB.price > 0);
const clubValue = PRINT_CLUB.printsPerMonth * 1200;
check(`membership gives more value than it costs ($${clubValue / 100} of prints for $${PRINT_CLUB.price / 100})`,
  clubValue > PRINT_CLUB.price,
  'At or below the price of the prints it contains there is no reason to subscribe.');

const clubHtml = fs.readFileSync('printclub.html', 'utf8');
check('printclub.html headline price matches the code',
  clubHtml.includes(`$${PRINT_CLUB.price / 100} <span>AUD / month</span>`),
  `lib says $${PRINT_CLUB.price / 100}`);
check('printclub.html structured data price matches the code',
  clubHtml.includes(`"price":"${(PRINT_CLUB.price / 100).toFixed(2)}"`));

// ---------------------------------------------------------------------------
group('Blob download links');

check('max TTL is within the platform limit', MAX_TTL_MS <= 7 * 24 * 3600e3,
  'Vercel Blob rejects validUntil more than 7 days out; delivery is wrapped in try/catch so an over-long TTL fails SILENTLY and the customer just never receives their file.');
check('free print TTL is within the max', FREE_PRINT.ttlMs <= MAX_TTL_MS);

const blobLinkSrc = fs.readFileSync('lib/blob-link.js', 'utf8');
check('presigning is clamped, not merely documented', /Math\.min\(\s*ttlMs\s*,\s*MAX_TTL_MS\s*\)/.test(blobLinkSrc));

const strayPresign = ['api', 'lib'].flatMap((d) =>
  fs.readdirSync(d).filter((f) => f.endsWith('.js')).map((f) => `${d}/${f}`))
  .filter((f) => f !== 'lib/blob-link.js')
  .filter((f) => fs.readFileSync(f, 'utf8').includes('issueSignedToken'));
check('all presigning goes through lib/blob-link.js', strayPresign.length === 0,
  `bypassing it re-opens the TTL bug: ${strayPresign.join(', ')}`);

// ---------------------------------------------------------------------------
group('Personalisation');

const parsed = personalise.parsePersonalisation({ name: '  Willow   Rose  ', line2: 'Born 3 March', line3: '' });
check('input is normalised', parsed.ok && parsed.data.name === 'Willow Rose', JSON.stringify(parsed));
check('a blank name is rejected', personalise.parsePersonalisation({ name: '   ' }).ok === false);
check('newlines cannot be injected into the print',
  personalise.parsePersonalisation({ name: 'A\nB' }).data.name === 'A B');
check('over-long input is truncated, not rejected',
  personalise.parsePersonalisation({ name: 'x'.repeat(200) }).data.name.length === personalise.LIMITS.name);

// The render checks need the high-res source art, which lives on Naomi's machine, not in the repo.
// Elsewhere (a cloud session, CI) they are skipped and say so, rather than crashing the whole suite.
const artPath = path.join(process.env.HOME || '', 'Downloads/LittlePoppin-Designs/collection-01/05-sleepy-moon-and-stars.png');
if (fs.existsSync(artPath)) {
  const art = fs.readFileSync(artPath);
  const font = fs.readFileSync('assets/fonts/CormorantGaramond.ttf');
  const pdf = await personalise.renderPersonalisedPdf(art, { name: 'Willow Rose', line2: 'Born 3rd March 2026', line3: '3.2kg' }, { regular: font });
  check('renders a PDF', pdf.length > 10000 && Buffer.from(pdf.slice(0, 5)).toString() === '%PDF-');

  const { PDFDocument } = await import('pdf-lib');
  const doc = await PDFDocument.load(pdf);
  check(`PDF has ${personalise.PAGE_SIZES.length} page sizes`, doc.getPageCount() === personalise.PAGE_SIZES.length);
  const sizes = doc.getPages().map((p) => `${(p.getWidth() / 72).toFixed(2)}x${(p.getHeight() / 72).toFixed(2)}`);
  check('page sizes are 8x10, A4 and 16x20', sizes.join(' ') === '8.00x10.00 8.27x11.69 16.00x20.00', sizes.join(' '));
} else {
  console.log(`  ~ PDF render checks skipped: source art not on this machine (${artPath})`);
}

// Glyph coverage: fontkit's subsetter silently drops glyphs from this variable font,
// which rendered "Willow Rose" as "llow o". A subset font produces a much smaller file.
const personaliseSrc = fs.readFileSync('lib/personalise.js', 'utf8');
check('font is embedded without subsetting', /subset:\s*false/.test(personaliseSrc),
  'subset:true silently drops most glyphs from the variable Cormorant. Verify by rendering, never by byte count.');

// ---------------------------------------------------------------------------
group('Cron endpoint auth');

const sendSrc = fs.readFileSync('api/printclub-send.js', 'utf8');
check('sender refuses to run without CRON_SECRET', /if\s*\(\s*!secret\s*\)/.test(sendSrc),
  '`if (secret && ...)` fails OPEN: with the env var unset the endpoint becomes a public trigger for a mass email.');

const sendMod = await import('../api/printclub-send.js');
const reviewMod = await import('../api/review-request.js');
const reviewSrc = fs.readFileSync('api/review-request.js', 'utf8');
check('review-request also fails closed without CRON_SECRET', /if\s*\(\s*!secret\s*\)/.test(reviewSrc),
  'It emails customers and spends Resend quota. An unset secret must disable it, not open it.');
const mkRes = () => { const r = {}; r.status = (c) => { r.code = c; return r; }; r.json = (b) => { r.body = b; return r; }; return r; };
delete process.env.CRON_SECRET;
let r1 = mkRes(); await sendMod.default({ headers: {}, query: {} }, r1);
check('unset secret → 503', r1.code === 503, `got ${r1.code}`);
let rr = mkRes(); await reviewMod.default({ headers: {}, query: {} }, rr);
check('review-request unset secret → 503', rr.code === 503, `got ${rr.code}`);
process.env.CRON_SECRET = 'unit-test-secret';
let r2 = mkRes(); await sendMod.default({ headers: {}, query: {} }, r2);
check('missing auth header → 401', r2.code === 401, `got ${r2.code}`);
let r3 = mkRes(); await sendMod.default({ headers: { authorization: 'Bearer wrong' }, query: {} }, r3);
check('wrong token → 401', r3.code === 401, `got ${r3.code}`);
delete process.env.CRON_SECRET;

// ---------------------------------------------------------------------------
group('Pages, assets and structured data');

const pages = [
  ...fs.readdirSync('.').filter((f) => f.endsWith('.html')),
  ...['print', 'set'].flatMap((d) => fs.existsSync(d) ? fs.readdirSync(d).map((f) => `${d}/${f}`) : []),
];
let broken = [];
let refCount = 0;
const seenRef = new Set();
for (const pg of pages) {
  const html = fs.readFileSync(pg, 'utf8');
  const dir = path.dirname(pg);
  for (const m of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
    const ref = m[1];
    if (/^(https?:|mailto:|tel:|#|data:)/.test(ref)) continue;
    const clean = ref.split('#')[0].split('?')[0];
    if (!clean) continue;
    const key = `${pg}|${clean}`;
    if (seenRef.has(key)) continue;
    seenRef.add(key);
    refCount++;
    const target = clean.startsWith('/') ? path.join('.', clean) : path.join(dir, clean);
    if (!fs.existsSync(target)) broken.push(`${pg} → ${ref}`);
  }
}
check(`${refCount} local references across ${pages.length} pages all resolve`, broken.length === 0,
  broken.slice(0, 5).join('\n      '));

let badJson = [];
let jsonBlocks = 0;
for (const pg of pages) {
  for (const m of fs.readFileSync(pg, 'utf8').matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) {
    jsonBlocks++;
    try { JSON.parse(m[1]); } catch (e) { badJson.push(`${pg}: ${e.message}`); }
  }
}
check(`${jsonBlocks} JSON-LD blocks parse`, badJson.length === 0, badJson.slice(0, 3).join('\n      '));

const noNav = pages.filter((pg) => {
  const html = fs.readFileSync(pg, 'utf8');
  return html.includes('nav__links') && !html.includes('nav__toggle');
});
check('every page with a nav has a mobile menu button', noNav.length === 0,
  `unreachable navigation on mobile: ${noNav.join(', ')}`);

// ---------------------------------------------------------------------------
group('Social proof');

const testimonials = JSON.parse(fs.readFileSync('data/testimonials.json', 'utf8'));
check('testimonials.json is an array', Array.isArray(testimonials));
const badT = testimonials.filter((t) => !t.quote || !t.name);
check('every testimonial has a quote and a name', badT.length === 0, JSON.stringify(badT).slice(0, 200));
const home = fs.readFileSync('index.html', 'utf8');
check('testimonials section starts hidden', /<section class="lp-says" id="says" hidden>/.test(home),
  'An empty "What People Say" heading is worse than none at all.');
check('every product page carries the guarantee',
  fs.readdirSync('print').every((f) => fs.readFileSync(`print/${f}`, 'utf8').includes('Our promise:')));

// ---------------------------------------------------------------------------
group('Physical prints (Printify)');

const { printifyConfigured, PRINTIFY_CONFIG } = await import('../lib/printify.js');
const { PHYSICAL_SALES } = await import('../lib/products.js');
const opts = JSON.parse(fs.readFileSync('data/print-options.json', 'utf8'));
check('print-options.json agrees with the Printify config',
  opts.configured === (PHYSICAL_SALES && printifyConfigured()),
  `json says ${opts.configured}, lib says ${PHYSICAL_SALES && printifyConfigured()}`);
check('no Printify ids leak to the browser',
  !JSON.stringify(opts).match(/blueprintId|providerId|variantId/),
  'data/print-options.json is public. It must carry labels and prices only.');

const sampleProduct = fs.readFileSync('print/sleepy-moon-and-stars.html', 'utf8');
// Physical goods went off sale on 29 Dec 2026 (PHYSICAL_SALES in lib/products.js). While
// that switch is off, nothing on the site may offer a printed copy or a swaddle, and
// checkout must refuse both even from a hand-made request.
if (PHYSICAL_SALES) {
  check('product pages carry the physical picker', sampleProduct.includes('data-physical-for'));
  check('the picker starts hidden', /data-physical-for="[^"]+" hidden/.test(sampleProduct),
    'It must not show a control that 409s while Printify is unconfigured.');
} else {
  const checkoutSrc = fs.readFileSync('api/checkout.js', 'utf8');
  check('no product page offers a printed copy',
    [...fs.readdirSync('print').map((f) => `print/${f}`), ...fs.readdirSync('set').map((f) => `set/${f}`)]
      .every((f) => !/data-physical-for|printed and posted|physical\.js/.test(fs.readFileSync(f, 'utf8'))));
  check('checkout refuses a printed order', /if \(body\.format && body\.size\) \{\s*if \(!PHYSICAL_SALES\) return res\.status\(410\)/.test(checkoutSrc));
  check('checkout refuses a swaddle order', /Unknown product' \}\);\s*if \(!PHYSICAL_SALES\) return res\.status\(410\)/.test(checkoutSrc));
  check('the swaddle pages are gone', !fs.existsSync('pink-swaddle.html') && !fs.existsSync('green-swaddle.html'));
  check('the home page does not mention swaddles or posted prints', !/swaddle|printed (&amp;|and) posted|framed print|canvas/i.test(fs.readFileSync('index.html', 'utf8')));
  check('the public print options are empty', opts.configured === false && opts.formats.length === 0 && opts.availableFor.length === 0);
}
if (!printifyConfigured()) {
  check('picker stays hidden while Printify is unconfigured', opts.formats.length === 0 && opts.availableFor.length === 0);
}

// ---------------------------------------------------------------------------
group('Pick any 3 and the welcome code');

const picks = await import('../lib/picks.js');
const promo = await import('../lib/promo.js');
const storeSrc = fs.readFileSync('store.js', 'utf8');
const storeNums = Object.fromEntries(['PICK_MIN', 'PICK_MAX', 'PICK_DEAL', 'PICK_FULL'].map((k) =>
  [k, parseInt((storeSrc.match(new RegExp(`${k}\\s*=\\s*(\\d+)`)) || [])[1], 10)]));
check('store.js basket labels agree with lib/picks.js pricing',
  storeNums.PICK_MIN === picks.PICKS.minForDeal && storeNums.PICK_MAX === picks.PICKS.max
  && storeNums.PICK_DEAL === picks.PICKS.dealPrice && storeNums.PICK_FULL === picks.PICKS.fullPrice,
  `store.js ${JSON.stringify(storeNums)} vs lib ${JSON.stringify(picks.PICKS)}. The bar would promise one price and Stripe charge another.`);
const curatedSet = Object.values(DIGITAL_PRODUCTS).find((p) => p.items && p.items.length === 3);
check('three picks cost the same as a curated set of three', curatedSet && picks.pickPrice(3) === curatedSet.price,
  `picks ${picks.pickPrice(3)} vs set ${curatedSet?.price}. Cheaper picks would make every set page look like a worse deal.`);
check('fewer than three picks pay full price', picks.pickPrice(2) === 2 * picks.PICKS.fullPrice);
const threeOk = Object.values(DIGITAL_PRODUCTS).filter((p) => !p.items && p.file && p.sku.startsWith('print-')).slice(0, 3).map((p) => p.sku);
check('three deliverable prints are accepted and de-duplicated', picks.parsePicks(threeOk.concat(threeOk[0])).items?.length === 3);
check('a set cannot be picked', picks.parsePicks([curatedSet.sku]).ok === false);
check('an unknown sku cannot be picked', picks.parsePicks(['print-not-a-thing']).ok === false);
check(`more than ${picks.PICKS.max} picks are refused`, picks.parsePicks(Array.from({ length: picks.PICKS.max + 1 }, (_, i) => `print-x${i}`)).ok === false);
const metaRound = picks.productFromMetadata({ sku: 'pick-3', p_items: threeOk.join(',') });
check('a paid pick order resolves back to its prints for delivery', metaRound?.items?.length === 3 && metaRound.price === picks.pickPrice(3));
check('download and webhook resolve products through productFromMetadata',
  fs.readFileSync('api/download.js', 'utf8').includes('productFromMetadata(') && fs.readFileSync('api/stripe-webhook.js', 'utf8').includes('productFromMetadata('),
  'Otherwise a paid "pick any 3" order has no catalogue entry and the buyer gets nothing.');
check('the welcome code is case-insensitive and trims', promo.isWelcomePromo(` ${promo.WELCOME_PROMO.code.toLowerCase()} `));
check('the welcome code takes its percentage off', promo.applyWelcomePromo(10000) === 10000 * (100 - promo.WELCOME_PROMO.percentOff) / 100);
if (PHYSICAL_SALES) {
  check('the welcome email quotes the live code', fs.readFileSync('api/subscribe.js', 'utf8').includes('WELCOME_PROMO.code'),
    'The code must come from lib/promo.js, not be typed into the email by hand.');
  check('the popup promises the same percentage as the code', storeSrc.includes(`${promo.WELCOME_PROMO.percentOff}% off your first printed order`));
} else {
  check('the welcome email does not offer a printed-order code', !/printed order|WELCOME_PROMO/.test(fs.readFileSync('api/subscribe.js', 'utf8')));
  check('the popup does not offer a printed-order code', !/printed order/.test(storeSrc));
}
check('checkout refuses a code that is not ours', /isWelcomePromo\(promo\)\)\s*return res\.status\(400\)/.test(fs.readFileSync('api/checkout.js', 'utf8')));

// ---------------------------------------------------------------------------
group('Product page information');

const pagePick = fs.readFileSync('print/sleepy-moon-and-stars.html', 'utf8');
check('a print page has the size table', pagePick.includes('<table class="pd__table">') && pagePick.includes('8 × 10 in'));
check('a print page has the frames, delivery and questions sections',
  ['Where to buy frames', 'Delivery, paper and our promise', 'Common questions'].every((t) => pagePick.includes(`<summary>${t}</summary>`)));
check('a print page carries FAQPage structured data', pagePick.includes('"@type":"FAQPage"'));
check('a print page has the add-to-set button with the deal wording',
  pagePick.includes('data-pick-sku="print-sleepy-moon-and-stars"') && pagePick.includes(`$${picks.PICKS.dealPrice / 100} each instead of $${picks.PICKS.fullPrice / 100}`));
const setPage = fs.readFileSync(`set/${curatedSet.sku.replace(/^set-/, '')}.html`, 'utf8');
check('a set page shows the saving arithmetic', /pd__maths">3 prints bought one at a time would be \$36\. This set is \$30, so you save \$6/.test(setPage));
const unprintable = catalogue.prints.find((p) => !opts.availableFor.includes(p.sku));
if (unprintable) {
  const up = fs.readFileSync(`print/${unprintable.sku.replace(/^print-/, '')}.html`, 'utf8');
  check('a print with no Printify product shows no printed-price table', !up.includes('Or have it printed and posted. Prices below'));
}
const bigBundle = catalogue.sets.find((s) => s.items.length > 5);
if (bigBundle) {
  const bp = fs.readFileSync(`set/${bigBundle.sku.replace(/^set-/, '')}.html`, 'utf8');
  check('a large bundle shows no printed-price table', !bp.includes('Prices below are per print'));
  check('a large bundle is not offered to the physical picker', !opts.availableFor.includes(bigBundle.sku));
}
check('printable 3-print sets are offered to the physical picker',
  !opts.configured || opts.availableFor.includes(curatedSet.sku),
  'checkout handles a set sku, but physical.js hides the picker unless the sku is in print-options.json');
check('Kind Words needs three reviews on the homepage and the product pages',
  /items\.length < 3\) return;/.test(home) && /KIND_MIN = 3/.test(storeSrc));
check('the popup never shows on the homepage or checkout result pages',
  storeSrc.includes("path === '/' || /index\\.html$|success\\.html$|cancel\\.html$"));
check('the review email offers the photo reward and asks before quoting',
  fs.readFileSync('api/review-request.js', 'utf8').includes('any single print from the shop') && fs.readFileSync('api/review-request.js', 'utf8').includes('happy for us to quote'));

// ---------------------------------------------------------------------------
group('Custom (made-to-order) products');

const badFields = Object.values(CUSTOM_PRODUCTS).flatMap((p) =>
  p.fields.filter((f) => f.label.length > 50).map((f) => `${p.sku}: "${f.label}"`));
check('Stripe custom_field labels are within the 50-char limit', badFields.length === 0,
  badFields.join(', '));

// Buttons on custom.html must quote what Stripe will actually charge.
const customHtml = fs.readFileSync('custom.html', 'utf8');
const priceDrift = [];
for (const p of Object.values(CUSTOM_PRODUCTS)) {
  if (p.sku.startsWith('gift-voucher')) continue;
  const m = customHtml.match(new RegExp(`data-sku="${p.sku}"[^>]*>([^<]*)<`));
  if (!m) continue;                              // not displayed is fine
  const want = `$${(p.price / 100).toFixed(0)}`;
  if (!m[1].includes(want)) priceDrift.push(`${p.sku}: page says "${m[1].trim()}", code says ${want}`);
}
check('custom.html prices match lib/products.js', priceDrift.length === 0, priceDrift.join('\n      '));

// A bundle must cost more than any single item inside it, or it undercuts its own parts.
const song = CUSTOM_PRODUCTS['custom-song'].price;
check('bundles containing the song cost more than the song alone',
  CUSTOM_PRODUCTS['bundle-song-story'].price > song && CUSTOM_PRODUCTS['bundle-first-year'].price > song,
  `song $${song / 100}, song+story $${CUSTOM_PRODUCTS['bundle-song-story'].price / 100}, first-year $${CUSTOM_PRODUCTS['bundle-first-year'].price / 100}`);

// Charity claims must stay scoped to the swaddles, which are the only range that funds
// the giving. An unqualified "a portion of every sale" across a shop that is now mostly
// digital is misleading conduct under Australian Consumer Law, not loose copy. And it
// was live on ~130 pages until August 2026. Anything that reintroduces it fails here.
{
  const pages = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.name.endsWith('.html')) pages.push(full);
    }
  };
  walk(REPO);
  const bad = [];
  for (const f of pages) {
    const html = fs.readFileSync(f, 'utf8');
    for (const m of html.matchAll(/A portion of[^.<"]{0,120}/g)) {
      // "swaddle" anywhere in the sentence makes the scope explicit and truthful.
      // "this sale" is fine only on the two swaddle product pages.
      const sent = m[0];
      if (/swaddle/i.test(sent)) continue;
      if (/this sale/i.test(sent) && /swaddle/.test(path.basename(f))) continue;
      bad.push(`${path.relative(REPO, f)}: "${sent.trim().slice(0, 70)}"`);
    }
  }
  check('charity claims are scoped to swaddles', bad.length === 0, bad.slice(0, 6).join('\n      '));
}

// Every symbol an api/ handler uses from a lib must actually be imported. `node --check`
// only parses syntax, so a missing import is a ReferenceError that surfaces at RUNTIME, on
// a real customer. That is exactly how the physical-print checkout shipped broken: an edit
// to the import line silently no-op'd because the search string was stale, and nothing
// caught it until Stripe returned 500 in production.
{
  const libExports = {};
  for (const f of fs.readdirSync(path.join(REPO, 'lib')).filter((f) => f.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(REPO, 'lib', f), 'utf8');
    for (const m of src.matchAll(/export (?:const|function|async function|class) (\w+)/g)) {
      (libExports[m[1]] ||= []).push('lib/' + f);
    }
  }
  const missing = [];
  for (const f of fs.readdirSync(path.join(REPO, 'api')).filter((f) => f.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(REPO, 'api', f), 'utf8');
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    const imported = new Set();
    for (const m of code.matchAll(/import\s*\{([^}]+)\}\s*from/g)) {
      for (const n of m[1].split(',')) imported.add(n.trim().split(/\s+as\s+/).pop().trim());
    }
    // Anything declared locally is fine too.
    for (const m of code.matchAll(/(?:const|let|var|function|async function)\s+(\w+)/g)) imported.add(m[1]);
    for (const name of Object.keys(libExports)) {
      const used = new RegExp(`\\b${name}\\s*\\(|\\b${name}\\.|\\b${name}\\b`).test(code);
      if (used && !imported.has(name)) missing.push(`api/${f} uses ${name} (${libExports[name][0]}) without importing it`);
    }
  }
  check('api handlers import every lib symbol they use', missing.length === 0, missing.join('\n      '));
}

// ---------------------------------------------------------------------------
group('Cards and invitations');
{
  const K = await import('../keepsakes/designs.js');
  const R = await import('../keepsakes/render.js');
  const { ART } = await import('../keepsakes/art.generated.js');
  const dupesIn = (list) => { const seen = new Set(); return list.filter((x) => seen.has(x.slug) || !seen.add(x.slug)).map((x) => x.slug); };
  const dupes = [...dupesIn(K.CARDS), ...dupesIn(K.INVITES)];   // cards and invitations are separate namespaces (card/ and invitation/)
  check(`${K.CARDS.length} cards and ${K.INVITES.length} invitation designs, no two cards or two invitations with the same slug`, K.CARDS.length >= 150 && K.INVITES.length >= 100 && dupes.length === 0, dupes.join(', '));
  const noArt = [...K.CARDS.map((c) => c.design), ...K.INVITES].filter((d) => !d.preview || !fs.existsSync(path.join(REPO, d.preview.replace(/^\//, ''))));
  // No two cards in an occasion say the same thing on the front (Naomi, 19 Oct 2026), and every line fits the plaque.
  const sameFront = K.CARD_OCCASIONS.flatMap((o) => { const seen = new Map(); return K.cardsFor(o.slug).filter((c) => seen.has(c.front) || !seen.set(c.front, c.slug)).map((c) => `${c.slug} repeats "${c.front}"`); });
  check('every card in an occasion has its own front line', sameFront.length === 0, sameFront.slice(0, 5).join('\n      '));
  const generic = K.CARDS.filter((c) => c.occasion !== 'star-sign' && c.front === K.cardOccasion(c.occasion).greeting);
  check('no card falls back to the bare occasion greeting (add a line to keepsakes/card-fronts.js)', generic.length === 0, generic.map((c) => c.slug).slice(0, 5).join(', '));
  const tooLong = K.CARDS.filter((c) => c.front.length > 40);
  check('every front line fits the plaque (40 characters or fewer)', tooLong.length === 0, tooLong.map((c) => `${c.slug} (${c.front.length})`).join(', '));
  check('every design has its preview image in the repo', noArt.length === 0, noArt.map((d) => d.slug).join(', '));
  const emptyOcc = [...K.CARD_OCCASIONS.filter((o) => !K.cardsFor(o.slug).length), ...K.INVITE_OCCASIONS.filter((o) => !K.invitesFor(o.slug).length)];
  check('every occasion has at least one design', emptyOcc.length === 0, emptyOcc.map((o) => o.slug).join(', '));
  const badPal = ART.filter((a) => !/^#[0-9a-f]{6}$/.test(a.card.paper) || !/^#[0-9a-f]{6}$/.test(a.card.ink) || !['gold', 'rose', 'silver'].includes(a.foil));
  check('every print has a palette and a foil read from its picture', badPal.length === 0, badPal.map((a) => a.slug).join(', '));
  const stale = ART.filter((a) => a.kind !== 'card' && a.kind !== 'invite' && !getDigital(a.sku));
  check('the keepsake art matches the shop catalogue (re-run build:keepsakes after adding prints)', stale.length === 0 && ART.length >= 90, stale.map((a) => a.slug).join(', '));
  // Every watercolour invitation backdrop in the brief is in the repo, in the catalogue, and on an invitation wall.
  const wcBrief = JSON.parse(fs.readFileSync(path.join(REPO, 'data', 'watercolour-invites.json'), 'utf8')).art;
  const noWc = wcBrief.filter((b) => !fs.existsSync(path.join(REPO, 'images', 'invites', `${b.slug}.jpg`)) || !ART.find((a) => a.kind === 'invite' && a.slug === b.slug) || !K.INVITES.some((d) => d.art.slug === b.slug));
  check(`every watercolour invitation backdrop (${wcBrief.length}) is in images/invites, the catalogue and a wall`, noWc.length === 0, noWc.map((b) => b.slug).join(', '));
  // Every picture in the card-art brief is in the repo and in the catalogue, and leads its occasion's wall.
  const brief = JSON.parse(fs.readFileSync(path.join(REPO, 'data', 'card-art.json'), 'utf8')).art;
  const noPic = brief.filter((b) => !fs.existsSync(path.join(REPO, 'images', 'cards', `${b.slug}.jpg`)) || !ART.find((a) => a.kind === 'card' && a.slug === b.slug));
  check(`every bespoke card picture (${brief.length}) is in images/cards and the catalogue`, noPic.length === 0, noPic.map((b) => b.slug).join(', '));
  const notFirst = K.CARD_OCCASIONS.filter((o) => brief.some((b) => b.occasion === o.slug) && K.cardsFor(o.slug)[0]?.design.art.kind !== 'card');
  check('bespoke art leads every occasion that has some', notFirst.length === 0, notFirst.map((o) => o.slug).join(', '));
  // The pages the build writes exist for every design, so no gallery tile links to a 404.
  // New cards and invitations moved to Tadavite on 29 Dec 2026. The four pages behind cards and invitations already
  // sent stay; the galleries and editors are gone, and every old address forwards to its match on tadavite.com.
  const missingPages = ['sent.html', 'open.html', 'manage.html', 'invite.html'].filter((f) => !fs.existsSync(path.join(REPO, f)));
  check('the pages behind cards and invitations already sent are still here (run `npm run build:keepsakes`)', missingPages.length === 0, missingPages.join(', '));
  const leftBehind = ['cards.html', 'invitations.html', 'cards', 'card', 'invitations', 'invitation'].filter((f) => fs.existsSync(path.join(REPO, f)));
  check('the card and invitation galleries and editors are off the site', leftBehind.length === 0, leftBehind.join(', '));
  const moved = JSON.parse(fs.readFileSync(path.join(REPO, 'vercel.json'), 'utf8')).redirects.filter((r) => r.destination.startsWith('https://tadavite.com/'));
  const lands = (p) => moved.find((r) => new RegExp(`^${r.source}$`).test(p))?.destination.split('?')[0];
  const oldAddresses = [['/cards.html', 'https://tadavite.com/cards'], ['/invitations.html', 'https://tadavite.com/invitations'],
    ...K.CARD_OCCASIONS.map((o) => [`/cards/${o.slug}.html`, null]), ...K.INVITE_OCCASIONS.map((o) => [`/invitations/${o.slug}.html`, null]),
    ...K.CARDS.map((c) => [`/card/${c.slug}.html`, null]), ...K.INVITES.map((d) => [`/invitation/${d.slug}.html`, null]),
    ['/card/birthday--baby-dragon.html', 'https://tadavite.com/cards/birthday'], ['/card/first-birthday--moon-swing.html', 'https://tadavite.com/cards/birthday'],
    ['/invitations/sleepover.html', 'https://tadavite.com/invitations/kids-birthday'], ['/invitation/baby-shower--cloud-dreams.html', 'https://tadavite.com/invitations/baby-shower']];
  const lost = oldAddresses.filter(([p, want]) => { const to = lands(p); return !to || (want && to !== want); }).map(([p]) => p);
  check(`every old card and invitation address (${oldAddresses.length}) forwards to Tadavite (vercel.json redirects)`, lost.length === 0, lost.slice(0, 5).join(', '));
  check('the sitemap lists no card or invitation page', !/littlepoppin\.com\/(cards|card|invitations|invitation)[./]/.test(fs.readFileSync(path.join(REPO, 'sitemap.xml'), 'utf8')));
  // The rendered pieces carry what the stylesheet and the page scripts look for.
  const c = K.CARDS[0], front = R.cardFront(c), inside = R.cardInside(c, { to: 'A', from: 'B', message: 'Hi' });
  check('a card front carries its greeting, layout and theme', front.includes('cf-greet') && front.includes(`data-layout="${c.layout}"`) && front.includes('--foil:'));
  check('a card inside carries the sender’s words and the foil corners', inside.includes('ci-msg') && inside.includes('orn-corner') && inside.includes('Dear A'));
  const d = K.INVITES[0], env = R.envelope(d, 'Party'), cardHtml = R.inviteCard(d, { title: 'X', date: '2027-01-02', time: '14:00', tz: 'Australia/Sydney', venue: 'Here' });
  check('an envelope has a flap, a seal and the art as its liner', env.includes('class="flap"') && env.includes('class="wax"') && env.includes(d.preview));
  check('an invitation card shows the date in words', cardHtml.includes('Saturday 2 January') && cardHtml.includes('2pm') && cardHtml.includes('Here'));
  check('rendered text is escaped', !R.inviteCard(d, { title: '<b>x</b>' }).includes('<b>x</b>'));
  // The one function behind it all, and the rewrites that give it clean URLs.
  const vercel = JSON.parse(fs.readFileSync(path.join(REPO, 'vercel.json'), 'utf8'));
  const rw = Object.fromEntries((vercel.rewrites || []).map((r) => [r.source, r.destination]));
  check('vercel.json rewrites the five keepsake routes', rw['/c/:slug'] === '/open.html' && rw['/i/:slug'] === '/invite.html' && rw['/manage/:id'] === '/manage.html' && rw['/sent/:key'] === '/sent.html' && /op=host/.test(rw['/host/:key'] || ''));
  check('api/keepsakes.js exists and the webhook hands card and invitation payments to it', fs.existsSync(path.join(REPO, 'api', 'keepsakes.js')) && fs.readFileSync(path.join(REPO, 'api', 'stripe-webhook.js'), 'utf8').includes('keepsakePaid'));
  const fnCount = fs.readdirSync(path.join(REPO, 'api')).filter((f) => f.endsWith('.js')).length;
  check(`the api/ folder holds ${fnCount} functions (Vercel Hobby allows 12)`, fnCount <= 12);
  const { cleanCard, cleanEvent, cleanRsvp } = await import('../lib/keepsakes/validate.js');
  check('a card needs a recipient, a sender, a message and a real card', !cleanCard({}).ok && cleanCard({ card: c.slug, to_name: 'A', from_name: 'B', message: 'Hi' }).ok && !cleanCard({ card: 'nope', to_name: 'A', from_name: 'B', message: 'Hi' }).ok);
  check('an invitation needs a design, a title, a date and a time', !cleanEvent({ design: d.slug }).ok && cleanEvent({ design: d.slug, title: 'T', date: '2027-01-02', time: '14:00' }).ok);
  const ev = { allow_plus_ones: true, max_plus_ones: 2, ask_dietary: true, question: 'Q', question_choices: ['A', 'B'] };
  const r = cleanRsvp({ name: 'G', status: 'yes', plus_ones: 9, answer: 'C' }, ev);
  check('a reply caps plus-ones at the host’s limit and rejects an answer that is not a choice', r.ok && r.value.plus_ones === 2 && r.value.answer === '');
  const private_ = ['open.html', 'invite.html', 'manage.html', 'sent.html'].filter((f) => !fs.readFileSync(path.join(REPO, f), 'utf8').includes('noindex'));
  check('the private pages are noindex', private_.length === 0, private_.join(', '));
  const robots = fs.readFileSync(path.join(REPO, 'robots.txt'), 'utf8');
  check('robots.txt keeps crawlers out of the private links', ['/c/', '/i/', '/manage/', '/sent/', '/host/'].every((p) => robots.includes(`Disallow: ${p}`)));
}

// ---------------------------------------------------------------------------
group('Pinterest');
{
  // scripts/build-pins.mjs writes the pins, the bulk-upload CSVs and the RSS feed; this checks what Pinterest
  // will check, so a broken Media URL or an over-long title is caught here and not at upload time.
  const { PINTEREST_DOMAIN_VERIFY } = await import('../scripts/site-config.mjs');
  const HEADER = 'Title,Media URL,Pinterest board,Thumbnail,Description,Link,Publish date,Keywords';
  const parseCsv = (text) => {   // RFC 4180: quoted cells, doubled quotes, no newlines inside cells (the builder strips them)
    const rows = [];
    for (const line of text.split('\n').filter(Boolean)) {
      const cells = []; let cur = '', q = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (q) { if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch; }
        else if (ch === '"') q = true; else if (ch === ',') { cells.push(cur); cur = ''; } else cur += ch;
      }
      cells.push(cur); rows.push(cells);
    }
    return rows;
  };
  const local = (url) => path.join(REPO, url.replace(/^https:\/\/littlepoppin\.com/, '').split('?')[0].split('#')[0]);
  const csvs = fs.existsSync('pinterest') ? fs.readdirSync('pinterest').filter((f) => f.endsWith('.csv')) : [];
  check('pinterest/ holds the bulk-upload CSVs and the manifest (run `npm run build:pins`)', csvs.length >= 2 && fs.existsSync('pinterest/pins.json'));
  const problems = [];
  let pinRows = 0;
  for (const f of csvs) {
    const rows = parseCsv(fs.readFileSync(path.join('pinterest', f), 'utf8'));
    if (rows[0].join(',') !== HEADER) problems.push(`${f}: header is "${rows[0].join(',')}"`);
    if (rows.length - 1 > 100) problems.push(`${f}: ${rows.length - 1} pins, Pinterest holds at most 100 scheduled pins`);
    for (const r of rows.slice(1)) {
      pinRows++;
      const [title, media, board, thumb, desc, link, when, keywords] = r;
      if (r.length !== 8) problems.push(`${f}: a row has ${r.length} cells: ${title}`);
      if (!title || title.length > 100) problems.push(`${f}: title missing or over 100 chars: ${title}`);
      if (desc.length > 500) problems.push(`${f}: description over 500 chars: ${title}`);
      if (!board) problems.push(`${f}: no board: ${title}`);
      if (thumb) problems.push(`${f}: thumbnail set on an image pin: ${title}`);
      if (!/^https:\/\/littlepoppin\.com\/images\/pins\/[a-z0-9-]+\.jpg$/.test(media) || !fs.existsSync(local(media))) problems.push(`${f}: Media URL not in the repo: ${media}`);
      if (f.startsWith('littlepoppin') && (!link.startsWith('https://littlepoppin.com/') || !(fs.existsSync(local(link)) || /^https:\/\/littlepoppin\.com\/(card|invitation)\//.test(link)))) problems.push(`${f}: Link is not a page in the repo: ${link}`);
      if (!link.includes('utm_source=pinterest&utm_medium=social&utm_campaign=catalogue')) problems.push(`${f}: Link has no UTM tag: ${link}`);
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(when)) problems.push(`${f}: Publish date not YYYY-MM-DDTHH:MM:SS: ${when}`);
      if (!keywords) problems.push(`${f}: no keywords: ${title}`);
    }
  }
  check(`${pinRows} pins across ${csvs.length} CSVs: exact header, ≤100 a file, every Media URL and Link a file in the repo, titles ≤100, descriptions ≤500, UTC dates`, problems.length === 0, problems.slice(0, 5).join('\n      '));
  const manifest = JSON.parse(fs.readFileSync('pinterest/pins.json', 'utf8'));
  // Card and invitation pins already scheduled keep their littlepoppin.com links, which forward to Tadavite.
  const unpinned = fs.readdirSync('print').map((f) => `/print/${f}`)
    .filter((pg) => !manifest.pins.some((p) => p.link.includes(pg)));
  check(`every print page has a pin (${manifest.pins.length} pins)`, unpinned.length === 0, unpinned.slice(0, 5).join(', '));
  const feed = fs.existsSync('pinterest.xml') ? fs.readFileSync('pinterest.xml', 'utf8') : '';
  const items = [...feed.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => m[1]);
  const encl = items.map((it) => it.match(/<enclosure url="([^"]+)"/)?.[1]).filter(Boolean);
  const badEncl = encl.filter((u) => !fs.existsSync(local(u)));
  const bare = (feed.match(/&(?!amp;|lt;|gt;|quot;|apos;|#\d+;)/g) || []).length;
  check(`pinterest.xml is an RSS 2.0 feed of ${items.length} items (≤50), each with an enclosure image in the repo, no unescaped &`, feed.startsWith('<?xml') && feed.includes('<rss version="2.0"') && items.length > 0 && items.length <= 50 && encl.length === items.length && badEncl.length === 0 && bare === 0, badEncl.slice(0, 3).join(', '));
  // Rich Pins: product pages carry og:type product, a price and the 2:3 pin as og:image; every built page carries the claim.
  const samples = ['print/butterfly-garden.html', 'set/bundle-nursery.html'];
  const notRich = samples.filter((pg) => {
    const html = fs.readFileSync(pg, 'utf8');
    const img = html.match(/<meta property="og:image" content="([^"]+)"/)?.[1] || '';
    return !html.includes('<meta property="og:type" content="product" />') || !/product:price:amount" content="\d+\.\d{2}"/.test(html) || !html.includes('product:price:currency" content="AUD"') || !img.includes('/images/pins/') || !fs.existsSync(local(img));
  });
  check('product pages are Rich Pin ready: og:type product, AUD price, 2:3 pin as og:image', notRich.length === 0, notRich.join(', '));
  if (PINTEREST_DOMAIN_VERIFY) {
    const tag = `<meta name="p:domain_verify" content="${PINTEREST_DOMAIN_VERIFY}" />`;
    const unclaimed = ['index.html', 'prints.html', 'printables.html', ...samples].filter((pg) => !fs.readFileSync(pg, 'utf8').includes(tag));
    check('the Pinterest site claim tag is on the home page and every built page (PINTEREST_DOMAIN_VERIFY)', unclaimed.length === 0, unclaimed.join(', '));
  }
}

// ---------------------------------------------------------------------------
group('Free printables library');
// scripts/build-printables.mjs writes the PDFs, previews and manifest; build-product-pages.mjs
// turns the manifest into printables.html and one landing page each. A manifest entry whose
// file is missing is a dead download link on the page that brings families to the site.
{
  const FREE_MIN = 40;
  const free = JSON.parse(fs.readFileSync('data/free-printables.json', 'utf8'));
  const items = free.items || [];
  check(`manifest lists at least ${FREE_MIN} free printables (${items.length})`, items.length >= FREE_MIN);
  const dupSlugs = items.map((i) => i.slug).filter((s, i, a) => a.indexOf(s) !== i);
  check('every free printable has a unique slug', dupSlugs.length === 0, dupSlugs.join(', '));
  const catKeys = new Set((free.categories || []).map((c) => c.key));
  const badCat = items.filter((i) => !catKeys.has(i.category));
  check('every free printable belongs to a listed category', badCat.length === 0, badCat.map((i) => i.slug).join(', '));
  const incomplete = items.filter((i) => !i.title || !i.description || !i.age || !i.pdf || !i.preview || !i.og || !i.pages);
  check('every manifest entry has title, description, age, pages, pdf, preview and og image', incomplete.length === 0, incomplete.map((i) => i.slug).join(', '));
  const local = (u) => u.replace(/^\//, '');
  const missing = items.filter((i) => !fs.existsSync(local(i.pdf)) || !fs.existsSync(local(i.preview)) || !fs.existsSync(local(i.og)));
  check('every free printable has its PDF, preview jpg and og image on disk', missing.length === 0, missing.map((i) => i.slug).join(', '));
  const notPdf = items.filter((i) => fs.existsSync(local(i.pdf)) && !fs.readFileSync(local(i.pdf)).subarray(0, 5).equals(Buffer.from('%PDF-')));
  check('every PDF starts with a %PDF header (opens as a PDF)', notPdf.length === 0, notPdf.map((i) => i.slug).join(', '));
  const noPage = items.filter((i) => !fs.existsSync(`printables/${i.slug}.html`));
  check('every free printable has a landing page in printables/', noPage.length === 0, noPage.map((i) => i.slug).join(', '));
  const pageHtml = fs.readFileSync('printables.html', 'utf8');
  const unlisted = items.filter((i) => !pageHtml.includes(`href="${local(i.pdf)}"`) || !pageHtml.includes(`href="printables/${i.slug}.html"`));
  check('printables.html links every free PDF and landing page', unlisted.length === 0, unlisted.map((i) => i.slug).join(', '));
  check('printables.html still sells the paid books below the library',
    pageHtml.indexOf('id="free"') > 0 && pageHtml.indexOf('id="books"') > pageHtml.indexOf('id="free"') && (pageHtml.match(/data-sku="extra-/g) || []).length >= 7);
  const badOg = items.filter((i) => { const h = fs.existsSync(`printables/${i.slug}.html`) ? fs.readFileSync(`printables/${i.slug}.html`, 'utf8') : ''; return !h.includes(`<meta property="og:image" content="https://littlepoppin.com${i.og}" />`); });
  check('every landing page uses its own og image', badOg.length === 0, badOg.map((i) => i.slug).join(', '));
  const sitemap = fs.readFileSync('sitemap.xml', 'utf8');
  const notInSitemap = items.filter((i) => !sitemap.includes(`<loc>https://littlepoppin.com/printables/${i.slug}.html</loc>`));
  check('sitemap lists every free printable page', notInSitemap.length === 0, notInSitemap.map((i) => i.slug).join(', '));
  const home = fs.readFileSync('index.html', 'utf8');
  check(`homepage tile says "${items.length} free printables"`, home.includes(`${items.length} free printables`),
    'Rebuild changed the count. Update the tag on the Printables tile in index.html.');
  const stray = fs.existsSync('printables/free') ? fs.readdirSync('printables/free').filter((f) => f.endsWith('.pdf') && !items.some((i) => i.pdf.endsWith(`/${f}`))) : [];
  check('no orphan PDFs in printables/free (every file is in the manifest)', stray.length === 0, stray.join(', '));
}

// ---------------------------------------------------------------------------
console.log(`\n${'─'.repeat(60)}`);
if (failures.length) {
  console.log(`${passed} passed, ${failures.length} FAILED\n`);
  failures.forEach((f) => console.log(`  ✗ ${f}`));
  process.exit(1);
}
console.log(`All ${passed} checks passed.`);
