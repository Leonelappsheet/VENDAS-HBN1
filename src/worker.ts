import { handleCloudflareImageProxy } from './utils/cloudflareProxyImage';

interface AssetsFetcher {
  fetch(request: Request): Promise<Response>;
}

interface Env {
  ASSETS: AssetsFetcher;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/api/proxy-image') {
      return handleCloudflareImageProxy(request);
    }

    if (url.pathname === '/api/version') {
      try {
        const versionReq = new Request(new URL('/version.json', request.url).toString(), {
          method: 'GET',
        });
        const assetRes = await env.ASSETS.fetch(versionReq);
        if (assetRes.ok) {
          const text = await assetRes.text();
          return new Response(text, {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              'Cache-Control': 'no-store, no-cache, must-revalidate',
            },
          });
        }
      } catch (_) {}

      return new Response(
        JSON.stringify({ version: '2.5.16', buildTime: 0 }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store, no-cache, must-revalidate',
          },
        }
      );
    }

    if (url.pathname.startsWith('/api/')) {
      return new Response(
        JSON.stringify({ ok: false, error: 'Static edge worker mode: use direct Google Sheets fallback' }),
        {
          status: 404,
          headers: {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*',
          },
        }
      );
    }

    return env.ASSETS.fetch(request);
  },
};
