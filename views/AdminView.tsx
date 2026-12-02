import type React from 'react';
import { lazy, Suspense } from 'react';
import { Link } from 'react-router-dom';
import type { GameConfig, User, Mission } from '../types';
import { Shield, QrCode, Map as MapIcon, Target, LogOut } from 'lucide-react';
import { signOutCurrentUser } from '../src/infrastructure/firebase/auth';
import useConfirmDialog from '../src/hooks/useConfirmDialog';
import ConfirmDialog from '../src/components/ui/ConfirmDialog';
import AdminAuthGate from './admin/AdminAuthGate';
import AdminBroadcastSection from './admin/AdminBroadcastSection';
import AdminInviteSection from './admin/AdminInviteSection';
import AdminLocationRevealSection from './admin/AdminLocationRevealSection';
import AdminRuleSettingsSection from './admin/AdminRuleSettingsSection';
import AdminMissionCenter from './admin/AdminMissionCenter';
import AdminPhaseControlSection from './admin/AdminPhaseControlSection';
import AdminPlayerListSection from './admin/AdminPlayerListSection';
import AdminRoleSwapSection from './admin/AdminRoleSwapSection';
import AdminScoreAdjustmentSection from './admin/AdminScoreAdjustmentSection';
import AdminSessionSetupSection from './admin/AdminSessionSetupSection';
import AdminMasterResetSection from './admin/AdminMasterResetSection';
import InviteQrModal from './admin/InviteQrModal';
import MissionEditModal from './admin/MissionEditModal';
import { useAdminDashboard } from './admin/useAdminDashboard';

const LazyEmergencyProjectionMap = lazy(() => import('./EmergencyProjectionMap'));

interface Props {
  config: GameConfig;
  users: User[];
  missions: Mission[];
  isAuthAdmin?: boolean;
}

