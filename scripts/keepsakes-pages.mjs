// keepsakes-pages.mjs. The four pages that keep cards and invitations ALREADY SENT working: the sender's
// page, the card a recipient opens, the host's page and the invitation a guest opens. They share one head,
// one nav and one footer with the rest of the shop. Called by build-keepsakes.mjs.
//
// New cards and invitations moved to Tadavite on 29 Dec 2026 (Naomi's decision): the galleries and the
// editor pages (cards.html, cards/, card/, invitations.html, invitations/, invitation/) are no longer
// written, and vercel.json redirects every one of those addresses to its match on tadavite.com.
import fs from 'node:fs';
import path from 'node:path';
import { pinterestClaimTag } from './site-config.mjs';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const FONTS = 'https://fonts.googleapis.com/css2?family=Bodoni+Moda:ital,opsz,wght@0,6..96,400..900;1,6..96,400..900&family=Cormorant+Garamond:ital,wght@0,300;0,400;0,500;0,600;1,300;1,400;1,500&family=DM+Serif+Display&family=Fraunces:ital,opsz,wght@0,9..144,300..900;1,9..144,300..900&family=Italiana&family=Lato:wght@300;400;700&family=Pinyon+Script&family=Playfair+Display:ital,wght@0,400..900;1,400..900&family=Syne:wght@400..800&display=swap';

// `up` is the relative prefix back to the site root ('' at the root, '../' one level down). Pages reached
// by a rewrite (/c/<slug>, /i/<slug>, /manage/<id>, /sent/<key>) sit at the root but are served one
// level down, so they use absolute paths.
// `price` (AUD cents) makes the page a product for Rich Pins: og:type product plus the price tags Pinterest
// reads. `image` should be the 2:3 pin (images/pins) where one exists; pinImage() below picks it.
const head = ({ title, description, canonical, image, jsonLd = [], up, noindex = false, extraCss = '', price = null }) => `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${esc(title)}</title>
  <meta name="description" content="${esc(description)}" />
  ${noindex ? '<meta name="robots" content="noindex, nofollow" />\n  <meta name="referrer" content="no-referrer" />' : `<link rel="canonical" href="${canonical}" />`}
  ${pinterestClaimTag()}
  <meta property="og:type" content="${price ? 'product' : 'website'}" />
  <meta property="og:site_name" content="Little Poppin" />
  <meta property="og:title" content="${esc(title)}" />
  <meta property="og:description" content="${esc(description)}" />
  ${canonical ? `<meta property="og:url" content="${canonical}" />` : ''}
  <meta property="og:image" content="${image}" />${price ? `
  <meta property="product:price:amount" content="${(price / 100).toFixed(2)}" />
  <meta property="product:price:currency" content="AUD" />
  <meta property="og:price:amount" content="${(price / 100).toFixed(2)}" />
  <meta property="og:price:currency" content="AUD" />
  <meta property="og:availability" content="instock" />` : ''}
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="${esc(title)}" />
  <meta name="twitter:description" content="${esc(description)}" />
  <meta name="twitter:image" content="${image}" />
${jsonLd.map((j) => `  <script type="application/ld+json">${JSON.stringify(j)}</script>`).join('\n')}
  <link rel="stylesheet" href="${up}styles.css" />
  <link rel="stylesheet" href="${up}keepsakes/keepsakes.css" />
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="${FONTS}" rel="stylesheet" />
  <script async src="https://www.googletagmanager.com/gtag/js?id=G-TD4975MVCS"></script>
  <script>
    window.dataLayer = window.dataLayer || [];
    function gtag(){dataLayer.push(arguments);}
    gtag('js', new Date());
    gtag('config', 'G-TD4975MVCS');
  </script>${extraCss ? `\n  <style>${extraCss}</style>` : ''}
</head>
<body>`;


const nav = (up) => `
  <nav class="nav nav--scrolled" id="nav">
    <div class="nav__inner">
      <a href="${up}index.html" class="nav__logo"><img src="${up}images/logo.png" alt="Little Poppin" /></a>
      <button class="nav__toggle" aria-label="Toggle menu">
        <span></span><span></span><span></span>
      </button>
      <ul class="nav__links">
        <li><a href="${up}prints.html">Art Prints</a></li>
        <li><a href="${up}personalise.html">Personalise</a></li>
        <li><a href="https://tadavite.com/cards?utm_source=littlepoppin&amp;utm_medium=site&amp;utm_campaign=cards-moved" rel="noopener">Cards &amp; Invites</a></li>
        <li><a href="${up}printclub.html">Print Club</a></li>
        <li><a href="${up}printables.html">Printables</a></li>
        <li><a href="${up}guides.html">Guides</a></li>
        <li><a href="${up}custom.html">Made for You</a></li>
        <li><a href="${up}index.html#contact">Contact</a></li>
      </ul>
    </div>
  </nav>
`;
const footer = (up) => `
  <footer class="footer">
    <div class="container">
      <div class="footer__bottom">
        <nav class="footer__legal" aria-label="Legal">
          <a href="${up}shipping.html">Delivery</a>
          <a href="${up}refunds.html">Refunds &amp; Returns</a>
          <a href="${up}privacy.html">Privacy</a>
          <a href="${up}terms.html">Terms</a>
        </nav>
        <p>&copy; 2025 Little Poppin. All rights reserved.</p>
      </div>
    </div>
  </footer>
  <script src="${up}store.js" defer></script>`;


export async function buildPages({ REPO, SITE }) {
  const write = (rel, html) => { const f = path.join(REPO, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, html); };
  const img = (p) => `${SITE}${p}`;
  const written = [];

  // ---------------------------------------------------------------- the private and the sent-to pages
  // Served by rewrite one level down, so links are absolute. All noindex.
  const shell = (file, { title, description, main, script, chrome = true }) => {
    write(file, `${head({ title, description, canonical: '', image: img('/images/prints/05-sleepy-moon-and-stars.jpg'), up: '/', noindex: true })}
${chrome ? nav('/') : ''}
  ${main}
${chrome ? footer('/') : ''}
  <script type="module" src="/keepsakes/pages/${script}"></script>
</body>
</html>`);
    written.push(file);
  };
  shell('sent.html', { title: 'Your card | Little Poppin', description: 'Pay for your card and get the link to send.', main: '<main class="kp-wrap kp" id="sent" style="padding:120px 24px 70px"><p class="hint">Finding your card…</p></main>', script: 'card-sent.js' });
  shell('open.html', { title: 'A card for you | Little Poppin', description: 'Open the envelope to read it.', main: '<main class="copen kp" id="open" style="min-height:100svh"><p class="hint">Fetching your card…</p></main>', script: 'card-open.js', chrome: false });
  shell('manage.html', { title: 'Your invitation | Little Poppin', description: 'Replies, headcount and the guest list for your party.', main: '<main class="kp-wrap kp" id="manage" style="padding:120px 24px 70px"><p class="hint">Opening your host page…</p></main>', script: 'manage.js' });
  shell('invite.html', { title: 'You’re invited | Little Poppin', description: 'Open the envelope to see the details and reply.', main: '<main id="invite"><p class="plain">Opening your invitation…</p></main>', script: 'invite.js', chrome: false });

  // Nothing here is indexable any more: the sitemap builder reads this list, so it stays, empty.
  fs.writeFileSync(path.join(REPO, 'data', 'keepsakes-urls.json'), JSON.stringify([], null, 1));
  console.log(`keepsakes: ${written.length} pages written (cards and invitations already sent; new ones are on Tadavite)`);
  return written;
}
