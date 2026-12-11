/**
 * Shared edge-compatible image proxy for Cloudflare Workers and Cloudflare Pages Functions.
 * Bypasses hotlink protection, referrer blocks, and CORS restrictions when exporting PDF/Excel
 * or loading catalog thumbnails on static/edge deployments.
 */

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': '*',
};

function safeDecode(val: string): string {
  try {
    return decodeURIComponent(val);
  } catch {
    return val;
  }
}

function unwrapImageUrl(rawUrl: string): string {
  let target = rawUrl.trim();
  if (!target) return '';

  // Fix double schemas (e.g. https://https://)
  target = target.replace(/^(https?:\/\/)+https?:\/\//i, 'https://');

  // Next.js / Nuxt / Vercel image wrappers
  if (target.includes('_next/image') || target.includes('/_ipx/') || target.includes('/_image?')) {
    try {
      const parsed = new URL(target.startsWith('http') ? target : `https://${target}`);
      const param = parsed.searchParams.get('url') || parsed.searchParams.get('src') || parsed.searchParams.get('img');
      if (param) {
        let decoded = safeDecode(param);
        if (decoded.startsWith('/')) decoded = `${parsed.origin}${decoded}`;
        target = unwrapImageUrl(decoded);
      }
    } catch {
      const m = target.match(/[?&](?:url|src|img)=([^&]+)/i);
      if (m?.[1]) target = unwrapImageUrl(safeDecode(m[1]));
    }
  }

  // Google Search / imgres wrapper
  if (target.includes('google.') && (target.includes('imgres') || target.includes('/url?'))) {
    const m = target.match(/[?&](?:imgurl|url|q)=(https?%3A%2F%2F[^&]+|https?:\/\/[^&]+)/i);
    if (m?.[1]) target = unwrapImageUrl(safeDecode(m[1]));
  }

  // Bing wrapper
  if (target.includes('bing.com') && (target.includes('mediaurl=') || target.includes('imgurl='))) {
    const m = target.match(/[?&](?:mediaurl|imgurl)=([^&]+)/i);
    if (m?.[1]) target = unwrapImageUrl(safeDecode(m[1]));
  }

  // Salsify transformation repair
  if (target.includes('images.salsify.com')) {
    target = target.replace(/\/s--[^/]+--\/c_limit[^/]+\//, '/').replace(/\/c_limit[^/]+\//, '/');
  }

  // Google Drive
  const driveMatch = target.match(/(?:drive\.google\.com\/file\/d\/|drive\.google\.com\/open\?id=|docs\.google\.com\/uc\?(?:export=download&)?id=)([a-zA-Z0-9_-]+)/);
  if (driveMatch?.[1]) {
    target = `https://lh3.googleusercontent.com/d/${driveMatch[1]}`;
  }

  // Dropbox
  if (target.includes('dropbox.com') && !target.includes('dl.dropboxusercontent.com')) {
    target = target.replace('www.dropbox.com', 'dl.dropboxusercontent.com').replace('?dl=0', '?dl=1');
  }

  return target;
}

async function fetchUpstreamImage(candidateUrl: string): Promise<Response | null> {
  const target = unwrapImageUrl(candidateUrl);
  if (!target) return null;

  if (target.startsWith('data:image/')) {
    const commaIdx = target.indexOf(',');
    if (commaIdx === -1) return null;
    const meta = target.slice(0, commaIdx);
    const mime = meta.match(/:(.*?);/)?.[1] || 'image/png';
    const b64 = target.slice(commaIdx + 1);
    try {
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return new Response(bytes, {
        status: 200,
        headers: {
          ...CORS_HEADERS,
          'Content-Type': mime,
          'Cache-Control': 'public, max-age=86400',
        },
      });
    } catch {
      return null;
    }
  }

  let origin = 'https://www.google.com';
  try {
    origin = new URL(target.startsWith('http') ? target : `https://${target}`).origin;
  } catch {
    return null;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8500);

  try {
    const upstream = await fetch(target, {
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        Accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
        Referer: `${origin}/`,
      },
    });

    if (!upstream.ok) return null;

    const ct = (upstream.headers.get('content-type') || '').toLowerCase();
    // Reject HTML / JSON error pages masquerading as 200 OK
    if (ct && !ct.startsWith('image/') && !ct.includes('octet-stream')) {
      return null;
    }

    const buf = await upstream.arrayBuffer();
    if (!buf || buf.byteLength < 100) return null;

    return new Response(buf, {
      status: 200,
      headers: {
        ...CORS_HEADERS,
        'Content-Type': ct.startsWith('image/') ? ct : 'image/jpeg',
        'Cache-Control': 'public, max-age=86400, stale-while-revalidate=604800',
      },
    });
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function handleCloudflareImageProxy(request: Request): Promise<Response> {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  const url = new URL(request.url);
  const rawUrl = url.searchParams.get('url') || '';
  const ean = url.searchParams.get('ean') || '';
  const desc = url.searchParams.get('desc') || '';
  const mfg = url.searchParams.get('mfg') || '';
  const strict = url.searchParams.get('strict') === '1';

  const cleanEan = ean.replace(/\D/g, '');

  // 1. Try primary image URL
  if (rawUrl) {
    const hit = await fetchUpstreamImage(rawUrl);
    if (hit) return hit;
  }

  // 2. Try Bluesoft Cosmos CDN by EAN
  if (cleanEan && cleanEan.length >= 7) {
    const cosmosHit = await fetchUpstreamImage(`https://cdn-cosmos.bluesoft.com.br/products/${cleanEan}`);
    if (cosmosHit) return cosmosHit;

    // 3. Try Open Food Facts by EAN
    const offHit = await fetchUpstreamImage(`https://images.openfoodfacts.org/images/products/${cleanEan}/1.jpg`);
    if (offHit) return offHit;
  }

  // In strict mode (used by PDF/Excel exporter), return 404 so client continues its own fallback chain
  // (images.weserv.nl -> manufacturer logo -> canvas badge) instead of receiving an SVG placeholder prematurely.
  if (strict) {
    return new Response(JSON.stringify({ error: 'Image not available' }), {
      status: 404,
      headers: {
        ...CORS_HEADERS,
        'Content-Type': 'application/json',
      },
    });
  }

  // 4. SVG placeholder badge for UI <img> tags
  const escapeXml = (s: string) =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const titleText = escapeXml((desc || mfg || 'PRODUTO').slice(0, 32).toUpperCase());
  const subText = escapeXml((mfg || 'VENDAS HBN1').slice(0, 24).toUpperCase());
  const cleanEanText = cleanEan ? `EAN: ${escapeXml(cleanEan)}` : '';

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="400" viewBox="0 0 400 400">
    <rect width="400" height="400" fill="#f8fafc"/>
    <rect x="24" y="24" width="352" height="352" rx="20" fill="#ffffff" stroke="#e2e8f0" stroke-width="3"/>
    <circle cx="200" cy="150" r="48" fill="#f1f5f9"/>
    <path d="M184 166 L216 166 L208 140 L198 152 L192 144 Z" fill="#94a3b8"/>
    <circle cx="214" cy="136" r="6" fill="#cbd5e1"/>
    <text x="200" y="240" font-family="-apple-system, BlinkMacSystemFont, Segoe UI, sans-serif" font-size="14" font-weight="700" fill="#1e293b" text-anchor="middle">${titleText}</text>
    <text x="200" y="268" font-family="-apple-system, BlinkMacSystemFont, Segoe UI, sans-serif" font-size="12" font-weight="600" fill="#f97316" text-anchor="middle">${subText}</text>
    ${cleanEanText ? `<text x="200" y="292" font-family="monospace" font-size="10" fill="#94a3b8" text-anchor="middle">${cleanEanText}</text>` : ''}
  </svg>`;

  return new Response(svg, {
    status: 200,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': 'image/svg+xml',
      'Cache-Control': 'public, max-age=3600',
    },
  });
}
