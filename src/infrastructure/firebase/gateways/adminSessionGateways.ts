import {
  collection,
  doc,
  getDoc,
  getDocs,
  query,
  runTransaction,
  setDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import { db } from '../firebaseClient.ts';

import type {
  AdminGameResetGateway,
  AdminGameStateGateway,
  AdminGameStateFailureReason,
  AdminPhaseGateway,
  ExecuteGameResetInput,
  ExecuteGameResetResult,
  InitializeGameSessionGateway,
  InitializeGameSessionInput,
  InitializeGameSessionResult,
  PrepareGameResetInput,
  PrepareGameResetResult,
  ResumePlayerInput,
  ResumePlayerResult,
  SwapTeamRolesInput,
  SwapTeamRolesResult,
  TransitionGamePhaseInput,
  TransitionGamePhaseResult,
} from '../../../application/gameplayPorts.ts';

import {
  isValidGameSessionId,
  validateExpectedSession,
  validateGameSession,
} from '../../../game/gameSession.ts';
import {
  resolveAdminPhaseTransition,
  resolvePlayerPauseResumeExtensions,
} from '../../../game/adminPhaseTransition.ts';
import { FINAL_MISSIONS } from '../../../game/finalMissions.ts';
import { resolveAdminPlayerResume, resolveAdminRoleSwap, type AdminRoleSwapPlayer } from '../../../game/adminGameState.ts';
import {
  buildResetReceiptContract,
  isResetConfirmationExpired,
  isResetConfirmationStale,
  isValidResetId,
  planFutureGameResetConfig,
  planFuturePlayerReset,
  planGameResetPreview,
  resolveResetReceiptReplay,
  type ResetConfirmationSnapshot,
  type ResetDocumentIdentity,
  type ResetParticipantDocument,
  RESET_MAX_ESTIMATED_WRITES,
} from '../../../game/gameReset.ts';
import { DEFAULT_DYNAMIC_RULE_SETTINGS, INITIAL_GAME_CONFIG } from '../../../../constants.ts';
import type { GameStatus, Role } from '../../../game/types.ts';
import {
  buildGameLogDocument,
  computeResetFingerprint,
  createLogId,
  generateSecureId,
  requireAuthUid,
  verifyAdmin,
} from './shared.ts';
import { getServerNowMs } from '../serverClock.ts';

export function generateJoinCode(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  }
  throw new Error('Secure random generator is not available in this runtime.');
}

// ============================================================
// 6. Admin Game Session Initialization Gateway (Session初期化)
// ============================================================

