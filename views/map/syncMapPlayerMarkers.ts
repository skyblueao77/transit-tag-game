import type LType from 'leaflet';
import {
  isActiveUntil,
  remainingSeconds,
  resolveLocationVisibility,
} from '../../src/game';
import L from '../../src/lib/leafletSetup';
import type { ExposedLocation, GameConfig, PrivateLocation, User } from '../../types';
import { createPlayerMapPopup, type PlayerMapPopupVariant } from '../playerMapPopup';

interface SyncMapPlayerMarkersParams {
  map: LType.Map;
  markers: Record<string, LType.CircleMarker>;
  users: User[];
  currentUserId: string;
  privateLocation: PrivateLocation | null;
  exposedLocations: Record<string, ExposedLocation>;
  gameConfig: GameConfig;
  now: number;
  formatTime: (sec: number) => string;
}

/** Incrementally updates Leaflet CircleMarkers and popups based on current visibility rules. */
export function syncMapPlayerMarkers({
  map,
  markers,
  users,
  currentUserId,
  privateLocation,
  exposedLocations,
  gameConfig,
  now,
  formatTime,
}: SyncMapPlayerMarkersParams): void {
  const visibleIds = new Set<string>();

  for (const user of users) {
    const visibility = resolveLocationVisibility({
      viewerId: currentUserId,
      player: {
        ...user,
        penaltyRevealUntil: user.penaltyRevealUntil,
        ...(user.id === currentUserId && privateLocation
          ? { privateLatitude: privateLocation.latitude, privateLongitude: privateLocation.longitude }
          : {}),
        ...(exposedLocations[user.id]
          ? { exposedLocation: exposedLocations[user.id] }
          : {}),
      },
      phase: gameConfig.gameStatus,
      now,
      globalRevealUntil: gameConfig.locationRevealUntil,
      teamARevealUntil: gameConfig.teamARevealUntil,
      teamBRevealUntil: gameConfig.teamBRevealUntil,
      startTime: gameConfig.startTime,
      periodicRevealIntervalMinutes: gameConfig.periodicRevealIntervalMinutes,
      periodicRevealDurationMinutes: gameConfig.periodicRevealDurationMinutes,
    });

    if (visibility.mode === 'HIDDEN' || visibility.latitude === undefined || visibility.longitude === undefined) {
      continue;
    }

    visibleIds.add(user.id);

    const isSelf = visibility.mode === 'SELF_PRIVATE';
    const isTeamSearchActive = visibility.mode === 'TEAM_SNAPSHOT';
    const isGlobalForceReveal = visibility.mode === 'GLOBAL_SNAPSHOT';
    const isPenaltyActive = visibility.mode === 'PENALTY_SNAPSHOT';
    const isInvincible = isActiveUntil(user.invincibleUntil, now);

    const latLng: [number, number] = [visibility.latitude, visibility.longitude];
    const markerStyle: LType.CircleMarkerOptions = {
      radius: isSelf ? 10 : 8,
      fillColor: isPenaltyActive
        ? '#dc2626'
        : isTeamSearchActive
          ? '#ef4444'
          : isGlobalForceReveal
            ? '#f59e0b'
            : user.color,
      color: isPenaltyActive ? '#7f1d1d' : isInvincible ? '#fbbf24' : '#fff',
      weight: isPenaltyActive || isInvincible ? 4 : 3,
      opacity: 1,
      fillOpacity: isSelf ? 0.95 : isTeamSearchActive || isPenaltyActive ? 0.95 : 0.7,
    };

    let popupVariant: PlayerMapPopupVariant;
    let remainingTime: string | undefined;
    if (isSelf) {
      popupVariant = 'SELF';
    } else if (isPenaltyActive) {
      popupVariant = 'PENALTY';
      remainingTime = formatTime(remainingSeconds(visibility.expiresAt, now));
    } else if (isTeamSearchActive) {
      popupVariant = 'TEAM_SEARCH';
    } else if (isGlobalForceReveal) {
      popupVariant = 'GLOBAL_REVEAL';
    } else {
      popupVariant = 'EXPOSED';
      remainingTime = formatTime(remainingSeconds(visibility.expiresAt, now));
    }

    const popupContent = createPlayerMapPopup(document, user, popupVariant, remainingTime);
    const existingMarker = markers[user.id];

    if (existingMarker) {
      existingMarker.setLatLng(latLng);
      existingMarker.setStyle(markerStyle);
      if (existingMarker.getPopup()) {
        existingMarker.setPopupContent(popupContent);
      } else {
        existingMarker.bindPopup(popupContent);
      }
    } else {
      const marker = L.circleMarker(latLng, markerStyle).addTo(map);
      marker.bindPopup(popupContent);
      markers[user.id] = marker;
    }
  }

  for (const [id, marker] of Object.entries(markers)) {
    if (!visibleIds.has(id)) {
      marker.remove();
      delete markers[id];
    }
  }
}
