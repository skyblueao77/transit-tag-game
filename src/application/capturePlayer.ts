import type {
  CaptureGateway,
  CapturePlayerInput,
  CapturePlayerResult,
} from './gameplayPorts.ts';

export async function capturePlayer(
  input: CapturePlayerInput,
  gateway: CaptureGateway,
): Promise<CapturePlayerResult> {
  try {
    return await gateway.capture({
      targetId: input.targetId,
      expectedSessionId: input.expectedSessionId,
      ...(input.victoryMode !== undefined ? { victoryMode: input.victoryMode } : {}),
    });
  } catch {
    return { ok: false, reason: 'PERSISTENCE_ERROR' };
  }
}
