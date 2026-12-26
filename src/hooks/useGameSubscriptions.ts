import { type Dispatch, type SetStateAction, useState, useEffect, useMemo, useRef } from 'react';
import type { GameConfig, User, Mission, PrivateLocation, ExposedLocation, TeamPlayerState } from '../../types';
import { INITIAL_GAME_CONFIG } from '../../constants';
import { canRevealLocation, hasActiveRevealWindow, isActiveUntil, resolvePeriodicRevealWindow } from '../game';
import { getServerNowMs } from '../infrastructure/firebase/serverClock';
import { mergeUsersWithTeamStates } from '../infrastructure/firebase/snapshotMappers';
import {
  createExposedLocationsSubscriber,
  type ExposedLocationsSubscriber,
  fetchPrivateLocation,
  subscribeGameConfig,
  subscribeMissions,
  subscribePlayers,
  subscribeTeamStates,
} from '../infrastructure/firebase/subscriptions';

export interface UseGameSubscriptionsResult {
  allUsers: User[];
  teamStates: Record<string, TeamPlayerState>;
  missions: Mission[];
  gameConfig: GameConfig;
  privateLocation: PrivateLocation | null;
  exposedLocations: Record<string, ExposedLocation>;
  setGameConfig: Dispatch<SetStateAction<GameConfig>>;
  setPrivateLocation: Dispatch<SetStateAction<PrivateLocation | null>>;
}

export interface UseGameSubscriptionsViewerOptions {
  isAdmin?: boolean;
  viewerTeam?: string;
  viewerGameSessionId?: string;
}