export const clientGameSessionInitializationGateway: InitializeGameSessionGateway = {
  async initialize(input: InitializeGameSessionInput): Promise<InitializeGameSessionResult> {
    try {
      const uid = requireAuthUid();
      const isAdmin = await verifyAdmin(uid);
      if (!isAdmin) return { ok: false, reason: 'PERMISSION_DENIED' };
      if (!input.requestId || typeof input.requestId !== 'string') {
        return { ok: false, reason: 'INVALID_ARGUMENT' };
      }

      const receiptRef = doc(db, 'admins', uid, 'sessionInitializationRequests', input.requestId);
      const [participantsSnap, activeJoinCodesSnap] = await Promise.all([
        getDocs(query(collection(db, 'users'), where('team', 'in', ['A', 'B']))),
        getDocs(query(collection(db, 'joinCodes'), where('active', '==', true))),
      ]);
      const participantRefs = participantsSnap.docs.map(p => doc(db, 'users', p.id));
      const staleJoinCodeRefs = activeJoinCodesSnap.docs.map(d => doc(db, 'joinCodes', d.id));
      if (participantRefs.length + staleJoinCodeRefs.length > 495) {
        return { ok: false, reason: 'ROSTER_TOO_LARGE' };
      }

      return await runTransaction(db, async transaction => {
        const configRef = doc(db, 'game_config', 'current');
        const [receiptSnap, configSnap] = await Promise.all([
          transaction.get(receiptRef),
          transaction.get(configRef),
        ]);
        if (receiptSnap.exists()) {
          const rData = receiptSnap.data();
          return {
            ok: true,
            gameSessionId: rData.gameSessionId,
            sessionStartedAt: rData.sessionStartedAt,
            sessionSchemaVersion: rData.sessionSchemaVersion,
            duplicate: true,
            alreadyInitialized: rData.alreadyInitialized ?? false,
          };
        }

        const now = getServerNowMs();
        const configData = configSnap.exists() ? configSnap.data() : null;

        const sessionState = validateGameSession(configData);
        if (sessionState.valid) {
          const result: InitializeGameSessionResult = {
            ok: true,
            gameSessionId: sessionState.session.gameSessionId,
            sessionStartedAt: sessionState.session.sessionStartedAt,
            sessionSchemaVersion: sessionState.session.sessionSchemaVersion,
            duplicate: false,
            alreadyInitialized: true,
          };
          transaction.set(receiptRef, {
            ...result,
            requestId: input.requestId,
            createdAt: now,
          });
          return result;
        }

        const newSessionId = generateSecureId();
        const joinCode = generateJoinCode();
        const initLogId = createLogId();

        const newConfig = {
          ...DEFAULT_DYNAMIC_RULE_SETTINGS,
          currentArea: typeof configData?.currentArea === 'string' ? configData.currentArea : INITIAL_GAME_CONFIG.currentArea,
          currentRegion: typeof configData?.currentRegion === 'string' ? configData.currentRegion : INITIAL_GAME_CONFIG.currentRegion,
          announcement: typeof configData?.announcement === 'string' ? configData.announcement : INITIAL_GAME_CONFIG.announcement,
          goalLat: typeof configData?.goalLat === 'number' ? configData.goalLat : INITIAL_GAME_CONFIG.goalLat,
          goalLng: typeof configData?.goalLng === 'number' ? configData.goalLng : INITIAL_GAME_CONFIG.goalLng,
          gameSessionId: newSessionId,
          sessionStartedAt: now,
          sessionSchemaVersion: 2,
          registrationOpen: true,
          gameStatus: 'PRE_GAME' as GameStatus,
          day: 1,
          teamARole: 'RUNNER' as Role,
          teamBRole: 'ONI' as Role,
          teamAScore: 0,
          teamBScore: 0,
          missionMode: 'DIFFERENT',
          activeMissionA: null,
          activeMissionB: null,
          isGameEnded: false,
          isGameOver: false,
          isFinalMissionActive: false,
          activeFinalMissionId: null,
          startTime: 0,
          pauseStartTime: null,
          finalMissionEndTime: 0,
          nextRevealTime: now + DEFAULT_DYNAMIC_RULE_SETTINGS.periodicRevealIntervalMinutes * 60 * 1000,
          lastCaptureTargetId: null,
          lastCaptureEventId: null,
          lastLogId: initLogId,
          broadcastMessage: '',
          broadcastTime: 0,
          locationRevealUntil: null,
          teamARevealUntil: null,
          teamBRevealUntil: null,
        };

        transaction.set(configRef, newConfig, { merge: true });
        transaction.set(doc(db, 'admin_config', 'invite'), {
          currentJoinCode: joinCode,
          gameSessionId: newSessionId,
          updatedAt: now,
        });
        transaction.set(
          doc(db, 'gameLogs', initLogId),
          buildGameLogDocument({
            id: initLogId,
            gameSessionId: newSessionId,
            message: '管理者が新しいゲームセッションを初期化しました',
            type: 'SYSTEM',
            actorUid: uid,
          }),
        );

        for (const jcRef of staleJoinCodeRefs) {
          transaction.update(jcRef, { active: false });
        }
        transaction.set(doc(db, 'joinCodes', joinCode), {
          code: joinCode,
          gameSessionId: newSessionId,
          active: true,
          createdAt: now,
        });

        for (const pRef of participantRefs) {
          transaction.update(pRef, { gameSessionId: newSessionId });
        }

        const result: InitializeGameSessionResult = {
          ok: true,
          gameSessionId: newSessionId,
          sessionStartedAt: now,
          sessionSchemaVersion: 2,
          duplicate: false,
          alreadyInitialized: false,
        };

        transaction.set(receiptRef, {
          ...result,
          requestId: input.requestId,
          createdAt: now,
        });

        return result;
      });
    } catch (error) {
      console.error('clientGameSessionInitializationGateway error:', error);
      return { ok: false, reason: 'PERSISTENCE_ERROR' };
    }
  },
};

// ============================================================
// 7. Admin Phase Gateway (フェーズ遷移)
// ============================================================

