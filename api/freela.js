import { supportedPayment, checkoutPaymentMethods } from "../lib/freela-payment-policy.js";
import { adsMetadata, sendPurchase } from "../lib/freela-openai-ads.js";
import crypto from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { purchaseLicense, licensedProductUrl } from "../lib/freela-license.js";

const PRODUCT_SLUG = "freela-na-vida-real";
const ES_PRODUCT_SLUG = "freelance-en-la-vida-real";
const ES_PATH = "/es/freelance-en-la-vida-real/";
const PRODUCT_TITLE = "Freela na Vida Real - Ebook + Kit Prático de Execução";
const PIX_AMOUNT_CENTS = 1990;
// Preserve valid historical Pix purchases at the former price.
const HISTORICAL_PIX_AMOUNTS = new Set([1499, PIX_AMOUNT_CENTS]);
const MERCADOPAGO_API_BASE = "https://api.mercadopago.com";
const ALLOWED_AMOUNTS = new Set([1499, 1990, 4700, 5700]);
const DEFAULT_BUCKET = "private-products";
const DEFAULT_OBJECT = "freela/Freela_na_Vida_Real_Kit.zip";
const SIGNED_URL_TTL_SECONDS = 300;

function json(res, status, body) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(body));
}

function getAction(req) {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  return url.searchParams.get("action") || "";
}

function getOrigin(req) {
  const configured = process.env.SITE_URL || process.env.VERCEL_URL;
  if (configured) return configured.startsWith("http") ? configured : `https://${configured}`;
  const host = req.headers.host || "localhost:3000";
  const proto = host.includes("localhost") || host.startsWith("127.0.0.1") ? "http" : "https";
  return `${proto}://${host}`;
}

async function readJsonBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string") return JSON.parse(req.body || "{}");
  const rawBody = await readRawBody(req);
  return rawBody ? JSON.parse(rawBody) : {};
}

function isValidEmail(email) {
  return typeof email === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
}

function amountToCents(value) {
  return Math.round(Number(value || 0) * 100);
}

function getActivePriceId() {
  const launchEndsAt = process.env.FREELA_LAUNCH_ENDS_AT;
  const launchPriceId = process.env.STRIPE_FREELA_LAUNCH_PRICE_ID || process.env.STRIPE_FREELA_PRICE_ID;
  const regularPriceId = process.env.STRIPE_FREELA_REGULAR_PRICE_ID;
  if (!launchEndsAt) return { priceId: launchPriceId, priceType: "launch" };
  const endsAt = Date.parse(launchEndsAt);
  const launchActive = Number.isFinite(endsAt) && Date.now() < endsAt;
  return launchActive
    ? { priceId: launchPriceId, priceType: "launch" }
    : { priceId: regularPriceId || launchPriceId, priceType: "regular" };
}

