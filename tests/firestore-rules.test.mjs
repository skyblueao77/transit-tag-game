import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';

const projectId = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || 'demo-no-project';
const firestoreBase = `http://127.0.0.1:8080/v1/projects/${projectId}/databases/(default)/documents`;
const authBase = 'http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts';

const CURRENT_SESSION_ID = 'session_rules_current';
const CURRENT_JOIN_CODE = 'RULES_TEST_JOIN_CODE_123456';
const SESSION_STARTED_AT = 1_800_000_000_000;
let userCounter = 0;
let anonymousToken;
let userAToken;
let userAUid;
let userBToken;
let userBUid;
let userCToken;
let userCUid;
let userDToken;
let userDUid;
let unknownViewerUid;
let adminToken;
let adminUid;

async function signUpPasswordUser(prefix = 'player') {
  userCounter += 1;
  return auth('signUp', {
    email: `${prefix}_${userCounter}@transit-tag.test`,
    password: 'test-password-123',
  });
}

async function auth(path, body) {
  const response = await fetch(`${authBase}:${path}?key=demo-key`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, returnSecureToken: true }),
  });
  assert.equal(response.ok, true, `Auth Emulator request failed: ${response.status}`);
  return response.json();
}

async function firestore(documentPath, { token, method = 'GET', body } = {}) {
  const response = await fetch(`${firestoreBase}/${documentPath}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return response;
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
  if (response.status !== 200) {
    const text = await response.text();
    console.error(`commitBatch error (status ${response.status}):`, text);
  }
  return response;
}

function docName(docPath) {
  return `projects/${projectId}/databases/(default)/documents/${docPath}`;
}

async function writeWithServerTimestamps(docPath, values, serverTimeFields, token) {
  return commitBatch([
    {
      update: {
        name: docName(docPath),
        fields: fields(values).fields,
      },
      updateTransforms: serverTimeFields.map(fieldPath => ({
        fieldPath,
        setToServerValue: 'REQUEST_TIME',
      })),
    },
  ], token);
}

function fields(values) {
  return {
    fields: Object.fromEntries(
      Object.entries(values).map(([key, value]) => [
        key,
        value === null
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

function privateLocationPayload(
  latitude = 35.6812,
  longitude = 139.7671,
  gameSessionId = CURRENT_SESSION_ID,
  expiresAt = new Date(Date.now() + 48 * 3600_000),
) {
  return {
    gameSessionId,
    latitude,
    longitude,
    ...(expiresAt === null ? {} : { expiresAt }),
  };
}

function gameLogWrite(
  logId,
  {
    gameSessionId = CURRENT_SESSION_ID,
    message = 'System log',
    type = 'SYSTEM',
    actorUid,
  } = {},
) {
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

function buildPlayerRegistrationWrites({
  uid,
  name,
  team = 'A',
  role = 'RUNNER',
  color = team === 'A' ? '#ef4444' : '#3b82f6',
  status = 'ACTIVE',
  score = 0,
  gameSessionId = CURRENT_SESSION_ID,
  joinCode = CURRENT_JOIN_CODE,
  extraUserFields = {},
  omitUserFields = [],
  includeRegistration = true,
  includeTeamState = true,
  includePrivateLocation = true,
}) {
  const userObj = {
    id: uid,
    name,
    role,
    team,
    color,
    score,
    status,
    gameSessionId,
    ...extraUserFields,
  };
  for (const k of omitUserFields) {
    delete userObj[k];
  }
  const writes = [];
  if (includeRegistration) {
    writes.push({
      update: {
        name: docName(`playerRegistrations/${uid}`),
        fields: fields({ uid, gameSessionId, joinCode }).fields,
      },
      updateTransforms: [{ fieldPath: 'registeredAt', setToServerValue: 'REQUEST_TIME' }],
      currentDocument: { exists: false },
    });
  }
  writes.push({
    update: {
      name: docName(`users/${uid}`),
      fields: fields(userObj).fields,
    },
    currentDocument: { exists: false },
  });
  if (includeTeamState) {
    writes.push({
      update: {
        name: docName(`teamStates/${team}/players/${uid}`),
        fields: fields({
          id: uid,
          team,
          gameSessionId,
          shinkansenSegmentCount: 0,
          invincibleCards: 0,
        }).fields,
      },
      currentDocument: { exists: false },
    });
  }
  if (includePrivateLocation) {
    writes.push({
      update: {
        name: docName(`privateLocations/${uid}`),
        fields: fields(privateLocationPayload(35.6812, 139.7671, gameSessionId)).fields,
      },
      updateTransforms: [{ fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' }],
    });
  }
  return writes;
}

async function seedUserAndTeamState(uid, userData, teamStateExtras = {}) {
  await seed(`users/${uid}`, userData);
  if (userData.team === 'A' || userData.team === 'B') {
    await seed(`teamStates/${userData.team}/players/${uid}`, {
      id: uid,
      team: userData.team,
      gameSessionId: userData.gameSessionId ?? CURRENT_SESSION_ID,
      shinkansenSegmentCount: 0,
      invincibleCards: 0,
      ...teamStateExtras,
    });
  }
}

function exposedLocationPayload(latitude = 35.6812, longitude = 139.7671, extras = {}) {
  const now = Date.now();
  return {
    gameSessionId: extras.gameSessionId ?? CURRENT_SESSION_ID,
    latitude,
    longitude,
    expiresAt: new Date(extras.expiresAt ?? now + 5 * 60 * 1000),
    ...(extras.revealScope ? { revealScope: extras.revealScope } : {}),
    ...(extras.playerId ? { playerId: extras.playerId } : {}),
  };
}

function emergencyProjectionPayload(playerId, { expiresAt = Date.now() + 60_000, gameSessionId = CURRENT_SESSION_ID } = {}) {
  const now = Date.now();
  return {
    playerId,
    gameSessionId,
    latitude: 35.6812,
    longitude: 139.7671,
    sourceLocationUpdatedAt: new Date(now - 5_000),
    expiresAt: new Date(expiresAt),
    safetyStatus: 'EMERGENCY',
    projectionKind: 'EMERGENCY',
  };
}

async function seed(path, values) {
  const response = await firestore(path, {
    token: 'owner',
    method: 'PATCH',
    body: fields(values),
  });
  if (response.status !== 200) {
    const text = await response.text();
    console.error(`Seed failed for ${path} (${response.status}):`, text);
  }
  assert.equal(response.status, 200, `Seed failed for ${path}: ${response.status}`);
}

before(async () => {
  anonymousToken = (await auth('signUp', {})).idToken;
  const userA = await signUpPasswordUser('userA');
  userAToken = userA.idToken;
  userAUid = userA.localId;
  const userB = await signUpPasswordUser('userB');
  userBToken = userB.idToken;
  userBUid = userB.localId;
  const userC = await signUpPasswordUser('userC');
  userCToken = userC.idToken;
  userCUid = userC.localId;
  const userD = await signUpPasswordUser('userD');
  userDToken = userD.idToken;
  userDUid = userD.localId;
  const unknownViewer = await signUpPasswordUser('unknown');
  unknownViewerUid = unknownViewer.localId;
  adminToken = (await auth('signUp', { email: 'admin@example.test', password: 'test-password-123' })).idToken;

  adminUid = (await auth('lookup', { idToken: adminToken })).users[0].localId;
  await seed(`admins/${adminUid}`, { role: 'admin', createdAt: new Date() });

  await seed('game_config/current', {
    gameStatus: 'DAY1_ACTIVE',
    gameSessionId: CURRENT_SESSION_ID,
    sessionStartedAt: SESSION_STARTED_AT,
    sessionSchemaVersion: 2,
    day: 1,
    missionMode: 'SEPARATE',
    isGameOver: false,
    teamARole: 'RUNNER',
    teamBRole: 'ONI',
    teamAScore: 100,
    teamBScore: 50,
    registrationOpen: true,
  });
  await seed('admin_config/invite', {
    currentJoinCode: CURRENT_JOIN_CODE,
    gameSessionId: CURRENT_SESSION_ID,
    updatedAt: Date.now(),
  });
  await seed(`joinCodes/${CURRENT_JOIN_CODE}`, {
    code: CURRENT_JOIN_CODE,
    gameSessionId: CURRENT_SESSION_ID,
    active: true,
    createdAt: Date.now(),
  });

  await seedUserAndTeamState(
    userAUid,
    {
      id: userAUid,
      gameSessionId: CURRENT_SESSION_ID,
      team: 'A',
      name: 'User A',
      role: 'RUNNER',
      color: '#ef4444',
      status: 'ACTIVE',
      score: 0,
      invincibleUntil: 0,
    },
    { invincibleCards: 1 },
  );
  await seedUserAndTeamState(
    userBUid,
    {
      id: userBUid,
      gameSessionId: CURRENT_SESSION_ID,
      team: 'B',
      name: 'User B',
      role: 'RUNNER',
      color: '#3b82f6',
      status: 'ACTIVE',
      score: 0,
      invincibleUntil: 0,
    },
    { invincibleCards: 0 },
  );
  await seed('missions/mission-1', { id: 'mission-1', title: 'Test mission 1', points: 20 });
  await seed('missions/mission-2', { id: 'mission-2', title: 'Test mission 2', points: 30 });

  const seedCompletionId = `A_${CURRENT_SESSION_ID}_mission-1`;
  await seed(`missionCompletions/${seedCompletionId}`, {
    gameSessionId: CURRENT_SESSION_ID, missionId: 'mission-1', team: 'A', completedBy: userAUid, points: 20, isFinalMission: false,
  });

  await seed(`users/${unknownViewerUid}`, {
    id: unknownViewerUid, team: 'ADMIN', name: 'Unknown viewer', role: 'RUNNER', color: '#000000', status: 'ACTIVE', score: 0,
  });
});

describe('Firestore Security Rules', () => {
  test('rejects unauthenticated reads and writes', async () => {
    assert.equal((await firestore(`users/${userAUid}`)).status, 403);
    assert.equal((await firestore('game_config/current', { method: 'PATCH', body: fields({ status: 'RUNNING' }) })).status, 403);
  });

  test('restricts user profiles, config, and missions reads to current participants/admin and blocks anonymous/outsiders', async () => {
    // P2-SEC-06 & Phase 1: Anonymous / outsider cannot read users, missions, or game_config/current
    assert.equal((await firestore(`users/${userAUid}`, { token: anonymousToken })).status, 403);
    assert.equal((await firestore('missions/mission-1', { token: anonymousToken })).status, 403);
    assert.equal((await firestore('game_config/current', { token: anonymousToken })).status, 403);
    // Current participant CAN read participant user documents, missions, and game_config/current
    assert.equal((await firestore(`users/${userAUid}`, { token: userBToken })).status, 200);
    assert.equal((await firestore('missions/mission-1', { token: userBToken })).status, 200);
    assert.equal((await firestore('game_config/current', { token: userBToken })).status, 200);
  });

  test('rejects unauthenticated user creation, bad joinCode, anonymous user creation, and coordinate fields in public user documents', async () => {
    const validWrites = buildPlayerRegistrationWrites({ uid: userDUid, name: 'User D' });
    assert.equal((await commitBatch(validWrites)).status, 403);

    // Standalone user create without playerRegistrations rejected
    assert.equal((await firestore(`users/${userDUid}`, {
      token: userDToken,
      method: 'PATCH',
      body: fields({
        id: userDUid, gameSessionId: CURRENT_SESSION_ID, team: 'A', name: 'User D',
        role: 'RUNNER', color: '#ef4444', status: 'ACTIVE', score: 0,
      }),
    })).status, 403);

    // Wrong joinCode rejected
    assert.equal((await commitBatch(
      buildPlayerRegistrationWrites({ uid: userDUid, name: 'User D', joinCode: 'wrong-code-00000000' }),
      userDToken,
    )).status, 403);

    // Anonymous account rejected even with valid joinCode
    const anonUser = await auth('signUp', {});
    assert.equal((await commitBatch(
      buildPlayerRegistrationWrites({ uid: anonUser.localId, name: 'Anon Player' }),
      anonUser.idToken,
    )).status, 403);

    for (const coordinateFields of [
      { privateLatitude: 35 },
      { privateLongitude: 139 },
      { privateLatitude: 35, privateLongitude: 139 },
      { latitude: 35 },
      { longitude: 139 },
      { lastLat: 35 },
      { lastLng: 139 },
    ]) {
      assert.equal((await commitBatch(
        buildPlayerRegistrationWrites({ uid: userDUid, name: 'User D', extraUserFields: coordinateFields }),
        userDToken,
      )).status, 403);
    }

    assert.equal((await commitBatch(
      buildPlayerRegistrationWrites({ uid: userCUid, name: 'User C' }),
      userCToken,
    )).status, 200);
  });

  test('blocks owner from changing their own name and rejects empty diff updates', async () => {
    assert.equal((await firestore(`users/${userAUid}?updateMask.fieldPaths=name`, {
      token: userAToken,
      method: 'PATCH',
      body: fields({ name: 'Updated A' }),
    })).status, 403);

    // No-op diff.size() == 0 update also rejected
    assert.equal((await firestore(`users/${userAUid}?updateMask.fieldPaths=name`, {
      token: userAToken,
      method: 'PATCH',
      body: fields({ name: 'User A' }),
    })).status, 403);
  });

  test('allows a user to update lastStation on teamStates and blocks lastStation on users', async () => {
    const stationUser = await signUpPasswordUser('station');
    const stUid = stationUser.localId;
    const stToken = stationUser.idToken;

    assert.equal((await commitBatch(
      buildPlayerRegistrationWrites({ uid: stUid, name: 'Station Player' }),
      stToken,
    )).status, 200);

    assert.equal((await firestore(`users/${stUid}?updateMask.fieldPaths=lastStation`, {
      token: stToken,
      method: 'PATCH',
      body: fields({ lastStation: '東京 (JR山手線 他)' }),
    })).status, 403);

    assert.equal((await firestore(`teamStates/A/players/${stUid}?updateMask.fieldPaths=lastStation`, {
      token: stToken,
      method: 'PATCH',
      body: fields({ lastStation: '東京 (JR山手線 他)' }),
    })).status, 200);
  });

  test('allows a user to update protectionZone with gameLogs + lastLogId and rejects standalone or invalid zones', async () => {
    const zoneUser = await signUpPasswordUser('zone');
    const zUid = zoneUser.localId;
    const zToken = zoneUser.idToken;

    assert.equal((await commitBatch(
      buildPlayerRegistrationWrites({ uid: zUid, name: 'Zone Player' }),
      zToken,
    )).status, 200);

    // Standalone protectionZone update without gameLogs + lastLogId -> 403
    assert.equal((await firestore(`users/${zUid}?updateMask.fieldPaths=protectionZone`, {
      token: zToken,
      method: 'PATCH',
      body: fields({ protectionZone: 'GREEN_CAR' }),
    })).status, 403);

    let zoneSeq = 0;
    for (const zone of ['GREEN_CAR', 'SAFE_ZONE', 'NONE']) {
      zoneSeq += 1;
      const logId = `zone-log-${zoneSeq}`;
      assert.equal((await commitBatch([
        gameLogWrite(logId, { message: `protectionZone -> ${zone}`, type: 'SYSTEM', actorUid: zUid }),
        {
          update: {
            name: docName(`users/${zUid}`),
            fields: fields({ protectionZone: zone, lastLogId: logId }).fields,
          },
          updateMask: { fieldPaths: ['protectionZone', 'lastLogId'] },
        },
      ], zToken)).status, 200);
    }

    assert.equal((await commitBatch([
      gameLogWrite('zone-log-invalid', { message: 'invalid zone', type: 'SYSTEM', actorUid: zUid }),
      {
        update: {
          name: docName(`users/${zUid}`),
          fields: fields({ protectionZone: 'UNAUTHORIZED_ZONE', lastLogId: 'zone-log-invalid' }).fields,
        },
        updateMask: { fieldPaths: ['protectionZone', 'lastLogId'] },
      },
    ], zToken)).status, 403);
  });

  test('allows a user to start, increment, and reset shinkansen tracking on teamStates and blocks non-shinkansen self-waiting', async () => {
    const shinkansenUser = await signUpPasswordUser('shinkansen');
    const sUid = shinkansenUser.localId;
    const sToken = shinkansenUser.idToken;

    assert.equal((await commitBatch(
      buildPlayerRegistrationWrites({ uid: sUid, name: 'Shinkansen Player' }),
      sToken,
    )).status, 200);

    // Cannot enter WAITING before starting Shinkansen -> 403
    assert.equal((await commitBatch([
      {
        update: {
          name: docName(`users/${sUid}`),
          fields: fields({ status: 'WAITING', waitingUntil: Date.now() + 3_600_000 }).fields,
        },
        updateMask: { fieldPaths: ['status', 'waitingUntil'] },
      },
      gameLogWrite('non-shinkansen-wait', { message: 'wait', type: 'SYSTEM', actorUid: sUid }),
      {
        update: {
          name: docName('game_config/current'),
          fields: fields({ lastLogId: 'non-shinkansen-wait' }).fields,
        },
        updateMask: { fieldPaths: ['lastLogId'] },
      },
    ], sToken)).status, 403);

    const now = Date.now();
    assert.equal((await firestore(`teamStates/A/players/${sUid}?updateMask.fieldPaths=shinkansenStartTime&updateMask.fieldPaths=shinkansenSegmentCount`, {
      token: sToken,
      method: 'PATCH',
      body: fields({ shinkansenStartTime: now, shinkansenSegmentCount: 0 }),
    })).status, 200);

    assert.equal((await firestore(`teamStates/A/players/${sUid}?updateMask.fieldPaths=shinkansenSegmentCount`, {
      token: sToken,
      method: 'PATCH',
      body: fields({ shinkansenSegmentCount: 1 }),
    })).status, 200);

    assert.equal((await firestore(`teamStates/A/players/${sUid}?updateMask.fieldPaths=shinkansenSegmentCount`, {
      token: sToken,
      method: 'PATCH',
      body: fields({ shinkansenSegmentCount: -1 }),
    })).status, 403);
  });

  test('allows only strict current-Session Setup create and rejects Admin creating Player doc', async () => {
    const invalidBatches = [
      buildPlayerRegistrationWrites({ uid: userDUid, name: 'Setup Player', gameSessionId: 'stale-session' }),
      buildPlayerRegistrationWrites({ uid: userDUid, name: 'Setup Player', team: 'ADMIN', includeTeamState: false }),
      buildPlayerRegistrationWrites({ uid: userDUid, name: 'Setup Player', role: 'ONI' }),
      buildPlayerRegistrationWrites({ uid: userDUid, name: 'Setup Player', status: 'WAITING' }),
      buildPlayerRegistrationWrites({ uid: userDUid, name: 'Setup Player', score: 1 }),
      buildPlayerRegistrationWrites({ uid: userDUid, name: 'Setup Player', color: '#3b82f6' }),
      buildPlayerRegistrationWrites({ uid: userDUid, name: 'Setup Player', extraUserFields: { invincibleCards: 0 } }),
      buildPlayerRegistrationWrites({ uid: userDUid, name: 'Setup Player', extraUserFields: { joinCode: CURRENT_JOIN_CODE } }),
      buildPlayerRegistrationWrites({ uid: userDUid, name: 'Setup Player', extraUserFields: { latitude: 35 } }),
      buildPlayerRegistrationWrites({ uid: userDUid, name: 'Setup Player', extraUserFields: { isAdmin: true } }),
      buildPlayerRegistrationWrites({ uid: userDUid, name: 'Setup Player', omitUserFields: ['color'] }),
      buildPlayerRegistrationWrites({ uid: userDUid, name: 'Setup Player', includeRegistration: false }),
    ];
    for (const writes of invalidBatches) {
      assert.equal((await commitBatch(writes, userDToken)).status, 403);
    }
    assert.equal((await commitBatch(
      buildPlayerRegistrationWrites({ uid: adminUid, name: 'Admin As Player' }),
      adminToken,
    )).status, 403, 'Admin Auth cannot create a Player document');

    assert.equal((await commitBatch(
      buildPlayerRegistrationWrites({ uid: userDUid, name: 'Setup Player' }),
      userDToken,
    )).status, 200);
  });

  test('rejects owner changes to role, session, coordinates, and authority fields', async () => {
    for (const update of [
      { role: 'ONI' },
      { gameSessionId: 'client-session' },
      { color: '#000000' },
      { status: 'RETIRED' },
      { score: 9 },
      { invincibleCards: 9 },
      { invincibleUntil: Date.now() + 10_000 },
      { waitingUntil: Date.now() + 10_000 },
      { shinkansenStartTime: Date.now() },
      { latitude: 35 },
    ]) {
      const keys = Object.keys(update);
      const maskQuery = keys.map(k => `updateMask.fieldPaths=${encodeURIComponent(k)}`).join('&');
      assert.equal((await firestore(`users/${userAUid}?${maskQuery}`, {
        token: userAToken, method: 'PATCH', body: fields(update),
      })).status, 403);
    }
  });

  test('blocks private coordinates in owner and administrator user writes', async () => {
    for (const coordinateFields of [
      { privateLatitude: 35 },
      { privateLongitude: 139 },
      { privateLatitude: 35, privateLongitude: 139 },
      { latitude: 35 },
      { longitude: 139 },
    ]) {
      assert.equal((await firestore(`users/${userAUid}`, {
        token: userAToken,
        method: 'PATCH',
        body: fields({ id: userAUid, gameSessionId: CURRENT_SESSION_ID, team: 'A', role: 'RUNNER', color: '#ef4444', name: 'User A', status: 'ACTIVE', score: 0, ...coordinateFields }),
      })).status, 403);
      assert.equal((await firestore(`users/${userBUid}`, {
        token: adminToken,
        method: 'PATCH',
        body: fields({ id: userBUid, gameSessionId: CURRENT_SESSION_ID, team: 'B', role: 'RUNNER', color: '#3b82f6', name: 'User B', status: 'ACTIVE', score: 0, ...coordinateFields }),
      })).status, 403);
    }
  });

  test('prevents a user from changing another user document', async () => {
    assert.equal((await firestore(`users/${userBUid}?updateMask.fieldPaths=team`, {
      token: userAToken,
      method: 'PATCH',
      body: fields({ team: 'A' }),
    })).status, 403);
  });

  test('prevents owners from changing their team after setup', async () => {
    assert.equal((await firestore(`users/${userAUid}?updateMask.fieldPaths=team`, {
      token: userAToken,
      method: 'PATCH',
      body: fields({ team: 'B' }),
    })).status, 403);
  });

  test('blocks owner and other-player score writes without verified completion transaction', async () => {
    // P1 Exploit Prevention: direct score increment by player must be 403!
    assert.equal((await firestore(`users/${userAUid}?updateMask.fieldPaths=score`, {
      token: userAToken,
      method: 'PATCH',
      body: fields({ score: 100 }),
    })).status, 403);
    assert.equal((await firestore(`users/${userBUid}?updateMask.fieldPaths=score`, {
      token: userAToken,
      method: 'PATCH',
      body: fields({ score: 100 }),
    })).status, 403);
    assert.equal((await firestore('game_config/current?updateMask.fieldPaths=teamAScore', {
      token: userAToken,
      method: 'PATCH',
      body: fields({ teamAScore: 1000 }),
    })).status, 403);
  });

  let activeUntil;

  test('denies owner arbitrary Powerup card increment without lucky reward', async () => {
    assert.equal((await firestore(`teamStates/A/players/${userAUid}?updateMask.fieldPaths=invincibleCards`, {
      token: userAToken,
      method: 'PATCH',
      body: fields({ invincibleCards: 2 }),
    })).status, 403);
  });

  test('allows Runner to activate invincibility card via teamStates + users batch and enforces strict ±60s window', async () => {
    const now = Date.now();
    // 1ms bypass rejected
    assert.equal((await commitBatch([
      {
        update: {
          name: docName(`teamStates/A/players/${userAUid}`),
          fields: fields({ invincibleCards: 0 }).fields,
        },
        updateMask: { fieldPaths: ['invincibleCards'] },
      },
      {
        update: {
          name: docName(`users/${userAUid}`),
          fields: fields({ invincibleUntil: now + 1 }).fields,
        },
        updateMask: { fieldPaths: ['invincibleUntil'] },
      },
    ], userAToken)).status, 403);

    // Without decrementing teamStates.invincibleCards -> 403
    activeUntil = now + 30 * 60 * 1000;
    assert.equal((await firestore(`users/${userAUid}?updateMask.fieldPaths=invincibleUntil`, {
      token: userAToken,
      method: 'PATCH',
      body: fields({ invincibleUntil: activeUntil }),
    })).status, 403);

    // Valid batch decrementing teamStates.invincibleCards and setting users.invincibleUntil -> 200
    assert.equal((await commitBatch([
      {
        update: {
          name: docName(`teamStates/A/players/${userAUid}`),
          fields: fields({ invincibleCards: 0 }).fields,
        },
        updateMask: { fieldPaths: ['invincibleCards'] },
      },
      {
        update: {
          name: docName(`users/${userAUid}`),
          fields: fields({ invincibleUntil: activeUntil }).fields,
        },
        updateMask: { fieldPaths: ['invincibleUntil'] },
      },
    ], userAToken)).status, 200);
  });

  test('protects private locations: owner only access, denies admin read/client timestamps and cross-player access', async () => {
    // Spoofed client updatedAt rejected
    assert.equal((await firestore(`privateLocations/${userAUid}`, {
      token: userAToken,
      method: 'PATCH',
      body: fields({ ...privateLocationPayload(35.68, 139.76), updatedAt: new Date(Date.now() - 10_000) }),
    })).status, 403);

    assert.equal((await writeWithServerTimestamps(
      `privateLocations/${userAUid}`,
      privateLocationPayload(35.68, 139.76),
      ['updatedAt'],
      userAToken,
    )).status, 200);

    assert.equal((await writeWithServerTimestamps(
      `privateLocations/${userAUid}`,
      privateLocationPayload(0, 0, 'old-session'),
      ['updatedAt'],
      userAToken,
    )).status, 403);

    assert.equal((await firestore(`privateLocations/${userAUid}`, { token: userAToken })).status, 200);
    assert.equal((await firestore(`privateLocations/${userAUid}`, { token: userBToken })).status, 403);
    assert.equal((await firestore(`privateLocations/${userAUid}`, { token: adminToken })).status, 403, 'Admin cannot read private locations');
    assert.equal((await writeWithServerTimestamps(
      `privateLocations/${userAUid}`,
      privateLocationPayload(2, 2),
      ['updatedAt'],
      adminToken,
    )).status, 403);
  });

  test('protects exposed location snapshots, enforces server timestamp, rejects INDIVIDUAL/omitted scope, and hides expired snapshots', async () => {
    const revealDeadline = Date.now() + 5 * 60_000;
    await seed('game_config/current', {
      gameStatus: 'DAY1_ACTIVE',
      gameSessionId: CURRENT_SESSION_ID,
      sessionStartedAt: SESSION_STARTED_AT,
      sessionSchemaVersion: 2,
      day: 1,
      missionMode: 'SEPARATE',
      isGameOver: false,
      teamARole: 'RUNNER',
      teamBRole: 'ONI',
      teamAScore: 100,
      teamBScore: 50,
      registrationOpen: true,
      locationRevealUntil: revealDeadline,
    });

    // Omitted revealScope and INDIVIDUAL scope rejected -> 403
    assert.equal((await writeWithServerTimestamps(
      `exposedLocations/${userAUid}`,
      exposedLocationPayload(35.68, 139.76),
      ['capturedAt'],
      userAToken,
    )).status, 403);
    assert.equal((await writeWithServerTimestamps(
      `exposedLocations/${userAUid}`,
      exposedLocationPayload(35.68, 139.76, { revealScope: 'INDIVIDUAL' }),
      ['capturedAt'],
      userAToken,
    )).status, 403);

    // Client-supplied capturedAt rejected
    assert.equal((await firestore(`exposedLocations/${userAUid}`, {
      token: userAToken,
      method: 'PATCH',
      body: fields({ ...exposedLocationPayload(35.68, 139.76, { revealScope: 'GLOBAL', expiresAt: revealDeadline }), capturedAt: new Date(Date.now() - 1000) }),
    })).status, 403);

    assert.equal((await writeWithServerTimestamps(
      `exposedLocations/${userAUid}`,
      exposedLocationPayload(35.68, 139.76, { revealScope: 'GLOBAL', expiresAt: revealDeadline }),
      ['capturedAt'],
      userAToken,
    )).status, 200);
    assert.equal((await firestore(`exposedLocations/${userAUid}`, { token: userBToken })).status, 200);
    assert.equal((await writeWithServerTimestamps(
      `exposedLocations/${userAUid}`,
      exposedLocationPayload(35.68, 139.76, { revealScope: 'GLOBAL', expiresAt: revealDeadline }),
      ['capturedAt'],
      adminToken,
    )).status, 403, 'Admin Client cannot directly spoof exposed location');

    // Seed expired snapshot: userBToken cannot read it, owner userAToken can delete it
    await seed(`exposedLocations/${userAUid}`, {
      gameSessionId: CURRENT_SESSION_ID,
      latitude: 35.68,
      longitude: 139.76,
      capturedAt: new Date(Date.now() - 120_000),
      expiresAt: new Date(Date.now() - 10_000),
      revealScope: 'GLOBAL',
    });
    assert.equal((await firestore(`exposedLocations/${userAUid}`, { token: userBToken })).status, 403, 'Expired snapshot must be hidden from other participants');
    assert.equal((await firestore(`exposedLocations/${userAUid}`, { token: userAToken, method: 'DELETE' })).status, 200, 'Owner can delete expired snapshot');
  });

  test('restricts Emergency projections to Admin reads and validates user Emergency write', async () => {
    await seedUserAndTeamState(userDUid, {
      id: userDUid, gameSessionId: CURRENT_SESSION_ID, team: 'A', name: 'Projection Player', role: 'RUNNER',
      color: '#ef4444', status: 'EMERGENCY', score: 0,
    });

    const path = `emergencyLocationProjections/${userDUid}`;
    const freshProjection = emergencyProjectionPayload(userDUid);
    assert.equal((await writeWithServerTimestamps(path, freshProjection, ['projectedAt'], userDToken)).status, 200);
    assert.equal((await firestore(path, { token: adminToken })).status, 200, 'Admin can read Emergency location');
    assert.equal((await firestore(path, { token: userBToken })).status, 403, 'Other players cannot read Emergency projection');

    // EMERGENCY player cannot delete their own projection while still EMERGENCY
    assert.equal((await firestore(path, { token: userDToken, method: 'DELETE' })).status, 403);

    // Atomic EMERGENCY -> RETIRED transition can delete own emergency projection
    const retireWrites = [
      {
        update: {
          name: docName(`users/${userDUid}`),
          fields: fields({
            status: 'RETIRED',
            waitingUntil: 0,
            invincibleUntil: 0,
          }).fields,
        },
        updateMask: { fieldPaths: ['status', 'waitingUntil', 'invincibleUntil'] },
      },
      {
        delete: docName(path),
      },
    ];
    assert.equal((await commitBatch(retireWrites, userDToken)).status, 200, 'EMERGENCY -> RETIRED batch deleting projection must succeed');
  });

  test('allows Administrator in Spark plan to manage game_config, admin_config/invite, missions, and receipts while blocking non-admins', async () => {
    // Admin managing game_config
    assert.equal((await firestore('game_config/current', {
      token: adminToken,
      method: 'PATCH',
      body: fields({
        gameStatus: 'DAY1_ACTIVE',
        gameSessionId: CURRENT_SESSION_ID,
        sessionStartedAt: SESSION_STARTED_AT,
        sessionSchemaVersion: 2,
        day: 1,
        missionMode: 'SEPARATE',
        isGameOver: false,
        teamARole: 'RUNNER',
        teamBRole: 'ONI',
        teamAScore: 120,
        teamBScore: 50,
        registrationOpen: true,
      }),
    })).status, 200);

    // admin_config/invite readable & writable ONLY by admin
    assert.equal((await firestore('admin_config/invite', { token: adminToken })).status, 200);
    assert.equal((await firestore('admin_config/invite', { token: userAToken })).status, 403);
    assert.equal((await firestore('admin_config/invite', {
      token: userAToken,
      method: 'PATCH',
      body: fields({ currentJoinCode: 'TAMPERED_CODE_123456', gameSessionId: CURRENT_SESSION_ID, updatedAt: Date.now() }),
    })).status, 403);

    // Admin creating / updating mission
    assert.equal((await firestore('missions/mission-new', {
      token: adminToken,
      method: 'PATCH',
      body: fields({ id: 'mission-new', title: 'New Admin Mission', points: 50 }),
    })).status, 200);

    // Regular user cannot update mission
    assert.equal((await firestore('missions/mission-new', {
      token: userAToken,
      method: 'PATCH',
      body: fields({ title: 'Hacked' }),
    })).status, 403);

    // Admin writing to receipt subcollection
    const receiptPath = `admins/${adminUid}/scoreAdjustmentRequests/req-123`;
    assert.equal((await firestore(receiptPath, {
      token: adminToken,
      method: 'PATCH',
      body: fields({ delta: 20, team: 'A' }),
    })).status, 200);

    // Non-admin writing to admin receipt
    assert.equal((await firestore(receiptPath, {
      token: userAToken,
      method: 'PATCH',
      body: fields({ delta: 999 }),
    })).status, 403);
  });

  test('P1 Exploit: atomic mission completion transaction succeeds with gameLogs link and rejects forged points, missing log, or unassigned mission', async () => {
    const missionId = 'mission-2';
    const completionId = `A_${CURRENT_SESSION_ID}_${missionId}`;
    const userDocName = docName(`users/${userAUid}`);
    const compDocName = docName(`missionCompletions/${completionId}`);
    const configDocName = docName('game_config/current');

    const buildLegitWrites = (logId = 'log-mission-legit') => [
      {
        update: {
          name: compDocName,
          fields: fields({
            gameSessionId: CURRENT_SESSION_ID,
            missionId,
            team: 'A',
            completedBy: userAUid,
            points: 30,
            isFinalMission: false,
          }).fields,
        },
        updateTransforms: [{ fieldPath: 'completedAt', setToServerValue: 'REQUEST_TIME' }],
        currentDocument: { exists: false },
      },
      {
        update: {
          name: userDocName,
          fields: fields({
            score: 30,
            lastCompletionId: completionId,
          }).fields,
        },
        updateMask: { fieldPaths: ['score', 'lastCompletionId'] },
      },
      gameLogWrite(logId, { message: 'Mission 2 completed', type: 'MISSION', actorUid: userAUid }),
      {
        update: {
          name: configDocName,
          fields: fields({
            teamAScore: 150,
            lastLogId: logId,
          }).fields,
        },
        updateMask: { fieldPaths: ['teamAScore', 'lastLogId'] },
      },
    ];

    // 0. Unassigned activeMissionA fails closed -> 403!
    assert.equal((await commitBatch(buildLegitWrites('log-unassigned'), userAToken)).status, 403);

    // Seed activeMissionA = 'mission-2'
    await seed('game_config/current', {
      gameStatus: 'DAY1_ACTIVE', gameSessionId: CURRENT_SESSION_ID, sessionStartedAt: SESSION_STARTED_AT,
      sessionSchemaVersion: 2, day: 1, missionMode: 'SEPARATE', isGameOver: false,
      teamARole: 'RUNNER', teamBRole: 'ONI', teamAScore: 120, teamBScore: 50,
      registrationOpen: true, activeMissionA: missionId,
    });

    // 0b. Missing gameLogs / lastLogId -> 403!
    const noLogWrites = [
      ...buildLegitWrites('log-no-link').slice(0, 2),
      {
        update: {
          name: configDocName,
          fields: fields({ teamAScore: 150 }).fields,
        },
        updateMask: { fieldPaths: ['teamAScore'] },
      },
    ];
    assert.equal((await commitBatch(noLogWrites, userAToken)).status, 403);

    // 1. Forged transaction: claiming 100 points for a 30-point mission -> MUST FAIL (403)!
    const forgedWrites = [
      {
        update: {
          name: compDocName,
          fields: fields({
            gameSessionId: CURRENT_SESSION_ID,
            missionId,
            team: 'A',
            completedBy: userAUid,
            points: 100, // Forged points (mission-2 has 30 points)
            isFinalMission: false,
          }).fields,
        },
        updateTransforms: [{ fieldPath: 'completedAt', setToServerValue: 'REQUEST_TIME' }],
        currentDocument: { exists: false },
      },
      {
        update: {
          name: userDocName,
          fields: fields({ score: 100, lastCompletionId: completionId }).fields,
        },
        updateMask: { fieldPaths: ['score', 'lastCompletionId'] },
      },
      gameLogWrite('log-forged', { message: 'Forged', type: 'MISSION', actorUid: userAUid }),
      {
        update: {
          name: configDocName,
          fields: fields({ teamAScore: 220, lastLogId: 'log-forged' }).fields,
        },
        updateMask: { fieldPaths: ['teamAScore', 'lastLogId'] },
      },
    ];
    assert.equal((await commitBatch(forgedWrites, userAToken)).status, 403);

    // 1b. Standalone missionCompletions creation without score & gameLogs -> MUST FAIL (403)!
    assert.equal((await commitBatch([buildLegitWrites('log-standalone')[0]], userAToken)).status, 403);

    // 2. Legitimate transaction: exact 30 points matching mission-2 in Firestore catalog -> MUST SUCCEED (200)!
    assert.equal((await commitBatch(buildLegitWrites('log-mission-legit'), userAToken)).status, 200);

    // 3. Replay attack: repeating the exact same completion -> MUST FAIL (403 or 409) because completion already exists!
    const replayResponse = await commitBatch(buildLegitWrites('log-mission-replay'), userAToken);
    assert.ok([403, 409].includes(replayResponse.status), `Replay status ${replayResponse.status} should be rejected`);

    // 4. Config-only replay: attacker attempts to update game_config/current using existing lastCompletionId without new completion -> MUST FAIL (403)!
    const configOnlyReplayWrites = [
      gameLogWrite('log-cfg-replay', { message: 'Replay', type: 'MISSION', actorUid: userAUid }),
      {
        update: {
          name: configDocName,
          fields: fields({ teamAScore: 180, lastLogId: 'log-cfg-replay' }).fields,
        },
        updateMask: { fieldPaths: ['teamAScore', 'lastLogId'] },
      },
    ];
    assert.equal((await commitBatch(configOnlyReplayWrites, userAToken)).status, 403);
  });

  test('P1 Exploit: capture transaction only allowed by active ONI team with score +50, teamStates reward, and gameLogs link', async () => {
    // Current state: Team B is ONI, Team A is RUNNER
    await seedUserAndTeamState(userCUid, {
      id: userCUid, gameSessionId: CURRENT_SESSION_ID, team: 'A', name: 'User C', role: 'RUNNER', color: '#ef4444',
      status: 'ACTIVE', score: 0, invincibleUntil: 0, waitingUntil: 0,
    });
    await seedUserAndTeamState(userBUid, {
      id: userBUid, gameSessionId: CURRENT_SESSION_ID, team: 'B', name: 'User B', role: 'RUNNER', color: '#3b82f6',
      status: 'ACTIVE', score: 0, invincibleUntil: 0, waitingUntil: 0,
    });
    await seed('game_config/current', {
      gameStatus: 'DAY1_ACTIVE', gameSessionId: CURRENT_SESSION_ID, sessionStartedAt: SESSION_STARTED_AT,
      sessionSchemaVersion: 2, day: 1, missionMode: 'SEPARATE', isGameOver: false,
      teamARole: 'RUNNER', teamBRole: 'ONI', teamAScore: 150, teamBScore: 50, registrationOpen: true,
    });

    const configDocName = docName('game_config/current');
    const targetUserDocName = docName(`users/${userCUid}`);
    const captorTeamStateDocName = docName(`teamStates/B/players/${userBUid}`);
    const now = Date.now();
    const waitingUntil = now + 1800000; // 30 mins

    // 1. Team A (RUNNER) attempting to perform capture -> MUST FAIL (403)!
    const runnerAttemptWrites = [
      gameLogWrite('log-cap-runner', { message: 'Cap', type: 'CAPTURE', actorUid: userAUid }),
      {
        update: {
          name: configDocName,
          fields: fields({
            teamARole: 'ONI', teamBRole: 'RUNNER', teamAScore: 200, nextRevealTime: waitingUntil,
            lastCaptureTargetId: userCUid, lastCaptureEventId: 'evt-cap-runner', lastLogId: 'log-cap-runner',
          }).fields,
        },
        updateMask: { fieldPaths: ['teamARole', 'teamBRole', 'teamAScore', 'nextRevealTime', 'lastCaptureTargetId', 'lastCaptureEventId', 'lastLogId'] },
      },
      {
        update: {
          name: targetUserDocName,
          fields: fields({ status: 'WAITING', waitingUntil, invincibleUntil: 0 }).fields,
        },
        updateMask: { fieldPaths: ['status', 'waitingUntil', 'invincibleUntil'] },
      },
    ];
    assert.equal((await commitBatch(runnerAttemptWrites, userAToken)).status, 403);

    // 2. Exploit: ONI attempting config-only update without capturing target user doc -> MUST FAIL (403)!
    const configOnlyWrites = [
      gameLogWrite('log-cap-cfg', { message: 'Cap', type: 'CAPTURE', actorUid: userBUid }),
      {
        update: {
          name: configDocName,
          fields: fields({
            teamARole: 'ONI', teamBRole: 'RUNNER', teamBScore: 100, nextRevealTime: waitingUntil,
            lastCaptureTargetId: userCUid, lastCaptureEventId: 'evt-cap-cfg', lastLogId: 'log-cap-cfg',
          }).fields,
        },
        updateMask: { fieldPaths: ['teamARole', 'teamBRole', 'teamBScore', 'nextRevealTime', 'lastCaptureTargetId', 'lastCaptureEventId', 'lastLogId'] },
      },
    ];
    assert.equal((await commitBatch(configOnlyWrites, userBToken)).status, 403);

    // 3. Exploit: Same-team capture (Team B member targeting self or another Team B member) -> MUST FAIL (403)!
    const sameTeamCaptureWrites = [
      gameLogWrite('log-cap-same', { message: 'Cap', type: 'CAPTURE', actorUid: userBUid }),
      {
        update: {
          name: configDocName,
          fields: fields({
            teamARole: 'ONI', teamBRole: 'RUNNER', teamBScore: 100, nextRevealTime: waitingUntil,
            lastCaptureTargetId: userBUid, lastCaptureEventId: 'evt-cap-same', lastLogId: 'log-cap-same',
          }).fields,
        },
        updateMask: { fieldPaths: ['teamARole', 'teamBRole', 'teamBScore', 'nextRevealTime', 'lastCaptureTargetId', 'lastCaptureEventId', 'lastLogId'] },
      },
      {
        update: {
          name: docName(`users/${userBUid}`),
          fields: fields({ status: 'WAITING', waitingUntil }).fields,
        },
        updateMask: { fieldPaths: ['status', 'waitingUntil'] },
      },
    ];
    assert.equal((await commitBatch(sameTeamCaptureWrites, userBToken)).status, 403);

    // 4. Exploit: Infinite waitingUntil (> 30 min + 60s) on captured target -> MUST FAIL (403)!
    const excessiveWaitingWrites = [
      gameLogWrite('log-cap-excess', { message: 'Cap', type: 'CAPTURE', actorUid: userBUid }),
      {
        update: {
          name: configDocName,
          fields: fields({
            teamARole: 'ONI', teamBRole: 'RUNNER', teamBScore: 100, nextRevealTime: waitingUntil,
            lastCaptureTargetId: userCUid, lastCaptureEventId: 'evt-cap-excess', lastLogId: 'log-cap-excess',
          }).fields,
        },
        updateMask: { fieldPaths: ['teamARole', 'teamBRole', 'teamBScore', 'nextRevealTime', 'lastCaptureTargetId', 'lastCaptureEventId', 'lastLogId'] },
      },
      {
        update: {
          name: targetUserDocName,
          fields: fields({ status: 'WAITING', waitingUntil: now + 365 * 24 * 3600 * 1000, invincibleUntil: 0 }).fields,
        },
        updateMask: { fieldPaths: ['status', 'waitingUntil', 'invincibleUntil'] },
      },
    ];
    assert.equal((await commitBatch(excessiveWaitingWrites, userBToken)).status, 403);

    // 5. Legitimate cross-team capture: roles flip, ONI score +50, runner WAITING, captor teamStates card +1, gameLogs linked -> MUST SUCCEED (200)!
    const legitCaptureWrites = [
      gameLogWrite('log-cap-legit', { message: 'Captured User C!', type: 'CAPTURE', actorUid: userBUid }),
      {
        update: {
          name: configDocName,
          fields: fields({
            teamARole: 'ONI', teamBRole: 'RUNNER', teamBScore: 100, nextRevealTime: waitingUntil,
            lastCaptureTargetId: userCUid, lastCaptureEventId: 'evt-cap-legit', lastLogId: 'log-cap-legit',
          }).fields,
        },
        updateMask: { fieldPaths: ['teamARole', 'teamBRole', 'teamBScore', 'nextRevealTime', 'lastCaptureTargetId', 'lastCaptureEventId', 'lastLogId'] },
      },
      {
        update: {
          name: targetUserDocName,
          fields: fields({ status: 'WAITING', waitingUntil, invincibleUntil: 0 }).fields,
        },
        updateMask: { fieldPaths: ['status', 'waitingUntil', 'invincibleUntil'] },
      },
      {
        update: {
          name: captorTeamStateDocName,
          fields: fields({ invincibleCards: 1 }).fields,
        },
        updateMask: { fieldPaths: ['invincibleCards'] },
      },
    ];
    assert.equal((await commitBatch(legitCaptureWrites, userBToken)).status, 200);
  });

  test('P1 Exploit: rejects capture against target in protectionZone and supports SURVIVAL mode capture', async () => {
    const survivalRunner = await signUpPasswordUser('sRunner');
    const sRunnerUid = survivalRunner.localId;

    const survivalOni = await signUpPasswordUser('sOni');
    const sOniUid = survivalOni.localId;
    const sOniToken = survivalOni.idToken;

    // Seed runner with GREEN_CAR protection
    await seedUserAndTeamState(sRunnerUid, {
      id: sRunnerUid, gameSessionId: CURRENT_SESSION_ID, team: 'A', name: 'Protected Runner', role: 'RUNNER',
      color: '#ef4444', status: 'ACTIVE', score: 0, invincibleUntil: 0, waitingUntil: 0, protectionZone: 'GREEN_CAR',
    });
    // Seed ONI
    await seedUserAndTeamState(sOniUid, {
      id: sOniUid, gameSessionId: CURRENT_SESSION_ID, team: 'B', name: 'Survival ONI', role: 'RUNNER',
      color: '#3b82f6', status: 'ACTIVE', score: 0, invincibleUntil: 0, waitingUntil: 0,
    });
    // Seed config in SURVIVAL mode
    await seed('game_config/current', {
      gameStatus: 'DAY1_ACTIVE', gameSessionId: CURRENT_SESSION_ID, sessionStartedAt: SESSION_STARTED_AT,
      sessionSchemaVersion: 2, day: 1, missionMode: 'SEPARATE', isGameOver: false, victoryMode: 'SURVIVAL',
      teamARole: 'RUNNER', teamBRole: 'ONI', teamAScore: 0, teamBScore: 0, registrationOpen: true,
    });

    const configDocName = docName('game_config/current');
    const runnerDocName = docName(`users/${sRunnerUid}`);
    const now = Date.now();

    // 1. Attempt to capture protected runner -> MUST FAIL (403)!
    const protectedCaptureWrites = [
      gameLogWrite('log-surv-prot', { message: 'Protected', type: 'CAPTURE', actorUid: sOniUid }),
      {
        update: {
          name: configDocName,
          fields: fields({
            teamBScore: 50, nextRevealTime: now,
            lastCaptureTargetId: sRunnerUid, lastCaptureEventId: 'evt-surv-prot', lastLogId: 'log-surv-prot',
          }).fields,
        },
        updateMask: { fieldPaths: ['teamBScore', 'nextRevealTime', 'lastCaptureTargetId', 'lastCaptureEventId', 'lastLogId'] },
      },
      {
        update: {
          name: runnerDocName,
          fields: fields({ status: 'CAPTURED', waitingUntil: 0, invincibleUntil: 0 }).fields,
        },
        updateMask: { fieldPaths: ['status', 'waitingUntil', 'invincibleUntil'] },
      },
    ];
    assert.equal((await commitBatch(protectedCaptureWrites, sOniToken)).status, 403);

    // 1b. Exploit: ONI attempting direct runner elimination without updating game_config/current -> MUST FAIL (403)!
    const runnerOnlyWrites = [
      {
        update: {
          name: runnerDocName,
          fields: fields({ status: 'CAPTURED', waitingUntil: 0, invincibleUntil: 0 }).fields,
        },
        updateMask: { fieldPaths: ['status', 'waitingUntil', 'invincibleUntil'] },
      },
    ];
    assert.equal((await commitBatch(runnerOnlyWrites, sOniToken)).status, 403);

    // 2. Clear protectionZone and re-attempt in SURVIVAL mode -> MUST SUCCEED (200)!
    await seedUserAndTeamState(sRunnerUid, {
      id: sRunnerUid, gameSessionId: CURRENT_SESSION_ID, team: 'A', name: 'Protected Runner', role: 'RUNNER',
      color: '#ef4444', status: 'ACTIVE', score: 0, invincibleUntil: 0, waitingUntil: 0, protectionZone: 'NONE',
    });

    const survivalCaptureWrites = [
      gameLogWrite('log-surv-ok', { message: 'Captured!', type: 'CAPTURE', actorUid: sOniUid }),
      {
        update: {
          name: configDocName,
          fields: fields({
            teamBScore: 50, nextRevealTime: now,
            lastCaptureTargetId: sRunnerUid, lastCaptureEventId: 'evt-surv-ok', lastLogId: 'log-surv-ok',
          }).fields,
        },
        updateMask: { fieldPaths: ['teamBScore', 'nextRevealTime', 'lastCaptureTargetId', 'lastCaptureEventId', 'lastLogId'] },
      },
      {
        update: {
          name: runnerDocName,
          fields: fields({ status: 'CAPTURED', waitingUntil: 0, invincibleUntil: 0 }).fields,
        },
        updateMask: { fieldPaths: ['status', 'waitingUntil', 'invincibleUntil'] },
      },
    ];
    assert.equal((await commitBatch(survivalCaptureWrites, sOniToken)).status, 200);
  });

  test('P0-SEC-01: blocks ALL client admins/{uid} creation (even by existing admin), non-admin role, and non-password admin auth', async () => {
    const bootstrapDocName = `projects/${projectId}/databases/(default)/documents/system/admin_bootstrap`;

    // 1. Anonymous, participant, and password users are all blocked from creating system/admin_bootstrap
    const anonUser = await auth('signUp', {});
    const passwordUser = await signUpPasswordUser('bootstrapAttempt');
    for (const candidate of [anonUser, passwordUser]) {
      const writes = [
        {
          update: {
            name: bootstrapDocName,
            fields: fields({ initializedAt: new Date(), initializedBy: candidate.localId }).fields,
          },
          currentDocument: { exists: false },
        },
        {
          update: {
            name: `projects/${projectId}/databases/(default)/documents/admins/${candidate.localId}`,
            fields: fields({ role: 'admin', createdAt: new Date() }).fields,
          },
          currentDocument: { exists: false },
        },
      ];
      assert.equal((await commitBatch(writes, candidate.idToken)).status, 403);
    }

    // 2. Non-admin cannot create admins/{uid} directly
    assert.equal((await writeWithServerTimestamps(
      `admins/${passwordUser.localId}`,
      { role: 'admin' },
      ['createdAt'],
      passwordUser.idToken,
    )).status, 403);

    // 3. Even an existing admin CANNOT create another admins/{uid} from the client (Admin SDK / Console only) -> 403
    const coAdmin = await signUpPasswordUser('coadmin');
    assert.equal((await writeWithServerTimestamps(
      `admins/${coAdmin.localId}`,
      { role: 'admin' },
      ['createdAt'],
      adminToken,
    )).status, 403);

    // 4. An admins/{uid} doc without role: 'admin' or backed by anonymous auth has NO admin privileges
    await seed(`admins/${passwordUser.localId}`, { role: 'moderator', createdAt: new Date() });
    assert.equal((await firestore('admin_config/invite', { token: passwordUser.idToken })).status, 403);

    await seed(`admins/${anonUser.localId}`, { role: 'admin', createdAt: new Date() });
    assert.equal((await firestore('admin_config/invite', { token: anonUser.idToken })).status, 403);
  });

  test('P1-SEC-03: blocks standalone gameLogs spam and config log tampering; allows gameLogs + lastLogId paired with state change', async () => {
    const logUser = await signUpPasswordUser('logger');
    const lUid = logUser.localId;
    const lToken = logUser.idToken;
    const now = Date.now();
    await seed('game_config/current', {
      gameStatus: 'DAY1_ACTIVE',
      gameSessionId: CURRENT_SESSION_ID,
      sessionStartedAt: SESSION_STARTED_AT,
      sessionSchemaVersion: 2,
      day: 1,
      missionMode: 'SEPARATE',
      isGameOver: false,
      teamARole: 'RUNNER',
      teamBRole: 'ONI',
      teamAScore: 100,
      teamBScore: 50,
      registrationOpen: true,
    });
    await seedUserAndTeamState(
      lUid,
      {
        id: lUid, gameSessionId: CURRENT_SESSION_ID, team: 'A', name: 'Log Player',
        role: 'RUNNER', color: '#ef4444', status: 'ACTIVE', score: 0,
      },
      { shinkansenStartTime: now - 60_000, shinkansenSegmentCount: 0, invincibleCards: 0 },
    );

    // Participant attempts standalone gameLogs create (without linking batch) -> 403
    assert.equal((await commitBatch([
      gameLogWrite('spam-log-1', { message: 'Spam log', type: 'SYSTEM', actorUid: lUid }),
    ], lToken)).status, 403);

    // Participant attempts standalone SYSTEM log-only config lastLogId update (without user state transition) -> 403
    assert.equal((await commitBatch([
      gameLogWrite('spam-log-2', { message: 'Spam log 2', type: 'SYSTEM', actorUid: lUid }),
      {
        update: {
          name: docName('game_config/current'),
          fields: fields({ lastLogId: 'spam-log-2' }).fields,
        },
        updateMask: { fieldPaths: ['lastLogId'] },
      },
    ], lToken)).status, 403);

    // Legitimate SYSTEM gameLog + lastLogId paired with atomic ACTIVE -> WAITING transition (clearing shinkansenStartTime) -> 200
    const waitingUntil = now + 60 * 60 * 1000;
    const legitBatch = [
      {
        update: {
          name: docName(`users/${lUid}`),
          fields: fields({ status: 'WAITING', waitingUntil }).fields,
        },
        updateMask: { fieldPaths: ['status', 'waitingUntil'] },
      },
      {
        update: {
          name: docName(`teamStates/A/players/${lUid}`),
          fields: fields({ shinkansenStartTime: null }).fields,
        },
        updateMask: { fieldPaths: ['shinkansenStartTime'] },
      },
      gameLogWrite('sys-wait-1', { message: 'Waiting started', type: 'SYSTEM', actorUid: lUid }),
      {
        update: {
          name: docName('game_config/current'),
          fields: fields({ lastLogId: 'sys-wait-1' }).fields,
        },
        updateMask: { fieldPaths: ['lastLogId'] },
      },
    ];
    assert.equal((await commitBatch(legitBatch, lToken)).status, 200);
  });

  test('rejects forged exposedLocations scope and shrinking active PENALTY snapshot', async () => {
    const penaltyUser = await signUpPasswordUser('penalty');
    const pUid = penaltyUser.localId;
    const pToken = penaltyUser.idToken;
    const penaltyDeadline = Date.now() + 10 * 60 * 1000;

    await seedUserAndTeamState(pUid, {
      id: pUid, gameSessionId: CURRENT_SESSION_ID, team: 'A', name: 'Penalty Player',
      role: 'RUNNER', color: '#ef4444', status: 'ACTIVE', score: 0,
      penaltyRevealUntil: penaltyDeadline,
    });
    await seed('game_config/current', {
      gameStatus: 'DAY1_ACTIVE', gameSessionId: CURRENT_SESSION_ID, sessionStartedAt: SESSION_STARTED_AT,
      sessionSchemaVersion: 2, day: 1, missionMode: 'SEPARATE', isGameOver: false,
      teamARole: 'RUNNER', teamBRole: 'ONI', teamAScore: 100, teamBScore: 50,
      registrationOpen: true,
    });

    // Forged GLOBAL scope when locationRevealUntil is absent -> 403
    assert.equal((await writeWithServerTimestamps(
      `exposedLocations/${pUid}`,
      exposedLocationPayload(35.68, 139.76, { revealScope: 'GLOBAL' }),
      ['capturedAt'],
      pToken,
    )).status, 403);

    // Valid PENALTY snapshot -> 200
    assert.equal((await writeWithServerTimestamps(
      `exposedLocations/${pUid}`,
      exposedLocationPayload(35.68, 139.76, { revealScope: 'PENALTY', expiresAt: penaltyDeadline }),
      ['capturedAt'],
      pToken,
    )).status, 200);

    // Shrinking or overwriting active PENALTY snapshot with INDIVIDUAL or GLOBAL -> 403
    assert.equal((await writeWithServerTimestamps(
      `exposedLocations/${pUid}`,
      exposedLocationPayload(35.68, 139.76, { revealScope: 'INDIVIDUAL', expiresAt: Date.now() + 30_000 }),
      ['capturedAt'],
      pToken,
    )).status, 403);
    assert.equal((await writeWithServerTimestamps(
      `exposedLocations/${pUid}`,
      exposedLocationPayload(35.68, 139.76, { revealScope: 'GLOBAL', expiresAt: Date.now() + 30_000 }),
      ['capturedAt'],
      pToken,
    )).status, 403);
  });

  test('rejects ONI role using runner protectionZone, shinkansen tracking, or stacking invincibility', async () => {
    const oniUser = await signUpPasswordUser('oni');
    const oUid = oniUser.localId;
    const oToken = oniUser.idToken;

    await seedUserAndTeamState(
      oUid,
      {
        id: oUid, gameSessionId: CURRENT_SESSION_ID, team: 'B', name: 'Team B ONI',
        role: 'RUNNER', color: '#3b82f6', status: 'ACTIVE', score: 0,
        invincibleUntil: Date.now() + 5 * 60 * 1000,
      },
      { invincibleCards: 2, shinkansenSegmentCount: 0 },
    );
    await seed('game_config/current', {
      gameStatus: 'DAY1_ACTIVE', gameSessionId: CURRENT_SESSION_ID, sessionStartedAt: SESSION_STARTED_AT,
      sessionSchemaVersion: 2, day: 1, missionMode: 'SEPARATE', isGameOver: false,
      teamARole: 'RUNNER', teamBRole: 'ONI', teamAScore: 100, teamBScore: 50,
      registrationOpen: true,
    });

    // Team B is ONI, so protectionZone and shinkansen tracking must be rejected
    assert.equal((await commitBatch([
      gameLogWrite('oni-prot-log', { message: 'prot', type: 'SYSTEM', actorUid: oUid }),
      {
        update: {
          name: docName(`users/${oUid}`),
          fields: fields({ protectionZone: 'GREEN_CAR', lastLogId: 'oni-prot-log' }).fields,
        },
        updateMask: { fieldPaths: ['protectionZone', 'lastLogId'] },
      },
    ], oToken)).status, 403);

    assert.equal((await firestore(`teamStates/B/players/${oUid}?updateMask.fieldPaths=shinkansenStartTime&updateMask.fieldPaths=shinkansenSegmentCount`, {
      token: oToken,
      method: 'PATCH',
      body: fields({ shinkansenStartTime: Date.now(), shinkansenSegmentCount: 0 }),
    })).status, 403);

    // Invincibility card cannot be used by ONI or while invincibleUntil is still active
    assert.equal((await commitBatch([
      {
        update: {
          name: docName(`teamStates/B/players/${oUid}`),
          fields: fields({ invincibleCards: 1 }).fields,
        },
        updateMask: { fieldPaths: ['invincibleCards'] },
      },
      {
        update: {
          name: docName(`users/${oUid}`),
          fields: fields({ invincibleUntil: Date.now() + 30 * 60 * 1000 }).fields,
        },
        updateMask: { fieldPaths: ['invincibleUntil'] },
      },
    ], oToken)).status, 403);
  });

  test('P2-SEC-12: blocks participant from deleting their own user document', async () => {
    const deleteRes = await firestore(`users/${userAUid}`, {
      token: userAToken,
      method: 'DELETE',
    });
    assert.equal(deleteRes.status, 403);
  });

  test('Phase 2: validates privateLocations expiresAt TTL (required & <= 49h) and periodic GLOBAL exposedLocations window', async () => {
    const now = Date.now();
    // 0. Missing expiresAt on privateLocations -> 403
    assert.equal((await writeWithServerTimestamps(
      `privateLocations/${userAUid}`,
      privateLocationPayload(35.68, 139.76, CURRENT_SESSION_ID, null),
      ['updatedAt'],
      userAToken,
    )).status, 403);

    // 1. Valid 48h expiresAt on privateLocations -> 200
    assert.equal((await writeWithServerTimestamps(
      `privateLocations/${userAUid}`,
      { ...privateLocationPayload(35.68, 139.76), expiresAt: new Date(now + 48 * 3600_000) },
      ['updatedAt'],
      userAToken,
    )).status, 200);

    // 2. Excess >49h expiresAt on privateLocations -> 403
    assert.equal((await writeWithServerTimestamps(
      `privateLocations/${userAUid}`,
      { ...privateLocationPayload(35.68, 139.76), expiresAt: new Date(now + 50 * 3600_000) },
      ['updatedAt'],
      userAToken,
    )).status, 403);

    // 3. Periodic GLOBAL exposedLocations write inside active periodic window -> 200
    await seed('game_config/current', {
      gameStatus: 'DAY1_ACTIVE',
      gameSessionId: CURRENT_SESSION_ID,
      sessionStartedAt: SESSION_STARTED_AT,
      sessionSchemaVersion: 2,
      startTime: now - 31 * 60_000,
      periodicRevealIntervalMinutes: 30,
      periodicRevealDurationMinutes: 5,
      day: 1,
      missionMode: 'SEPARATE',
      isGameOver: false,
      teamARole: 'RUNNER',
      teamBRole: 'ONI',
      teamAScore: 100,
      teamBScore: 50,
      registrationOpen: true,
    });
    assert.equal((await writeWithServerTimestamps(
      `exposedLocations/${userAUid}`,
      exposedLocationPayload(35.68, 139.76, { revealScope: 'GLOBAL', expiresAt: now + 3 * 60_000 }),
      ['capturedAt'],
      userAToken,
    )).status, 200);

    // 4. Periodic GLOBAL exposedLocations write outside periodic window -> 403
    await seed('game_config/current', {
      gameStatus: 'DAY1_ACTIVE',
      gameSessionId: CURRENT_SESSION_ID,
      sessionStartedAt: SESSION_STARTED_AT,
      sessionSchemaVersion: 2,
      startTime: now - 10 * 60_000,
      periodicRevealIntervalMinutes: 30,
      periodicRevealDurationMinutes: 5,
      day: 1,
      missionMode: 'SEPARATE',
      isGameOver: false,
      teamARole: 'RUNNER',
      teamBRole: 'ONI',
      teamAScore: 100,
      teamBScore: 50,
      registrationOpen: true,
    });
    assert.equal((await writeWithServerTimestamps(
      `exposedLocations/${userBUid}`,
      exposedLocationPayload(35.68, 139.76, { revealScope: 'GLOBAL', expiresAt: now + 3 * 60_000 }),
      ['capturedAt'],
      userBToken,
    )).status, 403);
  });

  test('PR 2 Hardening: blocks cross-team teamStates access, PAUSED waiting resume/exposed reads, and PRE_GAME registration when closed', async () => {
    // 1. Cross-team teamStates read & write -> 403, same-team read -> 200
    assert.equal((await firestore(`teamStates/A/players/${userAUid}`, { token: userAToken })).status, 200);
    assert.equal((await firestore(`teamStates/B/players/${userBUid}`, { token: userAToken })).status, 403);
    assert.equal((await firestore(`teamStates/B/players/${userBUid}?updateMask.fieldPaths=lastStation`, {
      token: userAToken,
      method: 'PATCH',
      body: fields({ lastStation: 'Tampered' }),
    })).status, 403);

    // 2. DAY1_PAUSED: WAITING -> ACTIVE self-resume -> 403 AND non-owner reading exposedLocations -> 403
    const pausedUser = await signUpPasswordUser('pausedWaiter');
    const pwUid = pausedUser.localId;
    const pwToken = pausedUser.idToken;
    const pastUntil = Date.now() - 10_000;
    await seedUserAndTeamState(pwUid, {
      id: pwUid, gameSessionId: CURRENT_SESSION_ID, team: 'A', name: 'Paused Waiter',
      role: 'RUNNER', color: '#ef4444', status: 'WAITING', score: 0, waitingUntil: pastUntil,
    });
    await seed(`exposedLocations/${userAUid}`, {
      gameSessionId: CURRENT_SESSION_ID,
      latitude: 35.68,
      longitude: 139.76,
      capturedAt: new Date(Date.now() - 10_000),
      expiresAt: new Date(Date.now() + 300_000),
      revealScope: 'GLOBAL',
    });
    await seed('game_config/current', {
      gameStatus: 'DAY1_PAUSED',
      gameSessionId: CURRENT_SESSION_ID,
      sessionStartedAt: SESSION_STARTED_AT,
      sessionSchemaVersion: 2,
      day: 1,
      missionMode: 'SEPARATE',
      isGameOver: false,
      teamARole: 'RUNNER',
      teamBRole: 'ONI',
      teamAScore: 100,
      teamBScore: 50,
      registrationOpen: true,
    });

    assert.equal((await commitBatch([
      {
        update: {
          name: docName(`users/${pwUid}`),
          fields: fields({ status: 'ACTIVE', waitingUntil: 0 }).fields,
        },
        updateMask: { fieldPaths: ['status', 'waitingUntil'] },
      },
      gameLogWrite('paused-resume', { message: 'resume', type: 'SYSTEM', actorUid: pwUid }),
      {
        update: {
          name: docName('game_config/current'),
          fields: fields({ lastLogId: 'paused-resume' }).fields,
        },
        updateMask: { fieldPaths: ['lastLogId'] },
      },
    ], pwToken)).status, 403);

    assert.equal((await firestore(`exposedLocations/${userAUid}`, { token: userBToken })).status, 403, 'Non-admin cannot read exposedLocations during DAY1_PAUSED');
    assert.equal((await firestore(`exposedLocations/${userAUid}`, { token: adminToken })).status, 200, 'Admin can still read exposedLocations during DAY1_PAUSED');

    // 3. PRE_GAME with registrationOpen: false rejects new player registration -> 403
    const closedRegUser = await signUpPasswordUser('closedReg');
    await seed('game_config/current', {
      gameStatus: 'PRE_GAME',
      gameSessionId: CURRENT_SESSION_ID,
      sessionStartedAt: SESSION_STARTED_AT,
      sessionSchemaVersion: 2,
      day: 1,
      missionMode: 'SEPARATE',
      isGameOver: false,
      teamARole: 'RUNNER',
      teamBRole: 'ONI',
      teamAScore: 0,
      teamBScore: 0,
      registrationOpen: false,
    });
    assert.equal((await commitBatch(
      buildPlayerRegistrationWrites({ uid: closedRegUser.localId, name: 'Late Joiner' }),
      closedRegUser.idToken,
    )).status, 403);
  });
});