export const clientAdminPhaseGateway: AdminPhaseGateway = {
  async transitionGamePhase(input: TransitionGamePhaseInput): Promise<TransitionGamePhaseResult> {
    try {
      const uid = requireAuthUid();
      const isAdmin = await verifyAdmin(uid);
      if (!isAdmin) return { ok: false, reason: 'PERMISSION_DENIED' };
      if (!input.requestId || typeof input.requestId !== 'string') {
        return { ok: false, reason: 'INVALID_ARGUMENT' };
      }

      const receiptRef = doc(db, 'admins', uid, 'phaseTransitionRequests', input.requestId);
      const logId = createLogId();
      let participantTargets: Array<{ id: string; team: 'A' | 'B' }> = [];
      if (input.action === 'RESUME' && input.expectedSessionId) {
        const participantSnap = await getDocs(
          query(collection(db, 'users'), where('gameSessionId', '==', input.expectedSessionId)),
        );
        participantTargets = participantSnap.docs
          .filter(d => d.data().team === 'A' || d.data().team === 'B')
          .map(d => ({ id: d.id, team: d.data().team as 'A' | 'B' }));
        if (participantTargets.length > 245) {
          return { ok: false, reason: 'PERSISTENCE_ERROR' };
        }
      }

      return await runTransaction(db, async transaction => {
        const configRef = doc(db, 'game_config', 'current');
        const [receiptSnap, configSnap, participantSnaps, teamStateSnaps] = await Promise.all([
          transaction.get(receiptRef),
          transaction.get(configRef),
          Promise.all(
            input.action === 'RESUME'
              ? participantTargets.map(p => transaction.get(doc(db, 'users', p.id)))
              : [],
          ),
          Promise.all(
            input.action === 'RESUME'
              ? participantTargets.map(p => transaction.get(doc(db, 'teamStates', p.team, 'players', p.id)))
              : [],
          ),
        ]);

        if (receiptSnap.exists()) {
          const rData = receiptSnap.data();
          if (rData.gameSessionId !== input.expectedSessionId || rData.action !== input.action) {
            return { ok: false, reason: 'INVALID_ARGUMENT' };
          }
          return {
            ok: true,
            action: rData.action,
            oldPhase: rData.oldPhase,
            newPhase: rData.newPhase,
            selectedFinalMissionId: rData.selectedFinalMissionId,
            duplicate: true,
          };
        }

        if (!configSnap.exists()) return { ok: false, reason: 'CONFIG_NOT_FOUND' };

        const configData = configSnap.data();
        const sessionValidation = validateExpectedSession(configData, input.expectedSessionId);
        if (!sessionValidation.valid) return { ok: false, reason: 'SESSION_CHANGED' };

        const now = getServerNowMs();
        const finalMissionId = input.action === 'START_FINAL'
          ? FINAL_MISSIONS[Math.floor(Math.random() * FINAL_MISSIONS.length)]?.id
          : undefined;

        const transition = resolveAdminPhaseTransition({
          currentPhase: configData.gameStatus,
          action: input.action,
          now,
          finalMissionId,
          currentStartTime: configData.startTime,
          pauseStartTime: configData.pauseStartTime,
          currentNextRevealTime: configData.nextRevealTime,
          currentFinalMissionEndTime: configData.finalMissionEndTime,
        });

        if (transition.allowed === false) {
          if (transition.reason === 'INVALID_FINAL_MISSION') {
            return { ok: false, reason: 'FINAL_MISSION_NOT_FOUND' };
          }
          return { ok: false, reason: 'TRANSITION_NOT_ALLOWED' };
        }

        transaction.set(
          doc(db, 'gameLogs', logId),
          buildGameLogDocument({
            id: logId,
            gameSessionId: sessionValidation.gameSessionId,
            message: `管理者がフェーズ「${input.action}」を実行しました (${transition.oldPhase} → ${transition.newPhase})`,
            type: 'SYSTEM',
            actorUid: uid,
          }),
        );

        transaction.update(configRef, {
          ...transition.updates,
          lastLogId: logId,
        });

        if (input.action === 'RESUME') {
          participantSnaps.forEach((pSnap, idx) => {
            if (!pSnap.exists()) return;
            const pData = pSnap.data();
            const tsSnap = teamStateSnaps[idx];
            const tsData = tsSnap?.exists() ? tsSnap.data() : undefined;
            const timerUpdates = resolvePlayerPauseResumeExtensions(
              { ...pData, shinkansenStartTime: tsData?.shinkansenStartTime },
              configData.pauseStartTime,
              now,
            );
            if (!timerUpdates) return;

            const { shinkansenStartTime, ...userTimerUpdates } = timerUpdates;
            if (Object.keys(userTimerUpdates).length > 0) {
              transaction.update(doc(db, 'users', pSnap.id), userTimerUpdates);
            }
            const target = participantTargets[idx];
            if (shinkansenStartTime !== undefined && tsSnap?.exists() && target) {
              transaction.update(doc(db, 'teamStates', target.team, 'players', pSnap.id), {
                shinkansenStartTime,
              });
            }
          });
        }

        const result: TransitionGamePhaseResult = {
          ok: true,
          action: input.action,
          oldPhase: transition.oldPhase,
          newPhase: transition.newPhase,
          ...(transition.selectedFinalMissionId ? { selectedFinalMissionId: transition.selectedFinalMissionId } : {}),
          duplicate: false,
        };

        transaction.set(receiptRef, {
          ...result,
          requestId: input.requestId,
          gameSessionId: sessionValidation.gameSessionId,
          createdAt: now,
        });

        return result;
      });
    } catch (error) {
      console.error('clientAdminPhaseGateway error:', error);
      return { ok: false, reason: 'PERSISTENCE_ERROR' };
    }
  },
};

// ============================================================
// 8. Admin Game State Gateway (攻守交代・復帰)
// ============================================================