async function checkout(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return json(res, 405, { message: "Método não permitido." });
  }
  let payload = {};
  try { payload = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {}; }
  catch { return json(res, 400, { message: "Payload inválido." }); }
  const spanish = payload.product === ES_PRODUCT_SLUG;
  if (spanish) return mercadoPagoCheckout(req, res);
  if (payload.product !== PRODUCT_SLUG && !spanish) return json(res, 400, { message: "Produto inválido." });
  if (spanish && (process.env.FREELA_ES_ENABLED !== "true" || !process.env.FREELA_ES_PRODUCT_OBJECT)) {
    return json(res, 503, { message: "La edición en español todavía está en revisión." });
  }
  const productSlug = spanish ? ES_PRODUCT_SLUG : PRODUCT_SLUG;
  const path = spanish ? ES_PATH : "/freela-na-vida-real/";
  const secretKey = process.env.STRIPE_SECRET_KEY;
  const { priceId, priceType } = spanish ? { priceId: process.env.STRIPE_FREELA_ES_PRICE_ID, priceType: "es" } : getActivePriceId();
  if (!secretKey || !priceId) return json(res, 503, { message: "A compra ainda não está ativa. Estamos preparando a liberação com segurança." });

  if (process.env.VERCEL_ENV === "preview" && !String(secretKey).startsWith("sk_test_")) return json(res, 503, { message: "Checkout real indisponível nesta prévia." });
  const origin = getOrigin(req);
  const params = new URLSearchParams({
    mode: "payment",
    integration_identifier: "talkglobal_freela_qmznvrtc",
    customer_creation: "always",
    client_reference_id: productSlug,
    "line_items[0][price]": priceId,
    "line_items[0][quantity]": "1",
    success_url: spanish ? `${origin}${path}gracias/?session_id={CHECKOUT_SESSION_ID}` : `${origin}/freela-na-vida-real/obrigado/?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${origin}${path}?checkout=cancelled`,
    "metadata[product]": productSlug,
    "metadata[price_type]": priceType,
    "payment_intent_data[metadata][product]": productSlug,
    "payment_intent_data[metadata][price_type]": priceType
  });
  for (const [key, value] of Object.entries(adsMetadata(payload.openai_ads))) {
    params.set(`metadata[${key}]`, value);
    params.set(`payment_intent_data[metadata][${key}]`, value);
  }
  if (spanish) { params.set("payment_method_types[0]", "card"); params.set("locale", "es"); params.set("metadata[language]", "es"); params.set("payment_intent_data[metadata][language]", "es"); }
  const response = await fetch("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST",
    headers: { Authorization: `Bearer ${secretKey}`, "Stripe-Version": "2026-06-24.dahlia", "Content-Type": "application/x-www-form-urlencoded" },
    body: params.toString()
  });
  const data = await response.json();
  if (!response.ok) return json(res, response.status, { message: "Não foi possível iniciar a compra agora." });
  return json(res, 200, {
    url: data.url,
    value: Number.isInteger(data.amount_total) ? data.amount_total / 100 : 19.90,
    currency: String(data.currency || "brl").toUpperCase()
  });
}

async function readRawBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

function hasValidStripeSignature(payload, header, secret) {
  if (!header || !secret) return false;
  const parts = header.split(",").reduce((result, entry) => {
    const [key, ...value] = entry.split("=");
    if (!result[key]) result[key] = [];
    result[key].push(value.join("="));
    return result;
  }, {});
  const timestamp = Number(parts.t?.[0]);
  const signatures = parts.v1 || [];
  if (!Number.isFinite(timestamp) || signatures.length === 0) return false;
  if (Math.abs(Math.floor(Date.now() / 1000) - timestamp) > 300) return false;
  const expected = crypto.createHmac("sha256", secret).update(`${timestamp}.${payload}`).digest("hex");
  return signatures.some((received) => expected.length === received.length && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(received)));
}

async function webhook(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return json(res, 405, { message: "Método não permitido." });
  }
  const secret = process.env.STRIPE_FREELA_WEBHOOK_SECRET;
  if (!secret) return json(res, 503, { message: "Webhook ainda não configurado." });
  const rawBody = await readRawBody(req);
  if (!hasValidStripeSignature(rawBody, req.headers["stripe-signature"], secret)) return json(res, 400, { message: "Assinatura Stripe inválida." });
  let event;
  try { event = JSON.parse(rawBody); }
  catch { return json(res, 400, { message: "Evento inválido." }); }
  if (["checkout.session.completed", "checkout.session.async_payment_succeeded"].includes(event.type)) {
    const session = event.data?.object || {};
    const fulfilled = Boolean(purchaseLanguage(session));
    const measurement = await sendPurchase('stripe', session, Number(event.created) * 1000);
    if (measurement.retry) {
      console.warn('openai_ads_delivery', measurement.reason);
      return json(res, 503, { received: true, retry: true });
    }
    return json(res, 200, { received: true, fulfilled, session_id: fulfilled ? session.id : undefined });
  }
  return json(res, 200, { received: true, ignored: true });
}

