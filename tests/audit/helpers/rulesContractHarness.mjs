/**
 * In-memory Firestore + Security Rules Contract Simulator.
 *
 * Mirrors every collection and rule expression in `firestore.rules` so that
 * client payloads, multi-document transactions/batches, and server-vs-client
 * clock skew can be tested deterministically without requiring Java 21+.
 */

export class FsTimestamp {
  constructor(ms) {
    this._ms = ms;
  }
  toMillis() {
    return this._ms;
  }
  toDate() {
    return new Date(this._ms);
  }
  static fromMillis(ms) {
    return new FsTimestamp(ms);
  }
}

export const SERVER_TIMESTAMP_SENTINEL = Object.freeze({ __sentinel: 'SERVER_TIMESTAMP' });

export function incrementSentinel(delta) {
  return { __sentinel: 'INCREMENT', delta };
}

export class RulePermissionError extends Error {
  constructor(message, detail = {}) {
    super(message);
    this.name = 'RulePermissionError';
    this.code = 'permission-denied';
    this.detail = detail;
  }
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof FsTimestamp);
}

function deepClone(value) {
  if (value instanceof FsTimestamp) return new FsTimestamp(value.toMillis());
  if (Array.isArray(value)) return value.map(deepClone);
  if (isPlainObject(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) out[k] = deepClone(v);
    }
    return out;
  }
  return value;
}

function deepEqual(a, b) {
  if (a instanceof FsTimestamp && b instanceof FsTimestamp) return a.toMillis() === b.toMillis();
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const ka = Object.keys(a).sort();
    const kb = Object.keys(b).sort();
    return ka.length === kb.length && ka.every((k, i) => k === kb[i] && deepEqual(a[k], b[k]));
  }
  return false;
}

function isInt(v) {
  return typeof v === 'number' && Number.isInteger(v);
}

function isNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function isTs(v) {
  return v instanceof FsTimestamp;
}

function tsToMillis(v) {
  return v instanceof FsTimestamp ? v.toMillis() : null;
}

class KeySet {
  constructor(obj) {
    this._keys = new Set(obj && typeof obj === 'object' ? Object.keys(obj) : []);
  }
  hasOnly(allowed) {
    for (const k of this._keys) {
      if (!allowed.includes(k)) return false;
    }
    return true;
  }
  hasAll(required) {
    return required.every(k => this._keys.has(k));
  }
  hasAny(candidates) {
    return candidates.some(k => this._keys.has(k));
  }
  size() {
    return this._keys.size;
  }
}

function wrapKeys(obj) {
  return new KeySet(obj);
}

function affectedKeysDiff(afterObj, beforeObj) {
  const keys = new Set([
    ...(afterObj ? Object.keys(afterObj) : []),
    ...(beforeObj ? Object.keys(beforeObj) : []),
  ]);
  const changed = {};
  for (const k of keys) {
    const inAfter = afterObj && Object.hasOwn(afterObj, k);
    const inBefore = beforeObj && Object.hasOwn(beforeObj, k);
    if (inAfter !== inBefore || !deepEqual(afterObj?.[k], beforeObj?.[k])) {
      changed[k] = true;
    }
  }
  return new KeySet(changed);
}

function resolveMaterializedDoc(baseDoc, op, serverNowMs) {
  if (op.type === 'delete') return null;
  const resolveVal = (v, prevVal) => {
    if (v === SERVER_TIMESTAMP_SENTINEL || (v && v.__sentinel === 'SERVER_TIMESTAMP')) {
      return new FsTimestamp(serverNowMs);
    }
    if (v && typeof v === 'object' && v.__sentinel === 'INCREMENT') {
      const prevNum = typeof prevVal === 'number' ? prevVal : 0;
      return prevNum + v.delta;
    }
    if (Array.isArray(v)) return v.map(item => resolveVal(item, undefined));
    if (isPlainObject(v)) {
      const out = {};
      for (const [k, val] of Object.entries(v)) {
        if (val !== undefined) out[k] = resolveVal(val, undefined);
      }
      return out;
    }
    return deepClone(v);
  };

  if (op.type === 'set' && !op.merge) {
    const out = {};
    for (const [k, v] of Object.entries(op.data)) {
      if (v !== undefined) out[k] = resolveVal(v, baseDoc?.[k]);
    }
    return out;
  }

  // set with merge OR update
  const out = baseDoc ? deepClone(baseDoc) : {};
  for (const [k, v] of Object.entries(op.data)) {
    if (v !== undefined) {
      out[k] = resolveVal(v, out[k]);
    }
  }
  return out;
}

export class SimulatedFirestore {
  constructor(initialNowMs = 1_750_000_000_000) {
    this.docs = new Map();
    this.serverNowMs = initialNowMs;
    this.listeners = new Set();
  }

  seed(path, data) {
    const resolved = resolveMaterializedDoc(null, { type: 'set', data, merge: false }, this.serverNowMs);
    this.docs.set(path, resolved);
    return deepClone(resolved);
  }

  rawGet(path) {
    const d = this.docs.get(path);
    return d ? deepClone(d) : null;
  }

  setServerTime(ms) {
    this.serverNowMs = ms;
  }

  advanceServerTime(deltaMs) {
    this.serverNowMs += deltaMs;
  }

  // ---- Security Rules Engine mirroring firestore.rules ----
  _evalRead(path, auth, snapshotMap) {
    const exists = p => snapshotMap.has(p);
    const get = p => ({ data: snapshotMap.get(p) });
    const signedIn = () => auth !== null && typeof auth.uid === 'string';
    const isPasswordUser = () => signedIn() && auth.signInProvider === 'password';
    const isAdmin = () => isPasswordUser()
      && exists(`admins/${auth.uid}`)
      && get(`admins/${auth.uid}`).data.role === 'admin';
    const hasCurrentGameSession = () => {
      const cp = 'game_config/current';
      if (!exists(cp)) return false;
      const d = get(cp).data;
      return typeof d.gameSessionId === 'string' && d.gameSessionId.length > 0
        && isInt(d.sessionStartedAt) && d.sessionStartedAt >= 0
        && isInt(d.sessionSchemaVersion) && d.sessionSchemaVersion >= 2;
    };
    const isCurrentParticipant = uid => {
      if (!signedIn() || !hasCurrentGameSession()) return false;
      const up = `users/${uid}`;
      if (!exists(up)) return false;
      const u = get(up).data;
      return (u.team === 'A' || u.team === 'B') && u.gameSessionId === get('game_config/current').data.gameSessionId;
    };
    const isRevealViewer = () => signedIn() && (isAdmin() || isCurrentParticipant(auth.uid));

    const parts = path.split('/');
    const [col, id, sub, subId] = parts;

    if (col === 'joinCodes' && id && !sub) {
      return isPasswordUser();
    }
    if (path === 'system/admin_bootstrap') return false;
    if (col === 'admins' && id && !sub) {
      return signedIn() && (auth.uid === id || isAdmin());
    }
    if (col === 'admins' && id && sub && subId) {
      return signedIn() && auth.uid === id && isAdmin();
    }
    if (col === 'admin_config' && id === 'invite' && !sub) {
      return isAdmin();
    }
    if (col === 'playerRegistrations' && id && !sub) {
      return isAdmin() || (signedIn() && auth.uid === id);
    }
    if (col === 'privateLocations' && id && !sub) {
      return signedIn() && auth.uid === id;
    }
    if (col === 'exposedLocations' && id && !sub) {
      if (isAdmin()) return true;
      if (!isRevealViewer()) return false;
      if (auth.uid === id) return true;
      const resource = snapshotMap.get(path) ?? null;
      if (resource === null) return true;
      if (!hasCurrentGameSession()) return false;
      const cfg = get('game_config/current').data;
      if (!['DAY1_ACTIVE', 'DAY2_ACTIVE'].includes(cfg.gameStatus)) return false;
      const targetUser = get(`users/${id}`)?.data;
      if (!targetUser) return false;
      return ['GLOBAL', 'TEAM_A', 'TEAM_B', 'PENALTY'].includes(resource.revealScope)
        && resource.gameSessionId === cfg.gameSessionId
        && isTs(resource.expiresAt)
        && resource.expiresAt.toMillis() > this.serverNowMs
        && targetUser.status !== 'EMERGENCY'
        && targetUser.status !== 'RETIRED';
    }
    if (col === 'emergencyLocationProjections' && id && !sub) {
      return isAdmin() || (signedIn() && auth.uid === id);
    }
    if (col === 'gameLogs' && id && !sub) {
      if (isAdmin()) return true;
      if (!isCurrentParticipant(auth.uid)) return false;
      const resource = snapshotMap.get(path) ?? null;
      return resource === null || resource.gameSessionId === get('game_config/current').data.gameSessionId;
    }
    if (col === 'teamStates' && (id === 'A' || id === 'B') && sub === 'players' && subId) {
      if (isAdmin()) return true;
      if (!isCurrentParticipant(auth.uid)) return false;
      const me = get(`users/${auth.uid}`).data;
      if (me.team !== id) return false;
      const resource = snapshotMap.get(path) ?? null;
      return resource === null || resource.gameSessionId === get('game_config/current').data.gameSessionId;
    }
    if (col === 'users' && id && !sub) {
      if (!signedIn()) return false;
      if (auth.uid === id || isAdmin()) return true;
      if (!isCurrentParticipant(auth.uid)) return false;
      const resource = snapshotMap.get(path) ?? null;
      return resource === null || resource.gameSessionId === get('game_config/current').data.gameSessionId;
    }
    if (col === 'missions' && id && !sub) {
      return isAdmin() || (signedIn() && isCurrentParticipant(auth.uid));
    }
    if (col === 'missionCompletions' && id && !sub) {
      if (isAdmin()) return true;
      if (!isCurrentParticipant(auth.uid)) return false;
      const resource = snapshotMap.get(path) ?? null;
      return resource === null || resource.gameSessionId === get('game_config/current').data.gameSessionId;
    }
    if (col === 'game_config' && id && !sub) {
      return id === 'current' && (isAdmin() || (signedIn() && isCurrentParticipant(auth.uid)));
    }
    return false;
  }