export const clientAdminGameStateGateway: AdminGameStateGateway = {
  async swapTeamRoles(input: SwapTeamRolesInput): Promise<SwapTeamRolesResult> {
    try {
      const uid = requireAuthUid();
      const isAdmin = await verifyAdmin(uid);
      if (!isAdmin) return { ok: false, reason: 'PERMISSION_DENIED' };
      if (!input.requestId || typeof input.requestId !== 'string') {
        return { ok: false, reason: 'INVALID_ARGUMENT' };
      }

      const receiptRef = doc(db, 'admins', uid, 'roleSwapRequests', input.requestId);
      const participantQuery = query(
        collection(db, 'users'),
        where('gameSessionId', '==', input.expectedSessionId),
      );
      const participantsSnap = await getDocs(participantQuery);
      const participantIds = participantsSnap.docs
        .filter(d => d.data().team === 'A' || d.data().team === 'B')
        .map(d => d.id);
      const participantTargets = participantsSnap.docs
        .filter(d => d.data().team === 'A' || d.data().team === 'B')
        .map(d => ({ id: d.id, team: d.data().team as 'A' | 'B' }));
      if (participantIds.length > 495 || participantTargets.length > 245) {
        return { ok: false, reason: 'ROSTER_TOO_LARGE' };
      }

      const logId = createLogId();

      return await runTransaction(db, async transaction => {
        const configRef = doc(db, 'game_config', 'current');
        const [receiptSnap, configSnap, userSnaps, teamStateSnaps] = await Promise.all([
          transaction.get(receiptRef),
          transaction.get(configRef),
          Promise.all(participantTargets.map(p => transaction.get(doc(db, 'users', p.id)))),
          Promise.all(participantTargets.map(p => transaction.get(doc(db, 'teamStates', p.team, 'players', p.id)))),
        ]);

        if (receiptSnap.exists()) {
          const rData = receiptSnap.data();
          if (rData.gameSessionId !== input.expectedSessionId) {
            return { ok: false, reason: 'INVALID_ARGUMENT' };
          }
          return {
            ok: true,
            replayed: true,
            teamARole: rData.teamARole,
            teamBRole: rData.teamBRole,
            nextRevealTime: rData.nextRevealTime,
            newOniTeam: rData.newOniTeam,
          };
        }

        if (!configSnap.exists()) return { ok: false, reason: 'CONFIG_NOT_FOUND' };

        const configData = configSnap.data();
        const sessionValidation = validateExpectedSession(configData, input.expectedSessionId);
        if (!sessionValidation.valid) return { ok: false, reason: 'SESSION_CHANGED' };

        const now = getServerNowMs();
        const players: AdminRoleSwapPlayer[] = [];
        for (const snap of userSnaps) {
          if (!snap.exists()) continue;
          const data = snap.data();
          players.push({
            id: snap.id,
            team: data.team,
            status: data.status ?? 'ACTIVE',
          });
        }

        const roleSwap = resolveAdminRoleSwap({
          teamRoles: {
            teamARole: configData.teamARole,
            teamBRole: configData.teamBRole,
          },
          players,
          now,
        });

        if (roleSwap.allowed === false) {
          const reason: AdminGameStateFailureReason =
            roleSwap.reason === 'INVALID_ROLES' || roleSwap.reason === 'INVALID_TIME'
              ? 'INVALID_GAME_CONFIG'
              : 'INVALID_ROSTER';
          return { ok: false, reason };
        }

        const teamByPlayerId = new Map<string, 'A' | 'B'>();
        const existingTeamStates = new Set<string>();
        userSnaps.forEach((snap, idx) => {
          if (!snap.exists()) return;
          const data = snap.data();
          if (data.team === 'A' || data.team === 'B') {
            teamByPlayerId.set(snap.id, data.team);
          }
          if (teamStateSnaps[idx]?.exists()) {
            existingTeamStates.add(snap.id);
          }
        });

        transaction.set(
          doc(db, 'gameLogs', logId),
          buildGameLogDocument({
            id: logId,
            gameSessionId: sessionValidation.gameSessionId,
            message: `管理者が攻守を強制交代しました (Team ${roleSwap.newOniTeam} が新ONI)`,
            type: 'SYSTEM',
            actorUid: uid,
          }),
        );

        transaction.update(configRef, {
          teamARole: roleSwap.teamRoles.teamARole,
          teamBRole: roleSwap.teamRoles.teamBRole,
          nextRevealTime: roleSwap.nextRevealTime,
          lastLogId: logId,
        });

        for (const change of roleSwap.playerChanges) {
          transaction.update(doc(db, 'users', change.playerId), {
            status: change.status,
            waitingUntil: change.waitingUntil,
            ...(change.invincibleUntil !== undefined ? { invincibleUntil: change.invincibleUntil } : {}),
          });
          const team = teamByPlayerId.get(change.playerId);
          if (team && existingTeamStates.has(change.playerId)) {
            transaction.update(doc(db, 'teamStates', team, 'players', change.playerId), {
              shinkansenStartTime: null,
            });
          }
        }

        const result: SwapTeamRolesResult = {
          ok: true,
          replayed: false,
          teamARole: roleSwap.teamRoles.teamARole,
          teamBRole: roleSwap.teamRoles.teamBRole,
          nextRevealTime: roleSwap.nextRevealTime,
          newOniTeam: roleSwap.newOniTeam,
        };

        transaction.set(receiptRef, {
          ...result,
          requestId: input.requestId,
          gameSessionId: sessionValidation.gameSessionId,
          createdAt: now,
        });

        return result;
      });
    } catch (error) {
      console.error('clientAdminGameStateGateway swapTeamRoles error:', error);
      return { ok: false, reason: 'PERSISTENCE_ERROR' };
    }
  },

  async resumePlayer(input: ResumePlayerInput): Promise<ResumePlayerResult> {
    try {
      const uid = requireAuthUid();
      const isAdmin = await verifyAdmin(uid);
      if (!isAdmin) return { ok: false, reason: 'PERMISSION_DENIED' };

      const logId = createLogId();

      return await runTransaction(db, async transaction => {
        const configRef = doc(db, 'game_config', 'current');
        const userRef = doc(db, 'users', input.targetId);
        const [configSnap, userSnap] = await Promise.all([
          transaction.get(configRef),
          transaction.get(userRef),
        ]);

        if (!configSnap.exists()) return { ok: false, reason: 'CONFIG_NOT_FOUND' };
        if (!userSnap.exists()) return { ok: false, reason: 'PLAYER_NOT_FOUND' };

        const configData = configSnap.data();
        const userData = userSnap.data();
        const sessionValidation = validateExpectedSession(configData, input.expectedSessionId);
        if (!sessionValidation.valid) return { ok: false, reason: 'SESSION_CHANGED' };

        const resumeDecision = resolveAdminPlayerResume({ status: userData.status });
        if (resumeDecision.allowed === false) {
          return { ok: false, reason: 'INVALID_STATUS' };
        }
        const shouldClearCaptureTarget = configData.lastCaptureTargetId === input.targetId;
        if (!resumeDecision.changed && !shouldClearCaptureTarget) {
          return { ok: true, resumed: false, status: 'ACTIVE' };
        }

        const teamStateRef = (userData.team === 'A' || userData.team === 'B')
          ? doc(db, 'teamStates', userData.team, 'players', input.targetId)
          : null;
        const teamStateSnap = teamStateRef ? await transaction.get(teamStateRef) : null;

        transaction.set(
          doc(db, 'gameLogs', logId),
          buildGameLogDocument({
            id: logId,
            gameSessionId: sessionValidation.gameSessionId,
            message: `管理者が ${userData.name ?? input.targetId} をゲームに強制復帰させました`,
            type: 'SYSTEM',
            actorUid: uid,
          }),
        );

        transaction.update(userRef, {
          status: resumeDecision.status,
          waitingUntil: resumeDecision.waitingUntil,
          invincibleUntil: resumeDecision.invincibleUntil ?? 0,
        });
        if (teamStateRef && teamStateSnap?.exists()) {
          transaction.update(teamStateRef, {
            shinkansenStartTime: resumeDecision.shinkansenStartTime,
          });
        }
        transaction.update(configRef, {
          lastLogId: logId,
          ...(shouldClearCaptureTarget ? { lastCaptureTargetId: null } : {}),
        });

        // 緊急位置プロジェクションのクリーンアップ
        const projRef = doc(db, 'emergencyLocationProjections', input.targetId);
        transaction.delete(projRef);

        return { ok: true, resumed: true, status: 'ACTIVE' };
      });
    } catch (error) {
      console.error('clientAdminGameStateGateway resumePlayer error:', error);
      return { ok: false, reason: 'PERSISTENCE_ERROR' };
    }
  },
};

