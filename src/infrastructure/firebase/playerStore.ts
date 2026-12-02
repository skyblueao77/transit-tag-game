import { doc, increment, runTransaction, serverTimestamp, Timestamp, updateDoc, writeBatch } from 'firebase/firestore';
import { db } from './firebaseClient';
import type { User } from '../../../types';
import type { ProtectionZoneType } from '../../game/types';
import { isValidGameSessionId } from '../../game/gameSession';
import { getUtf8ByteLength, truncateToUtf8Bytes } from '../../game/utf8';
import { TEAM_COLORS } from '../../../constants';
import { buildGameLogDocument, assertAdmin, assertSignedInPlayer, createLogId } from './gateways/shared';
import { PRIVATE_LOCATION_TTL_MS } from './locationStores';
import { getServerNowMs, markServerTimestampWriteSent } from './serverClock';

interface Coordinates {
  latitude: number;
  longitude: number;
}

export async function createPlayerWithPrivateLocation(
  player: User,
  location: Coordinates,
  expectedSessionId: string,
  joinCode: string,
): Promise<void> {
  assertSignedInPlayer(player.id);
  const normalizedName = typeof player.name === 'string' ? truncateToUtf8Bytes(player.name.trim(), 80) : '';
  if (
    normalizedName.length === 0
    || getUtf8ByteLength(normalizedName) > 80
    || (player.team !== 'A' && player.team !== 'B')
    || !Number.isFinite(location.latitude) || location.latitude < -90 || location.latitude > 90
    || !Number.isFinite(location.longitude) || location.longitude < -180 || location.longitude > 180
    || typeof expectedSessionId !== 'string' || expectedSessionId.trim().length === 0
    || typeof joinCode !== 'string' || joinCode.trim().length === 0
  ) {
    throw new Error('INVALID_ARGUMENT');
  }
  const color = player.team === 'A' ? TEAM_COLORS[0] : TEAM_COLORS[1];
  const batch = writeBatch(db);
  batch.set(doc(db, 'playerRegistrations', player.id), {
    uid: player.id,
    gameSessionId: expectedSessionId,
    joinCode: joinCode.trim(),
    registeredAt: serverTimestamp(),
  });
  batch.set(doc(db, 'users', player.id), {
    id: player.id,
    name: normalizedName,
    role: 'RUNNER',
    team: player.team,
    color,
    score: 0,
    status: 'ACTIVE',
    gameSessionId: expectedSessionId,
  });
  batch.set(doc(db, 'teamStates', player.team, 'players', player.id), {
    id: player.id,
    team: player.team,
    gameSessionId: expectedSessionId,
    lastStation: '',
    shinkansenStartTime: null,
    shinkansenSegmentCount: 0,
    invincibleCards: 0,
  });
  batch.set(doc(db, 'privateLocations', player.id), {
    gameSessionId: expectedSessionId,
    latitude: location.latitude,
    longitude: location.longitude,
    updatedAt: serverTimestamp(),
    expiresAt: Timestamp.fromMillis(getServerNowMs() + PRIVATE_LOCATION_TTL_MS),
  });
  markServerTimestampWriteSent();
  await batch.commit();
}

function assertPlayerTeam(team: string): 'A' | 'B' {
  if (team !== 'A' && team !== 'B') {
    throw new Error('INVALID_ARGUMENT');
  }
  return team;
}

export async function updatePlayerLastStation(
  playerId: string,
  team: 'A' | 'B',
  lastStation: string,
): Promise<void> {
  assertSignedInPlayer(playerId);
  const safeTeam = assertPlayerTeam(team);
  const rawStation = typeof lastStation === 'string' ? lastStation.trim() : '';
  const normalizedStation = truncateToUtf8Bytes(rawStation, 250, '...');
  const teamStateRef = doc(db, 'teamStates', safeTeam, 'players', playerId);
  await updateDoc(teamStateRef, { lastStation: normalizedStation });
}

