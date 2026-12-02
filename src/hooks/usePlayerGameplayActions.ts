import type React from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { DEFAULT_DYNAMIC_RULE_SETTINGS } from '../../constants';
import type { GameConfig, PrivateLocation, ProtectionZoneType, User } from '../../types';
import {
  activateInvincibility,
  capturePlayer,
  completeMission,
  requestSafetyAction,
  startWaiting,
  updatePrivateLocation,
  type CapturePlayerResult,
  type UpdatePrivateLocationInput,
} from '../application';
import { INVINCIBILITY_DURATION_MS } from '../game';
import type { SafetyAction, SafetyReasonCode } from '../game/playerSafety';
import {
  createEmergencyLocationHeartbeatController,
  updateEmergencyLocationOnce,
} from '../infrastructure/emergencyLocationHeartbeat';
import {
  clientCaptureGateway as firebaseCaptureGateway,
  clientInvincibilityGateway as firebaseInvincibilityGateway,
  clientMissionCompletionGateway as firebaseMissionCompletionGateway,
  clientSafetyActionGateway as firebaseSafetyActionGateway,
  clientWaitingGateway as firebaseWaitingGateway,
} from '../infrastructure/firebase/gateways/gameplayGateways';
import { firebaseEmergencyLocationStore } from '../infrastructure/firebase/locationStores';
import {
  incrementPlayerShinkansenSegment,
  resetPlayerShinkansen,
  startPlayerShinkansen,
  updatePlayerLastStation,
  updatePlayerProtectionZone,
} from '../infrastructure/firebase/playerStore';
import type { ConfirmOptions } from './useConfirmDialog';

function getCaptureFailureMessage(result: Extract<CapturePlayerResult, { ok: false }>): string {
  if (result.reason === 'SESSION_CHANGED') {
    return 'ゲームセッションが更新されました。画面を再読み込みして確認してください。';
  }
  if (result.reason === 'TARGET_NOT_FOUND' || result.reason === 'PLAYER_NOT_FOUND') {
    return '対象プレイヤーの情報が見つかりません。';
  }
  if (result.reason === 'CAPTURE_REJECTED') {
    switch (result.domainReason) {
      case 'TARGET_INVINCIBLE':
        return '対象プレイヤーは現在「無敵モード」中のため捕獲できません。';
      case 'TARGET_PROTECTION_ZONE':
        return '対象プレイヤーは特例保護エリア宣言中のため捕獲できません。';
      case 'ONI_INITIAL_LOCK':
        return '鬼の開始待機期間中はまだ捕獲できません。';
      case 'TARGET_STATUS':
        return '対象プレイヤーは現在アクティブ状態ではないため捕獲できません。';
      case 'CAPTOR_STATUS':
        return '現在のあなたのステータス（待機中・緊急停止など）では捕獲できません。';
      case 'PHASE':
        return '現在のゲームフェーズでは捕獲を実行できません。';
      case 'SAME_TEAM':
        return '同じチームのメンバーは捕獲できません。';
      case 'CAPTOR_ROLE':
      case 'TARGET_ROLE':
        return '現在の役割状態（鬼／逃走者）では捕獲できません。';
      default:
        return 'このプレイヤーは捕獲できません。';
    }
  }
  return '捕獲処理に失敗しました。通信環境をご確認ください。';
}

interface UsePlayerGameplayActionsParams {
  authUserId: string | null;
  authUserIdRef: React.MutableRefObject<string | null>;
  currentUser: User | null;
  allUsers: User[];
  gameConfig: GameConfig;
  setPrivateLocation: (location: PrivateLocation | null) => void;
  confirm: (options: ConfirmOptions) => Promise<boolean>;
}