// ============================================================
// 12. Admin Game Reset Gateway (マスターリセット)
// ============================================================

export const clientAdminGameResetGateway: AdminGameResetGateway = {
  async prepareGameReset(input: PrepareGameResetInput): Promise<PrepareGameResetResult> {
    try {
      const uid = requireAuthUid();
      const isAdmin = await verifyAdmin(uid);
      if (!isAdmin) return { ok: false, reason: 'PERMISSION_DENIED' };

      if (!isValidGameSessionId(input.expectedSessionId)) {
        return { ok: false, reason: 'SESSION_CHANGED' };
      }

      const configSnap = await getDoc(doc(db, 'game_config', 'current'));
      const configData = configSnap.exists() ? configSnap.data() : null;
      if (!configData) return { ok: false, reason: 'CONFIG_NOT_FOUND' };
      const sessionValidation = validateExpectedSession(configData, input.expectedSessionId);
      if (!sessionValidation.valid) return { ok: false, reason: 'SESSION_CHANGED' };

      // firestore.rules ではプライバシー保護のため管理者による privateLocations の読み取りを禁止し、削除のみ許可している。
      // そのため privateLocations は一覧取得せず、参加者UIDから削除対象を見積もる。
      const [usersSnap, exposedSnap, projSnap] = await Promise.all([
        getDocs(query(collection(db, 'users'), where('team', 'in', ['A', 'B']))),
        getDocs(collection(db, 'exposedLocations')),
        getDocs(collection(db, 'emergencyLocationProjections')),
      ]);

      const participants: ResetParticipantDocument[] = usersSnap.docs.map(d => ({ id: d.id, team: d.data().team }));
      const privateLocations: ResetDocumentIdentity[] = participants.map(p => ({ id: p.id }));
      const exposedLocations: ResetDocumentIdentity[] = exposedSnap.docs.map(d => ({ id: d.id }));
      const emergencyProjections: ResetDocumentIdentity[] = projSnap.docs.map(d => ({ id: d.id }));

      const previewPlan = planGameResetPreview({
        config: configData,
        participants,
        privateLocations,
        exposedLocations,
        emergencyProjections,
      });

      if (!previewPlan) {
        return { ok: false, reason: 'INVALID_CONFIG' };
      }

      const now = getServerNowMs();
      const confirmationToken = generateSecureId();
      const expiresAt = now + 5 * 60 * 1000;
      const proposedSessionId = generateSecureId();
      const fingerprint = await computeResetFingerprint(previewPlan.fingerprintInput);

      const previewData = {
        confirmationToken,
        expiresAt,
        currentSessionId: previewPlan.currentSessionId,
        proposedSessionId,
        sessionSchemaVersion: previewPlan.sessionSchemaVersion,
        participantCount: previewPlan.participantCount,
        privateLocationCount: previewPlan.privateLocationCount,
        exposedLocationCount: previewPlan.exposedLocationCount,
        emergencyProjectionCount: previewPlan.emergencyProjectionCount,
        estimatedWriteCount: previewPlan.estimatedWriteCount,
        resetReady: !previewPlan.tooLarge,
        warningCodes: previewPlan.warningCodes,
      };

      await setDoc(doc(db, 'admins', uid, 'gameResetConfirmations', confirmationToken), {
        ...previewData,
        fingerprint,
        used: false,
        createdAt: now,
      });

      return {
        ok: true,
        preview: previewData,
      };
    } catch (error) {
      console.error('clientAdminGameResetGateway prepareGameReset error:', error);
      return { ok: false, reason: 'PERSISTENCE_ERROR' };
    }
  },

  async executeGameReset(input: ExecuteGameResetInput): Promise<ExecuteGameResetResult> {
    try {
      const uid = requireAuthUid();
      const isAdmin = await verifyAdmin(uid);
      if (!isAdmin) return { ok: false, reason: 'PERMISSION_DENIED' };

      if (!isValidResetId(input.confirmationToken) || !isValidResetId(input.requestId)) {
        return { ok: false, reason: 'INVALID_ARGUMENT' };
      }
      if (!isValidGameSessionId(input.expectedSessionId)) {
        return { ok: false, reason: 'SESSION_CHANGED' };
      }

      const receiptRef = doc(db, 'admins', uid, 'resetReceipts', input.requestId);
      const receiptSnap = await getDoc(receiptRef);
      if (receiptSnap.exists()) {
        const receiptData = receiptSnap.data();
        const replay = resolveResetReceiptReplay(
          receiptData,
          input.requestId,
          input.expectedSessionId,
          input.confirmationToken,
        );
        if (replay === 'MATCH') {
          return receiptData.result as ExecuteGameResetResult;
        }
        if (replay === 'SESSION_CHANGED') {
          return { ok: false, reason: 'SESSION_CHANGED' };
        }
        return { ok: false, reason: 'REQUEST_ID_REUSED' };
      }

      const confRef = doc(db, 'admins', uid, 'gameResetConfirmations', input.confirmationToken);
      const confSnap = await getDoc(confRef);
      if (!confSnap.exists()) return { ok: false, reason: 'CONFIRMATION_NOT_FOUND' };

      const conf = confSnap.data();
      if (conf.used === true) {
        return { ok: false, reason: 'CONFIRMATION_ALREADY_USED' };
      }
      if (conf.currentSessionId !== input.expectedSessionId) {
        return { ok: false, reason: 'SESSION_CHANGED' };
      }
      if (!conf.resetReady) {
        return { ok: false, reason: 'RESET_NOT_READY' };
      }
      if (isResetConfirmationExpired(conf.expiresAt, getServerNowMs())) {
        return { ok: false, reason: 'CONFIRMATION_EXPIRED' };
      }

      const configRef = doc(db, 'game_config', 'current');
      const [configSnap, usersSnap, exposedSnap, projSnap, completionsSnap, activeJoinCodesSnap] = await Promise.all([
        getDoc(configRef),
        getDocs(query(collection(db, 'users'), where('team', 'in', ['A', 'B']))),
        getDocs(collection(db, 'exposedLocations')),
        getDocs(collection(db, 'emergencyLocationProjections')),
        getDocs(collection(db, 'missionCompletions')),
        getDocs(query(collection(db, 'joinCodes'), where('active', '==', true))),
      ]);

      if (!configSnap.exists()) return { ok: false, reason: 'CONFIG_NOT_FOUND' };
      const configData = configSnap.data();
      const sessionValidation = validateExpectedSession(configData, input.expectedSessionId);
      if (!sessionValidation.valid) return { ok: false, reason: 'SESSION_CHANGED' };

      const participants = usersSnap.docs.map(d => ({ id: d.id, team: d.data().team }));
      const privateLocationIds = participants.map(p => ({ id: p.id }));

      const actualPlan = planGameResetPreview({
        config: configData,
        participants,
        privateLocations: privateLocationIds,
        exposedLocations: exposedSnap.docs.map(d => ({ id: d.id })),
        emergencyProjections: projSnap.docs.map(d => ({ id: d.id })),
      });
      if (!actualPlan) {
        return { ok: false, reason: 'INVALID_CONFIG' };
      }

      const actualFingerprint = await computeResetFingerprint(actualPlan.fingerprintInput);
      if (
        typeof conf.fingerprint !== 'string'
        || isResetConfirmationStale(conf as ResetConfirmationSnapshot, actualPlan, actualFingerprint)
      ) {
        return { ok: false, reason: 'CONFIRMATION_STALE' };
      }

      const now = getServerNowMs();
      const newSessionId = conf.proposedSessionId;
      const newJoinCode = generateJoinCode();
      const futureConfigPlan = planFutureGameResetConfig({
        proposedSessionId: newSessionId,
        resetAt: now,
        nextRevealTime: now + DEFAULT_DYNAMIC_RULE_SETTINGS.periodicRevealIntervalMinutes * 60 * 1000,
        joinCode: newJoinCode,
      });
      const playerResetPatch = planFuturePlayerReset(newSessionId);
      if (!futureConfigPlan || !playerResetPatch) {
        return { ok: false, reason: 'INVALID_CONFIG' };
      }

      // 1 config + 1 invite + 1 log + N users + N teamStates + private + exposed + projections + activeJoinCodes deactivate + 1 new joinCode + conf update + receipt set
      const coreWrites = 3 + usersSnap.docs.length * 2 + privateLocationIds.length + exposedSnap.docs.length + projSnap.docs.length + activeJoinCodesSnap.docs.length + 1 + 2;
      if (coreWrites > RESET_MAX_ESTIMATED_WRITES) {
        return { ok: false, reason: 'RESET_TOO_LARGE' };
      }

      const remainingBudget = RESET_MAX_ESTIMATED_WRITES - coreWrites;
      const overflowCount = completionsSnap.docs.length > remainingBudget
        ? completionsSnap.docs.length - remainingBudget
        : 0;
      const overflowDocs = overflowCount > 0 ? completionsSnap.docs.slice(0, overflowCount) : [];
      const mainBatchCompletions = overflowCount > 0 ? completionsSnap.docs.slice(overflowCount) : completionsSnap.docs;

      const batch = writeBatch(db);
      const resetLogId = createLogId();

      const {
        clearRevealDeadlines: _clearRevealDeadlines,
        preserveLogCount: _preserveLogCount,
        currentJoinCode: _currentJoinCode,
        ...futureConfigFields
      } = futureConfigPlan;

      // 1. game_config を初期状態にリセット（エリア情報等は維持）
      batch.set(configRef, {
        ...DEFAULT_DYNAMIC_RULE_SETTINGS,
        ...futureConfigFields,
        registrationOpen: true,
        pauseStartTime: null,
        currentArea: typeof configData.currentArea === 'string' ? configData.currentArea : INITIAL_GAME_CONFIG.currentArea,
        currentRegion: typeof configData.currentRegion === 'string' ? configData.currentRegion : INITIAL_GAME_CONFIG.currentRegion,
        announcement: typeof configData.announcement === 'string' ? configData.announcement : INITIAL_GAME_CONFIG.announcement,
        goalLat: typeof configData.goalLat === 'number' ? configData.goalLat : INITIAL_GAME_CONFIG.goalLat,
        goalLng: typeof configData.goalLng === 'number' ? configData.goalLng : INITIAL_GAME_CONFIG.goalLng,
        lastCaptureTargetId: null,
        lastCaptureEventId: null,
        lastLogId: resetLogId,
        locationRevealUntil: null,
        teamARevealUntil: null,
        teamBRevealUntil: null,
      }, { merge: true });

      batch.set(doc(db, 'admin_config', 'invite'), {
        currentJoinCode: newJoinCode,
        gameSessionId: newSessionId,
        updatedAt: now,
      });

      batch.set(
        doc(db, 'gameLogs', resetLogId),
        buildGameLogDocument({
          id: resetLogId,
          gameSessionId: newSessionId,
          message: '管理者がゲームをリセットし、新しいセッションを開始しました',
          type: 'SYSTEM',
          actorUid: uid,
        }),
      );

      // 旧招待コードを無効化し、新セッション用の招待コードを発行する
      for (const jcDoc of activeJoinCodesSnap.docs) {
        batch.update(doc(db, 'joinCodes', jcDoc.id), { active: false });
      }
      batch.set(doc(db, 'joinCodes', newJoinCode), {
        code: newJoinCode,
        gameSessionId: newSessionId,
        active: true,
        createdAt: now,
      });

      // 2. プレイヤーを初期状態にリセット
      const {
        invincibleCards: _invincibleCards,
        shinkansenStartTime: _shinkansenStartTime,
        ...userResetFields
      } = playerResetPatch;
      for (const d of usersSnap.docs) {
        const team = d.data().team;
        batch.update(doc(db, 'users', d.id), {
          ...userResetFields,
          role: team === 'B' ? 'ONI' : 'RUNNER',
          protectionZone: 'NONE',
          penaltyRevealUntil: 0,
          lastCompletionId: '',
          lastLogId: resetLogId,
        });
        if (team === 'A' || team === 'B') {
          batch.set(doc(db, 'teamStates', team, 'players', d.id), {
            id: d.id,
            team,
            gameSessionId: newSessionId,
            lastStation: '',
            shinkansenStartTime: null,
            shinkansenSegmentCount: 0,
            invincibleCards: 0,
          });
        }
      }

      // 3. プライベート位置情報、公開位置スナップショット、緊急プロジェクション、ミッション履歴を削除
      // privateLocations は allow read: if isOwner(userId) のため一覧取得せず、参加者UIDごとに削除する
      for (const d of privateLocationIds) {
        batch.delete(doc(db, 'privateLocations', d.id));
      }
      for (const d of exposedSnap.docs) {
        batch.delete(doc(db, 'exposedLocations', d.id));
      }
      for (const d of projSnap.docs) {
        batch.delete(doc(db, 'emergencyLocationProjections', d.id));
      }
      for (const d of mainBatchCompletions) {
        batch.delete(doc(db, 'missionCompletions', d.id));
      }

      // 4. 確認トークンを使用済みにし、レシートを原子的に書き込む
      batch.update(confRef, { used: true, usedAt: now });
      const receiptContract = buildResetReceiptContract(
        input.requestId,
        sessionValidation.gameSessionId,
        input.confirmationToken,
        newSessionId,
      ) ?? {
        operation: 'executeGameReset' as const,
        requestId: input.requestId,
        gameSessionId: sessionValidation.gameSessionId,
        confirmationToken: input.confirmationToken,
        result: { ok: true as const, executed: true as const, newSessionId },
      };
      batch.set(receiptRef, {
        ...receiptContract,
        createdAt: now,
      });

      await batch.commit();

      if (overflowDocs.length > 0) {
        for (let i = 0; i < overflowDocs.length; i += 400) {
          const chunkBatch = writeBatch(db);
          for (const d of overflowDocs.slice(i, i + 400)) {
            chunkBatch.delete(doc(db, 'missionCompletions', d.id));
          }
          await chunkBatch.commit();
        }
      }

      return {
        ok: true,
        executed: true,
        newSessionId,
      };
    } catch (error) {
      console.error('clientAdminGameResetGateway executeGameReset error:', error);
      return { ok: false, reason: 'PERSISTENCE_ERROR' };
    }
  },
};