  _evalList(collectionName, auth) {
    const exists = p => this.docs.has(p);
    const get = p => ({ data: this.docs.get(p) });
    const signedIn = () => auth !== null && typeof auth.uid === 'string';
    const isPasswordUser = () => signedIn() && auth.signInProvider === 'password';
    const isAdmin = () => isPasswordUser()
      && exists(`admins/${auth.uid}`)
      && get(`admins/${auth.uid}`).data.role === 'admin';
    const hasCurrentGameSession = () => {
      const cp = 'game_config/current';
      if (!exists(cp)) return false;
      const d = get(cp).data;
      return typeof d.gameSessionId === 'string' && d.gameSessionId.length > 0
        && isInt(d.sessionStartedAt) && d.sessionStartedAt >= 0
        && isInt(d.sessionSchemaVersion) && d.sessionSchemaVersion >= 2;
    };
    const isCurrentParticipant = uid => {
      if (!signedIn() || !hasCurrentGameSession()) return false;
      const up = `users/${uid}`;
      if (!exists(up)) return false;
      const u = get(up).data;
      return (u.team === 'A' || u.team === 'B') && u.gameSessionId === get('game_config/current').data.gameSessionId;
    };

    if (collectionName === 'joinCodes' || collectionName === 'admin_config') {
      return isAdmin();
    }
    if (collectionName === 'users' || collectionName === 'missions' || collectionName === 'missionCompletions' || collectionName === 'gameLogs') {
      return isAdmin() || (signedIn() && isCurrentParticipant(auth.uid));
    }
    if (collectionName === 'teamStates/A/players' || collectionName === 'teamStates/B/players') {
      const team = collectionName.split('/')[1];
      return isAdmin() || (isCurrentParticipant(auth.uid) && get(`users/${auth.uid}`).data.team === team);
    }
    if (collectionName === 'exposedLocations' || collectionName === 'emergencyLocationProjections' || collectionName === 'game_config') {
      return isAdmin();
    }
    return false;
  }