export async function adminChangePlayerTeam(
  playerId: string,
  newTeam: 'A' | 'B',
  newRole?: 'ONI' | 'RUNNER',
  expectedSessionId?: string,
): Promise<void> {
  const adminUid = await assertAdmin();
  if (typeof playerId !== 'string' || playerId.trim().length === 0 || (newTeam !== 'A' && newTeam !== 'B')) {
    throw new Error('INVALID_ARGUMENT');
  }
  if (expectedSessionId !== undefined && !isValidGameSessionId(expectedSessionId)) {
    throw new Error('SESSION_CHANGED');
  }

  const userRef = doc(db, 'users', playerId);
  const configRef = doc(db, 'game_config', 'current');
  const color = newTeam === 'A' ? TEAM_COLORS[0] : TEAM_COLORS[1];
  const logId = createLogId();

  await runTransaction(db, async transaction => {
    const [userSnap, configSnap] = await Promise.all([
      transaction.get(userRef),
      transaction.get(configRef),
    ]);
    if (!userSnap.exists()) throw new Error('PLAYER_NOT_FOUND');
    if (!configSnap.exists()) throw new Error('CONFIG_NOT_FOUND');

    const userData = userSnap.data();
    const configData = configSnap.data();
    const sessionId = typeof configData.gameSessionId === 'string' ? configData.gameSessionId : '';
    if (!sessionId || (expectedSessionId !== undefined && (sessionId !== expectedSessionId || userData.gameSessionId !== expectedSessionId))) {
      throw new Error('SESSION_CHANGED');
    }

    const oldTeam = userData.team === 'A' || userData.team === 'B' ? userData.team : null;
    if (oldTeam && oldTeam !== newTeam) {
      const oldTeamStateRef = doc(db, 'teamStates', oldTeam, 'players', playerId);
      const newTeamStateRef = doc(db, 'teamStates', newTeam, 'players', playerId);
      const oldTeamStateSnap = await transaction.get(oldTeamStateRef);
      const oldState = oldTeamStateSnap.exists() ? oldTeamStateSnap.data() : {};
      transaction.set(newTeamStateRef, {
        id: playerId,
        team: newTeam,
        gameSessionId: sessionId,
        lastStation: typeof oldState.lastStation === 'string' ? oldState.lastStation : '',
        shinkansenStartTime: typeof oldState.shinkansenStartTime === 'number' ? oldState.shinkansenStartTime : null,
        shinkansenSegmentCount: typeof oldState.shinkansenSegmentCount === 'number' ? oldState.shinkansenSegmentCount : 0,
        invincibleCards: typeof oldState.invincibleCards === 'number' ? oldState.invincibleCards : 0,
      });
      if (oldTeamStateSnap.exists()) {
        transaction.delete(oldTeamStateRef);
      }
    }

    transaction.update(userRef, {
      team: newTeam,
      color,
      ...(newRole === 'ONI' || newRole === 'RUNNER' ? { role: newRole } : {}),
    });
    transaction.set(
      doc(db, 'gameLogs', logId),
      buildGameLogDocument({
        id: logId,
        gameSessionId: sessionId,
        message: `【運営操作】${userData.name ?? 'Player'} のチームを TEAM ${newTeam} に変更しました`,
        type: 'SYSTEM',
        actorUid: adminUid,
      }),
    );
    transaction.update(configRef, { lastLogId: logId });
  });
}

export async function adminDeletePlayer(playerId: string): Promise<void> {
  await assertAdmin();
  if (typeof playerId !== 'string' || playerId.trim().length === 0) {
    throw new Error('INVALID_ARGUMENT');
  }
  const batch = writeBatch(db);
  batch.delete(doc(db, 'users', playerId));
  batch.delete(doc(db, 'playerRegistrations', playerId));
  batch.delete(doc(db, 'teamStates', 'A', 'players', playerId));
  batch.delete(doc(db, 'teamStates', 'B', 'players', playerId));
  batch.delete(doc(db, 'privateLocations', playerId));
  batch.delete(doc(db, 'exposedLocations', playerId));
  batch.delete(doc(db, 'emergencyLocationProjections', playerId));
  await batch.commit();
}

export async function updatePlayerProtectionZone(
  playerId: string,
  zone: ProtectionZoneType,
  expectedSessionId?: string,
): Promise<void> {
  assertSignedInPlayer(playerId);
  if (zone !== 'NONE' && zone !== 'GREEN_CAR' && zone !== 'SAFE_ZONE') {
    throw new Error('INVALID_PROTECTION_ZONE');
  }
  const userRef = doc(db, 'users', playerId);
  const logId = createLogId();
  const zoneLabel = zone === 'GREEN_CAR' ? 'グリーン車保護' : zone === 'SAFE_ZONE' ? 'セーフゾーン保護' : '保護解除';

  await runTransaction(db, async transaction => {
    const userSnap = await transaction.get(userRef);
    if (!userSnap.exists()) throw new Error('PLAYER_NOT_FOUND');
    const userData = userSnap.data();
    const sessionId = typeof userData.gameSessionId === 'string' ? userData.gameSessionId : '';
    if (!sessionId || (expectedSessionId !== undefined && sessionId !== expectedSessionId)) {
      throw new Error('SESSION_CHANGED');
    }
    const prevZone: ProtectionZoneType =
      userData.protectionZone === 'GREEN_CAR' || userData.protectionZone === 'SAFE_ZONE'
        ? userData.protectionZone
        : 'NONE';
    if (prevZone === zone) return;

    transaction.update(userRef, {
      protectionZone: zone,
      lastLogId: logId,
    });
    transaction.set(
      doc(db, 'gameLogs', logId),
      buildGameLogDocument({
        id: logId,
        gameSessionId: sessionId,
        message: `${userData.name ?? 'Player'} が${zoneLabel}に切り替えました`,
        type: 'SYSTEM',
        actorUid: playerId,
      }),
    );
  });
}

export async function startPlayerShinkansen(playerId: string, team: 'A' | 'B'): Promise<void> {
  assertSignedInPlayer(playerId);
  const safeTeam = assertPlayerTeam(team);
  const teamStateRef = doc(db, 'teamStates', safeTeam, 'players', playerId);
  await updateDoc(teamStateRef, {
    shinkansenStartTime: getServerNowMs(),
    shinkansenSegmentCount: 0,
  });
}

export async function incrementPlayerShinkansenSegment(playerId: string, team: 'A' | 'B'): Promise<void> {
  assertSignedInPlayer(playerId);
  const safeTeam = assertPlayerTeam(team);
  const teamStateRef = doc(db, 'teamStates', safeTeam, 'players', playerId);
  await updateDoc(teamStateRef, {
    shinkansenSegmentCount: increment(1),
  });
}

export async function resetPlayerShinkansen(playerId: string, team: 'A' | 'B'): Promise<void> {
  assertSignedInPlayer(playerId);
  const safeTeam = assertPlayerTeam(team);
  const teamStateRef = doc(db, 'teamStates', safeTeam, 'players', playerId);
  await updateDoc(teamStateRef, {
    shinkansenStartTime: null,
    shinkansenSegmentCount: 0,
  });
}

