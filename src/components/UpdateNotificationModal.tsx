import React, { useState, useEffect, useRef } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { RefreshCw, Sparkles, X, Check } from 'lucide-react';
import { doc, onSnapshot, getDocFromServer } from 'firebase/firestore';
import { db } from '../lib/firebase';
import { applyHardAppUpdate, fetchLatestServerVersion } from '../utils/appUpdater';

// Running build time and version baked into bundle at build time
const RUNNING_BUILD_TIME = (typeof __APP_BUILD_TIME__ !== 'undefined' && Number(__APP_BUILD_TIME__))
  ? Number(__APP_BUILD_TIME__)
  : 0;

const RUNNING_VERSION = (typeof __APP_VERSION__ !== 'undefined' && __APP_VERSION__)
  ? __APP_VERSION__
  : '2.5.17';

function compareSemver(a?: string | null, b?: string | null): number {
  const clean = (v?: string | null) =>
    String(v || '')
      .trim()
      .replace(/^v/i, '')
      .split('.')
      .map((n) => parseInt(n.replace(/\D/g, ''), 10) || 0);
  const pa = clean(a);
  const pb = clean(b);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const va = pa[i] || 0;
    const vb = pb[i] || 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}

export default function UpdateNotificationModal() {
  const [hasUpdate, setHasUpdate] = useState(false);
  const [isMinimized, setIsMinimized] = useState(false);
  const [isUpdating, setIsUpdating] = useState(false);
  const [latestBuildTime, setLatestBuildTime] = useState<number>(0);
  const [latestVersion, setLatestVersion] = useState<string>(RUNNING_VERSION);
  const [latestSource, setLatestSource] = useState<'http' | 'firestore' | 'event'>('http');
  const isCheckingRef = useRef(false);
  const latestBroadcastTimeRef = useRef<number>(0);
  const activeSourceRef = useRef<'http' | 'firestore' | 'event'>('http');

  // Sync running HTTP build time with localStorage cleanly and strip temporary _v reload param
  useEffect(() => {
    try {
      const currentUrl = new URL(window.location.href);
      if (currentUrl.searchParams.has('_v')) {
        currentUrl.searchParams.delete('_v');
        window.history.replaceState({}, '', currentUrl.toString());
      }

      if (RUNNING_BUILD_TIME > 0) {
        const stored = localStorage.getItem('hbn1_applied_build_time');
        const storedTime = stored ? Number(stored) : 0;
        if (!storedTime || storedTime < RUNNING_BUILD_TIME) {
          localStorage.setItem('hbn1_applied_build_time', String(RUNNING_BUILD_TIME));
        }
        localStorage.setItem('hbn1_applied_version', RUNNING_VERSION);
      }
    } catch (_) {}
  }, []);

  // Evaluate HTTP builds vs Firestore broadcast events independently
  const evaluateVersion = (
    serverTime: number,
    versionStr?: string,
    source: 'http' | 'firestore' | 'event' = 'http'
  ) => {
    const cleanVersion = versionStr ? String(versionStr).trim() : '';

    if (source === 'event') {
      const eventTime = serverTime > 0 ? serverTime : Date.now();
      setLatestBuildTime(eventTime);
      setLatestSource('event');
      activeSourceRef.current = 'event';
      if (cleanVersion) setLatestVersion(cleanVersion);
      setHasUpdate(true);
      setIsMinimized(false);
      return;
    }

    let ackedAppliedTime = 0;
    let ackedBroadcastTime = 0;
    let ackedVersion = '';
    let silencedKey = '';
    let dismissedKey = '';
    try {
      ackedAppliedTime = Number(localStorage.getItem('hbn1_applied_build_time') || 0) || 0;
      ackedBroadcastTime = Number(localStorage.getItem('hbn1_acked_broadcast_time') || 0) || 0;
      ackedVersion = localStorage.getItem('hbn1_applied_version') || '';
      silencedKey = sessionStorage.getItem('hbn1_silenced_build_time') || '';
      dismissedKey = sessionStorage.getItem('hbn1_dismissed_build_time') || '';
    } catch (_) {}

    if (source === 'http') {
      const baselineHttpTime = Math.max(RUNNING_BUILD_TIME, ackedAppliedTime);
      const isServerVersionNewer = Boolean(cleanVersion && compareSemver(cleanVersion, RUNNING_VERSION) > 0);
      const isAckedVersionEqualOrNewer = Boolean(cleanVersion && ackedVersion && compareSemver(ackedVersion, cleanVersion) >= 0);

      const isNewerTimestamp =
        serverTime > 0 &&
        baselineHttpTime > 0 &&
        serverTime > baselineHttpTime + 3000;

      const shouldShowForVersion =
        isServerVersionNewer && (!isAckedVersionEqualOrNewer || serverTime > ackedAppliedTime + 3000);

      const isSameVersionNewBuild =
        (!cleanVersion || compareSemver(cleanVersion, RUNNING_VERSION) === 0) && isNewerTimestamp;

      if (shouldShowForVersion || isSameVersionNewBuild) {
        const triggerKey = `${cleanVersion || RUNNING_VERSION}_${serverTime}`;
        if (silencedKey === triggerKey || silencedKey === String(serverTime)) {
          return;
        }
        setLatestBuildTime(serverTime);
        setLatestSource('http');
        activeSourceRef.current = 'http';
        if (cleanVersion) setLatestVersion(cleanVersion);
        setHasUpdate(true);
        setIsMinimized(dismissedKey === String(serverTime) || dismissedKey === triggerKey);
      } else if (activeSourceRef.current === 'http') {
        setHasUpdate(false);
      }
      return;
    }

    // Firestore broadcast: never trigger for versions strictly older than running bundle,
    // and never trigger if timestamp is already covered by current build or previous ack.
    if (!serverTime || isNaN(serverTime) || serverTime <= 0) return;

    latestBroadcastTimeRef.current = Math.max(latestBroadcastTimeRef.current, serverTime);

    if (cleanVersion && compareSemver(cleanVersion, RUNNING_VERSION) < 0) {
      return;
    }

    const baselineBroadcastTime = Math.max(RUNNING_BUILD_TIME, ackedAppliedTime, ackedBroadcastTime);
    const isNewerFsVersion =
      Boolean(cleanVersion && compareSemver(cleanVersion, RUNNING_VERSION) > 0) &&
      (!ackedVersion || compareSemver(cleanVersion, ackedVersion) > 0);
    const isNewBroadcast = serverTime > baselineBroadcastTime + 3000;

    if (isNewBroadcast || isNewerFsVersion) {
      const triggerKey = `${cleanVersion || RUNNING_VERSION}_${serverTime}`;
      if (silencedKey === triggerKey || silencedKey === String(serverTime)) {
        return;
      }
      setLatestBuildTime(serverTime);
      setLatestSource('firestore');
      activeSourceRef.current = 'firestore';
      if (cleanVersion) setLatestVersion(cleanVersion);
      setHasUpdate(true);
      setIsMinimized(dismissedKey === String(serverTime) || dismissedKey === triggerKey);
    }
  };

  // Fetch version from server endpoints and check Firestore from server on resume
  const checkVersion = async (alsoCheckFirestoreFromServer = false) => {
    if (isCheckingRef.current || isUpdating) return;
    isCheckingRef.current = true;

    try {
      const swReg = (window as any).__swRegistration;
      if (swReg && typeof swReg.update === 'function') {
        swReg.update().catch(() => {});
      }

      const data = await fetchLatestServerVersion();
      if (data && (typeof data.buildTime === 'number' || data.version)) {
        evaluateVersion(Number(data.buildTime || 0), data.version, 'http');
      }

      if (alsoCheckFirestoreFromServer) {
        try {
          const versionDocRef = doc(db, 'system_settings', 'app_version');
          const snap = await getDocFromServer(versionDocRef);
          if (snap.exists()) {
            const fsData = snap.data();
            if (fsData?.buildTime) {
              evaluateVersion(Number(fsData.buildTime), fsData.version, 'firestore');
            }
          }
        } catch (_) {}
      }
    } catch (err) {
      console.debug('[UpdateSystem] Erro ao verificar versão:', err);
    } finally {
      isCheckingRef.current = false;
    }
  };

  useEffect(() => {
    // 1. Initial check on mount
    checkVersion(true);

    // 2. Periodic HTTP polling every 25 seconds
    const interval = setInterval(() => checkVersion(false), 25000);

    // 3. Real-time Firestore listener (ignoring pure metadata-only snapshots)
    let unsubscribeFirestore: (() => void) | null = null;
    try {
      const versionDocRef = doc(db, 'system_settings', 'app_version');
      unsubscribeFirestore = onSnapshot(
        versionDocRef,
        (snapshot) => {
          if (snapshot.exists() && !snapshot.metadata.fromCache) {
            const firestoreData = snapshot.data();
            if (firestoreData?.buildTime) {
              evaluateVersion(Number(firestoreData.buildTime), firestoreData.version, 'firestore');
            }
          }
        },
        (err) => {
          console.debug('[UpdateSystem] Firestore realtime listener info:', err.message);
        }
      );
    } catch (err) {
      console.debug('[UpdateSystem] Falha ao conectar snapshot Firestore:', err);
    }

    // 4. Custom window event for manual testing or SW notifications
    const handleTrigger = (e: any) => {
      if (e.detail?.buildTime) {
        evaluateVersion(Number(e.detail.buildTime), e.detail.version, 'event');
      } else if (e.detail?.type === 'sw-update') {
        checkVersion(false);
      }
    };
    window.addEventListener('app-update-available', handleTrigger);

    // 5. Visibility, Focus, Pageshow (BFCache on mobile Safari/Chrome), and Online triggers
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        checkVersion(true);
      }
    };
    const handlePageShow = (e: PageTransitionEvent) => {
      if (e.persisted) {
        checkVersion(true);
      }
    };
    const handleResume = () => checkVersion(true);

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('focus', handleResume);
    window.addEventListener('pageshow', handlePageShow);
    window.addEventListener('online', handleResume);

    return () => {
      clearInterval(interval);
      if (unsubscribeFirestore) unsubscribeFirestore();
      window.removeEventListener('app-update-available', handleTrigger);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('focus', handleResume);
      window.removeEventListener('pageshow', handlePageShow);
      window.removeEventListener('online', handleResume);
    };
  }, []);

  const handleApplyUpdate = async () => {
    setIsUpdating(true);
    setHasUpdate(false);
    try {
      await applyHardAppUpdate({
        targetBuildTime: latestBuildTime > 0 ? latestBuildTime : undefined,
        targetVersion: latestVersion || undefined,
        source: latestSource,
        broadcastBuildTime: latestBroadcastTimeRef.current > 0 ? latestBroadcastTimeRef.current : undefined,
      });
    } catch (e) {
      console.error('[UpdateSystem] Erro ao aplicar atualização:', e);
      window.location.reload();
    }
  };

  const handleDismiss = () => {
    try {
      sessionStorage.setItem('hbn1_dismissed_build_time', String(latestBuildTime || Date.now()));
    } catch (_) {}
    setIsMinimized(true);
  };

  const handleSilenceSession = (e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      const key = `${latestVersion || RUNNING_VERSION}_${latestBuildTime || 0}`;
      sessionStorage.setItem('hbn1_silenced_build_time', key);
      if (latestBuildTime > 0) {
        sessionStorage.setItem('hbn1_dismissed_build_time', String(latestBuildTime));
      }
    } catch (_) {}
    setHasUpdate(false);
  };

  if (!hasUpdate) return null;

  return (
    <AnimatePresence>
      {/* Minimized floating button positioned on bottom-left so it never covers the bottom-right floating cart button */}
      {isMinimized && (
        <motion.div
          initial={{ y: 50, opacity: 0, scale: 0.9 }}
          animate={{ y: 0, opacity: 1, scale: 1 }}
          exit={{ y: 50, opacity: 0, scale: 0.9 }}
          className="fixed bottom-6 left-4 sm:left-6 z-[99999] flex items-center gap-1.5"
        >
          <button
            type="button"
            onClick={() => setIsMinimized(false)}
            className="flex items-center gap-2 px-3.5 py-2.5 bg-gradient-to-r from-orange-600 to-amber-600 hover:from-orange-500 hover:to-amber-500 text-white rounded-full shadow-2xl shadow-orange-950/40 border border-orange-400/50 text-[11px] font-black uppercase tracking-wider cursor-pointer active:scale-95 transition-all group"
          >
            <span className="relative flex h-2 w-2">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-white opacity-75"></span>
              <span className="relative inline-flex rounded-full h-2 w-2 bg-white"></span>
            </span>
            <RefreshCw size={14} className="group-hover:rotate-180 transition-transform duration-500" />
            <span className="sm:hidden">Atualizar</span>
            <span className="hidden sm:inline">Atualização Pronta</span>
          </button>
          <button
            type="button"
            onClick={handleSilenceSession}
            title="Ocultar aviso nesta sessão"
            aria-label="Ocultar aviso"
            className="w-7 h-7 rounded-full bg-slate-900/85 hover:bg-slate-800 text-white/90 hover:text-white flex items-center justify-center shadow-lg border border-white/15 cursor-pointer transition-colors"
          >
            <X size={13} />
          </button>
        </motion.div>
      )}

      {/* Full Attention Modal */}
      {!isMinimized && (
        <div className="fixed inset-0 z-[99999] flex items-center justify-center p-4 bg-black/80 backdrop-blur-md">
          <motion.div
            initial={{ opacity: 0, scale: 0.92, y: 20 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.92, y: 20 }}
            transition={{ type: 'spring', damping: 25, stiffness: 300 }}
            className="bg-white dark:bg-[#1E1E1E] text-slate-800 dark:text-white rounded-[32px] w-full max-w-md p-6 sm:p-8 shadow-2xl border border-orange-500/40 relative overflow-hidden"
          >
            {/* Top decorative accent glow */}
            <div className="absolute -top-16 -left-16 w-44 h-44 bg-orange-500/25 rounded-full blur-3xl pointer-events-none" />
            <div className="absolute -bottom-16 -right-16 w-44 h-44 bg-amber-500/25 rounded-full blur-3xl pointer-events-none" />

            {/* Close / Minimize button */}
            <button
              onClick={handleDismiss}
              className="absolute top-5 right-5 p-2 rounded-full text-slate-400 hover:text-slate-700 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
              title="Lembrar mais tarde"
            >
              <X size={18} />
            </button>

            <div className="text-center space-y-4 relative z-10">
              {/* Icon */}
              <div className="w-16 h-16 mx-auto rounded-3xl bg-gradient-to-tr from-orange-500 to-amber-400 flex items-center justify-center text-white shadow-xl shadow-orange-500/30 ring-4 ring-orange-500/15">
                <Sparkles size={32} className="animate-pulse" />
              </div>

              {/* Status Badge */}
              <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-orange-100 dark:bg-orange-950/70 text-orange-600 dark:text-orange-400 text-xs font-black tracking-wider uppercase border border-orange-200 dark:border-orange-800/60">
                <span className="w-2 h-2 rounded-full bg-orange-500 animate-ping" />
                Nova Versão do Sistema {latestVersion ? `v${latestVersion}` : ''}
              </div>

              {/* Title & Description */}
              <div className="space-y-2">
                <h3 className="text-2xl font-black tracking-tight text-slate-900 dark:text-white leading-tight">
                  Atualização Disponível!
                </h3>
                <p className="text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
                  Novas modificações e melhorias foram publicadas pelo <span className="font-bold text-orange-600 dark:text-orange-400">Studio IA</span>.
                </p>
                <p className="text-xs text-slate-400 dark:text-slate-400">
                  Clique no botão abaixo para carregar e aplicar as alterações instantaneamente, sem perder seus dados ou pedidos em andamento.
                </p>
              </div>

              {/* Benefits list */}
              <div className="p-3.5 bg-slate-50 dark:bg-slate-900/70 rounded-2xl border border-slate-200/80 dark:border-slate-800 text-left space-y-2 text-xs">
                <div className="flex items-center gap-2 text-slate-700 dark:text-slate-300">
                  <Check size={14} className="text-green-500 shrink-0 font-bold" />
                  <span>Sincronização imediata de novos recursos</span>
                </div>
                <div className="flex items-center gap-2 text-slate-700 dark:text-slate-300">
                  <Check size={14} className="text-green-500 shrink-0 font-bold" />
                  <span>Limpeza automática de cache e arquivos antigos</span>
                </div>
                <div className="flex items-center gap-2 text-slate-700 dark:text-slate-300">
                  <Check size={14} className="text-green-500 shrink-0 font-bold" />
                  <span>Replicado para vendedores e links de clientes</span>
                </div>
              </div>

              {/* Action Buttons */}
              <div className="pt-2 space-y-2.5">
                <button
                  disabled={isUpdating}
                  onClick={handleApplyUpdate}
                  className="w-full py-3.5 px-6 rounded-2xl bg-gradient-to-r from-orange-600 to-amber-600 hover:from-orange-500 hover:to-amber-500 text-white font-black text-sm uppercase tracking-wider flex items-center justify-center gap-2.5 shadow-xl shadow-orange-600/30 active:scale-[0.98] transition-all cursor-pointer disabled:opacity-75"
                >
                  <RefreshCw size={18} className={isUpdating ? "animate-spin" : ""} />
                  <span>{isUpdating ? "Aplicando Alterações..." : "Atualizar e Aplicar Agora"}</span>
                </button>

                <button
                  disabled={isUpdating}
                  onClick={handleDismiss}
                  className="w-full py-2.5 px-4 rounded-xl text-xs font-bold text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-white transition-colors cursor-pointer"
                >
                  Lembrar mais tarde
                </button>
              </div>
            </div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}