async function getCheckoutSession(sessionId) {
  const secretKey = process.env.STRIPE_SECRET_KEY;
  if (!secretKey) return { error: "missing_secret" };
  const response = await fetch(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}`, { headers: { Authorization: `Bearer ${secretKey}`, "Stripe-Version": "2026-06-24.dahlia" } });
  const data = await response.json();
  return response.ok ? { session: data } : { error: "stripe_error", status: response.status };
}

function isPaidFreelaSession(session) {
  return session.livemode === true && session.metadata?.product === PRODUCT_SLUG
    && session.payment_status === "paid"
    && session.mode === "payment"
    && session.currency === "brl"
    && ALLOWED_AMOUNTS.has(session.amount_total);
}

function purchaseLanguage(session) {
  if (isPaidFreelaSession(session)) return "pt";
  if (session.livemode === true && session.metadata?.product === ES_PRODUCT_SLUG && session.metadata?.language === "es"
      && session.payment_status === "paid" && session.mode === "payment"
      && session.currency === "brl" && session.amount_total === 1499) return "es";
  return null;
}

async function status(req, res) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return json(res, 405, { message: "Método não permitido." });
  }
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const sessionId = url.searchParams.get("session_id") || "";
  if (!sessionId.startsWith("cs_")) return json(res, 400, { message: "Sessão de compra inválida." });

  const result = await getCheckoutSession(sessionId);
  if (result.error) return json(res, result.status || 503, { message: "Não foi possível confirmar o pagamento." });
  const session = result.session;
  const language = purchaseLanguage(session);
  if (!language) return json(res, 200, { paid: false });

  return json(res, 200, {
    paid: true,
    language,
    product_slug: session.metadata.product,
    transaction_id: session.id,
    value: session.amount_total / 100,
    currency: session.currency.toUpperCase(),
    price_type: session.metadata?.price_type || ""
  });
}

function mercadoPagoSandbox() {
  return process.env.VERCEL_ENV === "preview" && process.env.FREELA_MP_SANDBOX === "true";
}

function getMercadoPagoToken() {
  if (mercadoPagoSandbox()) return process.env.FREELA_MP_TEST_ACCESS_TOKEN || "";
  return process.env.MERCADOPAGO_ACCESS_TOKEN || "";
}

async function verifySandboxSeller(accessToken) {
  const sellerId = process.env.FREELA_MP_TEST_SELLER_ID;
  if (!/^\d+$/.test(sellerId || "") || !accessToken || accessToken === process.env.MERCADOPAGO_ACCESS_TOKEN)
    throw Error("Missing isolated test seller");
  const response = await fetch(`${MERCADOPAGO_API_BASE}/users/me`, {
    headers: { Authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(8000)
  });
  if (!response.ok) throw Error("Test seller verification failed");
  const seller = await response.json();
  if (String(seller.id) !== sellerId || !seller.tags?.includes("test_user"))
    throw Error("Credential is not for the configured test seller");
}

function checkoutReferenceToken(reference) {
  return crypto.createHmac("sha256", getMercadoPagoToken())
    .update(`freela-checkout-pro:${reference}`).digest("hex");
}

function mercadoPagoLanguage(payment) {
  const reference = String(payment?.external_reference || "");
  if (reference.startsWith(`${PRODUCT_SLUG}:`)) return "pt";
  if (reference.startsWith(`${ES_PRODUCT_SLUG}:`) && payment?.metadata?.product === ES_PRODUCT_SLUG && payment?.metadata?.language === "es") return "es";
  return null;
}

function hasCheckoutReferenceToken(payment, token) {
  const reference = String(payment?.external_reference || "");
  if (!getMercadoPagoToken() || !([PRODUCT_SLUG, ES_PRODUCT_SLUG].some(slug => reference.startsWith(`${slug}:`)))
      || !/^[a-f0-9]{64}$/.test(token)) return false;
  const expected = checkoutReferenceToken(reference);
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(token));
}

function isApprovedMercadoPagoCheckout(payment) {
  const sandbox = mercadoPagoSandbox();
  return payment?.status === "approved"
    && payment?.live_mode === !sandbox
    && (!sandbox || String(payment.collector_id) === process.env.FREELA_MP_TEST_SELLER_ID)
    && String(payment?.currency_id || "").toUpperCase() === "BRL"
    && amountToCents(payment?.transaction_amount) === PIX_AMOUNT_CENTS
    && Boolean(mercadoPagoLanguage(payment))
    && supportedPayment(payment);
}

let methodCache;
async function merchantPaymentMethods(accessToken) {
  const account = crypto.createHash("sha256").update(accessToken).digest("hex");
  if (methodCache?.account === account && Date.now() < methodCache.expires) return methodCache.methods;
  const response = await fetch(`${MERCADOPAGO_API_BASE}/v1/payment_methods`, {
    headers: { Authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(8000)
  });
  if (!response.ok) throw Error("Provider methods unavailable");
  const methods = checkoutPaymentMethods(await response.json());
  methodCache = { account, methods, expires: Date.now() + 600000 };
  return methods;
}

async function mercadoPagoCheckout(req, res) {
  if (req.method !== "POST") { res.setHeader("Allow", "POST"); return json(res, 405, { message: "Método não permitido." }); }
  let payload;
  try { payload = await readJsonBody(req); }
  catch { return json(res, 400, { message: "Dados de compra inválidos." }); }
  if (![PRODUCT_SLUG, ES_PRODUCT_SLUG].includes(payload?.product)) return json(res, 400, { message: "Produto inválido." });
  const spanish = payload.product === ES_PRODUCT_SLUG;
  const sandbox = mercadoPagoSandbox();
  if (spanish && !(sandbox ? process.env.FREELA_MP_TEST_ES_OBJECT : process.env.FREELA_ES_ENABLED === "true" && process.env.FREELA_ES_PRODUCT_OBJECT))
    return json(res, 503, { message: "La edición en español no está disponible." });
  const productSlug = spanish ? ES_PRODUCT_SLUG : PRODUCT_SLUG;
  // Prevent accidental live charges from automatic Vercel preview deployments.
  if (process.env.VERCEL_ENV === "preview" && !sandbox)
    return json(res, 503, { message: "Checkout indisponível nesta prévia. Use o ambiente de testes autorizado." });
  const accessToken = getMercadoPagoToken();
  if (!accessToken) return json(res, 503, { message: "Mercado Pago ainda não configurado." });
  const requestId = payload.request_id || crypto.randomUUID();
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(requestId))
    return json(res, 400, { message: "Identificação da tentativa inválida." });
  const externalReference = `${productSlug}:${requestId}`;
  const token = checkoutReferenceToken(externalReference);
  let paymentMethods;
  try {
    if (sandbox) await verifySandboxSeller(accessToken);
    paymentMethods = await merchantPaymentMethods(accessToken);
  }
  catch { return json(res, 503, { message: "Não foi possível consultar os meios de pagamento. Tente novamente." }); }
  // Never derive a payment return URL from a user-controlled Host header.
  const siteOrigin = sandbox ? `https://${process.env.VERCEL_URL}` : process.env.SITE_URL || "https://talkglobalapp.com";
  if (sandbox && !/^[a-z0-9][a-z0-9-]*\.vercel\.app$/i.test(process.env.VERCEL_URL || ""))
    return json(res, 503, { message: "Endereço da prévia de testes indisponível." });
  const destination = new URL(spanish ? `${ES_PATH}mercadopago/` : "/freela-na-vida-real/mercadopago/", siteOrigin);
  destination.searchParams.set("checkout_token", token);
  const notify = new URL("/api/freela-mercadopago-webhook", siteOrigin);
  const preference = {
    items: [{ id: productSlug, title: spanish ? "Freelance en la Vida Real - Ebook + Kit práctico" : PRODUCT_TITLE, quantity: 1, currency_id: "BRL", unit_price: PIX_AMOUNT_CENTS / 100 }],
    external_reference: externalReference,
    ...(!sandbox && { notification_url: notify.toString() }),
    back_urls: { success: destination.toString(), pending: destination.toString(), failure: destination.toString() },
    payment_methods: paymentMethods,
    auto_return: "approved",
    metadata: { product: productSlug, ...(spanish ? { language: "es" } : {}), ...adsMetadata(payload.openai_ads), product_version: "1.1" }
  };
  const response = await fetch(`${MERCADOPAGO_API_BASE}/checkout/preferences`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json", "X-Idempotency-Key": requestId },
    body: JSON.stringify(preference)
  });
  const data = await response.json().catch(() => ({}));
  const checkoutUrl = sandbox ? data.sandbox_init_point : data.init_point;
  if (!response.ok || !checkoutUrl) return json(res, 502, { message: "Não foi possível abrir o Mercado Pago." });
  const redirect = new URL(checkoutUrl);
  if (redirect.protocol !== "https:" || !(redirect.hostname === "mercadopago.com.br" || redirect.hostname.endsWith(".mercadopago.com.br") || redirect.hostname.endsWith(".mercadopago.com")))
    return json(res, 502, { message: "Endereço do checkout inválido." });
  const resume = new URL(destination);
  resume.searchParams.set("reference", externalReference);
  return json(res, 200, { url: redirect.toString(), resume_url: resume.pathname + resume.search, value: PIX_AMOUNT_CENTS / 100, currency: "BRL" });
}

