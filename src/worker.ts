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
      return new Response(
        JSON.stringify({ version: '2.5.15', buildTime: Date.now() }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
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