  _evalWrite(op, beforeMap, afterMap, auth) {
    const path = op.path;
    const beforeData = beforeMap.get(path) ?? null;
    const afterData = afterMap.get(path) ?? null;
    const opKind = beforeData === null && afterData !== null
      ? 'create'
      : beforeData !== null && afterData === null
        ? 'delete'
        : 'update';

    const nowMs = this.serverNowMs;
    const exists = p => beforeMap.has(p);
    const get = p => ({ data: beforeMap.get(p) });
    const existsAfter = p => afterMap.has(p);
    const getAfter = p => ({ data: afterMap.get(p) });

    const signedIn = () => auth !== null && typeof auth.uid === 'string';
    const isPasswordUser = () => signedIn() && auth.signInProvider === 'password';
    const isAdmin = () => isPasswordUser()
      && exists(`admins/${auth.uid}`)
      && get(`admins/${auth.uid}`).data.role === 'admin';
    const hasCurrentGameSession = () => {
      const cp = 'game_config/current';
      if (!exists(cp)) return false;
      const d = get(cp).data;
      return typeof d.gameSessionId === 'string' && d.gameSessionId.length > 0
        && isInt(d.sessionStartedAt) && d.sessionStartedAt >= 0
        && isInt(d.sessionSchemaVersion) && d.sessionSchemaVersion >= 2;
    };
    const hasNoCoordinates = data => {
      return !wrapKeys(data).hasAny(['latitude', 'longitude', 'privateLatitude', 'privateLongitude', 'lastLat', 'lastLng']);
    };
    const isCurrentParticipant = uid => {
      if (!signedIn() || !hasCurrentGameSession()) return false;
      const up = `users/${uid}`;
      if (!exists(up)) return false;
      const u = get(up).data;
      return (u.team === 'A' || u.team === 'B') && u.gameSessionId === get('game_config/current').data.gameSessionId;
    };
    const isActiveDeadline = deadline => {
      if (isTs(deadline)) return nowMs < deadline.toMillis();
      if (isInt(deadline)) return nowMs < deadline;
      return false;
    };
    const expiresWithinDeadline = (exp, deadline) => {
      if (!isTs(exp)) return false;
      if (isTs(deadline)) return exp.toMillis() <= deadline.toMillis() + 60_000;
      if (isInt(deadline)) return exp.toMillis() <= deadline + 60_000;
      return false;
    };

    const validJoinCodeFormat = code => typeof code === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(code);
    const expectedPostShinkansenWaitMs = cfg => (
      wrapKeys(cfg).hasAny(['postShinkansenWaitMinutes'])
      && isInt(cfg.postShinkansenWaitMinutes)
      && cfg.postShinkansenWaitMinutes >= 1
      && cfg.postShinkansenWaitMinutes <= 180
        ? cfg.postShinkansenWaitMinutes * 60_000
        : 3_600_000
    );
    const validPostShinkansenWaitingBound = (cfg, targetTimeMs) => {
      const waitMs = expectedPostShinkansenWaitMs(cfg);
      return isInt(targetTimeMs)
        && targetTimeMs >= nowMs + waitMs - 60_000
        && targetTimeMs <= nowMs + waitMs + 60_000;
    };
    const expectedCaptureWaitMs = cfg => (
      wrapKeys(cfg).hasAny(['captureWaitMinutes'])
      && isInt(cfg.captureWaitMinutes)
      && cfg.captureWaitMinutes >= 1
      && cfg.captureWaitMinutes <= 120
        ? cfg.captureWaitMinutes * 60_000
        : 1_800_000
    );
    const validCaptureWaitingBound = (cfg, targetTimeMs) => {
      const waitMs = expectedCaptureWaitMs(cfg);
      return isInt(targetTimeMs)
        && targetTimeMs >= nowMs + waitMs - 60_000
        && targetTimeMs <= nowMs + waitMs + 60_000;
    };

    const parts = path.split('/');
    const [col, id, sub, subId] = parts;

    // 0. joinCodes/{code}
    if (col === 'joinCodes' && id && !sub) {
      return isAdmin();
    }

    // 1. system/admin_bootstrap
    if (path === 'system/admin_bootstrap') {
      return false;
    }

    // 2. admins/{uid} & subcollections
    if (col === 'admins' && id && !sub) {
      return false;
    }
    if (col === 'admins' && id && sub && subId) {
      return signedIn() && auth.uid === id && isAdmin();
    }

    // 2b. admin_config/invite
    if (col === 'admin_config' && id === 'invite' && !sub) {
      if (opKind === 'delete') return isAdmin();
      const d = afterData;
      return isAdmin()
        && wrapKeys(d).hasOnly(['currentJoinCode', 'gameSessionId', 'updatedAt'])
        && wrapKeys(d).hasAll(['currentJoinCode', 'gameSessionId', 'updatedAt'])
        && validJoinCodeFormat(d.currentJoinCode)
        && typeof d.gameSessionId === 'string' && d.gameSessionId.length > 0 && !d.gameSessionId.includes('/')
        && isInt(d.updatedAt) && d.updatedAt >= 0;
    }

    // 2c. playerRegistrations/{uid}
    if (col === 'playerRegistrations' && id && !sub) {
      if (opKind === 'delete') return isAdmin();
      if (opKind !== 'create') return false;
      const d = afterData;
      const dk = wrapKeys(d);
      const payloadOk = dk.hasOnly(['uid', 'gameSessionId', 'joinCode', 'registeredAt'])
        && dk.hasAll(['uid', 'gameSessionId', 'joinCode', 'registeredAt'])
        && d.uid === id
        && typeof d.gameSessionId === 'string' && d.gameSessionId.length > 0 && !d.gameSessionId.includes('/')
        && validJoinCodeFormat(d.joinCode)
        && isTs(d.registeredAt)
        && (isAdmin() || d.registeredAt.toMillis() === nowMs);
      if (!payloadOk) return false;
      if (isAdmin()) return true;
      if (!isPasswordUser() || auth.uid !== id || isAdmin() || !hasCurrentGameSession()) return false;
      const cfg = get('game_config/current').data;
      if (cfg.registrationOpen !== true) return false;
      if (!['PRE_GAME', 'DAY1_ACTIVE', 'DAY1_PAUSED', 'DAY2_PAUSED'].includes(cfg.gameStatus)) return false;
      if (d.gameSessionId !== cfg.gameSessionId) return false;
      const jcPath = `joinCodes/${d.joinCode}`;
      return exists(jcPath) && get(jcPath).data.active === true && get(jcPath).data.gameSessionId === d.gameSessionId;
    }

    // 3. privateLocations/{uid}
    if (col === 'privateLocations' && id && !sub) {
      if (opKind === 'delete') return isAdmin();
      const d = afterData;
      const cfg = exists('game_config/current') ? get('game_config/current').data : null;
      const participantAfter = existsAfter(`users/${id}`)
        && ['A', 'B'].includes(getAfter(`users/${id}`).data.team)
        && cfg !== null
        && getAfter(`users/${id}`).data.gameSessionId === cfg.gameSessionId;
      return signedIn()
        && auth.uid === id
        && hasCurrentGameSession()
        && (isCurrentParticipant(id) || participantAfter)
        && wrapKeys(d).hasOnly(['gameSessionId', 'latitude', 'longitude', 'updatedAt', 'expiresAt'])
        && wrapKeys(d).hasAll(['gameSessionId', 'latitude', 'longitude', 'updatedAt', 'expiresAt'])
        && d.gameSessionId === get('game_config/current').data.gameSessionId
        && isNum(d.latitude) && d.latitude >= -90 && d.latitude <= 90
        && isNum(d.longitude) && d.longitude >= -180 && d.longitude <= 180
        && isTs(d.updatedAt)
        && d.updatedAt.toMillis() === nowMs
        && isTs(d.expiresAt)
        && d.expiresAt.toMillis() > nowMs
        && d.expiresAt.toMillis() <= nowMs + 49 * 60 * 60_000;
    }

    // 4. exposedLocations/{uid}
    if (col === 'exposedLocations' && id && !sub) {
      if (opKind === 'delete') {
        const res = beforeData;
        return isAdmin()
          || (signedIn() && auth.uid === id
            && ((existsAfter(`users/${id}`)
                && ['EMERGENCY', 'RETIRED'].includes(getAfter(`users/${id}`).data.status))
              || (res !== null && isTs(res.expiresAt) && res.expiresAt.toMillis() <= nowMs)));
      }
      const activePeriodicRevealEndMs = cfg => {
        const intervalMs = wrapKeys(cfg).hasAny(['periodicRevealIntervalMinutes'])
          && isInt(cfg.periodicRevealIntervalMinutes)
          && cfg.periodicRevealIntervalMinutes >= 5
          && cfg.periodicRevealIntervalMinutes <= 120
          ? cfg.periodicRevealIntervalMinutes * 60_000
          : 1_800_000;
        const rawDurationMs = wrapKeys(cfg).hasAny(['periodicRevealDurationMinutes'])
          && isInt(cfg.periodicRevealDurationMinutes)
          && cfg.periodicRevealDurationMinutes >= 1
          && cfg.periodicRevealDurationMinutes <= 30
          ? cfg.periodicRevealDurationMinutes * 60_000
          : 300_000;
        const durationMs = Math.min(rawDurationMs, intervalMs);
        if (!wrapKeys(cfg).hasAny(['gameStatus']) || !['DAY1_ACTIVE', 'DAY2_ACTIVE'].includes(cfg.gameStatus)) return 0;
        if (!wrapKeys(cfg).hasAny(['startTime']) || !isInt(cfg.startTime) || cfg.startTime <= 0) return 0;
        if (nowMs < cfg.startTime + intervalMs) return 0;
        const cycle = Math.floor((nowMs - cfg.startTime) / intervalMs);
        const windowStart = cfg.startTime + cycle * intervalMs;
        const windowEnd = windowStart + durationMs;
        return nowMs < windowEnd ? windowEnd : 0;
      };
      const validScope = (data, uid) => {
        if (!exists('game_config/current') || !exists(`users/${uid}`)) return false;
        const cfg = get('game_config/current').data;
        const me = get(`users/${uid}`).data;
        const expMs = tsToMillis(data.expiresAt);
        if (expMs === null) return false;
        const periodicEndMs = activePeriodicRevealEndMs(cfg);
        if (data.revealScope === 'GLOBAL'
          && wrapKeys(cfg).hasAny(['locationRevealUntil'])
          && isActiveDeadline(cfg.locationRevealUntil)
          && expiresWithinDeadline(data.expiresAt, cfg.locationRevealUntil)
          && expMs <= nowMs + 61 * 60_000) return true;
        if (data.revealScope === 'GLOBAL'
          && periodicEndMs > 0
          && expiresWithinDeadline(data.expiresAt, periodicEndMs)
          && expMs <= nowMs + 31 * 60_000) return true;
        if (data.revealScope === 'TEAM_A'
          && me.team === 'A'
          && wrapKeys(cfg).hasAny(['teamARevealUntil'])
          && isActiveDeadline(cfg.teamARevealUntil)
          && expiresWithinDeadline(data.expiresAt, cfg.teamARevealUntil)
          && expMs <= nowMs + 61 * 60_000) return true;
        if (data.revealScope === 'TEAM_B'
          && me.team === 'B'
          && wrapKeys(cfg).hasAny(['teamBRevealUntil'])
          && isActiveDeadline(cfg.teamBRevealUntil)
          && expiresWithinDeadline(data.expiresAt, cfg.teamBRevealUntil)
          && expMs <= nowMs + 61 * 60_000) return true;
        if (data.revealScope === 'PENALTY'
          && wrapKeys(me).hasAny(['penaltyRevealUntil'])
          && isActiveDeadline(me.penaltyRevealUntil)
          && expiresWithinDeadline(data.expiresAt, me.penaltyRevealUntil)
          && expMs <= nowMs + 61 * 60_000) return true;
        return false;
      };
      const validOwnerWrite = uid => {
        if (!signedIn() || isAdmin() || auth.uid !== uid || !hasCurrentGameSession()) return false;
        if (!exists('game_config/current') || !exists(`users/${uid}`)) return false;
        const data = afterData;
        const cfg = get('game_config/current').data;
        const me = get(`users/${uid}`).data;
        const dk = wrapKeys(data);
        return dk.hasOnly(['gameSessionId', 'latitude', 'longitude', 'capturedAt', 'expiresAt', 'revealScope', 'playerId'])
          && dk.hasAll(['gameSessionId', 'latitude', 'longitude', 'capturedAt', 'expiresAt', 'revealScope'])
          && ['GLOBAL', 'TEAM_A', 'TEAM_B', 'PENALTY'].includes(data.revealScope)
          && (!dk.hasAny(['playerId']) || data.playerId === uid)
          && data.gameSessionId === cfg.gameSessionId
          && isNum(data.latitude) && data.latitude >= -90 && data.latitude <= 90
          && isNum(data.longitude) && data.longitude >= -180 && data.longitude <= 180
          && isTs(data.capturedAt)
          && data.capturedAt.toMillis() === nowMs
          && isTs(data.expiresAt)
          && nowMs < data.expiresAt.toMillis()
          && data.expiresAt.toMillis() <= nowMs + 61 * 60_000
          && validScope(data, uid)
          && isCurrentParticipant(uid)
          && me.status !== 'EMERGENCY'
          && me.status !== 'RETIRED'
          && ['DAY1_ACTIVE', 'DAY2_ACTIVE'].includes(cfg.gameStatus);
      };
      if (opKind === 'create') return validOwnerWrite(id);
      if (opKind === 'update') {
        if (!validOwnerWrite(id)) return false;
        const oldData = beforeData;
        const newData = afterData;
        const oldScope = oldData.revealScope;
        const newScope = newData.revealScope;
        if (!wrapKeys(oldData).hasAny(['gameSessionId', 'revealScope']) || !hasCurrentGameSession()) return true;
        if (!['GLOBAL', 'TEAM_A', 'TEAM_B', 'PENALTY'].includes(oldScope)) return true;
        if (oldData.gameSessionId !== get('game_config/current').data.gameSessionId) return true;
        if (!isTs(oldData.expiresAt) || oldData.expiresAt.toMillis() <= nowMs) return true;
        if (oldScope === 'PENALTY' && newScope === 'PENALTY'
          && newData.expiresAt.toMillis() >= oldData.expiresAt.toMillis() - 1000) return true;
        if (['GLOBAL', 'TEAM_A', 'TEAM_B'].includes(oldScope)
          && (newScope === 'PENALTY'
            || (['TEAM_A', 'TEAM_B'].includes(oldScope) && newScope === 'GLOBAL')
            || (newScope === oldScope && newData.expiresAt.toMillis() > oldData.expiresAt.toMillis() + 5000))) {
          return true;
        }
        return false;
      }
      return false;
    }

    // 5. emergencyLocationProjections/{uid}
    if (col === 'emergencyLocationProjections' && id && !sub) {
      if (opKind === 'delete') {
        return isAdmin()
          || (signedIn() && auth.uid === id && existsAfter(`users/${id}`)
            && getAfter(`users/${id}`).data.status !== 'EMERGENCY');
      }
      const d = afterData;
      const dk = wrapKeys(d);
      return isCurrentParticipant(id)
        && auth.uid === id
        && hasCurrentGameSession()
        && dk.hasOnly(['playerId', 'gameSessionId', 'latitude', 'longitude', 'projectedAt', 'sourceLocationUpdatedAt', 'expiresAt', 'safetyStatus', 'projectionKind'])
        && dk.hasAll(['playerId', 'gameSessionId', 'latitude', 'longitude', 'projectedAt', 'sourceLocationUpdatedAt', 'expiresAt', 'safetyStatus', 'projectionKind'])
        && d.playerId === id
        && d.gameSessionId === get('game_config/current').data.gameSessionId
        && d.safetyStatus === 'EMERGENCY'
        && d.projectionKind === 'EMERGENCY'
        && existsAfter(`users/${id}`)
        && getAfter(`users/${id}`).data.status === 'EMERGENCY'
        && isNum(d.latitude) && d.latitude >= -90 && d.latitude <= 90
        && isNum(d.longitude) && d.longitude >= -180 && d.longitude <= 180
        && isTs(d.projectedAt) && d.projectedAt.toMillis() === nowMs
        && isTs(d.sourceLocationUpdatedAt) && d.sourceLocationUpdatedAt.toMillis() <= nowMs
        && isTs(d.expiresAt)
        && d.expiresAt.toMillis() > nowMs
        && d.expiresAt.toMillis() <= nowMs + 3 * 60_000;
    }

    // 5b. gameLogs/{logId}
    if (col === 'gameLogs' && id && !sub) {
      if (opKind === 'delete') return isAdmin();
      if (opKind !== 'create') return false;
      const d = afterData;
      const dk = wrapKeys(d);
      const validPayload = typeof id === 'string' && id.length > 0 && id.length <= 128 && !id.includes('/')
        && dk.hasOnly(['id', 'gameSessionId', 'timestamp', 'message', 'type', 'actorUid'])
        && dk.hasAll(['id', 'gameSessionId', 'timestamp', 'message', 'type', 'actorUid'])
        && d.id === id
        && typeof d.gameSessionId === 'string' && d.gameSessionId.length > 0 && d.gameSessionId.length <= 128 && !d.gameSessionId.includes('/')
        && ['CAPTURE', 'MISSION', 'SYSTEM', 'EMERGENCY'].includes(d.type)
        && typeof d.message === 'string' && d.message.length >= 1 && d.message.length <= 300
        && typeof d.actorUid === 'string' && d.actorUid.length >= 1 && d.actorUid.length <= 128
        && (isAdmin()
          ? (isTs(d.timestamp) || (isInt(d.timestamp) && d.timestamp >= 0))
          : (isTs(d.timestamp) && d.timestamp.toMillis() === nowMs && d.actorUid === auth.uid));
      if (!validPayload) return false;
      if (isAdmin()) return true;
      if (!isCurrentParticipant(auth.uid)) return false;
      const cfgBefore = get('game_config/current').data;
      if (d.gameSessionId !== cfgBefore.gameSessionId) return false;
      const cfgAfter = existsAfter('game_config/current') ? getAfter('game_config/current').data : null;
      const meBefore = get(`users/${auth.uid}`).data;
      const meAfter = existsAfter(`users/${auth.uid}`) ? getAfter(`users/${auth.uid}`).data : null;
      const linkedConfig = cfgAfter !== null
        && wrapKeys(cfgAfter).hasAny(['lastLogId'])
        && cfgAfter.lastLogId === id
        && (!wrapKeys(cfgBefore).hasAny(['lastLogId']) || cfgBefore.lastLogId !== id);
      const linkedZone = d.type === 'SYSTEM'
        && meAfter !== null
        && wrapKeys(meAfter).hasAny(['lastLogId', 'protectionZone'])
        && meAfter.lastLogId === id
        && (!wrapKeys(meBefore).hasAny(['lastLogId']) || meBefore.lastLogId !== id)
        && (!wrapKeys(meBefore).hasAny(['protectionZone'])
          ? meAfter.protectionZone !== 'NONE'
          : meAfter.protectionZone !== meBefore.protectionZone);
      return linkedConfig || linkedZone;
    }

    // 5c. teamStates/{team}/players/{uid}
    if (col === 'teamStates' && ['A', 'B'].includes(id) && sub === 'players' && subId) {
      if (opKind === 'delete') return isAdmin();
      const team = id;
      const uid = subId;
      const validSchema = data => {
        const dk = wrapKeys(data);
        return dk.hasOnly(['id', 'team', 'gameSessionId', 'lastStation', 'shinkansenStartTime', 'shinkansenSegmentCount', 'invincibleCards'])
          && dk.hasAll(['id', 'team', 'gameSessionId', 'shinkansenSegmentCount', 'invincibleCards'])
          && data.id === uid
          && data.team === team
          && typeof data.gameSessionId === 'string' && data.gameSessionId.length > 0 && !data.gameSessionId.includes('/')
          && isInt(data.shinkansenSegmentCount) && data.shinkansenSegmentCount >= 0 && data.shinkansenSegmentCount <= 100
          && isInt(data.invincibleCards) && data.invincibleCards >= 0 && data.invincibleCards <= 100
          && (!dk.hasAny(['lastStation']) || (typeof data.lastStation === 'string' && data.lastStation.length <= 250))
          && (!dk.hasAny(['shinkansenStartTime']) || data.shinkansenStartTime === null || (isInt(data.shinkansenStartTime) && data.shinkansenStartTime >= 0));
      };
      if (opKind === 'create') {
        if (isAdmin()) return validSchema(afterData);
        const d = afterData;
        return signedIn() && isPasswordUser() && !isAdmin() && auth.uid === uid
          && validSchema(d)
          && hasCurrentGameSession()
          && d.gameSessionId === get('game_config/current').data.gameSessionId
          && existsAfter(`users/${uid}`)
          && getAfter(`users/${uid}`).data.team === team
          && getAfter(`users/${uid}`).data.gameSessionId === d.gameSessionId
          && d.invincibleCards === 0
          && d.shinkansenSegmentCount === 0
          && (!wrapKeys(d).hasAny(['lastStation']) || d.lastStation === '')
          && (!wrapKeys(d).hasAny(['shinkansenStartTime']) || d.shinkansenStartTime === null);
      }
      if (opKind === 'update') {
        if (isAdmin()) return validSchema(afterData);
        const b = beforeData;
        const a = afterData;
        const diff = affectedKeysDiff(a, b);
        if (!signedIn() || !validSchema(a) || diff.size() === 0) return false;
        if (a.id !== b.id || a.team !== b.team || a.gameSessionId !== b.gameSessionId) return false;
        if (!hasCurrentGameSession() || !isCurrentParticipant(auth.uid)) return false;
        const cfg = get('game_config/current').data;
        if (a.gameSessionId !== cfg.gameSessionId) return false;
        const me = get(`users/${auth.uid}`).data;
        if (me.team !== team) return false;
        const isActivePhase = ['DAY1_ACTIVE', 'DAY2_ACTIVE', 'FINAL_MISSION'].includes(cfg.gameStatus);
        const myRole = team === 'A' ? cfg.teamARole : cfg.teamBRole;

        if (auth.uid === uid) {
          if (diff.hasOnly(['lastStation'])) {
            return me.status !== 'RETIRED' && cfg.gameStatus !== 'GAME_OVER'
              && wrapKeys(a).hasAny(['lastStation']) && typeof a.lastStation === 'string' && Buffer.byteLength(a.lastStation, 'utf8') <= 250;
          }
          if (diff.hasOnly(['shinkansenStartTime']) && a.shinkansenStartTime === null && existsAfter(`users/${uid}`)) {
            const uAfter = getAfter(`users/${uid}`).data;
            if ((me.status === 'ACTIVE' && isActivePhase && myRole === 'RUNNER'
              && isInt(b.shinkansenStartTime) && b.shinkansenStartTime > 0 && uAfter.status === 'WAITING')
              || (me.status !== 'RETIRED' && ['EMERGENCY', 'RETIRED'].includes(uAfter.status))) {
              return true;
            }
          }
          if (diff.hasAny(['shinkansenStartTime', 'shinkansenSegmentCount'])) {
            if (me.status !== 'ACTIVE' || !isActivePhase || myRole !== 'RUNNER') return false;
            if (diff.hasOnly(['shinkansenSegmentCount'])) {
              return isInt(b.shinkansenStartTime) && b.shinkansenStartTime > 0
                && a.shinkansenSegmentCount === b.shinkansenSegmentCount + 1;
            }
            if (diff.hasOnly(['shinkansenStartTime', 'shinkansenSegmentCount'])
              && (!diff.hasAny(['shinkansenSegmentCount']) || a.shinkansenSegmentCount === 0)) {
              return (((!wrapKeys(b).hasAny(['shinkansenStartTime']) || b.shinkansenStartTime === 0 || b.shinkansenStartTime === null)
                && isInt(a.shinkansenStartTime) && a.shinkansenStartTime >= nowMs - 60_000 && a.shinkansenStartTime <= nowMs + 60_000)
                || ((a.shinkansenStartTime === 0 || a.shinkansenStartTime === null)
                  && isInt(b.shinkansenStartTime) && b.shinkansenStartTime > 0
                  && nowMs <= b.shinkansenStartTime + 60_000 && b.shinkansenSegmentCount === 0));
            }
            return false;
          }
          if (diff.hasOnly(['invincibleCards']) && me.status === 'ACTIVE') {
            if (a.invincibleCards === b.invincibleCards - 1 && isActivePhase && myRole === 'RUNNER' && b.invincibleCards >= 1
              && (!wrapKeys(me).hasAny(['invincibleUntil']) || !isInt(me.invincibleUntil) || me.invincibleUntil <= nowMs)
              && existsAfter(`users/${uid}`)) {
              const uAfter = getAfter(`users/${uid}`).data;
              return isInt(uAfter.invincibleUntil) && uAfter.invincibleUntil >= nowMs + 1_740_000 && uAfter.invincibleUntil <= nowMs + 1_860_000;
            }
            if (a.invincibleCards === b.invincibleCards + 1 && isActivePhase && existsAfter(`users/${uid}`)) {
              const uAfter = getAfter(`users/${uid}`).data;
              if (wrapKeys(uAfter).hasAny(['lastCompletionId']) && typeof uAfter.lastCompletionId === 'string') {
                const compPath = `missionCompletions/${uAfter.lastCompletionId}`;
                if (!exists(compPath) && existsAfter(compPath)
                  && getAfter(compPath).data.completedBy === uid
                  && getAfter(compPath).data.team === team
                  && getAfter(compPath).data.gameSessionId === cfg.gameSessionId
                  && getAfter(compPath).data.luckyReward === true) {
                  return true;
                }
              }
            }
          } else {
            return false;
          }
        }

        // Capture reward update for teammate
        if (!diff.hasOnly(['invincibleCards']) || a.invincibleCards !== b.invincibleCards + 1) return false;
        if (!isActivePhase || cfg.victoryMode === 'SURVIVAL' || myRole !== 'ONI' || me.status !== 'ACTIVE') return false;
        if (!existsAfter('game_config/current')) return false;
        const cfgAfter = getAfter('game_config/current').data;
        if (cfgAfter.teamARole === cfg.teamARole || cfgAfter.teamBRole === cfg.teamBRole) return false;
        if (!wrapKeys(cfgAfter).hasAll(['lastCaptureTargetId', 'lastCaptureEventId'])) return false;
        const tPath = `users/${uid}`;
        return exists(tPath) && existsAfter(tPath)
          && get(tPath).data.team === team && get(tPath).data.gameSessionId === cfg.gameSessionId
          && !['EMERGENCY', 'RETIRED'].includes(get(tPath).data.status)
          && getAfter(tPath).data.status === 'ACTIVE';
      }
      return false;
    }

    // 6. users/{uid}
    if (col === 'users' && id && !sub) {
      if (opKind === 'delete') return isAdmin();
      if (opKind === 'create') {
        if (!isPasswordUser() || isAdmin() || auth.uid !== id || !hasCurrentGameSession()) return false;
        const cfg = get('game_config/current').data;
        if (cfg.registrationOpen !== true) return false;
        if (!['PRE_GAME', 'DAY1_ACTIVE', 'DAY1_PAUSED', 'DAY2_PAUSED'].includes(cfg.gameStatus)) return false;
        const d = afterData;
        const dk = wrapKeys(d);
        if (!dk.hasOnly(['id', 'name', 'role', 'team', 'color', 'score', 'status', 'gameSessionId'])) return false;
        if (!dk.hasAll(['id', 'name', 'role', 'team', 'color', 'score', 'status', 'gameSessionId'])) return false;
        if (!existsAfter(`playerRegistrations/${id}`)) return false;
        const reg = getAfter(`playerRegistrations/${id}`).data;
        if (reg.uid !== id || reg.gameSessionId !== d.gameSessionId) return false;
        return d.id === id
          && typeof d.name === 'string' && d.name.length > 0 && Buffer.byteLength(d.name, 'utf8') <= 80
          && d.role === 'RUNNER'
          && (d.team === 'A' || d.team === 'B')
          && d.color === (d.team === 'A' ? '#ef4444' : '#3b82f6')
          && d.status === 'ACTIVE'
          && isInt(d.score) && d.score === 0
          && d.gameSessionId === cfg.gameSessionId;
      }

      // update
      if (isAdmin() && hasNoCoordinates(afterData)) return true;

      const validSelf = () => {
        const b = beforeData;
        const a = afterData;
        const ak = wrapKeys(a);
        const bk = wrapKeys(b);
        const diff = affectedKeysDiff(a, b);
        const cfg = exists('game_config/current') ? get('game_config/current').data : {};
        const hasCfg = hasCurrentGameSession();
        const isActivePhase = hasCfg && ['DAY1_ACTIVE', 'DAY2_ACTIVE', 'FINAL_MISSION'].includes(cfg.gameStatus);
        const myRole = hasCfg ? (b.team === 'A' ? cfg.teamARole : cfg.teamBRole) : '';

        if (!isCurrentParticipant(id) || auth.uid !== id || !hasNoCoordinates(a) || diff.size() === 0
          || a.id !== b.id || a.name !== b.name || a.team !== b.team || a.role !== b.role
          || a.color !== b.color || a.gameSessionId !== b.gameSessionId) {
          return false;
        }
        if (!diff.hasOnly(['protectionZone', 'lastLogId', 'status', 'waitingUntil', 'invincibleUntil', 'score', 'lastCompletionId'])) {
          return false;
        }

        if (diff.hasAny(['score', 'lastCompletionId'])) {
          if (!diff.hasOnly(['score', 'lastCompletionId']) || !diff.hasAll(['score', 'lastCompletionId'])
            || !ak.hasAny(['lastCompletionId']) || typeof a.lastCompletionId !== 'string') return false;
          const compPath = `missionCompletions/${a.lastCompletionId}`;
          if (exists(compPath) || !existsAfter(compPath)) return false;
          const comp = getAfter(compPath).data;
          if (comp.completedBy !== id || comp.team !== b.team || comp.gameSessionId !== b.gameSessionId) return false;
          if (a.lastCompletionId !== `${b.team}_${b.gameSessionId}_${comp.missionId}`) return false;
          return isInt(b.score) && isInt(a.score) && a.score === b.score + comp.points && comp.points > 0 && comp.points <= 100;
        }

        if (diff.hasAny(['status', 'waitingUntil'])) {
          if (['EMERGENCY', 'RETIRED'].includes(a.status)) {
            return diff.hasOnly(['status', 'waitingUntil', 'invincibleUntil'])
              && ak.hasAny(['invincibleUntil']) && b.status !== 'RETIRED'
              && a.waitingUntil === 0 && a.invincibleUntil === 0 && hasCfg && b.gameSessionId === cfg.gameSessionId;
          }
          if (a.status === 'ACTIVE') {
            return diff.hasOnly(['status', 'waitingUntil']) && b.status === 'WAITING'
              && isInt(b.waitingUntil) && b.waitingUntil <= nowMs && a.waitingUntil === 0
              && isActivePhase && b.gameSessionId === cfg.gameSessionId;
          }
          if (a.status === 'WAITING') {
            const tsPath = `teamStates/${b.team}/players/${id}`;
            return diff.hasOnly(['status', 'waitingUntil']) && b.status === 'ACTIVE'
              && isActivePhase && myRole === 'RUNNER' && b.gameSessionId === cfg.gameSessionId
              && validPostShinkansenWaitingBound(cfg, a.waitingUntil)
              && exists(tsPath) && existsAfter(tsPath)
              && isInt(get(tsPath).data.shinkansenStartTime) && get(tsPath).data.shinkansenStartTime > 0
              && getAfter(tsPath).data.shinkansenStartTime === null;
          }
          return false;
        }

        if (diff.hasAny(['invincibleUntil'])) {
          const tsPath = `teamStates/${b.team}/players/${id}`;
          return diff.hasOnly(['invincibleUntil'])
            && isActivePhase && myRole === 'RUNNER' && b.status === 'ACTIVE'
            && (!bk.hasAny(['invincibleUntil']) || !isInt(b.invincibleUntil) || b.invincibleUntil <= nowMs)
            && isInt(a.invincibleUntil) && a.invincibleUntil >= nowMs + 1_740_000 && a.invincibleUntil <= nowMs + 1_860_000
            && exists(tsPath) && existsAfter(tsPath)
            && isInt(get(tsPath).data.invincibleCards) && get(tsPath).data.invincibleCards >= 1
            && getAfter(tsPath).data.invincibleCards === get(tsPath).data.invincibleCards - 1;
        }

        // protectionZone
        const logPath = `gameLogs/${a.lastLogId}`;
        return diff.hasOnly(['protectionZone', 'lastLogId']) && diff.hasAll(['protectionZone', 'lastLogId'])
          && b.status === 'ACTIVE' && isActivePhase && myRole === 'RUNNER'
          && ['NONE', 'GREEN_CAR', 'SAFE_ZONE'].includes(a.protectionZone)
          && (!bk.hasAny(['protectionZone']) ? a.protectionZone !== 'NONE' : a.protectionZone !== b.protectionZone)
          && typeof a.lastLogId === 'string' && a.lastLogId.length > 0 && a.lastLogId.length <= 128
          && (!bk.hasAny(['lastLogId']) || a.lastLogId !== b.lastLogId)
          && !exists(logPath) && existsAfter(logPath)
          && getAfter(logPath).data.actorUid === id
          && getAfter(logPath).data.gameSessionId === b.gameSessionId
          && getAfter(logPath).data.type === 'SYSTEM';
      };

      const validCaptureUser = () => {
        if (!signedIn() || !isCurrentParticipant(auth.uid) || !hasNoCoordinates(afterData)) return false;
        if (!exists('game_config/current') || !existsAfter('game_config/current')) return false;
        const b = beforeData;
        const a = afterData;
        const bk = wrapKeys(b);
        const diff = affectedKeysDiff(a, b);
        const curConfig = get('game_config/current').data;
        const afterConfig = getAfter('game_config/current').data;
        const me = get(`users/${auth.uid}`).data;
        const myRole = me.team === 'A' ? curConfig.teamARole : curConfig.teamBRole;
        const isSurvival = wrapKeys(curConfig).hasAny(['victoryMode']) && curConfig.victoryMode === 'SURVIVAL';

        if (a.id !== b.id || a.name !== b.name || a.team !== b.team || a.role !== b.role || a.score !== b.score
          || a.gameSessionId !== b.gameSessionId || a.gameSessionId !== curConfig.gameSessionId) return false;
        if (bk.hasAny(['color']) && a.color !== b.color) return false;
        if (!['DAY1_ACTIVE', 'DAY2_ACTIVE', 'FINAL_MISSION'].includes(curConfig.gameStatus)) return false;
        if (myRole !== 'ONI' || me.status !== 'ACTIVE') return false;
        if (!isSurvival ? afterConfig.teamARole === curConfig.teamARole : afterConfig.teamARole !== curConfig.teamARole) return false;
        if (b.status === 'EMERGENCY' || b.status === 'RETIRED') return false;
        if (!wrapKeys(afterConfig).hasAll(['lastCaptureTargetId', 'lastCaptureEventId'])) return false;
        if (wrapKeys(curConfig).hasAny(['lastCaptureEventId']) && afterConfig.lastCaptureEventId === curConfig.lastCaptureEventId) return false;

        if (isSurvival
          && b.team !== me.team
          && afterConfig.lastCaptureTargetId === id
          && ((me.team === 'A' && afterConfig.teamAScore === curConfig.teamAScore + 50 && afterConfig.teamBScore === curConfig.teamBScore)
            || (me.team === 'B' && afterConfig.teamBScore === curConfig.teamBScore + 50 && afterConfig.teamAScore === curConfig.teamAScore))
          && b.status === 'ACTIVE'
          && (!bk.hasAny(['invincibleUntil']) || !isInt(b.invincibleUntil) || b.invincibleUntil <= nowMs)
          && (!bk.hasAny(['protectionZone']) || b.protectionZone === 'NONE')
          && diff.hasOnly(['status', 'waitingUntil', 'invincibleUntil'])
          && a.status === 'CAPTURED' && a.waitingUntil === 0 && a.invincibleUntil === 0) {
          return true;
        }
        if (!isSurvival && b.team !== me.team
          && diff.hasOnly(['status', 'waitingUntil', 'invincibleUntil'])
          && a.status === 'WAITING'
          && validCaptureWaitingBound(curConfig, a.waitingUntil)
          && a.invincibleUntil === 0) {
          return true;
        }
        if (!isSurvival && b.team === me.team
          && diff.hasOnly(['status', 'waitingUntil'])
          && a.status === 'ACTIVE'
          && a.waitingUntil === 0) {
          return true;
        }
        return false;
      };

      return validSelf() || validCaptureUser();
    }

    // 7. missions/{missionId}
    if (col === 'missions' && id && !sub) {
      return isAdmin();
    }

    // 8. missionCompletions/{completionId}
    if (col === 'missionCompletions' && id && !sub) {
      if (opKind !== 'create') return isAdmin();
      if (isAdmin()) return true;
      if (!signedIn() || !isCurrentParticipant(auth.uid) || !hasCurrentGameSession()) return false;
      const data = afterData;
      const dk = wrapKeys(data);
      const config = get('game_config/current').data;
      const ck = wrapKeys(config);
      const user = get(`users/${auth.uid}`).data;
      const missionPath = `missions/${data.missionId}`;
      if (!exists(missionPath)) return false;
      const mission = get(missionPath).data;
      const mk = wrapKeys(mission);
      if (!dk.hasOnly(['gameSessionId', 'missionId', 'team', 'completedBy', 'points', 'luckyReward', 'isFinalMission', 'completedAt'])) return false;
      if (!dk.hasAll(['gameSessionId', 'missionId', 'team', 'completedBy', 'points', 'isFinalMission', 'completedAt'])) return false;
      if (data.completedBy !== auth.uid || data.gameSessionId !== config.gameSessionId
        || data.team !== user.team || user.status !== 'ACTIVE') return false;
      if (mk.hasAny(['isFinalMission']) && mission.isFinalMission !== data.isFinalMission) return false;
      if (!isInt(data.points) || data.points <= 0 || data.points > 100 || data.points !== mission.points || typeof data.isFinalMission !== 'boolean') return false;
      if (!['DAY1_ACTIVE', 'DAY2_ACTIVE', 'FINAL_MISSION'].includes(config.gameStatus)) return false;

      const finalOk = data.isFinalMission === true
        && config.gameStatus === 'FINAL_MISSION'
        && config.isFinalMissionActive === true
        && ck.hasAny(['activeFinalMissionId'])
        && config.activeFinalMissionId === data.missionId;
      const normalOk = data.isFinalMission === false
        && ['DAY1_ACTIVE', 'DAY2_ACTIVE'].includes(config.gameStatus)
        && ((data.team === 'A'
            && ck.hasAny(['activeMissionA'])
            && typeof config.activeMissionA === 'string'
            && config.activeMissionA === data.missionId)
          || (data.team === 'B'
            && ck.hasAny(['activeMissionB'])
            && typeof config.activeMissionB === 'string'
            && config.activeMissionB === data.missionId));
      if (!finalOk && !normalOk) return false;
      if (dk.hasAny(['luckyReward']) && typeof data.luckyReward !== 'boolean') return false;
      if (!isTs(data.completedAt) || data.completedAt.toMillis() !== nowMs) return false;
      if (id !== `${data.team}_${data.gameSessionId}_${data.missionId}`) return false;
      if (!existsAfter('game_config/current') || !existsAfter(`users/${auth.uid}`)) return false;
      const cfgAfter = getAfter('game_config/current').data;
      const userAfter = getAfter(`users/${auth.uid}`).data;
      if (userAfter.lastCompletionId !== id) return false;
      const scoreOk = data.team === 'A'
        ? (cfgAfter.teamAScore === config.teamAScore + data.points && cfgAfter.teamBScore === config.teamBScore)
        : (cfgAfter.teamBScore === config.teamBScore + data.points && cfgAfter.teamAScore === config.teamAScore);
      if (!scoreOk) return false;
      if (!wrapKeys(cfgAfter).hasAny(['lastLogId']) || typeof cfgAfter.lastLogId !== 'string' || cfgAfter.lastLogId.length === 0) return false;
      const logPath = `gameLogs/${cfgAfter.lastLogId}`;
      return !exists(logPath) && existsAfter(logPath)
        && getAfter(logPath).data.type === 'MISSION'
        && getAfter(logPath).data.actorUid === auth.uid
        && getAfter(logPath).data.gameSessionId === config.gameSessionId;
    }

    // 9. game_config/{configId}
    if (col === 'game_config' && id && !sub) {
      if (opKind === 'create' || opKind === 'delete') return isAdmin();
      const cfgForbidden = wrapKeys(afterData).hasAny(['currentJoinCode', 'logs']);
      if (cfgForbidden) return false;
      if (isAdmin()) return id === 'current';

      if (!signedIn() || id !== 'current' || !isCurrentParticipant(auth.uid) || !hasCurrentGameSession()) return false;
      const currentData = beforeData;
      const newData = afterData;
      const diff = affectedKeysDiff(newData, currentData);
      if (newData.gameSessionId !== currentData.gameSessionId
        || newData.sessionStartedAt !== currentData.sessionStartedAt
        || newData.sessionSchemaVersion !== currentData.sessionSchemaVersion
        || newData.gameStatus !== currentData.gameStatus
        || newData.day !== currentData.day
        || newData.missionMode !== currentData.missionMode
        || newData.isGameOver !== currentData.isGameOver) {
        return false;
      }

      const validLinkedLog = expectedType => {
        if (!wrapKeys(newData).hasAny(['lastLogId']) || typeof newData.lastLogId !== 'string' || newData.lastLogId.length === 0) return false;
        if (wrapKeys(currentData).hasAny(['lastLogId']) && newData.lastLogId === currentData.lastLogId) return false;
        const logPath = `gameLogs/${newData.lastLogId}`;
        return !exists(logPath) && existsAfter(logPath)
          && getAfter(logPath).data.type === expectedType
          && getAfter(logPath).data.actorUid === auth.uid
          && getAfter(logPath).data.gameSessionId === currentData.gameSessionId;
      };

      if (diff.hasOnly(['lastLogId']) && diff.size() === 1) {
        const mePath = `users/${auth.uid}`;
        if (!exists(mePath) || !existsAfter(mePath)) return false;
        if (!wrapKeys(newData).hasAny(['lastLogId']) || typeof newData.lastLogId !== 'string' || newData.lastLogId.length === 0) return false;
        const logPath = `gameLogs/${newData.lastLogId}`;
        if (exists(logPath) || !existsAfter(logPath)) return false;
        const logData = getAfter(logPath).data;
        if (logData.actorUid !== auth.uid || logData.gameSessionId !== currentData.gameSessionId) return false;
        const meBefore = get(mePath).data;
        const meAfter = getAfter(mePath).data;
        const prevInv = isInt(meBefore.invincibleUntil) ? meBefore.invincibleUntil : 0;
        const safetyChange = logData.type === 'EMERGENCY'
          && meBefore.status !== meAfter.status && ['EMERGENCY', 'RETIRED'].includes(meAfter.status);
        const gameplayChange = logData.type === 'SYSTEM'
          && ((meBefore.status !== meAfter.status && ['ACTIVE', 'WAITING'].includes(meAfter.status))
            || (isInt(meAfter.invincibleUntil) && meAfter.invincibleUntil > nowMs && meAfter.invincibleUntil > prevInv));
        return (safetyChange || gameplayChange)
          && newData.teamARole === currentData.teamARole
          && newData.teamBRole === currentData.teamBRole
          && newData.teamAScore === currentData.teamAScore
          && newData.teamBScore === currentData.teamBScore
          && (!wrapKeys(currentData).hasAny(['nextRevealTime']) || newData.nextRevealTime === currentData.nextRevealTime);
      }

      if (diff.hasAny(['teamARole', 'teamBRole', 'lastCaptureTargetId', 'lastCaptureEventId'])) {
        const mePath = `users/${auth.uid}`;
        const targetPath = `users/${newData.lastCaptureTargetId}`;
        const isSurvival = wrapKeys(currentData).hasAny(['victoryMode']) && currentData.victoryMode === 'SURVIVAL';
        if (!exists(mePath)) return false;
        const me = get(mePath).data;
        if (!['DAY1_ACTIVE', 'DAY2_ACTIVE', 'FINAL_MISSION'].includes(currentData.gameStatus)) return false;
        if ((me.team === 'A' ? currentData.teamARole : currentData.teamBRole) !== 'ONI') return false;
        if (me.status !== 'ACTIVE') return false;
        if (!diff.hasOnly(['teamARole', 'teamBRole', 'teamAScore', 'teamBScore', 'nextRevealTime', 'lastCaptureTargetId', 'lastCaptureEventId', 'lastLogId'])) return false;
        if (typeof newData.lastCaptureEventId !== 'string' || newData.lastCaptureEventId.length === 0) return false;
        if (wrapKeys(currentData).hasAny(['lastCaptureEventId']) && newData.lastCaptureEventId === currentData.lastCaptureEventId) return false;

        if (!isSurvival) {
          if (!validCaptureWaitingBound(currentData, newData.nextRevealTime)) return false;
        } else if (!wrapKeys(currentData).hasAny(['nextRevealTime'])) {
          if (wrapKeys(newData).hasAny(['nextRevealTime']) && !isInt(newData.nextRevealTime)) return false;
        } else if (newData.nextRevealTime !== currentData.nextRevealTime) {
          return false;
        }

        if (wrapKeys(currentData).hasAny(['startTime']) && isInt(currentData.startTime) && nowMs < currentData.startTime + 1_800_000) {
          return false;
        }
        if (typeof newData.lastCaptureTargetId !== 'string' || !exists(targetPath) || !existsAfter(targetPath)) return false;
        const tBefore = get(targetPath).data;
        const tAfter = getAfter(targetPath).data;
        if (tBefore.gameSessionId !== currentData.gameSessionId
          || (tBefore.team !== 'A' && tBefore.team !== 'B')
          || tBefore.team === me.team
          || tBefore.status !== 'ACTIVE') return false;
        if (wrapKeys(tBefore).hasAny(['invincibleUntil']) && isInt(tBefore.invincibleUntil) && tBefore.invincibleUntil > nowMs) return false;
        if (wrapKeys(tBefore).hasAny(['protectionZone']) && tBefore.protectionZone !== 'NONE') return false;

        if (isSurvival) {
          if (tAfter.status !== 'CAPTURED' || tAfter.waitingUntil !== 0
            || newData.teamARole !== currentData.teamARole || newData.teamBRole !== currentData.teamBRole) return false;
          const scoreOk = me.team === 'A'
            ? (newData.teamAScore === currentData.teamAScore + 50 && newData.teamBScore === currentData.teamBScore)
            : (newData.teamBScore === currentData.teamBScore + 50 && newData.teamAScore === currentData.teamAScore);
          if (!scoreOk) return false;
        } else {
          if (tAfter.status !== 'WAITING' || !validCaptureWaitingBound(currentData, tAfter.waitingUntil)) return false;
          const swapOk = me.team === 'A'
            ? (currentData.teamARole === 'ONI' && newData.teamARole === 'RUNNER' && newData.teamBRole === 'ONI'
              && newData.teamAScore === currentData.teamAScore + 50 && newData.teamBScore === currentData.teamBScore)
            : (currentData.teamBRole === 'ONI' && newData.teamBRole === 'RUNNER' && newData.teamARole === 'ONI'
              && newData.teamBScore === currentData.teamBScore + 50 && newData.teamAScore === currentData.teamAScore);
          if (!swapOk) return false;
        }
        return validLinkedLog('CAPTURE');
      }

      if (diff.hasAny(['teamAScore', 'teamBScore'])) {
        const mePath = `users/${auth.uid}`;
        if (!existsAfter(mePath)) return false;
        const meAfter = getAfter(mePath).data;
        if (!wrapKeys(meAfter).hasAny(['lastCompletionId']) || typeof meAfter.lastCompletionId !== 'string') return false;
        const compPath = `missionCompletions/${meAfter.lastCompletionId}`;
        if (exists(compPath) || !existsAfter(compPath)) return false;
        const comp = getAfter(compPath).data;
        if (comp.completedBy !== auth.uid || comp.team !== meAfter.team || comp.gameSessionId !== currentData.gameSessionId) return false;
        if (comp.points <= 0 || comp.points > 100) return false;
        if (newData.teamARole !== currentData.teamARole || newData.teamBRole !== currentData.teamBRole) return false;
        if (wrapKeys(currentData).hasAny(['nextRevealTime']) && newData.nextRevealTime !== currentData.nextRevealTime) return false;
        if (!validLinkedLog('MISSION')) return false;
        if (meAfter.team === 'A') {
          return diff.hasOnly(['teamAScore', 'lastLogId'])
            && newData.teamAScore === currentData.teamAScore + comp.points
            && newData.teamBScore === currentData.teamBScore;
        }
        return diff.hasOnly(['teamBScore', 'lastLogId'])
          && newData.teamBScore === currentData.teamBScore + comp.points
          && newData.teamAScore === currentData.teamAScore;
      }

      return false;
    }

    return false;
  }