async function mercadoPagoCheckoutStatus(req, res) {
  if (req.method !== "GET") { res.setHeader("Allow", "GET"); return json(res, 405, { message: "Método não permitido." }); }
  res.setHeader("Cache-Control", "private, no-store, max-age=0");
  const params = new URL(req.url, `http://${req.headers.host || "localhost"}`).searchParams;
  let paymentId = params.get("payment_id") || "";
  const reference = params.get("reference") || "";
  const token = params.get("checkout_token") || "";
  if (!/^[a-f0-9]{64}$/.test(token)) return json(res, 400, { message: "Identificação de compra inválida." });
  let result;
  if (paymentId) {
    if (!/^\d+$/.test(paymentId)) return json(res, 400, { message: "Identificação de compra inválida." });
    result = await getMercadoPagoPayment(paymentId);
  } else {
    if (!/^(?:freela-na-vida-real|freelance-en-la-vida-real):[a-f0-9-]{36}$/i.test(reference)
        || !hasCheckoutReferenceToken({ external_reference: reference }, token))
      return json(res, 403, { message: "Acesso a esta compra não autorizado." });
    const response = await fetch(`${MERCADOPAGO_API_BASE}/v1/payments/search?external_reference=${encodeURIComponent(reference)}&sort=date_created&criteria=desc&limit=50`, {
      headers: { Authorization: `Bearer ${getMercadoPagoToken()}` }, signal: AbortSignal.timeout(8000)
    });
    if (!response.ok) return json(res, 503, { message: "Não foi possível consultar o pagamento." });
    const search = await response.json();
    const matching = (search.results || []).filter(p => p.external_reference === reference);
    const payment = matching.find(isApprovedMercadoPagoCheckout) || matching[0];
    if (!payment) return json(res, 200, { paid: false, status: "pending", currency: "BRL" });
    paymentId = String(payment.id);
    // Search is used to locate the ID; always recheck current status directly.
    result = await getMercadoPagoPayment(paymentId);
  }
  if (result.error) return json(res, 503, { message: "Não foi possível consultar o pagamento." });
  if (!hasCheckoutReferenceToken(result.payment, token))
    return json(res, 403, { message: "Acesso a esta compra não autorizado." });
  const paid = isApprovedMercadoPagoCheckout(result.payment);
  return json(res, 200, {
    paid, status: result.payment?.status || "unknown",
    language: paid ? mercadoPagoLanguage(result.payment) : undefined,
    product_slug: paid ? (mercadoPagoLanguage(result.payment) === "es" ? ES_PRODUCT_SLUG : PRODUCT_SLUG) : undefined,
    transaction_id: paid ? `mp_${paymentId}` : undefined,
    value: paid ? PIX_AMOUNT_CENTS / 100 : undefined, currency: "BRL",
    download_url: paid ? `/api/freela-download?mp_payment_id=${encodeURIComponent(paymentId)}&mp_checkout_token=${encodeURIComponent(token)}` : undefined
  });
}

