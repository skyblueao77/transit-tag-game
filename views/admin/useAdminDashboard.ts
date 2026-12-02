import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import type { ConfirmOptions } from '../../src/hooks/useConfirmDialog';
import {
  calibrateAdminServerClock,
  isCurrentAuthUserAdmin,
  subscribeAuthUserId,
} from '../../src/infrastructure/firebase/auth';
import type { GameConfig, Mission, User } from '../../types';
import { useAdminInvite } from './useAdminInvite';
import { useAdminMissions } from './useAdminMissions';
import { useAdminOperations } from './useAdminOperations';
import { useAdminSessionControls } from './useAdminSessionControls';

interface UseAdminDashboardParams {
  config: GameConfig;
  users: User[];
  missions: Mission[];
  confirm: (options: ConfirmOptions) => Promise<boolean>;
  isAuthAdmin?: boolean;
}

/** Composes admin auth verification with focused invite, mission, session, and operations sub-hooks. */
export function useAdminDashboard({ config, users, missions, confirm, isAuthAdmin }: UseAdminDashboardParams) {
  const [selfAuthorized, setSelfAuthorized] = useState<boolean>(isAuthAdmin ?? false);
  const isAuthorized = isAuthAdmin ?? selfAuthorized;
  const setIsAuthorized = setSelfAuthorized;
  const [isProcessing, setIsProcessing] = useState(false);

  useEffect(() => {
    if (!isAuthorized) return;
    void calibrateAdminServerClock();
  }, [isAuthorized]);

  useEffect(() => {
    if (isAuthAdmin !== undefined) {
      setSelfAuthorized(isAuthAdmin);
      return;
    }
    let mounted = true;
    let prevUid: string | null | undefined;
    let authCheckSeq = 0;
    const unsubscribe = subscribeAuthUserId(uid => {
      if (!mounted) return;
      const seq = ++authCheckSeq;
      if (!uid) {
        prevUid = null;
        setSelfAuthorized(false);
        return;
      }
      if (prevUid !== undefined && prevUid !== uid) {
        setSelfAuthorized(false);
      }
      prevUid = uid;
      void isCurrentAuthUserAdmin()
        .then(isAdminUser => {
          if (mounted && seq === authCheckSeq && isAdminUser) {
            setSelfAuthorized(true);
          }
        })
        .catch(err => {
          console.error('Error verifying admin authentication:', err);
        });
    });
    return () => {
      mounted = false;
      unsubscribe();
    };
  }, [isAuthAdmin]);

  const requireSessionId = (): string | null => {
    if (config.gameSessionId) return config.gameSessionId;
    toast.error('ゲームセッション初期化待ちです。先にSession初期化を実行してください。');
    return null;
  };

  const invite = useAdminInvite({
    isAuthorized,
    isProcessing,
    registrationOpen: config.registrationOpen,
    requireSessionId,
    confirm,
  });

  const missionControls = useAdminMissions({
    config,
    missions,
    isAuthorized,
    isProcessing,
    setIsProcessing,
    requireSessionId,
    confirm,
  });

  const sessionControls = useAdminSessionControls({
    gameStatus: config.gameStatus,
    isProcessing,
    setIsProcessing,
    requireSessionId,
    confirm,
  });

  const operations = useAdminOperations({
    config,
    users,
    isAuthorized,
    isProcessing,
    setIsProcessing,
    requireSessionId,
    confirm,
  });

  return {
    isAuthorized,
    setIsAuthorized,
    isProcessing,
    requireSessionId,
    ...invite,
    ...missionControls,
    ...sessionControls,
    ...operations,
  };
}
