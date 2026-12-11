export interface AppVersionPayload {
  version?: string;
  buildTime?: number;
}

export async function fetchLatestServerVersion(): Promise<AppVersionPayload | null> {
  const cacheBuster = Date.now();
  try {
    const res = await fetch(`/api/version?t=${cacheBuster}`, {
      headers: { 'Cache-Control': 'no-cache, no-store' },
      cache: 'no-store'
    });
    const ct = res.headers.get('content-type') || '';
    if (res.ok && ct.includes('application/json')) {
      return await res.json();
    }
  } catch (_) {}

  try {
    const res = await fetch(`/version.json?t=${cacheBuster}`, {
      headers: { 'Cache-Control': 'no-cache, no-store' },
      cache: 'no-store'
    });
    const ct = res.headers.get('content-type') || '';
    if (res.ok && ct.includes('application/json')) {
      return await res.json();
    }
  } catch (_) {}

  return null;
}

function clearCatalogAndProductLocalCaches(): void {
  try {
    const keysToRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (
        key &&
        (key.startsWith('VENDAS_cache_') ||
          key.startsWith('VENDAS_v4_cache_') ||
          key.startsWith('VENDAS_v5_cache_') ||
          key.startsWith('VENDAS_v6_cache_'))
      ) {
        keysToRemove.push(key);
      }
    }
    keysToRemove.forEach((k) => localStorage.removeItem(k));
  } catch (_) {}
}

export async function applyHardAppUpdate(options?: {
  targetBuildTime?: number;
  targetVersion?: string;
  source?: 'http' | 'firestore' | 'event';
  broadcastBuildTime?: number;
}): Promise<void> {
  try {
    let serverBuildTime = 0;
    let serverVersion = '';

    const serverData = await fetchLatestServerVersion();
    if (serverData?.buildTime) serverBuildTime = Number(serverData.buildTime);
    if (serverData?.version) serverVersion = String(serverData.version);

    const prevApplied = Number(localStorage.getItem('hbn1_applied_build_time') || 0);
    const prevAckedBroadcast = Number(localStorage.getItem('hbn1_acked_broadcast_time') || 0);
    const targetTime = Number(options?.targetBuildTime || 0);
    const broadcastTime = Number(options?.broadcastBuildTime || 0);

    const highestBuildTime = Math.max(prevApplied, serverBuildTime, targetTime);
    if (highestBuildTime > 0) {
      localStorage.setItem('hbn1_applied_build_time', String(highestBuildTime));
    }

    const highestBroadcastTime = Math.max(prevAckedBroadcast, broadcastTime, targetTime, serverBuildTime);
    if (highestBroadcastTime > 0) {
      localStorage.setItem('hbn1_acked_broadcast_time', String(highestBroadcastTime));
    }

    const effectiveVersion = serverVersion || options?.targetVersion || '';
    if (effectiveVersion) {
      localStorage.setItem('hbn1_applied_version', effectiveVersion);
    }
    sessionStorage.removeItem('hbn1_dismissed_build_time');
    sessionStorage.removeItem('hbn1_silenced_build_time');
  } catch (_) {}

  // Clear local catalog/client caches (preserves carts, user session, search state)
  clearCatalogAndProductLocalCaches();

  if (typeof (window as any).__updateSW === 'function') {
    try {
      await (window as any).__updateSW(true);
    } catch (_) {}
  }

  if ('caches' in window) {
    try {
      const keys = await caches.keys();
      await Promise.all(keys.map((k) => caches.delete(k)));
    } catch (_) {}
  }

  if ('serviceWorker' in navigator) {
    try {
      const registrations = await navigator.serviceWorker.getRegistrations();
      await Promise.all(
        registrations.map(async (reg) => {
          try {
            await reg.update();
          } catch (_) {}
          try {
            await reg.unregister();
          } catch (_) {}
        })
      );
    } catch (_) {}
  }

  setTimeout(() => {
    try {
      const currentUrl = new URL(window.location.href);
      currentUrl.searchParams.set('_v', Date.now().toString());
      window.location.replace(currentUrl.toString());
    } catch (_) {
      window.location.reload();
    }
  }, 300);
}
