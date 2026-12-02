import { useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { resumePlayer, swapTeamRoles } from '../../src/application/adminGameStateActions';
import { syncMissionCatalog } from '../../src/application/adminMissionActions';
import { transitionGamePhase } from '../../src/application/adminPhaseActions';
import { adjustTeamScore } from '../../src/application/adminScoreAdjustment';
import { executeGameReset, prepareGameReset } from '../../src/application/gameReset';
import type {
  AdjustTeamScoreResult,
  PrepareGameResetPreview,
  ScoreAdjustmentReasonCode,
} from '../../src/application/gameplayPorts';
import { initializeGameSession } from '../../src/application/initializeGameSession';
import type { ConfirmOptions } from '../../src/hooks/useConfirmDialog';
import {
  clientAdminMissionGateway as firebaseAdminMissionGateway,
  clientAdminScoreAdjustmentGateway as firebaseAdminScoreAdjustmentGateway,
} from '../../src/infrastructure/firebase/gateways/adminOperationsGateways';
import {
  clientAdminGameResetGateway as firebaseAdminGameResetGateway,
  clientAdminGameStateGateway as firebaseAdminGameStateGateway,
  clientAdminPhaseGateway as firebaseAdminPhaseGateway,
  clientGameSessionInitializationGateway as firebaseGameSessionInitializationGateway,
} from '../../src/infrastructure/firebase/gateways/adminSessionGateways';
import { generateSecureId } from '../../src/infrastructure/firebase/gateways/shared';
import type { GameStatus, User } from '../../types';
import type { PhaseControlAction } from './AdminPhaseControlSection';

interface UseAdminSessionControlsParams {
  gameStatus: GameStatus;
  isProcessing: boolean;
  setIsProcessing: (value: boolean) => void;
  requireSessionId: () => string | null;
  confirm: (options: ConfirmOptions) => Promise<boolean>;
}

/** Manages session setup wizard, phase transitions, role swap, score adjustments, player resume, and reset. */
export function useAdminSessionControls({
  gameStatus,
  isProcessing,
  setIsProcessing,
  requireSessionId,
  confirm,
}: UseAdminSessionControlsParams) {
  const [sessionInitializationBusy, setSessionInitializationBusy] = useState(false);
  const [scoreTeam, setScoreTeam] = useState<'A' | 'B'>('A');
  const [scoreDeltaInput, setScoreDeltaInput] = useState('');
  const [scoreReasonCode, setScoreReasonCode] = useState<ScoreAdjustmentReasonCode>('CORRECTION');
  const [scoreAdjustmentResult, setScoreAdjustmentResult] = useState<Extract<AdjustTeamScoreResult, { ok: true }> | null>(null);
  const [resetPreview, setResetPreview] = useState<PrepareGameResetPreview | null>(null);
  const [resetConfirmationText, setResetConfirmationText] = useState('');
  const [resetError, setResetError] = useState<string | null>(null);
  const [resetSuccess, setResetSuccess] = useState<string | null>(null);
  const [resumingPlayerIds, setResumingPlayerIds] = useState<Set<string>>(new Set());

  const sessionInitializationRequestIdRef = useRef<string | null>(null);
  const roleSwapBusyRef = useRef(false);
  const roleSwapRequestIdRef = useRef<string | null>(null);
  const resumeBusyRef = useRef(new Set<string>());
  const scoreBusyRef = useRef(false);
  const resetBusyRef = useRef(false);
  const resetRequestIdRef = useRef<string | null>(null);
  const pendingScoreRequestRef = useRef<{ key: string; requestId: string } | null>(null);

  const handleQuickSetupWizard = async (): Promise<void> => {
    if (sessionInitializationBusy || isProcessing) return;
    setIsProcessing(true);
    setSessionInitializationBusy(true);
    try {
      sessionInitializationRequestIdRef.current ??= generateSecureId();
      const initResult = await initializeGameSession(
        { requestId: sessionInitializationRequestIdRef.current },
        firebaseGameSessionInitializationGateway,
      );
      if (!initResult.ok) {
        toast.error(`Session初期化に失敗しました: ${initResult.reason}`);
        return;
      }
      sessionInitializationRequestIdRef.current = null;

      const syncResult = await syncMissionCatalog(
        { requestId: generateSecureId(), expectedSessionId: initResult.gameSessionId },
        firebaseAdminMissionGateway,
      );
      if (syncResult.ok) {
        toast.success(`🎉 ゲーム準備が完了しました！\nセッションID: ${initResult.gameSessionId}\n公式ミッション${syncResult.createdCount}件を登録しました。参加者を招待してください。`);
      } else {
        toast.error(`セッションは初期化されましたが、ミッション同期に失敗しました: ${syncResult.reason}`);
      }
    } finally {
      setSessionInitializationBusy(false);
      setIsProcessing(false);
    }
  };

  const handleInitializeGameSession = async (): Promise<void> => {
    if (sessionInitializationBusy || isProcessing) return;
    sessionInitializationRequestIdRef.current ??= generateSecureId();
    setSessionInitializationBusy(true);
    try {
      const result = await initializeGameSession(
        { requestId: sessionInitializationRequestIdRef.current },
        firebaseGameSessionInitializationGateway,
      );
      if (result.ok === false) {
        toast.error(`Session初期化に失敗しました: ${result.reason}`);
        return;
      }
      sessionInitializationRequestIdRef.current = null;
      if (result.alreadyInitialized) {
        toast.info(`Sessionは初期化済みです: ${result.gameSessionId}`);
      } else {
        toast.success(`Sessionを初期化しました: ${result.gameSessionId}`);
      }
    } finally {
      setSessionInitializationBusy(false);
    }
  };

  const handlePhaseAction = async (action: PhaseControlAction): Promise<void> => {
    if (isProcessing) return;
    const expectedSessionId = requireSessionId();
    if (!expectedSessionId) return;

    const actionLabels: Record<string, string> = {
      START_DAY1: 'DAY 1（本戦）を開始',
      PAUSE: 'ゲームを一時中断',
      RESUME: 'ゲームを再開',
      END_DAY1: 'DAY 1 を終了（宿へ移動・翌日待機）',
      START_DAY2: 'DAY 2 を開始',
      START_FINAL: '🔥 クライマックス（最終ミッション）を開始',
      END_GAME: '🏁 ゲーム終了・結果発表',
    };

    const confirmed = await confirm({
      title: 'フェーズ操作の確認',
      description: `フェーズ操作「${actionLabels[action] || action}」を実行しますか？`,
      confirmLabel: '実行する',
      variant: action === 'END_GAME' ? 'danger' : 'primary',
    });
    if (!confirmed) return;
    setIsProcessing(true);
    try {
      const result = await transitionGamePhase(
        { action, requestId: generateSecureId(), expectedSessionId },
        firebaseAdminPhaseGateway,
      );
      if (result.ok === false) {
        toast.error(`フェーズ操作に失敗しました: ${result.reason}`);
      }
    } catch {
      toast.error('フェーズ操作に失敗しました');
    } finally {
      setIsProcessing(false);
    }
  };

  const handleForceRoleSwap = async (): Promise<void> => {
    if (roleSwapBusyRef.current || isProcessing) return;
    const expectedSessionId = requireSessionId();
    if (!expectedSessionId) return;
    const confirmed = await confirm({
      title: '強制攻守交代の確認',
      description: 'Team A と Team B の役割（鬼・逃走者）を強制的に入れ替えますか？\n※新・鬼側は30分間の待機状態になります。',
      confirmLabel: '入れ替える',
      variant: 'danger',
    });
    if (!confirmed) return;

    roleSwapBusyRef.current = true;
    setIsProcessing(true);
    const requestId = roleSwapRequestIdRef.current ?? generateSecureId();
    roleSwapRequestIdRef.current = requestId;
    try {
      const result = await swapTeamRoles({ requestId, expectedSessionId }, firebaseAdminGameStateGateway);
      if (result.ok === false) {
        toast.error('交代に失敗しました。通信状態を確認して再試行してください。');
        return;
      }
      roleSwapRequestIdRef.current = null;
      toast.success(`交代完了。Team ${result.newOniTeam} が鬼になりました。`);
    } finally {
      roleSwapBusyRef.current = false;
      setIsProcessing(false);
    }
  };

  const handleResumePlayer = async (user: User): Promise<void> => {
    if (resumeBusyRef.current.has(user.id)) return;
    const expectedSessionId = requireSessionId();
    if (!expectedSessionId) return;
    const confirmed = await confirm({
      title: 'プレイヤー復帰の確認',
      description: `${user.name} をすべての待機状態から復帰させますか？`,
      confirmLabel: '復帰させる',
      variant: 'primary',
    });
    if (!confirmed) return;

    resumeBusyRef.current.add(user.id);
    setResumingPlayerIds(new Set(resumeBusyRef.current));
    try {
      const result = await resumePlayer({ targetId: user.id, expectedSessionId }, firebaseAdminGameStateGateway);
      if (result.ok === false) {
        toast.error('Playerの復帰に失敗しました。権限と通信状態を確認してください。');
      } else {
        toast.success(`${user.name} を待機状態から復帰させました`);
      }
    } finally {
      resumeBusyRef.current.delete(user.id);
      setResumingPlayerIds(new Set(resumeBusyRef.current));
    }
  };

  const handleAdjustTeamScore = async (): Promise<void> => {
    if (scoreBusyRef.current || isProcessing) return;
    const expectedSessionId = requireSessionId();
    if (!expectedSessionId) return;
    const delta = Number(scoreDeltaInput);
    if (!Number.isSafeInteger(delta) || delta === 0 || delta < -1000 || delta > 1000) {
      toast.error('補正値は -1000〜1000 の0以外の整数で入力してください。');
      return;
    }
    const reasonLabels: Record<ScoreAdjustmentReasonCode, string> = {
      CORRECTION: 'スコア訂正', BONUS: '運営ボーナス', PENALTY: '運営ペナルティ', OTHER: 'その他の運営調整',
    };
    const confirmed = await confirm({
      title: 'スコア補正の確認',
      description: `Team ${scoreTeam} を ${delta > 0 ? '+' : ''}${delta}pt 補正しますか？\n理由: ${reasonLabels[scoreReasonCode]}`,
      confirmLabel: '補正する',
      variant: delta < 0 ? 'danger' : 'primary',
    });
    if (!confirmed) return;
    const key = `${scoreTeam}:${delta}:${scoreReasonCode}`;
    const requestId = pendingScoreRequestRef.current?.key === key
      ? pendingScoreRequestRef.current.requestId
      : generateSecureId();
    pendingScoreRequestRef.current = { key, requestId };
    scoreBusyRef.current = true;
    setIsProcessing(true);
    try {
      const result = await adjustTeamScore(
        { team: scoreTeam, delta, reasonCode: scoreReasonCode, requestId, expectedSessionId },
        firebaseAdminScoreAdjustmentGateway,
      );
      if (result.ok === false) {
        toast.error(`スコア補正に失敗しました: ${result.reason}`);
        return;
      }
      pendingScoreRequestRef.current = null;
      setScoreAdjustmentResult(result);
      setScoreDeltaInput('');
      toast.success(`Team ${scoreTeam} を ${delta > 0 ? '+' : ''}${delta}pt 補正しました`);
    } finally {
      scoreBusyRef.current = false;
      setIsProcessing(false);
    }
  };

  const handlePrepareGameReset = async (): Promise<void> => {
    if (resetBusyRef.current || isProcessing) return;
    const expectedSessionId = requireSessionId();
    if (!expectedSessionId) return;
    resetBusyRef.current = true;
    setIsProcessing(true);
    setResetPreview(null);
    setResetConfirmationText('');
    setResetError(null);
    setResetSuccess(null);
    resetRequestIdRef.current = null;
    try {
      const result = await prepareGameReset({ expectedSessionId }, firebaseAdminGameResetGateway);
      if (result.ok === false) {
        setResetError(`Reset Previewに失敗しました: ${result.reason}`);
        return;
      }
      setResetPreview(result.preview);
    } finally {
      resetBusyRef.current = false;
      setIsProcessing(false);
    }
  };

  const handleExecuteGameReset = async (): Promise<void> => {
    if (resetBusyRef.current || isProcessing || !resetPreview || resetConfirmationText !== 'RESET') return;
    const expectedSessionId = requireSessionId();
    if (!expectedSessionId) return;
    if (expectedSessionId !== resetPreview.currentSessionId) {
      setResetError('PreviewのSessionが現在のSessionと一致しません: SESSION_CHANGED');
      return;
    }
    resetBusyRef.current = true;
    setIsProcessing(true);
    setResetError(null);
    try {
      resetRequestIdRef.current ??= generateSecureId();
      const result = await executeGameReset({
        confirmationToken: resetPreview.confirmationToken,
        requestId: resetRequestIdRef.current,
        expectedSessionId,
      }, firebaseAdminGameResetGateway);
      if (result.ok === false) {
        setResetError(`Resetは実行されませんでした: ${result.reason}`);
        return;
      }
      resetRequestIdRef.current = null;
      setResetSuccess(`新しいSession ${result.newSessionId} を開始しました`);
    } finally {
      resetBusyRef.current = false;
      setIsProcessing(false);
    }
  };

  const phaseLabel = useMemo(() => {
    switch (gameStatus) {
      case 'PRE_GAME': return '⚪ 準備中（プレイヤー参加受付）';
      case 'DAY1_ACTIVE': return '🟢 DAY 1 進行中';
      case 'DAY1_PAUSED': return '🟡 DAY 1 一時停止中';
      case 'DAY1_ENDED': return '🌙 DAY 1 終了（宿泊・翌日待機）';
      case 'DAY2_ACTIVE': return '🟢 DAY 2 進行中';
      case 'DAY2_PAUSED': return '🟡 DAY 2 一時停止中';
      case 'FINAL_MISSION': return '🔥 最終ミッション（クライマックス）';
      case 'GAME_OVER': return '🏁 ゲーム終了・結果発表';
      default: return gameStatus;
    }
  }, [gameStatus]);

  return {
    sessionInitializationBusy,
    scoreTeam,
    setScoreTeam,
    scoreDeltaInput,
    setScoreDeltaInput,
    scoreReasonCode,
    setScoreReasonCode,
    scoreAdjustmentResult,
    resetPreview,
    resetConfirmationText,
    setResetConfirmationText,
    resetError,
    resetSuccess,
    resumingPlayerIds,
    phaseLabel,
    handleQuickSetupWizard,
    handleInitializeGameSession,
    handlePhaseAction,
    handleForceRoleSwap,
    handleResumePlayer,
    handleAdjustTeamScore,
    handlePrepareGameReset,
    handleExecuteGameReset,
  };
}