  getDoc(path, auth) {
    if (!this._evalRead(path, auth, this.docs)) {
      throw new RulePermissionError(`PERMISSION_DENIED on get(${path})`, { path, uid: auth?.uid ?? null });
    }
    return this.rawGet(path);
  }

  listCollection(collectionName, auth, predicate = null) {
    if (!this._evalList(collectionName, auth)) {
      throw new RulePermissionError(`PERMISSION_DENIED on list(${collectionName})`, { collectionName, uid: auth?.uid ?? null });
    }
    const prefix = `${collectionName}/`;
    const results = [];
    for (const [k, v] of this.docs.entries()) {
      if (k.startsWith(prefix) && !k.slice(prefix.length).includes('/')) {
        const doc = { id: k.slice(prefix.length), data: deepClone(v) };
        if (!predicate || predicate(doc)) results.push(doc);
      }
    }
    return results;
  }

  commitBatch(ops, auth) {
    if (ops.length > 500) {
      throw new Error(`FIRESTORE_LIMIT_EXCEEDED: batch/transaction writes ${ops.length} > 500`);
    }
    const beforeMap = new Map();
    for (const [k, v] of this.docs.entries()) beforeMap.set(k, deepClone(v));

    const afterMap = new Map();
    for (const [k, v] of this.docs.entries()) afterMap.set(k, deepClone(v));

    for (const op of ops) {
      const prev = afterMap.get(op.path) ?? null;
      if (op.type === 'update' && prev === null) {
        throw new Error(`NOT_FOUND: update target ${op.path} does not exist`);
      }
      const next = resolveMaterializedDoc(prev, op, this.serverNowMs);
      if (next === null) afterMap.delete(op.path);
      else afterMap.set(op.path, next);
    }

    for (const op of ops) {
      const allowed = this._evalWrite(op, beforeMap, afterMap, auth);
      if (!allowed) {
        throw new RulePermissionError(`PERMISSION_DENIED on ${op.type}(${op.path})`, {
          op: op.type,
          path: op.path,
          uid: auth?.uid ?? null,
          serverNowMs: this.serverNowMs,
        });
      }
    }

    this.docs = afterMap;
    return { writeCount: ops.length };
  }
}