function pixPaymentToken(paymentId) {
  return crypto.createHmac("sha256", getMercadoPagoToken())
    .update(`freela-pix:${paymentId}`).digest("hex");
}

function hasPixPaymentToken(paymentId, token) {
  if (!getMercadoPagoToken() || !/^[a-f0-9]{64}$/.test(token)) return false;
  return crypto.timingSafeEqual(Buffer.from(pixPaymentToken(paymentId)), Buffer.from(token));
}

async function getMercadoPagoPayment(paymentId) {
  const accessToken = getMercadoPagoToken();
  if (!accessToken) return { error: "missing_mercadopago_token" };
  const response = await fetch(`${MERCADOPAGO_API_BASE}/v1/payments/${encodeURIComponent(paymentId)}`, {
    headers: { Authorization: `Bearer ${accessToken}` }
  });
  const data = await response.json().catch(() => ({}));
  return response.ok && String(data.id) === String(paymentId) ? { payment: data } : { error: "mercadopago_error", status: response.ok ? 502 : response.status };
}

function isFreelaPixPayment(payment) {
  const metadataProduct = payment?.metadata?.product;
  const reference = String(payment?.external_reference || "");
  return (
    payment?.status === "approved" &&
    payment?.live_mode === true &&
    payment?.payment_method_id === "pix" &&
    String(payment?.currency_id || "").toUpperCase() === "BRL" &&
    HISTORICAL_PIX_AMOUNTS.has(amountToCents(payment?.transaction_amount)) &&
    (metadataProduct === PRODUCT_SLUG || reference.startsWith(`${PRODUCT_SLUG}:`))
  );
}

