(() => {
  'use strict';
  // Set only to the dataset ID verified in TalkGlobal Events Manager.
  const pixelId = '1602241718275452';
  const script = document.currentScript;
  const product = script?.dataset.product;
  const isSales = script?.dataset.stage === 'sales';
  const matches = {
    'freela-na-vida-real': ['/freela-na-vida-real/', '/freela-na-vida-real/mercadopago/'],
    'freelance-en-la-vida-real': ['/es/freelance-en-la-vida-real/', '/es/freelance-en-la-vida-real/mercadopago/']
  };
  // Keep preview, local development, unknown routes and invalid configuration off.
  if (!/^\d{10,25}$/.test(pixelId) || location.origin !== 'https://talkglobalapp.com' ||
      location.pathname !== matches[product]?.[isSales ? 0 : 1]) return;
  const key = 'freela_meta_ads_consent_v1';
  const input = isSales ? document.querySelector('[data-meta-pixel-consent]') : null;
  const preference = input?.closest('[data-meta-pixel-preference]');
  const blocked = () => navigator.globalPrivacyControl === true ||
    [navigator.doNotTrack, window.doNotTrack].includes('1');
  const consent = () => {
    if (blocked()) return false;
    try {
      const time = Number(localStorage.getItem(key));
      return time > 0 && Date.now() >= time && Date.now() - time < 30 * 86400000;
    } catch { return false; }
  };
  const seen = new Set();
  let viewed = false;
  function send(event, eid) {
    if (!consent() || (!isSales && (location.search || location.hash))) return null;
    // An allowlisted image pixel keeps the vendor SDK out of the origin that holds
    // private checkout and download access. Do not pass raw URLs or personal fields.
    const endpoint = new URL('https://www.facebook.com/tr');
    endpoint.searchParams.set('id', pixelId);
    endpoint.searchParams.set('ev', event);
    if (event !== 'PageView') {
      endpoint.searchParams.set('cd[content_ids]', product);
      endpoint.searchParams.set('cd[content_type]', 'product');
      endpoint.searchParams.set('cd[value]', '19.90');
      endpoint.searchParams.set('cd[currency]', 'BRL');
    }
    if (eid) endpoint.searchParams.set('eid', eid);
    const img = document.createElement('img');
    img.hidden = true;
    img.alt = '';
    img.referrerPolicy = 'origin';
    img.width = img.height = 1;
    let settle;
    const delivered = new Promise(resolve => { settle = resolve; });
    let timer = setTimeout(() => finish(false), 300);
    function finish(ok) {
      clearTimeout(timer);
      // If the network is slow, let the request finish without delaying checkout.
      if (ok !== false) img.remove();
      settle(ok === true);
    }
    img.onload = () => finish(true);
    img.onerror = () => { img.remove(); finish(false); };
    img.src = endpoint.href;
    document.body.appendChild(img);
    return delivered;
  }
  function views() {
    if (!isSales || viewed || !consent()) return;
    viewed = true;
    for (const event of ['PageView', 'ViewContent']) send(event);
  }
  if (input && preference) {
    preference.hidden = false;
    input.checked = consent();
    input.disabled = blocked();
    input.addEventListener('change', () => {
      try {
        if (input.checked && !blocked()) localStorage.setItem(key, String(Date.now()));
        else localStorage.removeItem(key);
      } catch {}
      input.checked = consent();
      views();
    });
    window.addEventListener('storage', (event) => {
      if (event.key === key || event.key === null) {
        input.checked = consent();
        views();
      }
    });
  }
  views();
  window.talkglobalMetaFreela = {
    checkout(requestId) {
      if (!isSales || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(requestId)) return null;
      const eventId = 'tg-freela-checkout-' + requestId;
      if (seen.has(eventId)) return null;
      const pending = send('InitiateCheckout', eventId);
      if (pending) seen.add(eventId);
      return pending;
    },
    async purchase(result) {
      if (isSales || !consent() || result?.paid !== true || result.status !== 'approved' ||
          result.value !== 19.9 || result.currency !== 'BRL' || result.product_slug !== product ||
          result.language !== (product === 'freela-na-vida-real' ? 'pt' : 'es') ||
          !/^mp_\d+$/.test(result.transaction_id || '')) return;
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('tg-freela-purchase-v1:' + result.transaction_id));
      const eventId = 'tg-freela-purchase-' + [...new Uint8Array(digest)].map(x => x.toString(16).padStart(2, '0')).join('');
      if (seen.has(eventId)) return;
      try { if (localStorage.getItem(eventId) === 'sent') return; } catch {}
      const pending = send('Purchase', eventId);
      if (!pending) return;
      seen.add(eventId);
      if (await pending) { try { localStorage.setItem(eventId, 'sent'); } catch {} }
    }
  };
})();
