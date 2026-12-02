import type React from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { DEFAULT_DYNAMIC_RULE_SETTINGS } from '../../constants';
import { revealPlayerLocations } from '../../src/application/adminReveal';
import { getRoleForTeam } from '../../src/game';
import type { AdminRevealScope } from '../../src/game/adminReveal';
import type { ConfirmOptions } from '../../src/hooks/useConfirmDialog';
import {
  applyAdminPenaltyReveal,
  clientAdminRevealGateway as firebaseAdminRevealGateway,
  sendAdminBroadcast,
} from '../../src/infrastructure/firebase/gateways/adminOperationsGateways';
import { generateSecureId } from '../../src/infrastructure/firebase/gateways/shared';
import { adminChangePlayerTeam, adminDeletePlayer } from '../../src/infrastructure/firebase/playerStore';
import {
  createEmergencyLocationProjectionsSubscriber,
  type EmergencyLocationProjectionsSubscriber,
} from '../../src/infrastructure/firebase/subscriptions';
import type { EmergencyLocationProjection, GameConfig, User } from '../../types';

interface UseAdminOperationsParams {
  config: GameConfig;
  users: User[];
  isAuthorized: boolean;
  isProcessing: boolean;
  setIsProcessing: (value: boolean) => void;
  requireSessionId: () => string | null;
  confirm: (options: ConfirmOptions) => Promise<boolean>;
}