export function useGameSubscriptions(
  authUserId: string | null,
  onBroadcast?: (message: string) => void,
  onConfigError?: (error: Error) => void,
  canSubscribeParticipants: boolean = Boolean(authUserId),
  onSubscriptionError?: (source: 'players' | 'missions' | 'exposedLocations', error: Error) => void,
  canSubscribeConfig: boolean = Boolean(authUserId),
  viewerOptions?: UseGameSubscriptionsViewerOptions,
): UseGameSubscriptionsResult {
  const [rawUsers, setRawUsers] = useState<User[]>([]);
  const [teamStatesA, setTeamStatesA] = useState<Record<string, TeamPlayerState>>({});
  const [teamStatesB, setTeamStatesB] = useState<Record<string, TeamPlayerState>>({});
  const [missions, setMissions] = useState<Mission[]>([]);
  const [gameConfig, setGameConfig] = useState<GameConfig>(INITIAL_GAME_CONFIG);
  const [privateLocation, setPrivateLocation] = useState<PrivateLocation | null>(null);
  const [exposedLocations, setExposedLocations] = useState<Record<string, ExposedLocation>>({});
  const [exposeWindowNowMs, setExposeWindowNowMs] = useState<number>(() => getServerNowMs());
  const lastBroadcastTimeRef = useRef<number | null>(null);
  const exposedSubscriberRef = useRef<ExposedLocationsSubscriber | null>(null);

  const isAdminViewer = Boolean(viewerOptions?.isAdmin);
  const viewerTeam = viewerOptions?.viewerTeam === 'A' || viewerOptions?.viewerTeam === 'B'
    ? viewerOptions.viewerTeam
    : undefined;
  const effectiveSessionId = gameConfig.gameSessionId ?? viewerOptions?.viewerGameSessionId;

  const teamStates = useMemo(
    () => ({ ...teamStatesA, ...teamStatesB }),
    [teamStatesA, teamStatesB],
  );

  const allUsers = useMemo(() => {
    const scoped = gameConfig.gameSessionId
      ? rawUsers.filter(user => user.gameSessionId === gameConfig.gameSessionId)
      : rawUsers;
    return mergeUsersWithTeamStates(scoped, teamStates);
  }, [rawUsers, gameConfig.gameSessionId, teamStates]);

  const exposeWindowNowMsRef = useRef<number>(exposeWindowNowMs);
  exposeWindowNowMsRef.current = exposeWindowNowMs;

  const isGlobalRevealActive = useMemo(
    () => isActiveUntil(gameConfig.locationRevealUntil, exposeWindowNowMs)
      || resolvePeriodicRevealWindow({
        phase: gameConfig.gameStatus,
        now: exposeWindowNowMs,
        startTime: gameConfig.startTime,
        intervalMinutes: gameConfig.periodicRevealIntervalMinutes,
        durationMinutes: gameConfig.periodicRevealDurationMinutes,
      }).isActive,
    [
      gameConfig.gameStatus,
      gameConfig.locationRevealUntil,
      gameConfig.startTime,
      gameConfig.periodicRevealIntervalMinutes,
      gameConfig.periodicRevealDurationMinutes,
      exposeWindowNowMs,
    ],
  );
  const isTeamARevealActive = isActiveUntil(gameConfig.teamARevealUntil, exposeWindowNowMs);
  const isTeamBRevealActive = isActiveUntil(gameConfig.teamBRevealUntil, exposeWindowNowMs);

  const exposedPlayerIds = useMemo(
    () => allUsers
      .filter(
        user => (user.team === 'A' || user.team === 'B')
          && user.status !== 'EMERGENCY'
          && user.status !== 'RETIRED'
          && (
            user.id === authUserId
            || isGlobalRevealActive
            || (user.team === 'A' && isTeamARevealActive)
            || (user.team === 'B' && isTeamBRevealActive)
            || isActiveUntil(user.penaltyRevealUntil, exposeWindowNowMs)
          ),
      )
      .map(user => user.id)
      .sort(),
    [allUsers, authUserId, isGlobalRevealActive, isTeamARevealActive, isTeamBRevealActive, exposeWindowNowMs],
  );
  const exposedPlayerIdsKey = useMemo(() => exposedPlayerIds.join(','), [exposedPlayerIds]);
  const exposedPlayerIdsRef = useRef<string[]>([]);
  exposedPlayerIdsRef.current = exposedPlayerIds;

  useEffect(() => {
    void exposeWindowNowMs;
    if (!authUserId || !canSubscribeParticipants || !canRevealLocation(gameConfig.gameStatus)) {
      return;
    }
    const now = getServerNowMs();
    const candidates: number[] = [];
    if (gameConfig.startTime) {
      const periodic = resolvePeriodicRevealWindow({
        phase: gameConfig.gameStatus,
        now,
        startTime: gameConfig.startTime,
        intervalMinutes: gameConfig.periodicRevealIntervalMinutes,
        durationMinutes: gameConfig.periodicRevealDurationMinutes,
      });
      if (periodic.isActive && periodic.activeUntil !== undefined) {
        candidates.push(Math.min(60_000, Math.max(250, periodic.activeUntil - now + 250)));
      } else if (periodic.nextWindowStart !== undefined) {
        candidates.push(Math.min(60_000, Math.max(250, periodic.nextWindowStart - now + 250)));
      }
    }
    const deadlines: Array<number | undefined> = [
      gameConfig.locationRevealUntil,
      gameConfig.teamARevealUntil,
      gameConfig.teamBRevealUntil,
      ...allUsers.map(u => u.penaltyRevealUntil),
    ];
    for (const deadline of deadlines) {
      if (typeof deadline === 'number' && deadline > now) {
        candidates.push(Math.min(60_000, Math.max(250, deadline - now + 250)));
      }
    }
    if (candidates.length === 0) {
      return;
    }
    const nextDelayMs = Math.min(...candidates);
    const timer = window.setTimeout(() => {
      setExposeWindowNowMs(getServerNowMs());
    }, nextDelayMs);
    return () => window.clearTimeout(timer);
  }, [
    authUserId,
    canSubscribeParticipants,
    gameConfig.gameStatus,
    gameConfig.startTime,
    gameConfig.periodicRevealIntervalMinutes,
    gameConfig.periodicRevealDurationMinutes,
    gameConfig.locationRevealUntil,
    gameConfig.teamARevealUntil,
    gameConfig.teamBRevealUntil,
    allUsers,
    exposeWindowNowMs,
  ]);

  const isExposeWindowActive = useMemo(
    () => Boolean(authUserId && canSubscribeParticipants) && hasActiveRevealWindow({
      phase: gameConfig.gameStatus,
      locationRevealUntil: gameConfig.locationRevealUntil,
      teamARevealUntil: gameConfig.teamARevealUntil,
      teamBRevealUntil: gameConfig.teamBRevealUntil,
      startTime: gameConfig.startTime,
      periodicRevealIntervalMinutes: gameConfig.periodicRevealIntervalMinutes,
      periodicRevealDurationMinutes: gameConfig.periodicRevealDurationMinutes,
      players: allUsers,
    }, exposeWindowNowMs),
    [
      authUserId,
      canSubscribeParticipants,
      gameConfig.gameStatus,
      gameConfig.locationRevealUntil,
      gameConfig.teamARevealUntil,
      gameConfig.teamBRevealUntil,
      gameConfig.startTime,
      gameConfig.periodicRevealIntervalMinutes,
      gameConfig.periodicRevealDurationMinutes,
      allUsers,
      exposeWindowNowMs,
    ],
  );

  useEffect(() => {
    if (!authUserId || !canSubscribeParticipants || (!isAdminViewer && !effectiveSessionId)) {
      setRawUsers([]);
      return;
    }
    return subscribePlayers(
      setRawUsers,
      error => {
        console.error('Error fetching users data:', error);
        onSubscriptionError?.('players', error);
      },
      { isAdmin: isAdminViewer, gameSessionId: effectiveSessionId },
    );
  }, [authUserId, canSubscribeParticipants, isAdminViewer, effectiveSessionId, onSubscriptionError]);

  useEffect(() => {
    const canSubTeamA = Boolean(
      authUserId
      && canSubscribeParticipants
      && (isAdminViewer || (viewerTeam === 'A' && Boolean(effectiveSessionId))),
    );
    if (!canSubTeamA) {
      setTeamStatesA({});
      return;
    }
    return subscribeTeamStates(
      'A',
      setTeamStatesA,
      error => {
        console.error('Error fetching Team A states:', error);
      },
      { isAdmin: isAdminViewer, gameSessionId: effectiveSessionId },
    );
  }, [authUserId, canSubscribeParticipants, isAdminViewer, viewerTeam, effectiveSessionId]);

  useEffect(() => {
    const canSubTeamB = Boolean(
      authUserId
      && canSubscribeParticipants
      && (isAdminViewer || (viewerTeam === 'B' && Boolean(effectiveSessionId))),
    );
    if (!canSubTeamB) {
      setTeamStatesB({});
      return;
    }
    return subscribeTeamStates(
      'B',
      setTeamStatesB,
      error => {
        console.error('Error fetching Team B states:', error);
      },
      { isAdmin: isAdminViewer, gameSessionId: effectiveSessionId },
    );
  }, [authUserId, canSubscribeParticipants, isAdminViewer, viewerTeam, effectiveSessionId]);

  useEffect(() => {
    if (!authUserId || !gameConfig.gameSessionId) {
      setPrivateLocation(null);
      return;
    }
    let cancelled = false;
    void fetchPrivateLocation(authUserId, gameConfig.gameSessionId)
      .then(location => {
        if (!cancelled) {
          setPrivateLocation(location);
        }
      })
      .catch(error => {
        console.error('Error fetching private location:', error);
        if (!cancelled) {
          setPrivateLocation(null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [authUserId, gameConfig.gameSessionId]);

  useEffect(() => {
    if (!authUserId || !canSubscribeParticipants || !isExposeWindowActive) {
      setExposedLocations({});
      exposedSubscriberRef.current = null;
      return;
    }
    const subscriber = createExposedLocationsSubscriber(
      gameConfig.gameSessionId ?? '',
      setExposedLocations,
      error => {
        console.error('Error fetching exposed locations:', error);
        onSubscriptionError?.('exposedLocations', error);
      },
    );
    exposedSubscriberRef.current = subscriber;
    subscriber.setPlayerIds(exposedPlayerIdsRef.current);
    return () => {
      if (exposedSubscriberRef.current === subscriber) {
        exposedSubscriberRef.current = null;
      }
      subscriber.dispose();
    };
  }, [authUserId, canSubscribeParticipants, gameConfig.gameSessionId, isExposeWindowActive, onSubscriptionError]);

  useEffect(() => {
    if (!authUserId || !canSubscribeParticipants || !isExposeWindowActive) return;
    if (exposedPlayerIdsKey === '') {
      exposedSubscriberRef.current?.setPlayerIds([]);
      return;
    }
    exposedSubscriberRef.current?.setPlayerIds(exposedPlayerIdsRef.current);
  }, [authUserId, canSubscribeParticipants, isExposeWindowActive, exposedPlayerIdsKey]);

  useEffect(() => {
    if (!authUserId || !canSubscribeParticipants) {
      setMissions([]);
      return;
    }
    return subscribeMissions(
      setMissions,
      error => {
        console.error('Error fetching missions data:', error);
        onSubscriptionError?.('missions', error);
      },
    );
  }, [authUserId, canSubscribeParticipants, onSubscriptionError]);

  useEffect(() => {
    if (!authUserId || !canSubscribeConfig) {
      setGameConfig(INITIAL_GAME_CONFIG);
      lastBroadcastTimeRef.current = null;
      return;
    }
    return subscribeGameConfig(
      INITIAL_GAME_CONFIG,
      config => {
        setGameConfig(config);
        const broadcastTs = config.broadcastTime ?? 0;
        if (lastBroadcastTimeRef.current === null) {
          lastBroadcastTimeRef.current = broadcastTs;
          return;
        }
        if (config.broadcastMessage && broadcastTs > lastBroadcastTimeRef.current) {
          lastBroadcastTimeRef.current = broadcastTs;
          onBroadcast?.(config.broadcastMessage);
        }
      },
      error => {
        console.error('Error fetching game config data:', error);
        onConfigError?.(error as Error);
      },
    );
  }, [authUserId, canSubscribeConfig, onBroadcast, onConfigError]);

  return {
    allUsers,
    teamStates,
    missions,
    gameConfig,
    privateLocation,
    exposedLocations,
    setGameConfig,
    setPrivateLocation,
  };
}

export default useGameSubscriptions;
