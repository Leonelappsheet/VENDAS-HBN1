import { handleCloudflareImageProxy } from '../../src/utils/cloudflareProxyImage';

export const onRequest = async (context: { request: Request }) => {
  return handleCloudflareImageProxy(context.request);
};