function mapPixStatus(payment) {
  if (isFreelaPixPayment(payment)) return "approved";
  if (["pending", "in_process", "authorized"].includes(payment?.status)) return "pending";
  if (["rejected", "cancelled", "refunded", "charged_back"].includes(payment?.status)) return "rejected";
  return payment?.status === "approved" ? "unknown" : (payment?.status || "unknown");
}

function extractPixData(payment) {
  const transactionData = payment?.point_of_interaction?.transaction_data || {};
  return {
    paymentId: String(payment?.id || ""),
    status: mapPixStatus(payment),
    qrCode: transactionData.qr_code || "",
    qrCodeBase64: transactionData.qr_code_base64 || "",
    ticketUrl: transactionData.ticket_url || ""
  };
}

async function createPixPayment(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return json(res, 405, { message: "Método não permitido." });
  }

  let payload = {};
  try { payload = await readJsonBody(req); }
  catch { return json(res, 400, { message: "Payload inválido." }); }
  if (payload.product !== PRODUCT_SLUG) return json(res, 400, { message: "Produto inválido." });

  if (process.env.VERCEL_ENV === "preview") return json(res, 503, { message: "Pix indisponível nesta prévia." });
  const email = String(payload.email || "").trim().toLowerCase();
  if (!isValidEmail(email)) return json(res, 400, { message: "Informe um e-mail válido para gerar o Pix." });

  const accessToken = getMercadoPagoToken();
  if (!accessToken) return json(res, 503, { message: "Pix ainda não configurado." });

  const origin = getOrigin(req);
  const externalReference = `${PRODUCT_SLUG}:${crypto.randomUUID()}`;
  const body = {
    transaction_amount: PIX_AMOUNT_CENTS / 100,
    description: PRODUCT_TITLE,
    payment_method_id: "pix",
    notification_url: `${origin}/api/freela-mercadopago-webhook`,
    external_reference: externalReference,
    metadata: {
      product: PRODUCT_SLUG,
      ...adsMetadata(payload.openai_ads),
      product_version: "1.1",
      delivery: "Freela_na_Vida_Real_Kit.zip"
    },
    payer: { email }
  };

  const response = await fetch(`${MERCADOPAGO_API_BASE}/v1/payments`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      "X-Idempotency-Key": crypto.randomUUID()
    },
    body: JSON.stringify(body)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) return json(res, response.status, { message: "Não foi possível gerar o Pix agora." });

  const pix = extractPixData(data);
  if (!pix.paymentId || !pix.qrCode || !pix.qrCodeBase64) {
    return json(res, 502, { message: "O Mercado Pago não retornou os dados completos do Pix." });
  }

  return json(res, 200, {
    payment_id: pix.paymentId,
    payment_token: pixPaymentToken(pix.paymentId),
    status: pix.status,
    qr_code: pix.qrCode,
    qr_code_base64: pix.qrCodeBase64,
    ticket_url: pix.ticketUrl,
    amount: "R$19,90"
  });
}

async function pixStatus(req, res) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return json(res, 405, { message: "Método não permitido." });
  }
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const paymentId = url.searchParams.get("payment_id") || "";
  if (!/^\d+$/.test(paymentId)) return json(res, 400, { message: "Pagamento Pix inválido." });

  const paymentToken = url.searchParams.get("payment_token") || "";
  if (!hasPixPaymentToken(paymentId, paymentToken)) return json(res, 403, { message: "Acesso ao pagamento Pix inválido." });
  res.setHeader("Cache-Control", "private, no-store, max-age=0");
  const result = await getMercadoPagoPayment(paymentId);
  if (result.error) return json(res, result.status || 503, { message: "Não foi possível consultar o Pix." });

  const status = mapPixStatus(result.payment);
  const approved = isFreelaPixPayment(result.payment);
  return json(res, 200, {
    status,
    approved,
    download_url: approved ? `/api/freela-download?mp_payment_id=${encodeURIComponent(paymentId)}&payment_token=${encodeURIComponent(paymentToken)}` : undefined
  });
}