const AdminView: React.FC<Props> = ({ config, users = [], missions = [], isAuthAdmin }) => {
  const { confirm, dialogProps } = useConfirmDialog();
  const dashboard = useAdminDashboard({ config, users, missions, confirm, isAuthAdmin });
  const hasEmergencyTargets = dashboard.emergencyProjections.length > 0
    || users.some(user => user.status === 'EMERGENCY');

  if (!dashboard.isAuthorized) {
    return (
      <AdminAuthGate
        onAuthorized={() => dashboard.setIsAuthorized(true)}
      />
    );
  }

  const handleAdminSignOut = async () => {
    const confirmed = await confirm({
      title: '管理者ログアウト',
      description: '管理者アカウントからログアウトしますか？',
      confirmLabel: 'ログアウト',
      variant: 'danger',
    });
    if (!confirmed) return;
    await signOutCurrentUser();
    dashboard.setIsAuthorized(false);
  };

  return (
    <div className="min-h-[100dvh] bg-slate-100 text-slate-800 font-sans">
      <div className="max-w-6xl mx-auto p-4 sm:p-6 lg:p-8 pt-[max(1rem,env(safe-area-inset-top))] pb-[calc(6rem+env(safe-area-inset-bottom))] space-y-6">
        <header className="flex flex-wrap justify-between items-center gap-3 bg-white p-4 sm:p-5 rounded-2xl shadow-sm border border-slate-200">
          <div>
            <h1 className="text-lg sm:text-xl font-black text-slate-900 flex items-center gap-2">
              <Shield size={20} className="text-blue-600" />
              運営管理ダッシュボード
            </h1>
            <p className="text-xs text-slate-500 font-medium">
              セッション: {config.gameSessionId ? `${config.gameSessionId.slice(0, 12)}...` : '未初期化'}
            </p>
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            <Link
              to="/map"
              className="px-3 py-2 bg-slate-100 text-slate-700 rounded-xl text-xs font-bold hover:bg-slate-200 flex items-center gap-1.5 transition-all"
            >
              <MapIcon size={14} /> マップ確認
            </Link>
            <Link
              to="/mission"
              className="px-3 py-2 bg-slate-100 text-slate-700 rounded-xl text-xs font-bold hover:bg-slate-200 flex items-center gap-1.5 transition-all"
            >
              <Target size={14} /> ミッション確認
            </Link>
            <button
              type="button"
              onClick={() => dashboard.setShowQrModal(true)}
              className="px-3 sm:px-4 py-2 bg-blue-600 text-white rounded-xl text-xs font-bold hover:bg-blue-700 flex items-center gap-1.5 shadow-sm transition-all"
            >
              <QrCode size={14} /> 招待QR
            </button>
            <button
              type="button"
              onClick={() => { void handleAdminSignOut(); }}
              aria-label="管理者ログアウト"
              title="ログアウト"
              className="w-9 h-9 bg-slate-100 text-slate-600 rounded-xl hover:bg-slate-200 flex items-center justify-center border border-slate-200 transition-all active:scale-95"
            >
              <LogOut size={16} />
            </button>
          </div>
        </header>

        <AdminSessionSetupSection
          gameSessionId={config.gameSessionId}
          sessionInitializationBusy={dashboard.sessionInitializationBusy}
          isProcessing={dashboard.isProcessing}
          onQuickSetupWizard={() => { void dashboard.handleQuickSetupWizard(); }}
          onInitializeGameSession={() => { void dashboard.handleInitializeGameSession(); }}
        />

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
          <AdminPhaseControlSection
            gameStatus={config.gameStatus}
            phaseLabel={dashboard.phaseLabel}
            isProcessing={dashboard.isProcessing}
            onPhaseAction={action => { void dashboard.handlePhaseAction(action); }}
          />

          <AdminInviteSection
            users={users}
            inviteUrl={dashboard.inviteUrl}
            copiedLink={dashboard.copiedLink}
            copiedText={dashboard.copiedText}
            currentJoinCode={dashboard.currentJoinCode}
            registrationOpen={config.registrationOpen}
            isRotatingJoinCode={dashboard.isRotatingJoinCode}
            isTogglingRegistration={dashboard.isTogglingRegistration}
            onCopyInviteUrl={() => { void dashboard.handleCopyInviteUrl(); }}
            onCopyInviteMessage={() => { void dashboard.handleCopyInviteMessage(); }}
            onOpenQrModal={() => dashboard.setShowQrModal(true)}
            onRotateJoinCode={() => { void dashboard.handleRotateJoinCode(); }}
            onToggleRegistrationOpen={() => { void dashboard.handleToggleRegistrationOpen(); }}
          />
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          <div className="lg:col-span-7 space-y-6 min-w-0">
            <AdminMissionCenter
              config={config}
              allMissionsList={dashboard.allMissionsList}
              filteredMissions={dashboard.filteredMissions}
              liveCompletions={dashboard.liveCompletions}
              missionTab={dashboard.missionTab}
              onChangeTab={dashboard.setMissionTab}
              missionSearch={dashboard.missionSearch}
              onChangeSearch={dashboard.setMissionSearch}
              manualMissionId={dashboard.manualMissionId}
              onChangeManualMissionId={dashboard.setManualMissionId}
              manualAwardTeam={dashboard.manualAwardTeam}
              onChangeManualAwardTeam={dashboard.setManualAwardTeam}
              manualAwardMissionId={dashboard.manualAwardMissionId}
              onChangeManualAwardMissionId={dashboard.setManualAwardMissionId}
              isProcessing={dashboard.isProcessing}
              onCreateMission={() => {
                dashboard.setEditingMission(null);
                dashboard.setIsMissionModalOpen(true);
              }}
              onEditMission={mission => {
                dashboard.setEditingMission(mission);
                dashboard.setIsMissionModalOpen(true);
              }}
              onDeleteMission={mission => { void dashboard.handleDeleteMission(mission); }}
              onToggleMissionMode={() => { void dashboard.handleToggleMissionMode(); }}
              onManualAssign={(team, id) => { void dashboard.handleManualAssign(team, id); }}
              onShuffleMissions={() => { void dashboard.handleShuffleMissions(); }}
              onSyncMissionCatalog={() => { void dashboard.handleSyncMissionCatalog(); }}
              onAdminAwardMission={() => { void dashboard.handleAdminAwardMission(); }}
              onExportMissions={dashboard.handleExportMissionsJson}
              onImportMissions={dashboard.handleImportMissionsJson}
            />

            <AdminRuleSettingsSection config={config} requireSessionId={dashboard.requireSessionId} />

            {dashboard.projectionUnavailable && (
              <p role="status" className="rounded-2xl bg-amber-100 p-4 text-sm font-bold text-amber-900">
                Emergency位置を読み込めません。
              </p>
            )}
            {hasEmergencyTargets ? (
              <Suspense
                fallback={
                  <section className="rounded-3xl border border-red-200 bg-white p-6 shadow-sm text-xs font-bold text-slate-500">
                    緊急位置マップを読み込み中...
                  </section>
                }
              >
                <LazyEmergencyProjectionMap projections={dashboard.emergencyProjections} users={users} />
              </Suspense>
            ) : (
              <section className="rounded-3xl border border-slate-200 bg-white p-6 shadow-sm">
                <h3 className="mb-1 font-black text-slate-800 text-sm">Emergency locations (Admin only)</h3>
                <p className="text-xs text-slate-500">
                  現在、緊急停止（SOS）中のプレイヤーはいません。発生時に地図を自動表示します。
                </p>
              </section>
            )}
          </div>

          <div className="lg:col-span-5 space-y-6 min-w-0">
            <AdminLocationRevealSection
              config={config}
              users={users}
              searchDuration={dashboard.searchDuration}
              penaltyTargetPlayerId={dashboard.penaltyTargetPlayerId}
              penaltyDurationMinutes={dashboard.penaltyDurationMinutes}
              isProcessing={dashboard.isProcessing}
              isApplyingPenalty={dashboard.isApplyingPenalty}
              onChangeSearchDuration={dashboard.setSearchDuration}
              onLocationReveal={scope => { void dashboard.handleLocationReveal(scope); }}
              onChangePenaltyTargetPlayerId={dashboard.setPenaltyTargetPlayerId}
              onChangePenaltyDurationMinutes={dashboard.setPenaltyDurationMinutes}
              onApplyPenalty={() => { void dashboard.handleApplyPenalty(); }}
            />

            <AdminBroadcastSection
              broadcastInput={dashboard.broadcastInput}
              isSendingBroadcast={dashboard.isSendingBroadcast}
              onChangeBroadcastInput={dashboard.setBroadcastInput}
              onSubmitBroadcast={dashboard.handleSendBroadcast}
            />

            <AdminRoleSwapSection
              teamARole={config.teamARole}
              teamBRole={config.teamBRole}
              isProcessing={dashboard.isProcessing}
              onForceRoleSwap={() => { void dashboard.handleForceRoleSwap(); }}
            />

            <AdminPlayerListSection
              config={config}
              users={users}
              modifyingPlayerIds={dashboard.modifyingPlayerIds}
              resumingPlayerIds={dashboard.resumingPlayerIds}
              onChangePlayerTeam={dashboard.handleChangePlayerTeam}
              onResumePlayer={dashboard.handleResumePlayer}
              onDeletePlayer={dashboard.handleDeletePlayer}
            />

            <AdminScoreAdjustmentSection
              config={config}
              scoreTeam={dashboard.scoreTeam}
              onChangeScoreTeam={dashboard.setScoreTeam}
              scoreDeltaInput={dashboard.scoreDeltaInput}
              onChangeScoreDeltaInput={dashboard.setScoreDeltaInput}
              scoreReasonCode={dashboard.scoreReasonCode}
              onChangeScoreReasonCode={dashboard.setScoreReasonCode}
              isProcessing={dashboard.isProcessing}
              onAdjustTeamScore={dashboard.handleAdjustTeamScore}
              scoreAdjustmentResult={dashboard.scoreAdjustmentResult}
            />

            <AdminMasterResetSection
              isProcessing={dashboard.isProcessing}
              resetPreview={dashboard.resetPreview}
              resetConfirmationText={dashboard.resetConfirmationText}
              onChangeResetConfirmationText={dashboard.setResetConfirmationText}
              resetError={dashboard.resetError}
              resetSuccess={dashboard.resetSuccess}
              onPrepareGameReset={dashboard.handlePrepareGameReset}
              onExecuteGameReset={dashboard.handleExecuteGameReset}
            />
          </div>
        </div>
      </div>

      {dashboard.showQrModal && (
        <InviteQrModal
          qrDataUri={dashboard.qrDataUri}
          copiedLink={dashboard.copiedLink}
          currentJoinCode={dashboard.currentJoinCode}
          onCopyInviteUrl={() => { void dashboard.handleCopyInviteUrl(); }}
          onClose={() => dashboard.setShowQrModal(false)}
        />
      )}

      {dashboard.isMissionModalOpen && (
        <MissionEditModal
          initialMission={dashboard.editingMission}
          onSave={dashboard.handleSaveCustomMission}
          onClose={() => {
            dashboard.setIsMissionModalOpen(false);
            dashboard.setEditingMission(null);
          }}
        />
      )}

      <ConfirmDialog {...dialogProps} />
    </div>
  );
};

export default AdminView;