/** Manages broadcasts, location snapshots, penalty reveals, emergency projections, and player roster edits. */
export function useAdminOperations({
  config,
  users,
  isAuthorized,
  isProcessing,
  setIsProcessing,
  requireSessionId,
  confirm,
}: UseAdminOperationsParams) {
  const defaultPenaltyMinutes =
    config.missionPenaltyRevealMinutes ?? DEFAULT_DYNAMIC_RULE_SETTINGS.missionPenaltyRevealMinutes;

  const [broadcastInput, setBroadcastInput] = useState('');
  const [isSendingBroadcast, setIsSendingBroadcast] = useState(false);
  const [penaltyTargetPlayerId, setPenaltyTargetPlayerId] = useState<string>('');
  const [penaltyDurationMinutes, setPenaltyDurationMinutes] = useState<number>(defaultPenaltyMinutes);
  const [isApplyingPenalty, setIsApplyingPenalty] = useState(false);
  const [modifyingPlayerIds, setModifyingPlayerIds] = useState<Set<string>>(new Set());
  const [searchDuration, setSearchDuration] = useState(10);
  const [emergencyProjections, setEmergencyProjections] = useState<EmergencyLocationProjection[]>([]);
  const [projectionUnavailable, setProjectionUnavailable] = useState(false);

  const prevConfigPenaltyMinutesRef = useRef(defaultPenaltyMinutes);
  useEffect(() => {
    if (defaultPenaltyMinutes !== prevConfigPenaltyMinutesRef.current) {
      prevConfigPenaltyMinutesRef.current = defaultPenaltyMinutes;
      setPenaltyDurationMinutes(defaultPenaltyMinutes);
    }
  }, [defaultPenaltyMinutes]);

  const revealBusyRef = useRef(false);
  const revealRequestIdsRef = useRef<Partial<Record<AdminRevealScope, string>>>({});
  const emergencySubscriberRef = useRef<EmergencyLocationProjectionsSubscriber | null>(null);

  const emergencyPlayerIds = useMemo(
    () => users
      .filter(user => user.status === 'EMERGENCY' && (user.team === 'A' || user.team === 'B'))
      .map(user => user.id)
      .sort(),
    [users],
  );
  const emergencyPlayerIdsKey = useMemo(() => emergencyPlayerIds.join(','), [emergencyPlayerIds]);
  const emergencyPlayerIdsRef = useRef<string[]>([]);
  emergencyPlayerIdsRef.current = emergencyPlayerIds;

  useEffect(() => {
    if (!isAuthorized) {
      setEmergencyProjections([]);
      setProjectionUnavailable(false);
      emergencySubscriberRef.current = null;
      return;
    }
    const subscriber = createEmergencyLocationProjectionsSubscriber(
      config.gameSessionId ?? '',
      projections => {
        setEmergencyProjections(projections);
        setProjectionUnavailable(false);
      },
      error => {
        console.error('Emergency location projection subscription failed:', error);
        setEmergencyProjections([]);
        setProjectionUnavailable(true);
      },
    );
    emergencySubscriberRef.current = subscriber;
    subscriber.setPlayerIds(emergencyPlayerIdsRef.current);
    return () => {
      if (emergencySubscriberRef.current === subscriber) {
        emergencySubscriberRef.current = null;
      }
      subscriber.dispose();
    };
  }, [isAuthorized, config.gameSessionId]);

  useEffect(() => {
    if (!isAuthorized) return;
    emergencySubscriberRef.current?.setPlayerIds(
      emergencyPlayerIdsKey === '' ? [] : emergencyPlayerIdsRef.current,
    );
  }, [isAuthorized, emergencyPlayerIdsKey]);

  const handleLocationReveal = async (scope: AdminRevealScope): Promise<void> => {
    if (revealBusyRef.current || isProcessing) return;
    const expectedSessionId = requireSessionId();
    if (!expectedSessionId) return;
    const target = scope === 'GLOBAL' ? '全員' : `Team ${scope === 'TEAM_A' ? 'A' : 'B'}`;
    const confirmed = await confirm({
      title: '強制位置公開の確認',
      description: `${target}の最新位置を ${searchDuration} 分間、スナップショット公開しますか？`,
      confirmLabel: '公開する',
      variant: 'primary',
    });
    if (!confirmed) return;

    revealBusyRef.current = true;
    setIsProcessing(true);
    const requestId = revealRequestIdsRef.current[scope] ?? generateSecureId();
    revealRequestIdsRef.current[scope] = requestId;
    try {
      const result = await revealPlayerLocations(
        { scope, durationMinutes: searchDuration, requestId, expectedSessionId },
        firebaseAdminRevealGateway,
      );
      if (result.ok === false) {
        toast.error(result.reason === 'ZERO_VALID_LOCATIONS'
          ? '最新の有効な位置情報がありません。Playerの位置更新後に再試行してください。'
          : '位置公開に失敗しました。権限と通信状態を確認して再試行してください。');
        return;
      }
      delete revealRequestIdsRef.current[scope];
      toast.success(`${result.duplicate ? '既に実行済みです。' : '公開指示を配信しました。'}\n対象: ${result.projectedCount}名（順次位置共有） / 除外: ${result.skippedCount}名`);
    } finally {
      revealBusyRef.current = false;
      setIsProcessing(false);
    }
  };

  const handleSendBroadcast = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    const msg = broadcastInput.trim();
    if (!msg) {
      toast.error('メッセージを入力してください');
      return;
    }
    const expectedSessionId = requireSessionId();
    if (!expectedSessionId) return;

    setIsSendingBroadcast(true);
    try {
      const ok = await sendAdminBroadcast(msg, expectedSessionId);
      if (ok) {
        toast.success('全体一斉通知を送信しました');
        setBroadcastInput('');
      } else {
        toast.error('全体一斉通知の送信に失敗しました');
      }
    } catch (err) {
      console.error('Error sending broadcast:', err);
      toast.error('全体一斉通知の送信中にエラーが発生しました');
    } finally {
      setIsSendingBroadcast(false);
    }
  };

  const handleApplyPenalty = async (): Promise<void> => {
    const expectedSessionId = requireSessionId();
    if (!expectedSessionId || !penaltyTargetPlayerId || isApplyingPenalty) return;

    const targetUser = users.find(u => u.id === penaltyTargetPlayerId);
    if (!targetUser) {
      toast.error('対象プレイヤーが見つかりません');
      return;
    }

    const confirmed = await confirm({
      title: 'ペナルティ位置開示の発動',
      description: `プレイヤー「${targetUser.name}」に${penaltyDurationMinutes}分間のペナルティ（位置常時開示）を発動しますか？`,
      confirmLabel: '発動する',
      variant: 'danger',
    });
    if (!confirmed) return;

    setIsApplyingPenalty(true);
    try {
      const result = await applyAdminPenaltyReveal(
        penaltyTargetPlayerId,
        penaltyDurationMinutes,
        expectedSessionId,
      );

      if (result.ok) {
        toast.success(`🚨 ${targetUser.name} に${penaltyDurationMinutes}分間のペナルティ位置開示を発動しました！`);
      } else {
        toast.error(`ペナルティ発動に失敗しました: ${result.reason}`);
      }
    } catch (error) {
      console.error('Error applying penalty:', error);
      toast.error('ペナルティ発動中にエラーが発生しました');
    } finally {
      setIsApplyingPenalty(false);
    }
  };

  const handleChangePlayerTeam = async (user: User): Promise<void> => {
    const expectedSessionId = requireSessionId();
    if (!expectedSessionId) return;
    const nextTeam = user.team === 'A' ? 'B' : 'A';
    const nextRole = getRoleForTeam(nextTeam, config);
    const confirmed = await confirm({
      title: 'チーム変更の確認',
      description: `${user.name} のチームを TEAM ${nextTeam} に変更しますか？`,
      confirmLabel: '変更する',
      variant: 'primary',
    });
    if (!confirmed) return;
    setModifyingPlayerIds(prev => new Set(prev).add(user.id));
    try {
      await adminChangePlayerTeam(user.id, nextTeam, nextRole, expectedSessionId);
      toast.success(`${user.name} を TEAM ${nextTeam} に変更しました`);
    } catch (err) {
      console.error('Change team error:', err);
      toast.error('チーム変更に失敗しました');
    } finally {
      setModifyingPlayerIds(prev => {
        const next = new Set(prev);
        next.delete(user.id);
        return next;
      });
    }
  };

  const handleDeletePlayer = async (user: User): Promise<void> => {
    const confirmed = await confirm({
      title: 'プレイヤー削除の確認',
      description: `本当にプレイヤー「${user.name}」を削除しますか？\n（位置情報や参加データも同時に削除されます）`,
      confirmLabel: '削除する',
      variant: 'danger',
    });
    if (!confirmed) return;
    setModifyingPlayerIds(prev => new Set(prev).add(user.id));
    try {
      await adminDeletePlayer(user.id);
      toast.success(`プレイヤー「${user.name}」を削除しました`);
    } catch (err) {
      console.error('Delete player error:', err);
      toast.error('プレイヤー削除に失敗しました');
    } finally {
      setModifyingPlayerIds(prev => {
        const next = new Set(prev);
        next.delete(user.id);
        return next;
      });
    }
  };

  return {
    broadcastInput,
    setBroadcastInput,
    isSendingBroadcast,
    penaltyTargetPlayerId,
    setPenaltyTargetPlayerId,
    penaltyDurationMinutes,
    setPenaltyDurationMinutes,
    isApplyingPenalty,
    modifyingPlayerIds,
    searchDuration,
    setSearchDuration,
    emergencyProjections,
    projectionUnavailable,
    handleLocationReveal,
    handleSendBroadcast,
    handleApplyPenalty,
    handleChangePlayerTeam,
    handleDeletePlayer,
  };
}