function hasValidMercadoPagoSignature(req) {
  const secret = process.env.MERCADOPAGO_WEBHOOK_SECRET;
  if (!secret) return false;
  const xSignature = String(req.headers["x-signature"] || "");
  const xRequestId = String(req.headers["x-request-id"] || "");
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const dataId = url.searchParams.get("data.id") || url.searchParams.get("id") || "";
  const parts = xSignature.split(",").reduce((result, entry) => {
    const [key, ...value] = entry.split("=");
    if (key) result[key.trim()] = value.join("=").trim();
    return result;
  }, {});
  if (!parts.ts || !parts.v1 || !xRequestId || !dataId) return false;
  const manifest = `id:${dataId};request-id:${xRequestId};ts:${parts.ts};`;
  const expected = crypto.createHmac("sha256", secret).update(manifest).digest("hex");
  return expected.length === parts.v1.length && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(parts.v1));
}

async function mercadoPagoWebhook(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return json(res, 405, { message: "Método não permitido." });
  }
  if (!hasValidMercadoPagoSignature(req)) return json(res, 401, { message: "Assinatura Mercado Pago inválida." });

  let payload = {};
  try { payload = await readJsonBody(req); }
  catch { return json(res, 400, { message: "Evento inválido." }); }

  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const eventType = payload.type || payload.topic || url.searchParams.get("type") || url.searchParams.get("topic") || "";
  const paymentId = url.searchParams.get("data.id") || url.searchParams.get("id") || "";
  if (payload.data?.id != null && String(payload.data.id) !== paymentId) return json(res, 400, { message: "ID do evento divergente." });
  if (eventType !== "payment" || !/^\d+$/.test(String(paymentId))) {
    return json(res, 200, { received: true, ignored: true });
  }

  const result = await getMercadoPagoPayment(String(paymentId));
  if (result.error) return json(res, 503, { received: true, pending_validation: true });
  const measurement = await sendPurchase('mercadopago', result.payment);
  if (measurement.retry) {
    console.warn('openai_ads_delivery', measurement.reason);
    return json(res, 503, { received: true, retry: true });
  }
  return json(res, 200, {
    received: true,
    fulfilled: isFreelaPixPayment(result.payment) || isApprovedMercadoPagoCheckout(result.payment),
    payment_id: (isFreelaPixPayment(result.payment) || isApprovedMercadoPagoCheckout(result.payment)) ? String(paymentId) : undefined
  });
}

async function getSignedProductUrl(license) {
  const sandbox = mercadoPagoSandbox();
  const supabaseUrl = sandbox ? process.env.FREELA_MP_TEST_STORAGE_URL : process.env.SUPABASE_URL;
  const serviceRoleKey = sandbox ? process.env.FREELA_MP_TEST_STORAGE_KEY : process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceRoleKey) return { error: "missing_storage_config" };
  if (sandbox && (supabaseUrl === process.env.SUPABASE_URL || serviceRoleKey === process.env.SUPABASE_SERVICE_ROLE_KEY))
    return { error: "shared_storage_config" };
  const bucket = sandbox ? process.env.FREELA_MP_TEST_STORAGE_BUCKET : process.env.FREELA_PRODUCT_BUCKET || DEFAULT_BUCKET;
  const object = sandbox
    ? (license.language === "es" ? process.env.FREELA_MP_TEST_ES_OBJECT : process.env.FREELA_MP_TEST_PT_OBJECT)
    : (license.language === "es" ? process.env.FREELA_ES_PRODUCT_OBJECT : process.env.FREELA_PRODUCT_OBJECT || DEFAULT_OBJECT);
  if (!bucket || !object) return { error: "missing_product" };
  const supabase = createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false, autoRefreshToken: false } });
  try {
    const signedUrl = await licensedProductUrl(
      supabase.storage.from(bucket),
      object, license, SIGNED_URL_TTL_SECONDS);
    return { signedUrl };
  } catch {
    // Fail closed: never deliver the unmarked original if personalization fails.
    return { error: "licensed_storage_error" };
  }
}

