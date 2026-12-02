import test, { describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const projectId = 'demo-no-project';
const authBase = 'http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1';
const firestoreBase = `http://127.0.0.1:8080/v1/projects/${projectId}/databases/(default)/documents`;
const CURRENT_SESSION_ID = 'session_integration_001';

async function clearFirestore() {
  await fetch(`http://127.0.0.1:8080/emulator/v1/projects/${projectId}/databases/(default)/documents`, {
    method: 'DELETE',
  });
}

function fields(values) {
  return {
    fields: Object.fromEntries(
      Object.entries(values).map(([key, value]) => [
        key,
        value === null || value === undefined
          ? { nullValue: null }
          : value instanceof Date
            ? { timestampValue: value.toISOString() }
            : typeof value === 'number'
              ? Number.isInteger(value)
                ? { integerValue: String(value) }
                : { doubleValue: value }
              : typeof value === 'boolean'
                ? { booleanValue: value }
                : Array.isArray(value)
                  ? value.length === 0
                    ? { arrayValue: {} }
                    : { arrayValue: { values: value.map(v => (typeof v === 'string' ? { stringValue: v } : { mapValue: fields(v) })) } }
                  : { stringValue: value },
      ]),
    ),
  };
}

async function commitBatch(writes, token) {
  const response = await fetch(`http://127.0.0.1:8080/v1/projects/${projectId}/databases/(default)/documents:commit`, {
    method: 'POST',
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ writes }),
  });
  return response;
}

async function seed(docPath, data) {
  const response = await fetch(`${firestoreBase}/${docPath}`, {
    method: 'PATCH',
    headers: {
      Authorization: 'Bearer owner',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(fields(data)),
  });
  if (!response.ok) {
    const text = await response.text();
    console.error(`Seed failed for ${docPath} (${response.status}):`, text);
  }
  assert.equal(response.ok, true, `Failed to seed document ${docPath}: ${response.status}`);
  return response.json();
}

async function createPasswordAuthUser(emailPrefix) {
  const suffix = Math.random().toString(36).slice(2, 10);
  const res = await fetch(`${authBase}/accounts:signUp?key=demo-key`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: `${emailPrefix}_${suffix}@transit-tag.local`,
      password: 'Password123!',
      returnSecureToken: true,
    }),
  });
  assert.equal(res.ok, true, `Password auth user creation failed: ${res.status}`);
  return res.json();
}

function docName(docPath) {
  return `projects/${projectId}/databases/(default)/documents/${docPath}`;
}

function gameLogWrite(logId, { gameSessionId = CURRENT_SESSION_ID, message, type = 'SYSTEM', actorUid }) {
  return {
    update: {
      name: docName(`gameLogs/${logId}`),
      fields: fields({
        id: logId,
        gameSessionId,
        message,
        type,
        ...(actorUid ? { actorUid } : {}),
      }).fields,
    },
    updateTransforms: [{ fieldPath: 'timestamp', setToServerValue: 'REQUEST_TIME' }],
    currentDocument: { exists: false },
  };
}

async function seedUserAndTeamState(uid, userData, teamStateExtras = {}) {
  await seed(`users/${uid}`, userData);
  await seed(`teamStates/${userData.team}/players/${uid}`, {
    id: uid,
    team: userData.team,
    gameSessionId: userData.gameSessionId ?? CURRENT_SESSION_ID,
    shinkansenSegmentCount: 0,
    invincibleCards: 0,
    ...teamStateExtras,
  });
}

