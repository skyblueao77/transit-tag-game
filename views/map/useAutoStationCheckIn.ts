import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import type { TransitSuggestion } from '../../src/game';
import type { User } from '../../types';

const AUTO_STATION_UPDATE_COOLDOWN_MS = 10 * 60 * 1000;
const AUTO_UPDATE_STORAGE_KEY = 'transit_auto_update_enabled';

interface UseAutoStationCheckInParams {
  isOnline: boolean;
  transitSuggestion: TransitSuggestion | null;
  locationFixSeq: number;
  currentUserLastStation?: string;
  currentUserStatus: User['status'];
  onUpdateLastStation?: (stationName: string, options?: { silentToast?: boolean }) => Promise<void>;
}

/** Manages opt-in auto check-in preference and applies consecutive-fix + 10-minute cooldown debouncing. */
export function useAutoStationCheckIn({
  isOnline,
  transitSuggestion,
  locationFixSeq,
  currentUserLastStation,
  currentUserStatus,
  onUpdateLastStation,
}: UseAutoStationCheckInParams) {
  const [isAutoUpdateEnabled, setIsAutoUpdateEnabled] = useState<boolean>(() => {
    try {
      return localStorage.getItem(AUTO_UPDATE_STORAGE_KEY) === 'true';
    } catch {
      return false;
    }
  });

  const stableSuggestionRef = useRef<{ text: string; count: number }>({ text: '', count: 0 });
  const lastAutoUpdatedKey = useRef<string | null>(null);
  const lastEvaluatedFixSeqRef = useRef<number>(0);
  const lastAutoUpdateAtRef = useRef<number>(0);
  const isAutoUpdatingRef = useRef(false);

  const handleToggleAutoUpdate = (enabled: boolean) => {
    setIsAutoUpdateEnabled(enabled);
    try {
      localStorage.setItem(AUTO_UPDATE_STORAGE_KEY, String(enabled));
    } catch (e) {
      console.error('Failed to save auto update preference:', e);
    }
    if (enabled) {
      toast.success('現在地の自動反映をONにしました');
    } else {
      toast.info('現在地の自動反映をOFFにしました');
    }
  };

  useEffect(() => {
    if (
      !isOnline
      || !isAutoUpdateEnabled
      || !transitSuggestion
      || !onUpdateLastStation
      || currentUserStatus === 'RETIRED'
    ) {
      stableSuggestionRef.current = { text: '', count: 0 };
      return;
    }
    if (isAutoUpdatingRef.current) {
      return;
    }
    if (locationFixSeq === 0 || locationFixSeq === lastEvaluatedFixSeqRef.current) {
      return;
    }
    lastEvaluatedFixSeqRef.current = locationFixSeq;

    const currentTarget = transitSuggestion.displayText;
    if (currentUserLastStation === currentTarget || lastAutoUpdatedKey.current === currentTarget) {
      stableSuggestionRef.current = { text: currentTarget, count: 0 };
      return;
    }

    if (stableSuggestionRef.current.text === currentTarget) {
      stableSuggestionRef.current.count += 1;
    } else {
      stableSuggestionRef.current = { text: currentTarget, count: 1 };
    }

    if (stableSuggestionRef.current.count >= 2) {
      const nowMs = Date.now();
      if (lastAutoUpdateAtRef.current > 0 && nowMs - lastAutoUpdateAtRef.current < AUTO_STATION_UPDATE_COOLDOWN_MS) {
        return;
      }
      isAutoUpdatingRef.current = true;
      onUpdateLastStation(currentTarget, { silentToast: true })
        .then(() => {
          lastAutoUpdatedKey.current = currentTarget;
          lastAutoUpdateAtRef.current = Date.now();
          stableSuggestionRef.current = { text: currentTarget, count: 0 };
          toast.success(`現在地を自動更新しました: ${currentTarget}`, {
            duration: 3500,
          });
        })
        .catch(err => {
          console.error('Failed to auto update station:', err);
          stableSuggestionRef.current = { text: currentTarget, count: 0 };
        })
        .finally(() => {
          isAutoUpdatingRef.current = false;
        });
    }
  }, [
    isOnline,
    transitSuggestion,
    locationFixSeq,
    isAutoUpdateEnabled,
    currentUserLastStation,
    currentUserStatus,
    onUpdateLastStation,
  ]);

  return { isAutoUpdateEnabled, handleToggleAutoUpdate };
}