export function createActiveParticipantDb(overrides = {}) {
  const db = new SimulatedFirestore(overrides.serverNowMs ?? 1_750_000_000_000);
  const sessionId = overrides.gameSessionId ?? '11111111-1111-4111-8111-111111111111';
  const joinCode = overrides.joinCode ?? 'valid_join_code_0001';
  db.seed('admins/admin-1', {
    role: 'admin',
    createdAt: FsTimestamp.fromMillis(db.serverNowMs - 10_000),
  });
  db.seed(`joinCodes/${joinCode}`, {
    code: joinCode,
    gameSessionId: sessionId,
    active: true,
    createdAt: db.serverNowMs - 10_000,
  });
  db.seed('admin_config/invite', {
    currentJoinCode: joinCode,
    gameSessionId: sessionId,
    updatedAt: db.serverNowMs - 10_000,
  });
  db.seed('game_config/current', {
    gameSessionId: sessionId,
    sessionStartedAt: db.serverNowMs - 3_600_000,
    sessionSchemaVersion: 2,
    registrationOpen: true,
    gameStatus: 'DAY1_ACTIVE',
    day: 1,
    missionMode: 'DIFFERENT',
    isGameOver: false,
    isFinalMissionActive: false,
    finalMissionEndTime: 0,
    victoryMode: 'SURVIVAL',
    teamARole: 'RUNNER',
    teamBRole: 'ONI',
    teamAScore: 0,
    teamBScore: 0,
    startTime: db.serverNowMs - 3_600_000,
    nextRevealTime: db.serverNowMs + 1_800_000,
    captureWaitMinutes: 30,
    postShinkansenWaitMinutes: 60,
    periodicRevealIntervalMinutes: 30,
    periodicRevealDurationMinutes: 5,
    missionPenaltyRevealMinutes: 60,
    shinkansenMaxMinutes: 150,
    shinkansenMaxSegments: 0,
    ...overrides.config,
  });
  return { db, sessionId, joinCode };
}