export type RotateAdminJoinCodeResult =
  | { ok: true; joinCode: string }
  | { ok: false; reason: 'PERMISSION_DENIED' | 'CONFIG_NOT_FOUND' | 'SESSION_CHANGED' | 'TOO_MANY_JOIN_CODES' | 'PERSISTENCE_ERROR' };

export type SetAdminRegistrationOpenResult =
  | { ok: true; registrationOpen: boolean }
  | { ok: false; reason: 'PERMISSION_DENIED' | 'CONFIG_NOT_FOUND' | 'SESSION_CHANGED' | 'PERSISTENCE_ERROR' };

export async function rotateAdminJoinCode(expectedSessionId: string): Promise<RotateAdminJoinCodeResult> {
  try {
    const uid = requireAuthUid();
    const isAdmin = await verifyAdmin(uid);
    if (!isAdmin) return { ok: false, reason: 'PERMISSION_DENIED' };

    const activeJoinCodesSnap = await getDocs(
      query(collection(db, 'joinCodes'), where('active', '==', true)),
    );
    if (activeJoinCodesSnap.docs.length + 2 > 495) {
      return { ok: false, reason: 'TOO_MANY_JOIN_CODES' };
    }

    const newJoinCode = generateJoinCode();
    const logId = createLogId();

    return await runTransaction(db, async transaction => {
      const configRef = doc(db, 'game_config', 'current');
      const configSnap = await transaction.get(configRef);
      if (!configSnap.exists()) return { ok: false, reason: 'CONFIG_NOT_FOUND' };

      const configData = configSnap.data();
      const sessionValidation = validateExpectedSession(configData, expectedSessionId);
      if (!sessionValidation.valid) return { ok: false, reason: 'SESSION_CHANGED' };

      const now = getServerNowMs();

      transaction.set(
        doc(db, 'gameLogs', logId),
        buildGameLogDocument({
          id: logId,
          gameSessionId: sessionValidation.gameSessionId,
          message: '管理者が新しい参加招待コードを発行し、旧招待コードを無効化しました',
          type: 'SYSTEM',
          actorUid: uid,
        }),
      );

      transaction.set(doc(db, 'admin_config', 'invite'), {
        currentJoinCode: newJoinCode,
        gameSessionId: sessionValidation.gameSessionId,
        updatedAt: now,
      });

      transaction.update(configRef, {
        lastLogId: logId,
      });

      for (const jcDoc of activeJoinCodesSnap.docs) {
        transaction.update(doc(db, 'joinCodes', jcDoc.id), { active: false });
      }
      transaction.set(doc(db, 'joinCodes', newJoinCode), {
        code: newJoinCode,
        gameSessionId: sessionValidation.gameSessionId,
        active: true,
        createdAt: now,
      });

      return { ok: true, joinCode: newJoinCode };
    });
  } catch (error) {
    console.error('rotateAdminJoinCode error:', error);
    return { ok: false, reason: 'PERSISTENCE_ERROR' };
  }
}