/** Encapsulates player gameplay actions, emergency heartbeat, safety reporting, and shinkansen controls. */
export function usePlayerGameplayActions({
  authUserId,
  authUserIdRef,
  currentUser,
  allUsers,
  gameConfig,
  setPrivateLocation,
  confirm,
}: UsePlayerGameplayActionsParams) {
  const emergencyHeartbeat = useRef(createEmergencyLocationHeartbeatController());
  const [safetyDialogOpen, setSafetyDialogOpen] = useState(false);
  const [safetyActionBusy, setSafetyActionBusy] = useState(false);
  const safetyActionBusyRef = useRef(false);

  const handleUpdateEmergencyLocation = useCallback(
    async (input: UpdatePrivateLocationInput) => {
      const result = await updatePrivateLocation(input, firebaseEmergencyLocationStore);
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

  useEffect(() => {
    emergencyHeartbeat.current.sync({
      status: currentUser?.status,
      playerId: currentUser?.id,
      expectedSessionId: gameConfig.gameSessionId,
      authUserId,
      geolocation: 'geolocation' in navigator ? navigator.geolocation : null,
      updatePrivateLocation: handleUpdateEmergencyLocation,
      isCurrentPlayer: () => Boolean(currentUser?.id) && authUserIdRef.current === currentUser?.id,
      isOnline: () => navigator.onLine,
    });
  }, [authUserId, authUserIdRef, currentUser?.id, currentUser?.status, gameConfig.gameSessionId, handleUpdateEmergencyLocation]);

  useEffect(() => () => emergencyHeartbeat.current.stop(), []);

  const handleUpdateLastStation = useCallback(async (
    stationName: string,
    options?: { silentToast?: boolean },
  ): Promise<void> => {
    if (!currentUser || (currentUser.team !== 'A' && currentUser.team !== 'B')) return;
    try {
      await updatePlayerLastStation(currentUser.id, currentUser.team, stationName);
      if (!options?.silentToast) {
        toast.success(`現在地を「${stationName}」に更新しました`);
      }
    } catch (error) {
      console.error('Failed to update player last station:', error);
      toast.error('現在地の更新に失敗しました');
      throw error;
    }
  }, [currentUser]);

  const handleScoreUpdate = useCallback(
    (missionId: string) => {
      if (!gameConfig.gameSessionId) {
        toast.error('ゲームセッション初期化待ちです。管理者の操作後に再度お試しください。');
        return Promise.resolve({ ok: false as const, reason: 'SESSION_CHANGED' as const });
      }
      return completeMission({ missionId, expectedSessionId: gameConfig.gameSessionId }, firebaseMissionCompletionGateway);
    },
    [gameConfig.gameSessionId],
  );

  const handleSafetyAction = useCallback(async (
    action: SafetyAction,
    reasonCode: SafetyReasonCode,
  ): Promise<void> => {
    if (!currentUser || safetyActionBusyRef.current) return;
    if (action === 'RETIRE') {
      const confirmed = await confirm({
        title: 'リタイア確認',
        description: 'リタイアしますか？この操作は管理者のみが解除できます。',
        confirmLabel: 'リタイアする',
        variant: 'danger',
      });
      if (!confirmed) return;
    }

    safetyActionBusyRef.current = true;
    setSafetyActionBusy(true);
    try {
      if (!gameConfig.gameSessionId) {
        toast.error('ゲームセッション初期化待ちです。管理者の操作後に再度お試しください。');
        return;
      }
      const result = await requestSafetyAction({ action, reasonCode, expectedSessionId: gameConfig.gameSessionId }, firebaseSafetyActionGateway);
      setSafetyDialogOpen(false);
      if (result.ok === false) {
        toast.error(result.reason === 'RETIRED_TERMINAL'
          ? 'リタイア確定後はEmergencyへ変更できません。必要な場合はLINE等で管理者へ直接連絡してください。'
          : '送信に失敗しました。緊急の場合はLINE等で直接連絡してください。');
        return;
      }

      const locationUpdated = action === 'EMERGENCY'
        ? await updateEmergencyLocationOnce({
            status: 'EMERGENCY',
            playerId: currentUser.id,
            expectedSessionId: gameConfig.gameSessionId,
            authUserId: currentUser.id,
            geolocation: 'geolocation' in navigator ? navigator.geolocation : null,
            updatePrivateLocation: handleUpdateEmergencyLocation,
            isCurrentPlayer: () => authUserIdRef.current === currentUser.id,
            isOnline: () => navigator.onLine,
          })
        : false;
      const message = result.changed
        ? '送信しました。運営からの連絡を待ってください。'
        : 'このSafety Actionはすでに反映されています。';
      if (action === 'EMERGENCY') {
        const existingProjectionAvailable = result.projectionStatus === 'CREATED'
          || result.projectionStatus === 'REFRESHED';
        const locationMessage = locationUpdated
          ? '現在位置を更新しました。管理者向け地図への反映には少し時間がかかる場合があります。'
          : existingProjectionAvailable
            ? '既存の位置共有は有効ですが、現在位置を更新できませんでした。'
            : '現在位置を更新できませんでした。位置を伝える必要がある場合はLINE等で運営へ直接連絡してください。';
        toast.info(`${message}\n${locationMessage}`);
      } else {
        toast.success(message);
      }
    } finally {
      safetyActionBusyRef.current = false;
      setSafetyActionBusy(false);
    }
  }, [authUserIdRef, confirm, currentUser, handleUpdateEmergencyLocation, gameConfig.gameSessionId]);

  const handleCapture = useCallback(async (targetId: string): Promise<void> => {
    if (!currentUser) return;

    const target = allUsers.find(user => user.id === targetId);
    if (!target) return;

    const confirmed = await confirm({
      title: '捕獲確認',
      description: `${target.name} を捕獲しましたか？`,
      confirmLabel: '捕獲した',
      variant: 'primary',
    });
    if (!confirmed) return;

    if (!gameConfig.gameSessionId) {
      toast.error('ゲームセッション初期化待ちです。管理者の操作後に再度お試しください。');
      return;
    }
    const result = await capturePlayer({
      targetId,
      expectedSessionId: gameConfig.gameSessionId,
      ...(gameConfig.victoryMode ? { victoryMode: gameConfig.victoryMode } : {}),
    }, firebaseCaptureGateway);
    if (result.ok === false) {
      toast.error(getCaptureFailureMessage(result));
    } else {
      toast.success(`${target.name} を捕獲しました！`);
    }
  }, [confirm, currentUser, allUsers, gameConfig.gameSessionId, gameConfig.victoryMode]);

  const handleActivateInvincibility = useCallback(async (): Promise<void> => {
    if (!currentUser) return;

    const invincibilityMinutes = Math.round(INVINCIBILITY_DURATION_MS / 60000);
    const confirmed = await confirm({
      title: '無敵カード使用',
      description: `無敵カードを使いますか？（${invincibilityMinutes}分間有効）`,
      confirmLabel: '使用する',
      variant: 'primary',
    });
    if (!confirmed) return;

    if (!gameConfig.gameSessionId) {
      toast.error('ゲームセッション初期化待ちです。管理者の操作後に再度お試しください。');
      return;
    }
    const result = await activateInvincibility({ expectedSessionId: gameConfig.gameSessionId }, firebaseInvincibilityGateway);
    if (result.ok === false) {
      toast.error(result.reason === 'NO_CARDS'
        ? '無敵カードがありません。'
        : '現在の状態では無敵カードを使用できません。');
      return;
    }

    toast.success('無敵モード発動！');
  }, [confirm, currentUser, gameConfig.gameSessionId]);

  const handleStartShinkansenWait = useCallback(async (): Promise<void> => {
    if (!currentUser) return;

    const waitMinutes = gameConfig.postShinkansenWaitMinutes ?? DEFAULT_DYNAMIC_RULE_SETTINGS.postShinkansenWaitMinutes;
    const confirmed = await confirm({
      title: '待機開始',
      description: `新幹線移動（${waitMinutes}分待機）を開始しますか？`,
      confirmLabel: '開始する',
      variant: 'primary',
    });
    if (!confirmed) return;

    if (!gameConfig.gameSessionId) {
      toast.error('ゲームセッション初期化待ちです。管理者の操作後に再度お試しください。');
      return;
    }

    const result = await startWaiting({ expectedSessionId: gameConfig.gameSessionId }, firebaseWaitingGateway);
    if (!result.ok) {
      toast.error('現在の状態では待機を開始できません。');
      return;
    }
    toast.success('待機モードに入りました。お疲れ様でした。');
  }, [confirm, currentUser, gameConfig.gameSessionId, gameConfig.postShinkansenWaitMinutes]);

  const handleUpdateProtectionZone = useCallback(async (zone: ProtectionZoneType): Promise<void> => {
    if (!currentUser) return;
    try {
      await updatePlayerProtectionZone(currentUser.id, zone, gameConfig.gameSessionId);
      const label = zone === 'NONE' ? '通常モード' : zone === 'GREEN_CAR' ? 'グリーン席（特例保護）' : 'セーフゾーン（特例保護）';
      toast.success(`保護エリア宣言: ${label}`);
    } catch (err) {
      console.error('Failed to update protection zone:', err);
      toast.error('保護エリアの更新に失敗しました');
    }
  }, [currentUser, gameConfig.gameSessionId]);

  const handleStartShinkansen = useCallback(async (): Promise<void> => {
    if (!currentUser || (currentUser.team !== 'A' && currentUser.team !== 'B')) return;
    try {
      await startPlayerShinkansen(currentUser.id, currentUser.team);
      toast.success('新幹線乗車を開始しました。タイマーがスタートしました。');
    } catch (err) {
      console.error('Failed to start shinkansen:', err);
      toast.error('新幹線乗車の開始に失敗しました');
    }
  }, [currentUser]);

  const handleIncrementShinkansenSegment = useCallback(async (): Promise<void> => {
    if (!currentUser || (currentUser.team !== 'A' && currentUser.team !== 'B')) return;
    try {
      await incrementPlayerShinkansenSegment(currentUser.id, currentUser.team);
      toast.info(`新幹線区間数を記録しました（現在: ${(currentUser.shinkansenSegmentCount ?? 0) + 1}区間）`);
    } catch (err) {
      console.error('Failed to increment shinkansen segment:', err);
      toast.error('区間数の更新に失敗しました');
    }
  }, [currentUser]);

  const handleResetShinkansen = useCallback(async (): Promise<void> => {
    if (!currentUser || (currentUser.team !== 'A' && currentUser.team !== 'B')) return;
    try {
      await resetPlayerShinkansen(currentUser.id, currentUser.team);
      toast.info('新幹線乗車記録をリセットしました');
    } catch (err) {
      console.error('Failed to reset shinkansen:', err);
      toast.error('新幹線乗車記録のリセットに失敗しました');
    }
  }, [currentUser]);

  return {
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
  };
}