describe('P0 Reproduction & Gateway Payload Integration Tests', () => {
  beforeEach(async () => {
    await clearFirestore();
  });

  test('P0-2 Reproduction: 30-minute invincibility card activation payload', async () => {
    const user = await createPasswordAuthUser('p0_2_runner');
    const now = Date.now();
    const invincibilityDuration = 30 * 60 * 1000; // 30 minutes in domain (time.ts)
    const invincibleUntil = now + invincibilityDuration;

    // Setup game_config
    await seed('game_config/current', {
      gameSessionId: CURRENT_SESSION_ID,
      sessionStartedAt: now - 3600000,
      sessionSchemaVersion: 2,
      gameStatus: 'DAY1_ACTIVE',
      day: 1,
      missionMode: 'SAME',
      isGameOver: false,
      teamARole: 'RUNNER',
      teamBRole: 'ONI',
      teamAScore: 100,
      teamBScore: 50,
    });

    // Setup active runner with 1 card in teamStates
    await seedUserAndTeamState(
      user.localId,
      {
        id: user.localId,
        gameSessionId: CURRENT_SESSION_ID,
        name: 'Runner 1',
        team: 'A',
        role: 'RUNNER',
        color: '#ef4444',
        status: 'ACTIVE',
        score: 50,
        invincibleUntil: 0,
        waitingUntil: 0,
      },
      { invincibleCards: 1 },
    );

    // Payload sent by clientInvincibilityGateway.activate:
    // Decrement invincibleCards from 1 to 0 on teamStates, set invincibleUntil to now + 30 min on users
    const res = await commitBatch([
      {
        update: {
          name: docName(`teamStates/A/players/${user.localId}`),
          fields: fields({ invincibleCards: 0 }).fields,
        },
        updateMask: { fieldPaths: ['invincibleCards'] },
      },
      {
        update: {
          name: docName(`users/${user.localId}`),
          fields: fields({ invincibleUntil }).fields,
        },
        updateMask: { fieldPaths: ['invincibleUntil'] },
      },
    ], user.idToken);

    console.log('[P0-2 Test] Invincibility activation response status:', res.status);
    assert.equal(res.status, 200, '30-minute invincibility activation MUST succeed with 200');
  });

  test('P0-1 Reproduction: Full capture transaction payload from clientCaptureGateway', async () => {
    const captor = await createPasswordAuthUser('p0_1_captor'); // Team B (ONI)
    const teammate = await createPasswordAuthUser('p0_1_mate'); // Team B (ONI teammate)
    const target = await createPasswordAuthUser('p0_1_target'); // Team A (RUNNER target)
    const otherRunner = await createPasswordAuthUser('p0_1_other'); // Team A (RUNNER other)
    const now = Date.now();

    // 1. Setup game_config
    await seed('game_config/current', {
      gameSessionId: CURRENT_SESSION_ID,
      sessionStartedAt: now - 3600000,
      sessionSchemaVersion: 2,
      gameStatus: 'DAY1_ACTIVE',
      day: 1,
      missionMode: 'SAME',
      isGameOver: false,
      teamARole: 'RUNNER',
      teamBRole: 'ONI',
      teamAScore: 100,
      teamBScore: 50,
    });

    // 2. Setup 4 players across users & teamStates
    await seedUserAndTeamState(captor.localId, {
      id: captor.localId, gameSessionId: CURRENT_SESSION_ID, name: 'Captor B1', team: 'B', role: 'ONI',
      color: '#3b82f6', status: 'ACTIVE', score: 0, invincibleUntil: 0, waitingUntil: 0,
    });
    await seedUserAndTeamState(teammate.localId, {
      id: teammate.localId, gameSessionId: CURRENT_SESSION_ID, name: 'Teammate B2', team: 'B', role: 'ONI',
      color: '#3b82f6', status: 'ACTIVE', score: 0, invincibleUntil: 0, waitingUntil: 0,
    });
    await seedUserAndTeamState(
      target.localId,
      {
        id: target.localId, gameSessionId: CURRENT_SESSION_ID, name: 'Target A1', team: 'A', role: 'RUNNER',
        color: '#ef4444', status: 'ACTIVE', score: 30, invincibleUntil: 0, waitingUntil: 0,
      },
      { invincibleCards: 1 },
    );
    await seedUserAndTeamState(otherRunner.localId, {
      id: otherRunner.localId, gameSessionId: CURRENT_SESSION_ID, name: 'Other A2', team: 'A', role: 'RUNNER',
      color: '#ef4444', status: 'WAITING', score: 20, invincibleUntil: 0, waitingUntil: now + 600000,
    });

    // 3. The REAL clientCaptureGateway batch payload:
    const waitingUntil = now + 30 * 60 * 1000;
    const captureWrites = [
      gameLogWrite('log_cap_1', { message: 'Team B が捕獲成功！', type: 'CAPTURE', actorUid: captor.localId }),
      {
        update: {
          name: docName('game_config/current'),
          fields: fields({
            teamARole: 'ONI',
            teamBRole: 'RUNNER',
            teamBScore: 100,
            nextRevealTime: waitingUntil,
            lastCaptureTargetId: target.localId,
            lastCaptureEventId: 'evt_cap_1',
            lastLogId: 'log_cap_1',
          }).fields,
        },
        updateMask: {
          fieldPaths: ['teamARole', 'teamBRole', 'teamBScore', 'nextRevealTime', 'lastCaptureTargetId', 'lastCaptureEventId', 'lastLogId'],
        },
      },
      {
        update: {
          name: docName(`teamStates/B/players/${captor.localId}`),
          fields: fields({ invincibleCards: 1 }).fields,
        },
        updateMask: { fieldPaths: ['invincibleCards'] },
      },
      {
        update: {
          name: docName(`teamStates/B/players/${teammate.localId}`),
          fields: fields({ invincibleCards: 1 }).fields,
        },
        updateMask: { fieldPaths: ['invincibleCards'] },
      },
      {
        update: {
          name: docName(`users/${target.localId}`),
          fields: fields({ status: 'WAITING', waitingUntil, invincibleUntil: 0 }).fields,
        },
        updateMask: { fieldPaths: ['status', 'waitingUntil', 'invincibleUntil'] },
      },
      {
        update: {
          name: docName(`users/${otherRunner.localId}`),
          fields: fields({ status: 'WAITING', waitingUntil, invincibleUntil: 0 }).fields,
        },
        updateMask: { fieldPaths: ['status', 'waitingUntil', 'invincibleUntil'] },
      },
    ];

    const batchRes = await commitBatch(captureWrites, captor.idToken);
    console.log('[P0-1 Test] Real capture batch commit status:', batchRes.status);
    assert.equal(batchRes.status, 200, 'Real capture batch transaction MUST succeed with 200');
  });

  test('Phase 4 Integration: joinCode invite gate allows valid password signup batch and denies invalid joinCode', async () => {
    const validPlayer = await createPasswordAuthUser('runner_valid');
    const invalidPlayer = await createPasswordAuthUser('runner_invalid');
    const now = Date.now();
    const validJoinCode = '0123456789abcdef0123456789abcdef';

    await seed('game_config/current', {
      gameSessionId: CURRENT_SESSION_ID,
      sessionStartedAt: now - 60000,
      sessionSchemaVersion: 2,
      gameStatus: 'PRE_GAME',
      registrationOpen: true,
      day: 1,
      missionMode: 'DIFFERENT',
      teamARole: 'RUNNER',
      teamBRole: 'ONI',
      teamAScore: 0,
      teamBScore: 0,
    });
    await seed('admin_config/invite', {
      currentJoinCode: validJoinCode,
      gameSessionId: CURRENT_SESSION_ID,
      updatedAt: now,
    });
    await seed(`joinCodes/${validJoinCode}`, {
      code: validJoinCode,
      gameSessionId: CURRENT_SESSION_ID,
      active: true,
      createdAt: now,
    });

    const buildSignupBatch = (uid, name, joinCode) => [
      {
        update: {
          name: docName(`playerRegistrations/${uid}`),
          fields: fields({ uid, gameSessionId: CURRENT_SESSION_ID, joinCode }).fields,
        },
        updateTransforms: [{ fieldPath: 'registeredAt', setToServerValue: 'REQUEST_TIME' }],
        currentDocument: { exists: false },
      },
      {
        update: {
          name: docName(`users/${uid}`),
          fields: fields({
            id: uid,
            name,
            role: 'RUNNER',
            team: 'A',
            color: '#ef4444',
            score: 0,
            status: 'ACTIVE',
            gameSessionId: CURRENT_SESSION_ID,
          }).fields,
        },
        currentDocument: { exists: false },
      },
      {
        update: {
          name: docName(`teamStates/A/players/${uid}`),
          fields: fields({
            id: uid,
            team: 'A',
            gameSessionId: CURRENT_SESSION_ID,
            shinkansenSegmentCount: 0,
            invincibleCards: 0,
          }).fields,
        },
        currentDocument: { exists: false },
      },
      {
        update: {
          name: docName(`privateLocations/${uid}`),
          fields: fields({
            gameSessionId: CURRENT_SESSION_ID,
            latitude: 35.6812,
            longitude: 139.7671,
            expiresAt: new Date(now + 48 * 3600_000),
          }).fields,
        },
        updateTransforms: [
          { fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' },
        ],
        currentDocument: { exists: false },
      },
    ];

    const invalidBatchRes = await commitBatch(
      buildSignupBatch(invalidPlayer.localId, '侵入テスト', 'wrongcodewrongcodewrongcodewrong'),
      invalidPlayer.idToken,
    );
    assert.equal(invalidBatchRes.status, 403, 'Signup with wrong joinCode MUST be rejected with 403');

    const validBatchRes = await commitBatch(
      buildSignupBatch(validPlayer.localId, '正規参加者', validJoinCode),
      validPlayer.idToken,
    );
    if (validBatchRes.status !== 200) {
      console.error('[Phase 4 Signup Test] failure:', await validBatchRes.text());
    }
    assert.equal(validBatchRes.status, 200, 'Signup with valid joinCode MUST succeed with 200');
  });

  test('Phase 4 Integration: Admin Master Reset batch rotates joinCode, resets users/teamStates, writes gameLogs, and deletes transient docs', async () => {
    const adminUser = await createPasswordAuthUser('admin_reset');
    const playerUser = await createPasswordAuthUser('player_reset');
    const now = Date.now();
    const oldJoinCode = 'aaaa1111bbbb2222cccc3333dddd4444';
    const newJoinCode = 'ffff9999eeee8888dddd7777cccc6666';
    const nextSessionId = 'session_integration_002';

    await seed(`admins/${adminUser.localId}`, {
      role: 'admin',
      createdAt: new Date(now - 10000),
    });
    await seed('game_config/current', {
      gameSessionId: CURRENT_SESSION_ID,
      sessionStartedAt: now - 3600000,
      sessionSchemaVersion: 2,
      registrationOpen: false,
      gameStatus: 'GAME_OVER',
      day: 2,
      teamARole: 'ONI',
      teamBRole: 'RUNNER',
      teamAScore: 120,
      teamBScore: 80,
    });
    await seed('admin_config/invite', {
      currentJoinCode: oldJoinCode,
      gameSessionId: CURRENT_SESSION_ID,
      updatedAt: now - 3600000,
    });
    await seed(`joinCodes/${oldJoinCode}`, {
      code: oldJoinCode,
      gameSessionId: CURRENT_SESSION_ID,
      active: true,
      createdAt: now - 3600000,
    });
    await seedUserAndTeamState(
      playerUser.localId,
      {
        id: playerUser.localId,
        gameSessionId: CURRENT_SESSION_ID,
        name: 'Player One',
        team: 'A',
        role: 'ONI',
        color: '#ef4444',
        status: 'CAPTURED',
        score: 50,
        invincibleUntil: 0,
        waitingUntil: 0,
      },
      { invincibleCards: 2, shinkansenSegmentCount: 3, lastStation: '東京' },
    );
    await seed(`privateLocations/${playerUser.localId}`, {
      gameSessionId: CURRENT_SESSION_ID,
      latitude: 35.68,
      longitude: 139.76,
      updatedAt: new Date(now - 5000),
      expiresAt: new Date(now + 48 * 3600_000),
    });
    await seed(`exposedLocations/${playerUser.localId}`, {
      gameSessionId: CURRENT_SESSION_ID,
      latitude: 35.68,
      longitude: 139.76,
      capturedAt: new Date(now - 5000),
      expiresAt: new Date(now + 60000),
      revealScope: 'GLOBAL',
    });
    await seed(`emergencyLocationProjections/${playerUser.localId}`, {
      playerId: playerUser.localId,
      gameSessionId: CURRENT_SESSION_ID,
      latitude: 35.68,
      longitude: 139.76,
      projectedAt: new Date(now - 5000),
      sourceLocationUpdatedAt: new Date(now - 6000),
      expiresAt: new Date(now + 60000),
      safetyStatus: 'EMERGENCY',
      projectionKind: 'EMERGENCY',
    });
    await seed(`missionCompletions/A_${CURRENT_SESSION_ID}_m1`, {
      gameSessionId: CURRENT_SESSION_ID,
      missionId: 'm1',
      team: 'A',
      completedBy: playerUser.localId,
      points: 20,
      luckyReward: false,
      isFinalMission: false,
      completedAt: new Date(now - 5000),
    });

    const resetBatchWrites = [
      gameLogWrite('log_reset_1', { gameSessionId: nextSessionId, message: 'リセット実行', type: 'SYSTEM', actorUid: adminUser.localId }),
      {
        update: {
          name: docName('game_config/current'),
          fields: fields({
            gameSessionId: nextSessionId,
            sessionStartedAt: now,
            sessionSchemaVersion: 2,
            registrationOpen: true,
            gameStatus: 'PRE_GAME',
            day: 1,
            missionMode: 'DIFFERENT',
            isGameOver: false,
            teamARole: 'RUNNER',
            teamBRole: 'ONI',
            teamAScore: 0,
            teamBScore: 0,
            lastCaptureTargetId: null,
            lastCaptureEventId: null,
            lastLogId: 'log_reset_1',
          }).fields,
        },
      },
      {
        update: {
          name: docName('admin_config/invite'),
          fields: fields({
            currentJoinCode: newJoinCode,
            gameSessionId: nextSessionId,
            updatedAt: now,
          }).fields,
        },
      },
      {
        update: {
          name: docName(`joinCodes/${oldJoinCode}`),
          fields: fields({
            code: oldJoinCode,
            gameSessionId: CURRENT_SESSION_ID,
            active: false,
            createdAt: now - 3600000,
          }).fields,
        },
      },
      {
        update: {
          name: docName(`joinCodes/${newJoinCode}`),
          fields: fields({
            code: newJoinCode,
            gameSessionId: nextSessionId,
            active: true,
            createdAt: now,
          }).fields,
        },
      },
      {
        update: {
          name: docName(`users/${playerUser.localId}`),
          fields: fields({
            id: playerUser.localId,
            gameSessionId: nextSessionId,
            name: 'Player One',
            team: 'A',
            role: 'RUNNER',
            color: '#ef4444',
            status: 'ACTIVE',
            score: 0,
            invincibleUntil: 0,
            waitingUntil: 0,
          }).fields,
        },
      },
      {
        update: {
          name: docName(`teamStates/A/players/${playerUser.localId}`),
          fields: fields({
            id: playerUser.localId,
            team: 'A',
            gameSessionId: nextSessionId,
            lastStation: '',
            shinkansenStartTime: null,
            shinkansenSegmentCount: 0,
            invincibleCards: 0,
          }).fields,
        },
      },
      { delete: docName(`privateLocations/${playerUser.localId}`) },
      { delete: docName(`exposedLocations/${playerUser.localId}`) },
      { delete: docName(`emergencyLocationProjections/${playerUser.localId}`) },
      { delete: docName(`missionCompletions/A_${CURRENT_SESSION_ID}_m1`) },
      {
        update: {
          name: docName(`admins/${adminUser.localId}/resetReceipts/reset_req_1`),
          fields: fields({
            requestId: 'reset_req_1',
            expectedSessionId: CURRENT_SESSION_ID,
            newSessionId: nextSessionId,
            createdAt: now,
          }).fields,
        },
      },
    ];

    const resetRes = await commitBatch(resetBatchWrites, adminUser.idToken);
    assert.equal(resetRes.status, 200, 'Admin master reset batch MUST succeed with 200');
  });

  test('Phase 4 Integration: SURVIVAL resume clears lastCaptureTargetId and allows re-capture of same target', async () => {
    const adminUser = await createPasswordAuthUser('admin_survival');
    const captor = await createPasswordAuthUser('oni_captor');
    const target = await createPasswordAuthUser('runner_target');
    const now = Date.now();

    await seed(`admins/${adminUser.localId}`, {
      role: 'admin',
      createdAt: new Date(now - 10000),
    });
    await seed('game_config/current', {
      gameSessionId: CURRENT_SESSION_ID,
      sessionStartedAt: now - 3600000,
      sessionSchemaVersion: 2,
      victoryMode: 'SURVIVAL',
      gameStatus: 'DAY1_ACTIVE',
      day: 1,
      missionMode: 'SAME',
      isGameOver: false,
      teamARole: 'RUNNER',
      teamBRole: 'ONI',
      teamAScore: 0,
      teamBScore: 50,
      lastCaptureTargetId: target.localId,
    });
    await seedUserAndTeamState(captor.localId, {
      id: captor.localId,
      gameSessionId: CURRENT_SESSION_ID,
      name: 'Oni Captor',
      team: 'B',
      role: 'ONI',
      color: '#3b82f6',
      status: 'ACTIVE',
      score: 0,
      invincibleUntil: 0,
      waitingUntil: 0,
    });
    await seedUserAndTeamState(target.localId, {
      id: target.localId,
      gameSessionId: CURRENT_SESSION_ID,
      name: 'Target Runner',
      team: 'A',
      role: 'RUNNER',
      color: '#ef4444',
      status: 'CAPTURED',
      score: 0,
      invincibleUntil: 0,
      waitingUntil: 0,
    });

    // Admin resumes target and clears lastCaptureTargetId
    const resumeRes = await commitBatch([
      {
        update: {
          name: docName(`users/${target.localId}`),
          fields: fields({ status: 'ACTIVE', waitingUntil: 0, invincibleUntil: 0 }).fields,
        },
        updateMask: { fieldPaths: ['status', 'waitingUntil', 'invincibleUntil'] },
      },
      gameLogWrite('log_res_1', { message: '復帰処理', type: 'SYSTEM', actorUid: adminUser.localId }),
      {
        update: {
          name: docName('game_config/current'),
          fields: fields({ lastCaptureTargetId: null, lastLogId: 'log_res_1' }).fields,
        },
        updateMask: { fieldPaths: ['lastCaptureTargetId', 'lastLogId'] },
      },
    ], adminUser.idToken);
    assert.equal(resumeRes.status, 200, 'Admin SURVIVAL resume MUST succeed with 200');

    // Oni re-captures the same target in SURVIVAL mode
    const recaptureRes = await commitBatch([
      gameLogWrite('log_recap_1', { message: '再捕獲', type: 'CAPTURE', actorUid: captor.localId }),
      {
        update: {
          name: docName('game_config/current'),
          fields: fields({
            teamBScore: 100,
            lastCaptureTargetId: target.localId,
            lastCaptureEventId: 'evt_recap_1',
            lastLogId: 'log_recap_1',
          }).fields,
        },
        updateMask: { fieldPaths: ['teamBScore', 'lastCaptureTargetId', 'lastCaptureEventId', 'lastLogId'] },
      },
      {
        update: {
          name: docName(`users/${target.localId}`),
          fields: fields({ status: 'CAPTURED', waitingUntil: 0, invincibleUntil: 0 }).fields,
        },
        updateMask: { fieldPaths: ['status', 'waitingUntil', 'invincibleUntil'] },
      },
    ], captor.idToken);
    if (recaptureRes.status !== 200) {
      console.error('[Phase 4 SURVIVAL Recapture Test] failure:', await recaptureRes.text());
    }
    assert.equal(recaptureRes.status, 200, 'SURVIVAL re-capture after admin resume MUST succeed with 200');
  });

  test('Player updateDoc(teamStates.lastStation) and Admin awardMissionCompletionByAdmin(isFinalMission: true) succeed against Firestore Rules', async () => {
    const now = Date.now();
    const adminUser = await createPasswordAuthUser('admin_award');
    const player = await createPasswordAuthUser('runner_station');
    await seed(`admins/${adminUser.localId}`, { role: 'admin', createdAt: new Date(now) });

    await seedUserAndTeamState(player.localId, {
      id: player.localId,
      gameSessionId: CURRENT_SESSION_ID,
      name: 'Station Runner',
      team: 'A',
      role: 'RUNNER',
      color: '#ef4444',
      status: 'ACTIVE',
      score: 0,
      invincibleUntil: 0,
      waitingUntil: 0,
    });
    await seed('game_config/current', {
      gameSessionId: CURRENT_SESSION_ID,
      sessionStartedAt: now - 3600000,
      sessionSchemaVersion: 2,
      victoryMode: 'SURVIVAL',
      gameStatus: 'FINAL_MISSION',
      day: 2,
      missionMode: 'SAME',
      isGameOver: false,
      isFinalMissionActive: true,
      teamARole: 'RUNNER',
      teamBRole: 'ONI',
      teamAScore: 0,
      teamBScore: 0,
    });

    // 1. updateDoc equivalent on teamStates/A/players/{uid}
    const stationRes = await commitBatch([
      {
        update: {
          name: docName(`teamStates/A/players/${player.localId}`),
          fields: fields({ lastStation: '新宿駅 (JR山手線)' }).fields,
        },
        updateMask: { fieldPaths: ['lastStation'] },
        currentDocument: { exists: true },
      },
    ], player.idToken);
    assert.equal(stationRes.status, 200, 'updateDoc teamStates.lastStation MUST succeed with 200');

    // 2. Admin manual award for final mission writes gameLogs + game_config.lastLogId + missionCompletions
    const compId = `A_${CURRENT_SESSION_ID}_final_m1`;
    const awardRes = await commitBatch([
      gameLogWrite('log_award_1', { message: '【運営承認】Team A が最終達成 (+100pt)', type: 'MISSION', actorUid: adminUser.localId }),
      {
        update: {
          name: docName('game_config/current'),
          fields: fields({ teamAScore: 100, lastLogId: 'log_award_1' }).fields,
        },
        updateMask: { fieldPaths: ['teamAScore', 'lastLogId'] },
      },
      {
        update: {
          name: docName(`missionCompletions/${compId}`),
          fields: fields({
            gameSessionId: CURRENT_SESSION_ID,
            missionId: 'final_m1',
            team: 'A',
            completedBy: 'ADMIN',
            points: 100,
            luckyReward: false,
            isFinalMission: true,
            completedAt: new Date(now),
          }).fields,
        },
        currentDocument: { exists: false },
      },
    ], adminUser.idToken);
    assert.equal(awardRes.status, 200, 'Admin manual final mission award MUST succeed with 200');

    const compDocRes = await fetch(`${firestoreBase}/missionCompletions/${compId}`, {
      headers: { Authorization: `Bearer ${adminUser.idToken}` },
    });
    assert.equal(compDocRes.status, 200);
    const compDoc = await compDocRes.json();
    assert.equal(compDoc.fields?.isFinalMission?.booleanValue, true);
  });
});
