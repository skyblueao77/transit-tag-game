import { useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { MISSIONS } from '../../constants';
import { assignMissions, setMissionMode, syncMissionCatalog } from '../../src/application/adminMissionActions';
import { exportMissionsToJson, parseImportedMissionsJson } from '../../src/game';
import type { ConfirmOptions } from '../../src/hooks/useConfirmDialog';
import { clientAdminMissionGateway as firebaseAdminMissionGateway } from '../../src/infrastructure/firebase/gateways/adminOperationsGateways';
import { generateSecureId } from '../../src/infrastructure/firebase/gateways/shared';
import {
  awardMissionCompletionByAdmin,
  createOrUpdateMission,
  deleteMission,
  importMissionsBatch,
} from '../../src/infrastructure/firebase/missionStore';
import { subscribeMissionCompletions } from '../../src/infrastructure/firebase/subscriptions';
import type { GameConfig, Mission, MissionCompletion } from '../../types';

interface UseAdminMissionsParams {
  config: GameConfig;
  missions: Mission[];
  isAuthorized: boolean;
  isProcessing: boolean;
  setIsProcessing: (value: boolean) => void;
  requireSessionId: () => string | null;
  confirm: (options: ConfirmOptions) => Promise<boolean>;
}

/** Manages admin mission dispatch, catalog CRUD, JSON import/export, and completion approvals. */
export function useAdminMissions({
  config,
  missions,
  isAuthorized,
  isProcessing,
  setIsProcessing,
  requireSessionId,
  confirm,
}: UseAdminMissionsParams) {
  const [missionTab, setMissionTab] = useState<'DISPATCH' | 'CATALOG' | 'COMPLETIONS'>('DISPATCH');
  const [missionSearch, setMissionSearch] = useState('');
  const [editingMission, setEditingMission] = useState<Mission | null>(null);
  const [isMissionModalOpen, setIsMissionModalOpen] = useState(false);
  const [manualMissionId, setManualMissionId] = useState('');
  const [manualAwardTeam, setManualAwardTeam] = useState<'A' | 'B'>('A');
  const [manualAwardMissionId, setManualAwardMissionId] = useState('');
  const [liveCompletions, setLiveCompletions] = useState<Array<MissionCompletion & { id: string }>>([]);

  const missionBusyRef = useRef(false);
  const missionRequestIdsRef = useRef<Record<string, string>>({});
  const pendingMissionModeRef = useRef<{ mode: 'SAME' | 'DIFFERENT'; requestId: string } | null>(null);

  const shouldSubscribeCompletions = Boolean(
    isAuthorized
    && config.gameSessionId
    && (missionTab === 'COMPLETIONS' || config.gameStatus === 'FINAL_MISSION' || config.gameStatus === 'GAME_OVER'),
  );

  useEffect(() => {
    if (!shouldSubscribeCompletions || !config.gameSessionId) {
      setLiveCompletions([]);
      return;
    }
    return subscribeMissionCompletions(
      config.gameSessionId,
      completions => setLiveCompletions(completions),
      err => console.error('Error subscribing mission completions:', err),
    );
  }, [shouldSubscribeCompletions, config.gameSessionId]);

  const missionRequestId = (key: string): string => {
    missionRequestIdsRef.current[key] ??= generateSecureId();
    return missionRequestIdsRef.current[key];
  };

  const handleToggleMissionMode = async (): Promise<void> => {
    if (missionBusyRef.current || isProcessing) return;
    const expectedSessionId = requireSessionId();
    if (!expectedSessionId) return;
    const pending = pendingMissionModeRef.current;
    const next = pending?.mode ?? (config.missionMode === 'SAME' ? 'DIFFERENT' : 'SAME');
    const requestId = pending?.requestId ?? generateSecureId();
    pendingMissionModeRef.current ??= { mode: next, requestId };
    missionBusyRef.current = true;
    setIsProcessing(true);
    try {
      const result = await setMissionMode({ mode: next, requestId, expectedSessionId }, firebaseAdminMissionGateway);
      if (result.ok === false) {
        toast.error(`モード切り替えに失敗しました: ${result.reason}`);
        return;
      }
      pendingMissionModeRef.current = null;
      toast.success(`ミッションモードを ${next === 'SAME' ? '共通' : '個別'} に切り替えました`);
    } finally {
      missionBusyRef.current = false;
      setIsProcessing(false);
    }
  };

  const handleManualAssign = async (targetTeam: 'A' | 'B', targetMissionId?: string): Promise<void> => {
    if (missionBusyRef.current || isProcessing) return;
    const expectedSessionId = requireSessionId();
    if (!expectedSessionId) return;
    const missionIdToAssign = targetMissionId || manualMissionId;
    if (!missionIdToAssign) {
      toast.error('ミッションを選択してください');
      return;
    }
    const confirmed = await confirm({
      title: 'ミッション手動配信',
      description: `Team ${targetTeam} に指定ミッションを配信しますか？`,
      confirmLabel: '配信する',
      variant: 'primary',
    });
    if (!confirmed) return;

    const target = targetTeam === 'A' ? 'TEAM_A' : 'TEAM_B';
    const key = `manual:${target}:${missionIdToAssign}`;
    missionBusyRef.current = true;
    setIsProcessing(true);
    try {
      const result = await assignMissions(
        { strategy: 'MANUAL', target, missionId: missionIdToAssign, requestId: missionRequestId(key), expectedSessionId },
        firebaseAdminMissionGateway,
      );
      if (result.ok === false) {
        toast.error(`ミッション配信に失敗しました: ${result.reason}`);
        return;
      }
      delete missionRequestIdsRef.current[key];
      toast.success(`Team ${targetTeam} へ配信完了`);
    } finally {
      missionBusyRef.current = false;
      setIsProcessing(false);
    }
  };

  const handleShuffleMissions = async (): Promise<void> => {
    if (missionBusyRef.current || isProcessing) return;
    const expectedSessionId = requireSessionId();
    if (!expectedSessionId) return;
    const confirmed = await confirm({
      title: 'ミッションランダム配信',
      description: 'ミッションをランダムに選定して両チームへ配信しますか？',
      confirmLabel: '配信する',
      variant: 'primary',
    });
    if (!confirmed) return;
    const key = 'random-assignment';
    missionBusyRef.current = true;
    setIsProcessing(true);
    try {
      const result = await assignMissions(
        { strategy: 'RANDOM', target: 'BOTH', requestId: missionRequestId(key), expectedSessionId },
        firebaseAdminMissionGateway,
      );
      if (result.ok === false) {
        toast.error(`ランダム配信に失敗しました: ${result.reason}`);
        return;
      }
      delete missionRequestIdsRef.current[key];
      toast.success('ランダムミッションを配信しました');
    } finally {
      missionBusyRef.current = false;
      setIsProcessing(false);
    }
  };

  const handleSyncMissionCatalog = async (): Promise<void> => {
    if (missionBusyRef.current || isProcessing) return;
    const expectedSessionId = requireSessionId();
    if (!expectedSessionId) return;
    const confirmed = await confirm({
      title: '標準ミッション同期',
      description: '36件の標準ミッションをFirestoreに同期・初期登録しますか？',
      confirmLabel: '同期する',
      variant: 'primary',
    });
    if (!confirmed) return;
    const key = 'catalog-sync';
    missionBusyRef.current = true;
    setIsProcessing(true);
    try {
      const result = await syncMissionCatalog(
        { requestId: missionRequestId(key), expectedSessionId },
        firebaseAdminMissionGateway,
      );
      if (result.ok === false) {
        toast.error(`ミッションcatalog同期に失敗しました: ${result.reason}`);
        return;
      }
      delete missionRequestIdsRef.current[key];
      toast.success(`同期完了: ${result.totalManagedCount}件のミッションを反映しました`);
    } finally {
      missionBusyRef.current = false;
      setIsProcessing(false);
    }
  };

  const handleSaveCustomMission = async (mission: Mission): Promise<void> => {
    try {
      await createOrUpdateMission(mission);
      setIsMissionModalOpen(false);
      setEditingMission(null);
      toast.success(`ミッション「${mission.title}」を保存しました`);
    } catch (err) {
      console.error('Error saving mission:', err);
      toast.error('ミッションの保存に失敗しました');
    }
  };

  const handleDeleteMission = async (mission: Mission): Promise<void> => {
    const confirmed = await confirm({
      title: 'ミッション削除',
      description: `ミッション「${mission.title}」を削除しますか？`,
      confirmLabel: '削除する',
      variant: 'danger',
    });
    if (!confirmed) return;
    try {
      await deleteMission(mission.id);
      toast.success('削除しました');
    } catch (err) {
      console.error('Error deleting mission:', err);
      toast.error('ミッションの削除に失敗しました');
    }
  };

  const allMissionsList = useMemo(() => {
    return missions.length > 0 ? missions : MISSIONS;
  }, [missions]);

  const filteredMissions = useMemo(() => {
    if (!missionSearch.trim()) return allMissionsList;
    const q = missionSearch.toLowerCase();
    return allMissionsList.filter(m => m.title.toLowerCase().includes(q) || m.description.toLowerCase().includes(q));
  }, [allMissionsList, missionSearch]);

  const handleExportMissionsJson = (): void => {
    try {
      const jsonText = exportMissionsToJson(allMissionsList);
      const blob = new Blob([jsonText], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = 'transit-tag-missions.json';
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
      URL.revokeObjectURL(url);
      toast.success(`${allMissionsList.length}件のミッションをJSONエクスポートしました`);
    } catch (err) {
      console.error('Error exporting missions JSON:', err);
      toast.error('ミッションJSONのエクスポートに失敗しました');
    }
  };

  const handleImportMissionsJson = async (rawJson: string): Promise<void> => {
    const parsed = parseImportedMissionsJson(rawJson);
    if (parsed.ok === false) {
      toast.error(parsed.detail || `ミッションJSONの形式が不正です (${parsed.reason})`);
      return;
    }

    const confirmed = await confirm({
      title: 'ミッションJSONインポート',
      description: `${parsed.missions.length}件のミッションを読み込み、Firestoreへ保存（同IDは上書き更新）しますか？`,
      confirmLabel: 'インポート実行',
      variant: 'primary',
    });
    if (!confirmed) return;

    setIsProcessing(true);
    try {
      const count = await importMissionsBatch(parsed.missions);
      toast.success(`${count}件のミッションをインポートしました`);
    } catch (err) {
      console.error('Error importing missions JSON:', err);
      toast.error('ミッションのインポート保存に失敗しました');
    } finally {
      setIsProcessing(false);
    }
  };

  const handleAdminAwardMission = async (): Promise<void> => {
    const expectedSessionId = requireSessionId();
    if (!expectedSessionId || !manualAwardMissionId) {
      toast.error('ミッションを選択してください');
      return;
    }
    const targetMission = allMissionsList.find(m => m.id === manualAwardMissionId);
    if (!targetMission) return;

    const confirmed = await confirm({
      title: 'ミッション達成の手動承認',
      description: `Team ${manualAwardTeam} のミッション「${targetMission.title}」達成を承認し、+${targetMission.points}pt 加算しますか？`,
      confirmLabel: '承認する',
      variant: 'primary',
    });
    if (!confirmed) return;

    setIsProcessing(true);
    try {
      const success = await awardMissionCompletionByAdmin({
        team: manualAwardTeam,
        missionId: targetMission.id,
        title: targetMission.title,
        points: targetMission.points,
        expectedSessionId,
        isFinalMission: Boolean(targetMission.isFinalMission),
      });
      if (success) {
        toast.success(`Team ${manualAwardTeam} に +${targetMission.points}pt 加算しました！`);
        setManualAwardMissionId('');
      } else {
        toast.error('加算処理に失敗しました（既に達成承認済みの可能性があります）');
      }
    } finally {
      setIsProcessing(false);
    }
  };

  return {
    missionTab,
    setMissionTab,
    missionSearch,
    setMissionSearch,
    editingMission,
    setEditingMission,
    isMissionModalOpen,
    setIsMissionModalOpen,
    manualMissionId,
    setManualMissionId,
    manualAwardTeam,
    setManualAwardTeam,
    manualAwardMissionId,
    setManualAwardMissionId,
    liveCompletions,
    allMissionsList,
    filteredMissions,
    handleToggleMissionMode,
    handleManualAssign,
    handleShuffleMissions,
    handleSyncMissionCatalog,
    handleSaveCustomMission,
    handleDeleteMission,
    handleExportMissionsJson,
    handleImportMissionsJson,
    handleAdminAwardMission,
  };
}