export async function setAdminRegistrationOpen(
  open: boolean,
  expectedSessionId: string,
): Promise<SetAdminRegistrationOpenResult> {
  try {
    const uid = requireAuthUid();
    const isAdmin = await verifyAdmin(uid);
    if (!isAdmin) return { ok: false, reason: 'PERMISSION_DENIED' };

    const logId = createLogId();

    return await runTransaction(db, async transaction => {
      const configRef = doc(db, 'game_config', 'current');
      const configSnap = await transaction.get(configRef);
      if (!configSnap.exists()) return { ok: false, reason: 'CONFIG_NOT_FOUND' };

      const configData = configSnap.data();
      const sessionValidation = validateExpectedSession(configData, expectedSessionId);
      if (!sessionValidation.valid) return { ok: false, reason: 'SESSION_CHANGED' };

      transaction.set(
        doc(db, 'gameLogs', logId),
        buildGameLogDocument({
          id: logId,
          gameSessionId: sessionValidation.gameSessionId,
          message: open ? '管理者が新規参加登録を再開しました' : '管理者が新規参加登録を停止しました',
          type: 'SYSTEM',
          actorUid: uid,
        }),
      );

      transaction.update(configRef, {
        registrationOpen: open,
        lastLogId: logId,
      });

      return { ok: true, registrationOpen: open };
    });
  } catch (error) {
    console.error('setAdminRegistrationOpen error:', error);
    return { ok: false, reason: 'PERSISTENCE_ERROR' };
  }
}
