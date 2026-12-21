import type React from 'react';
import { useState, useEffect, useCallback, useMemo, useRef, lazy, Suspense } from 'react';
import { HashRouter, Routes, Route, Navigate, Link, useLocation } from 'react-router-dom';
import {
  Map as MapIcon,
  Target,
  Settings,
  Shield,
  Zap,
  Swords,
  Phone,
  WifiOff,
  LogOut,
} from 'lucide-react';
import { Toaster, toast } from 'sonner';
import type { Role, User } from './types';
import type { Coordinates, UpdatePrivateLocationInput } from './src/application';
import { updatePrivateLocation } from './src/application';
import { firebasePrivateLocationStore } from './src/infrastructure/firebase/locationStores';

import {
  determineGameWinner,
  getPlayerRole,
  getRoleForTeam,
  isGamePaused,
} from './src/game';

import { signOutCurrentUser } from './src/infrastructure/firebase/auth';
import { mergeUsersWithTeamStates } from './src/infrastructure/firebase/snapshotMappers';

import { ConfirmDialogProvider, useConfirm } from './src/contexts/ConfirmDialogContext';
import useAuthUser from './src/hooks/useAuthUser';
import useGameSubscriptions from './src/hooks/useGameSubscriptions';
import useMapGeolocation from './src/hooks/useMapGeolocation';
import useOnlineStatus from './src/hooks/useOnlineStatus';
import usePlayerAutoExpose from './src/hooks/usePlayerAutoExpose';
import { usePlayerGameplayActions } from './src/hooks/usePlayerGameplayActions';
import useWaitingAutoResume from './src/hooks/useWaitingAutoResume';
import ErrorBoundary from './src/components/ui/ErrorBoundary';
import LoadingSpinner from './src/components/ui/LoadingSpinner';
import FinalResultView from './src/components/game/FinalResultView';
import {
  Day1EndedScreen,
  GamePausedOverlay,
  PreGameWaitingScreen,
} from './src/components/game/GameStatusOverlays';
import SafetyActionDialog from './src/components/game/SafetyActionDialog';

// Route-based Code Splitting with React.lazy
const SetupView = lazy(() => import('./views/SetupView'));
const MapView = lazy(() => import('./views/MapView'));
const MissionView = lazy(() => import('./views/MissionView'));
const AdminView = lazy(() => import('./views/AdminView'));

function normalizeDirectAdminPath(): void {
  if (typeof window !== 'undefined' && window.location.pathname === '/admin' && !window.location.hash) {
    window.history.replaceState(null, '', '/#/admin');
  }
}

const App: React.FC = () => {
  normalizeDirectAdminPath();

  return (
    <HashRouter>
      <ConfirmDialogProvider>
        <AppContent />
      </ConfirmDialogProvider>
    </HashRouter>
  );
};