async function download(req, res) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return json(res, 405, { message: "Método não permitido." });
  }
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const sessionId = url.searchParams.get("session_id") || "";
  const paymentId = url.searchParams.get("mp_payment_id") || "";
  if (mercadoPagoSandbox() && (sessionId || !url.searchParams.get("mp_checkout_token")))
    return json(res, 403, { message: "Pagamento de teste não confirmado para este produto." });
  let license;
  res.setHeader("Cache-Control", "private, no-store, max-age=0");
  if (sessionId) {
    if (!sessionId.startsWith("cs_")) return json(res, 400, { message: "Sessão de compra inválida." });
    const result = await getCheckoutSession(sessionId);
    if (result.error) return json(res, result.status || 503, { message: "Não foi possível confirmar o pagamento." });
    const session = result.session;
    const language = purchaseLanguage(session);
    const valid = Boolean(language);
    if (!valid) return json(res, 403, { message: "Pagamento não confirmado para este produto." });
    license = { ...purchaseLicense("stripe", session), language };
  
  } else if (paymentId) {
    if (!/^\d+$/.test(paymentId)) return json(res, 400, { message: "Pagamento Pix inválido." });
    const paymentToken = url.searchParams.get("payment_token") || "";
    const checkoutToken = url.searchParams.get("mp_checkout_token") || "";
    if (checkoutToken) {
      const result = await getMercadoPagoPayment(paymentId);
      if (result.error) return json(res, result.status || 503, { message: "Não foi possível confirmar o pagamento." });
      if (!hasCheckoutReferenceToken(result.payment, checkoutToken) || !isApprovedMercadoPagoCheckout(result.payment))
        return json(res, 403, { message: "Pagamento não confirmado para este produto." });
      license = { ...purchaseLicense("mercadopago", result.payment), language: mercadoPagoLanguage(result.payment) };
    } else {
      if (!hasPixPaymentToken(paymentId, paymentToken)) return json(res, 403, { message: "Acesso ao pagamento Pix inválido." });
      const result = await getMercadoPagoPayment(paymentId);
      if (result.error) return json(res, result.status || 503, { message: "Não foi possível confirmar o Pix." });
      if (!isFreelaPixPayment(result.payment)) return json(res, 403, { message: "Pagamento Pix não confirmado para este produto." });
      license = purchaseLicense("pix", result.payment);
    }
  } else {
    return json(res, 400, { message: "Sessão de compra não encontrada." });
  }
  const product = await getSignedProductUrl(license);
  if (product.error) return json(res, 503, { message: "O kit digital ainda não está disponível no armazenamento privado." });
  res.statusCode = 302;
  res.setHeader("Location", product.signedUrl);
  res.setHeader("Cache-Control", "private, no-store, max-age=0");
  res.end();
}

export default async function handler(req, res) {
  const action = getAction(req);
  if (mercadoPagoSandbox()) {
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
    res.setHeader("Cache-Control", "private, no-store, max-age=0");
    if (!["mercadopago-checkout", "mercadopago-checkout-status", "download"].includes(action))
      return json(res, 404, { message: "Rota não encontrada." });
  }
  if (action === "readiness") {
    if (process.env.VERCEL_ENV !== "preview" || req.method !== "GET") return json(res,404,{message:"Rota não encontrada."});
    res.setHeader("Cache-Control","private, no-store");
    res.setHeader("X-Robots-Tag","noindex, nofollow");
    const {readiness}=await import("../lib/freela-readiness.js");
    const params=new URL(req.url,'http://localhost').searchParams;
    return json(res,200,await readiness(process.env,fetch,{deliveryProbe:params.get('delivery_probe')==='1'}));
  }
  if (action === "checkout") return checkout(req, res);
  if (action === "mercadopago-checkout") return mercadoPagoCheckout(req, res);
  if (action === "mercadopago-checkout-status") return mercadoPagoCheckoutStatus(req, res);
  if (action === "webhook") return webhook(req, res);
  if (action === "status") return status(req, res);
  if (action === "pix") return createPixPayment(req, res);
  if (action === "pix-status") return pixStatus(req, res);
  if (action === "mercadopago-webhook") return mercadoPagoWebhook(req, res);
  if (action === "download") return download(req, res);
  return json(res, 404, { message: "Rota não encontrada." });
}


