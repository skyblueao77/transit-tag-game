import type { GameStatus } from '../game/types';

export interface Coordinates {
  latitude: number;
  longitude: number;
}

export type ExposedRevealScope = 'GLOBAL' | 'TEAM_A' | 'TEAM_B' | 'PENALTY';

export interface ExposedLocationSnapshot extends Coordinates {
  gameSessionId: string;
  capturedAt: number;
  expiresAt: number;
  revealScope?: ExposedRevealScope;
}

export interface PrivateLocationStore {
  save(playerId: string, location: Coordinates, expectedSessionId: string): Promise<void>;
}

export interface ExposedLocationStore {
  saveSnapshot(playerId: string, snapshot: ExposedLocationSnapshot): Promise<void>;
  deleteSnapshot?: (playerId: string) => Promise<void>;
}

export interface UpdatePrivateLocationInput extends Coordinates {
  playerId: string;
  expectedSessionId: string;
}

export interface ExposeLocationInput {
  playerId: string;
  privateLocation: (Coordinates & { gameSessionId?: string }) | null | undefined;
  expectedSessionId: string;
  phase: GameStatus;
  now: number;
  duration: number;
  revealScope?: ExposedRevealScope;
}

export type LocationUseCaseFailureReason =
  | 'INVALID_COORDINATES'
  | 'REVEAL_NOT_ALLOWED'
  | 'PRIVATE_LOCATION_MISSING'
  | 'PERSISTENCE_ERROR';

export interface LocationUseCaseFailure {
  ok: false;
  reason: LocationUseCaseFailureReason;
}

export interface UpdatePrivateLocationSuccess {
  ok: true;
}

export interface ExposeLocationSuccess {
  ok: true;
  snapshot: ExposedLocationSnapshot;
}

export type UpdatePrivateLocationResult =
  | UpdatePrivateLocationSuccess
  | LocationUseCaseFailure;

export type ExposeLocationResult = ExposeLocationSuccess | LocationUseCaseFailure;