const AppContent: React.FC = () => {
  const location = useLocation();
  const isAdminPath = location.pathname === '/admin';
  const { authUserId, authReady, currentUser: rawCurrentUser, isAuthAdmin, initialLoading, setCurrentUser } = useAuthUser();
  const authUserIdRef = useRef(authUserId);
  useEffect(() => {
    authUserIdRef.current = authUserId;
  }, [authUserId]);

  const onBroadcast = useCallback((message: string) => {
    toast.info(`【運営からの通知】\n\n${message}`, { duration: 10000 });
  }, []);

  const onConfigError = useCallback((err: Error) => {
    const code = (err as { code?: string })?.code;
    if (code === 'permission-denied') return;
    toast.error('設定データの取得に失敗しました。通信環境をご確認ください。');
  }, []);

  const isAdmin = isAuthAdmin;
  const canSubscribeParticipants = Boolean(authUserId) && (isAdmin || Boolean(rawCurrentUser));
  const canSubscribeConfig = canSubscribeParticipants;
  const [activeSessionIdForSubs, setActiveSessionIdForSubs] = useState<string | undefined>(undefined);

  useEffect(() => {
    if (!authUserId) {
      setActiveSessionIdForSubs(undefined);
    }
  }, [authUserId]);

  useEffect(() => {
    if (authReady && isAdmin && activeSessionIdForSubs) {
      import('./views/AdminView').catch(() => {});
    }
  }, [authReady, isAdmin, activeSessionIdForSubs]);

  const {
    allUsers,
    teamStates,
    missions,
    gameConfig,
    privateLocation,
    exposedLocations,
    setPrivateLocation,
  } = useGameSubscriptions(
    authUserId,
    onBroadcast,
    onConfigError,
    canSubscribeParticipants,
    undefined,
    canSubscribeConfig,
    {
      isAdmin,
      viewerTeam: rawCurrentUser?.team,
      viewerGameSessionId: rawCurrentUser?.gameSessionId,
    },
  );

  const currentUser = useMemo(() => {
    if (!rawCurrentUser) return null;
    return mergeUsersWithTeamStates([rawCurrentUser], teamStates)[0] ?? rawCurrentUser;
  }, [rawCurrentUser, teamStates]);

  useEffect(() => {
    setActiveSessionIdForSubs(gameConfig.gameSessionId);
  }, [gameConfig.gameSessionId]);

  const confirm = useConfirm();
  const isOnline = useOnlineStatus();

  const myRole = useMemo((): Role => {
    if (!currentUser) return isAdmin ? 'ONI' : 'RUNNER';
    if (isAdmin) return 'ONI';
    return getPlayerRole(currentUser, gameConfig);
  }, [currentUser, gameConfig, isAdmin]);

  const handleUpdatePrivateLocation = useCallback(
    async (input: UpdatePrivateLocationInput) => {
      const result = await updatePrivateLocation(input, firebasePrivateLocationStore);
      if (result.ok) {
        setPrivateLocation({
          gameSessionId: input.expectedSessionId,
          latitude: input.latitude,
          longitude: input.longitude,
        });
      }
      return result;
    },
    [setPrivateLocation],
  );

  const handleLocalPosition = useCallback(
    (coords: Coordinates) => {
      if (!gameConfig.gameSessionId) return;
      setPrivateLocation({
        gameSessionId: gameConfig.gameSessionId,
        latitude: coords.latitude,
        longitude: coords.longitude,
      });
    },
    [gameConfig.gameSessionId, setPrivateLocation],
  );

  const handleGeolocationPermissionError = useCallback(() => {
    toast.error('位置情報の利用が拒否されています。ブラウザの設定から位置情報を許可してください。', {
      duration: 8000,
    });
  }, []);

  useMapGeolocation({
    currentUserId: !isAdmin && currentUser ? currentUser.id : '',
    gameSessionId: gameConfig.gameSessionId,
    gameStatus: gameConfig.gameStatus,
    onLocalPosition: handleLocalPosition,
    onPermissionError: handleGeolocationPermissionError,
    onUpdatePrivateLocation: handleUpdatePrivateLocation,
  });

  usePlayerAutoExpose({
    isOnline,
    currentUser,
    isAdmin,
    gameConfig,
    privateLocation,
    exposedLocations,
  });

  const {
    safetyDialogOpen,
    setSafetyDialogOpen,
    safetyActionBusy,
    handleUpdateLastStation,
    handleScoreUpdate,
    handleSafetyAction,
    handleCapture,
    handleActivateInvincibility,
    handleStartShinkansenWait,
    handleUpdateProtectionZone,
    handleStartShinkansen,
    handleIncrementShinkansenSegment,
    handleResetShinkansen,
  } = usePlayerGameplayActions({
    authUserId,
    authUserIdRef,
    currentUser,
    allUsers,
    gameConfig,
    setPrivateLocation,
    confirm,
  });

  useWaitingAutoResume({
    isOnline,
    status: currentUser?.status,
    waitingUntil: currentUser?.waitingUntil,
    gameSessionId: gameConfig.gameSessionId,
    gameStatus: gameConfig.gameStatus,
  });

  const adminViewerUser = useMemo<User>(
    () => ({
      id: authUserId ?? 'admin-preview',
      name: '管理者',
      role: 'ONI',
      team: 'ADMIN',
      color: '#0f172a',
      score: 0,
      status: 'ACTIVE',
      invincibleCards: 0,
      ...(gameConfig.gameSessionId ? { gameSessionId: gameConfig.gameSessionId } : {}),
    }),
    [authUserId, gameConfig.gameSessionId],
  );
  const activeViewUser = currentUser ?? (isAdmin ? adminViewerUser : null);

  const handleHeaderSignOut = useCallback(async () => {
    const confirmed = await confirm({
      title: 'ログアウトの確認',
      description: 'ログアウトして参加・ログイン画面へ戻りますか？',
      confirmLabel: 'ログアウト',
      variant: 'danger',
    });
    if (!confirmed) return;
    await signOutCurrentUser();
  }, [confirm]);

  // ---- 画面分岐 ----

  if (!authReady || initialLoading) {
    return (
      <div className="min-h-[100dvh] bg-slate-900 flex items-center justify-center text-white pt-[env(safe-area-inset-top)]">
        <LoadingSpinner message="ゲームデータを読み込み中..." />
      </div>
    );
  }

  const gamePaused = isGamePaused(gameConfig.gameStatus);
  const aScore = gameConfig.teamAScore ?? 0;
  const bScore = gameConfig.teamBScore ?? 0;
  const winner = determineGameWinner({
    victoryMode: gameConfig.victoryMode,
    teamAScore: aScore,
    teamBScore: bScore,
    teamARole: gameConfig.teamARole,
    teamBRole: gameConfig.teamBRole,
    players: allUsers,
  });

  const offlineBanner = !isOnline ? (
    <div className="shrink-0 z-30 bg-red-600 text-white text-xs py-1.5 px-4 pt-[max(0.375rem,env(safe-area-inset-top))] font-bold flex items-center justify-center gap-2 shadow-sm">
      <WifiOff size={14} className="animate-pulse shrink-0" />
      <span>通信断：オフラインモード（位置更新を一時停止中）</span>
    </div>
  ) : null;

  return (
    <>
      <Toaster
        position="top-center"
        richColors
        mobileOffset={{ top: 'max(1rem, env(safe-area-inset-top))' }}
        style={{ zIndex: 2500 }}
      />

      {isAdminPath ? (
        <div className="min-h-[100dvh] w-full bg-slate-100 relative font-sans">
          {offlineBanner}
          <ErrorBoundary scope="route" resetKey={location.pathname}>
            <Suspense fallback={<LoadingSpinner message="管理者画面を読み込み中..." />}>
              <Routes>
                <Route
                  path="/admin"
                  element={<AdminView config={gameConfig} users={allUsers} missions={missions} isAuthAdmin={isAdmin} />}
                />
                <Route path="*" element={<Navigate to="/admin" replace />} />
              </Routes>
            </Suspense>
          </ErrorBoundary>
        </div>
      ) : !activeViewUser ? (
        <div className="min-h-[100dvh] flex flex-col">
          {offlineBanner}
          <div className="flex-1 min-h-0">
            <ErrorBoundary scope="route" resetKey={location.pathname}>
              <Suspense fallback={<LoadingSpinner message="セットアップ画面を読み込み中..." />}>
                <SetupView
                  onComplete={setCurrentUser}
                  gameSessionId={gameConfig.gameSessionId}
                  isAuthenticated={Boolean(authUserId)}
                />
              </Suspense>
            </ErrorBoundary>
          </div>
        </div>
      ) : (!isAdmin && (gameConfig.gameStatus === 'GAME_OVER' || gameConfig.isGameOver)) ? (
        <div className="min-h-[100dvh] flex flex-col">
          {offlineBanner}
          <div className="flex-1 min-h-0">
            <FinalResultView
              winner={winner}
              aScore={aScore}
              bScore={bScore}
              gameSessionId={gameConfig.gameSessionId}
              safetyDialogOpen={safetyDialogOpen}
              safetyActionBusy={safetyActionBusy}
              onOpenSafetyDialog={() => setSafetyDialogOpen(true)}
              onCloseSafetyDialog={() => setSafetyDialogOpen(false)}
              onChooseSafetyAction={handleSafetyAction}
              onSignOutAndReload={async () => {
                await signOutCurrentUser();
                window.location.reload();
              }}
            />
          </div>
        </div>
      ) : (
        <div className="flex flex-col h-[100dvh] max-h-[100dvh] bg-slate-50 overflow-hidden relative">
          {gamePaused && !isAdmin && (
            <GamePausedOverlay onOpenSafetyDialog={() => setSafetyDialogOpen(true)} />
          )}
          {safetyDialogOpen && (
            <SafetyActionDialog
              busy={safetyActionBusy}
              onClose={() => setSafetyDialogOpen(false)}
              onChoose={handleSafetyAction}
            />
          )}

          {offlineBanner}

          {/* 役割バナー */}
          <div className={`shrink-0 px-4 py-1 ${isOnline ? 'pt-[max(0.25rem,env(safe-area-inset-top))]' : ''} flex items-center justify-center gap-2 text-[10px] font-black uppercase tracking-widest text-white ${getRoleForTeam('A', gameConfig) === 'ONI' ? 'bg-red-600' : 'bg-blue-600'}`}>
            <Swords size={12} />
            {getRoleForTeam('A', gameConfig) === 'ONI'
              ? 'Team A is ONI / Team B is RUNNER'
              : 'Team B is ONI / Team A is RUNNER'}
          </div>

          {/* ヘッダー */}
          <header className="shrink-0 bg-white border-b border-slate-200 px-4 py-3 shadow-sm z-10">
            <div className="max-w-5xl mx-auto w-full flex items-center justify-between">
              <div className="flex items-center gap-3">
                <div className={`w-10 h-10 rounded-xl flex items-center justify-center text-white shadow-lg transition-all ${myRole === 'ONI' ? 'bg-slate-900 ring-4 ring-slate-100' : 'bg-blue-600 ring-4 ring-blue-50'}`}>
                  {myRole === 'ONI' ? <Shield size={22} /> : <Zap size={22} />}
                </div>
                <div>
                  <div className="flex items-center gap-2">
                    <span className={`text-[10px] font-black px-1.5 py-0.5 rounded uppercase tracking-tighter ${myRole === 'ONI' ? 'bg-slate-900 text-white' : 'bg-blue-600 text-white'}`}>
                      {myRole}
                    </span>
                    <h1 className="font-bold text-slate-800 text-sm leading-tight">
                      {activeViewUser.team === 'ADMIN' ? '管理者プレビュー' : `Team ${activeViewUser.team}`}
                    </h1>
                  </div>
                  <div className="text-[10px] text-slate-400 font-bold uppercase tracking-widest">
                    {gameConfig.currentRegion ?? ''} AREA
                  </div>
                </div>
              </div>
              <div className="flex items-center gap-2 sm:gap-3">
                {currentUser && currentUser.team !== 'ADMIN' && (
                  <button
                    type="button"
                    onClick={() => setSafetyDialogOpen(true)}
                    aria-label="SOS / リタイア"
                    className="w-10 h-10 bg-red-50 text-red-600 rounded-xl flex items-center justify-center border border-red-100 active:scale-90 transition-all shadow-sm shrink-0"
                  >
                    <Phone size={20} />
                  </button>
                )}
                <div className="flex items-center gap-3 bg-slate-50 px-3 py-2 rounded-2xl border border-slate-100">
                  <div className="text-center">
                    <div className="text-[8px] font-black text-red-500 uppercase">A</div>
                    <div className="text-xs font-black text-slate-800">{gameConfig.teamAScore ?? 0}</div>
                  </div>
                  <div className="w-px h-4 bg-slate-200" />
                  <div className="text-center">
                    <div className="text-[8px] font-black text-blue-500 uppercase">B</div>
                    <div className="text-xs font-black text-slate-800">{gameConfig.teamBScore ?? 0}</div>
                  </div>
                </div>
                {authUserId && (
                  <button
                    type="button"
                    onClick={() => { void handleHeaderSignOut(); }}
                    aria-label="ログアウト"
                    title="ログアウト"
                    className="w-10 h-10 bg-slate-100 hover:bg-slate-200 text-slate-600 rounded-xl flex items-center justify-center border border-slate-200 active:scale-90 transition-all shrink-0"
                  >
                    <LogOut size={18} />
                  </button>
                )}
              </div>
            </div>
          </header>

          {/* メインコンテンツ */}
          <main className="flex-1 min-h-0 overflow-y-auto relative overscroll-contain">
            {(gameConfig.gameStatus === 'PRE_GAME' || gameConfig.gameStatus === 'DAY1_ENDED') && !isAdmin ? (
              gameConfig.gameStatus === 'PRE_GAME' ? (
                <PreGameWaitingScreen />
              ) : (
                <Day1EndedScreen user={activeViewUser} gameConfig={gameConfig} />
              )
            ) : (
              <ErrorBoundary scope="route" resetKey={location.pathname}>
                <Suspense fallback={<LoadingSpinner message="画面を読み込み中..." />}>
                  <Routes>
                    <Route
                      path="/map"
                      element={
                        <MapView
                          users={allUsers}
                          currentUser={activeViewUser}
                          privateLocation={privateLocation?.gameSessionId === gameConfig.gameSessionId ? privateLocation : null}
                          exposedLocations={exposedLocations}
                          gameConfig={gameConfig}
                          onCapture={handleCapture}
                          onActivateInvincibility={handleActivateInvincibility}
                          onStartShinkansenWait={handleStartShinkansenWait}
                          onUpdateLastStation={handleUpdateLastStation}
                          onUpdateProtectionZone={handleUpdateProtectionZone}
                          onStartShinkansen={handleStartShinkansen}
                          onIncrementShinkansenSegment={handleIncrementShinkansenSegment}
                          onResetShinkansen={handleResetShinkansen}
                        />
                      }
                    />
                    <Route
                      path="/mission"
                      element={
                        <MissionView
                          config={gameConfig}
                          onComplete={handleScoreUpdate}
                          user={activeViewUser}
                          missions={missions}
                        />
                      }
                    />
                    <Route path="*" element={<Navigate to="/map" replace />} />
                  </Routes>
                </Suspense>
              </ErrorBoundary>
            )}

            {isAdmin && (
              <Link
                to="/admin"
                aria-label="管理者画面を開く"
                className="fixed right-6 bottom-[calc(5.5rem+env(safe-area-inset-bottom))] w-14 h-14 bg-slate-900 text-white rounded-full flex items-center justify-center shadow-2xl z-[1005] border-4 border-white active:scale-90 transition-transform"
              >
                <Settings size={24} />
              </Link>
            )}
          </main>

          {/* ボトムナビ */}
          <nav className="shrink-0 bg-white border-t border-slate-200 z-20 shadow-[0_-4px_10px_rgba(0,0,0,0.03)] pb-[env(safe-area-inset-bottom)]">
            <div className="max-w-5xl mx-auto flex justify-around items-center h-16 px-2">
              <NavAnchor to="/map" icon={<MapIcon size={24} />} label="MAP" />
              <NavAnchor to="/mission" icon={<Target size={24} />} label="MISSION" />
            </div>
          </nav>
        </div>
      )}
    </>
  );
};

const NavAnchor: React.FC<{ to: string; icon: React.ReactNode; label: string }> = ({
  to,
  icon,
  label,
}) => {
  const location = useLocation();
  const isActive = location.pathname === to;
  return (
    <Link
      to={to}
      className={`flex flex-col items-center justify-center gap-0.5 px-6 h-full transition-colors relative ${isActive ? 'text-blue-600' : 'text-slate-400'}`}
    >
      <div className={`${isActive ? 'scale-110' : ''} transition-transform`}>{icon}</div>
      <span className="text-[10px] font-black uppercase tracking-tighter">{label}</span>
      {isActive && (
        <div className="absolute top-0 w-8 h-1 bg-blue-600 rounded-b-full shadow-[0_2px_10px_rgba(37,99,235,0.4)]" />
      )}
    </Link>
  );
};

export default App;
