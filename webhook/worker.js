/**
 * WashCo Pros — Stripe Webhook Cloudflare Worker
 *
 * Verifies Stripe-Signature headers using Web Crypto (HMAC-SHA256) and updates
 * matching listing documents in Firestore via the Firestore REST API:
 *   projects/{FIREBASE_PROJECT_ID}/databases/(default)/documents/directories/washco-pros/listings/{listingId}
 *
 * Required environment secrets/variables:
 *   - STRIPE_WEBHOOK_SECRET
 *   - FIREBASE_PROJECT_ID
 *   - FIREBASE_CLIENT_EMAIL
 *   - FIREBASE_PRIVATE_KEY
 */

const LISTINGS_COLLECTION = 'directories/washco-pros/listings';
const SIGNATURE_TOLERANCE_SECONDS = 300; // 5 minutes
const encoder = new TextEncoder();

export default {
  async fetch(request, env) {
    if (request.method !== 'POST') {
      return jsonResponse({ error: 'Method Not Allowed' }, 405);
    }

    const signatureHeader = request.headers.get('Stripe-Signature');
    if (!signatureHeader) {
      return jsonResponse({ error: 'Missing Stripe-Signature header' }, 400);
    }

    const rawBody = await request.text();
    const isValid = await verifyStripeSignature(
      rawBody,
      signatureHeader,
      env.STRIPE_WEBHOOK_SECRET
    );

    if (!isValid) {
      return jsonResponse({ error: 'Invalid Stripe-Signature' }, 400);
    }

    let event;
    try {
      event = JSON.parse(rawBody);
    } catch {
      return jsonResponse({ error: 'Invalid JSON payload' }, 400);
    }

    const action = resolveEventAction(event);
    if (!action) {
      return jsonResponse({ received: true, ignored: true, type: event.type }, 200);
    }

    if (!action.listingId) {
      return jsonResponse(
        {
          received: true,
          skipped: true,
          reason: 'No listingId/slug found in Stripe metadata or client_reference_id',
          type: event.type
        },
        200
      );
    }

    try {
      const accessToken = await getGoogleAccessToken(
        env.FIREBASE_CLIENT_EMAIL,
        env.FIREBASE_PRIVATE_KEY
      );

      const docUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
        env.FIREBASE_PROJECT_ID
      )}/databases/(default)/documents/${LISTINGS_COLLECTION}/${encodeURIComponent(
        action.listingId
      )}`;

      // Never downgrade or modify listings whose current status is "free"
      if (action.targetStatus === 'legacy') {
        const existingRes = await fetch(docUrl, {
          headers: { Authorization: `Bearer ${accessToken}` }
        });

        if (existingRes.status === 404) {
          return jsonResponse(
            { received: true, skipped: true, reason: 'Listing not found', listingId: action.listingId },
            200
          );
        }

        if (!existingRes.ok) {
          const text = await existingRes.text();
          return jsonResponse({ error: 'Failed to read Firestore listing', detail: text }, 502);
        }

        const existingDoc = await existingRes.json();
        const currentStatus = existingDoc?.fields?.status?.stringValue;
        if (currentStatus === 'free') {
          return jsonResponse(
            {
              received: true,
              skipped: true,
              reason: 'Listing has status "free" and will not be modified',
              listingId: action.listingId
            },
            200
          );
        }
      }

      const fields = {
        status: { stringValue: action.targetStatus }
      };
      const maskParams = ['updateMask.fieldPaths=status'];

      if (action.currentPeriodEnd) {
        fields.currentPeriodEnd = { timestampValue: action.currentPeriodEnd };
        maskParams.push('updateMask.fieldPaths=currentPeriodEnd');
      }

      const patchRes = await fetch(`${docUrl}?${maskParams.join('&')}`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ fields })
      });

      if (!patchRes.ok) {
        const text = await patchRes.text();
        return jsonResponse({ error: 'Failed to update Firestore listing', detail: text }, 502);
      }

      return jsonResponse({
        received: true,
        updated: true,
        eventType: event.type,
        listingId: action.listingId,
        status: action.targetStatus,
        currentPeriodEnd: action.currentPeriodEnd || null
      });
    } catch (err) {
      return jsonResponse({ error: 'Webhook processing error', detail: err.message }, 500);
    }
  }
};

/**
 * Determine whether a Stripe event should promote a listing to "featured"
 * or move a paid listing to "legacy".
 */
function resolveEventAction(event) {
  const type = event?.type;
  const obj = event?.data?.object;
  if (!type || !obj) return null;

  const listingId = extractListingId(obj);

  if (type === 'checkout.session.completed') {
    const currentPeriodEnd = toIsoTimestamp(
      obj.current_period_end || obj.expires_at || obj.metadata?.currentPeriodEnd
    );
    return { listingId, targetStatus: 'featured', currentPeriodEnd };
  }

  if (type === 'invoice.paid') {
    const linePeriodEnd = obj.lines?.data?.[0]?.period?.end;
    const currentPeriodEnd = toIsoTimestamp(linePeriodEnd || obj.period_end);
    return { listingId, targetStatus: 'featured', currentPeriodEnd };
  }

  if (type === 'customer.subscription.updated') {
    const subStatus = String(obj.status || '').toLowerCase();
    const currentPeriodEnd = toIsoTimestamp(obj.current_period_end);

    if (subStatus === 'active' || subStatus === 'trialing') {
      return { listingId, targetStatus: 'featured', currentPeriodEnd };
    }
    if (subStatus === 'canceled' || subStatus === 'unpaid') {
      return { listingId, targetStatus: 'legacy', currentPeriodEnd };
    }
    return null;
  }

  if (type === 'customer.subscription.deleted') {
    const currentPeriodEnd = toIsoTimestamp(obj.current_period_end || obj.ended_at);
    return { listingId, targetStatus: 'legacy', currentPeriodEnd };
  }

  return null;
}

/**
 * Look up the Firestore document ID (listing slug) from common Stripe fields.
 */
function extractListingId(obj) {
  return (
    obj?.metadata?.listingId ||
    obj?.metadata?.slug ||
    obj?.subscription_details?.metadata?.listingId ||
    obj?.subscription_details?.metadata?.slug ||
    obj?.lines?.data?.[0]?.metadata?.listingId ||
    obj?.lines?.data?.[0]?.metadata?.slug ||
    obj?.client_reference_id ||
    null
  );
}

/**
 * Convert a Unix timestamp (seconds) or ISO string into a Firestore-safe ISO string.
 */
function toIsoTimestamp(value) {
  if (!value) return null;
  if (typeof value === 'number') {
    const d = new Date(value * 1000);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof value === 'string') {
    const asNum = Number(value);
    const d = Number.isFinite(asNum) && /^\d+$/.test(value)
      ? new Date(asNum * 1000)
      : new Date(value);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  return null;
}

/**
 * Verify Stripe-Signature header using HMAC-SHA256 and constant-time comparison.
 */
async function verifyStripeSignature(payload, header, secret) {
  if (!secret || !header) return false;

  const parts = header.split(',').map((p) => p.trim());
  const timestampPart = parts.find((p) => p.startsWith('t='));
  const signatures = parts
    .filter((p) => p.startsWith('v1='))
    .map((p) => p.slice(3));

  if (!timestampPart || signatures.length === 0) return false;

  const timestamp = timestampPart.slice(2);
  const tsSeconds = Number(timestamp);
  if (!Number.isFinite(tsSeconds)) return false;

  const nowSeconds = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - tsSeconds) > SIGNATURE_TOLERANCE_SECONDS) {
    return false;
  }

  const signedPayload = `${timestamp}.${payload}`;
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );

  const signatureBuffer = await crypto.subtle.sign('HMAC', key, encoder.encode(signedPayload));
  const computedHex = bufferToHex(signatureBuffer);

  return signatures.some((sig) => timingSafeEqual(computedHex, sig));
}

function bufferToHex(buffer) {
  return Array.from(new Uint8Array(buffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) {
    return false;
  }
  let mismatch = 0;
  for (let i = 0; i < a.length; i += 1) {
    mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return mismatch === 0;
}

/**
 * Mint a short-lived Google OAuth2 access token using a Firebase service account
 * for Firestore REST API writes.
 */
async function getGoogleAccessToken(clientEmail, privateKeyPem) {
  if (!clientEmail || !privateKeyPem) {
    throw new Error('Missing FIREBASE_CLIENT_EMAIL or FIREBASE_PRIVATE_KEY');
  }

  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT' };
  const claimSet = {
    iss: clientEmail,
    scope: 'https://www.googleapis.com/auth/datastore',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600
  };

  const unsignedJwt = `${base64UrlEncodeJson(header)}.${base64UrlEncodeJson(claimSet)}`;
  const cryptoKey = await importPrivateKey(privateKeyPem);
  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    cryptoKey,
    encoder.encode(unsignedJwt)
  );
  const jwt = `${unsignedJwt}.${base64UrlEncodeBytes(new Uint8Array(signature))}`;

  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt
    })
  });

  if (!tokenRes.ok) {
    const text = await tokenRes.text();
    throw new Error(`OAuth token exchange failed: ${text}`);
  }

  const data = await tokenRes.json();
  return data.access_token;
}

async function importPrivateKey(pem) {
  const normalized = pem
    .replace(/\\n/g, '\n')
    .replace(/-----BEGIN PRIVATE KEY-----/g, '')
    .replace(/-----END PRIVATE KEY-----/g, '')
    .replace(/\s+/g, '');

  const binary = atob(normalized);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }

  return crypto.subtle.importKey(
    'pkcs8',
    bytes.buffer,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );
}

function base64UrlEncodeJson(obj) {
  return base64UrlEncodeBytes(encoder.encode(JSON.stringify(obj)));
}

function base64UrlEncodeBytes(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}
