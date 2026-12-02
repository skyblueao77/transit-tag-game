import { useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import type { ConfirmOptions } from '../../src/hooks/useConfirmDialog';
import {
  rotateAdminJoinCode,
  setAdminRegistrationOpen,
} from '../../src/infrastructure/firebase/gateways/adminSessionGateways';
import { subscribeAdminInviteConfig } from '../../src/infrastructure/firebase/subscriptions';

interface UseAdminInviteParams {
  isAuthorized: boolean;
  isProcessing: boolean;
  registrationOpen?: boolean;
  requireSessionId: () => string | null;
  confirm: (options: ConfirmOptions) => Promise<boolean>;
}

/** Manages admin invite code rotation, registration toggle, clipboard actions, and lazy QR generation. */
export function useAdminInvite({
  isAuthorized,
  isProcessing,
  registrationOpen,
  requireSessionId,
  confirm,
}: UseAdminInviteParams) {
  const [copiedLink, setCopiedLink] = useState(false);
  const [copiedText, setCopiedText] = useState(false);
  const [showQrModal, setShowQrModal] = useState(false);
  const [currentJoinCode, setCurrentJoinCode] = useState<string | undefined>(undefined);
  const [isRotatingJoinCode, setIsRotatingJoinCode] = useState(false);
  const [isTogglingRegistration, setIsTogglingRegistration] = useState(false);
  const [qrDataUri, setQrDataUri] = useState('');

  const copiedLinkTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copiedTextTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const qrCacheRef = useRef<Map<string, string>>(new Map());

  useEffect(() => {
    return () => {
      if (copiedLinkTimerRef.current) clearTimeout(copiedLinkTimerRef.current);
      if (copiedTextTimerRef.current) clearTimeout(copiedTextTimerRef.current);
    };
  }, []);

  const inviteUrl = useMemo(() => {
    if (typeof window === 'undefined') return '';
    const base = `${window.location.origin}/#/`;
    return currentJoinCode ? `${base}?join=${encodeURIComponent(currentJoinCode)}` : base;
  }, [currentJoinCode]);

  useEffect(() => {
    if (!inviteUrl) {
      setQrDataUri('');
      return;
    }
    if (!showQrModal) {
      return;
    }
    const cached = qrCacheRef.current.get(inviteUrl);
    if (cached) {
      setQrDataUri(cached);
      return;
    }
    let active = true;
    void import('qrcode-svg')
      .then(({ default: QRCode }) => {
        if (!active) return;
        const q = new QRCode({
          content: inviteUrl,
          padding: 2,
          width: 180,
          height: 180,
          color: '#0f172a',
          background: '#ffffff',
          ecl: 'M',
        });
        const uri = `data:image/svg+xml;utf8,${encodeURIComponent(q.svg())}`;
        qrCacheRef.current.set(inviteUrl, uri);
        setQrDataUri(uri);
      })
      .catch(() => {
        if (active) setQrDataUri('');
      });
    return () => {
      active = false;
    };
  }, [showQrModal, inviteUrl]);

  useEffect(() => {
    if (!isAuthorized) {
      setCurrentJoinCode(undefined);
      return;
    }
    return subscribeAdminInviteConfig(
      invite => setCurrentJoinCode(invite?.currentJoinCode),
      err => console.error('Error subscribing admin invite config:', err),
    );
  }, [isAuthorized]);

  const handleRotateJoinCode = async (): Promise<void> => {
    if (isRotatingJoinCode || isProcessing) return;
    const expectedSessionId = requireSessionId();
    if (!expectedSessionId) return;
    const confirmed = await confirm({
      title: '招待コードの再発行',
      description: '新しい招待コードを発行し、以前の招待URL・QRコードを無効化しますか？\n（既に登録済みのプレイヤーはそのまま継続利用できます）',
      confirmLabel: '再発行する',
      variant: 'danger',
    });
    if (!confirmed) return;
    setIsRotatingJoinCode(true);
    try {
      const result = await rotateAdminJoinCode(expectedSessionId);
      if (result.ok) {
        toast.success('新しい招待コードを発行しました（旧コードは無効化されました）');
      } else {
        toast.error(`招待コードの再発行に失敗しました: ${result.reason}`);
      }
    } finally {
      setIsRotatingJoinCode(false);
    }
  };

  const handleToggleRegistrationOpen = async (): Promise<void> => {
    if (isTogglingRegistration || isProcessing) return;
    const expectedSessionId = requireSessionId();
    if (!expectedSessionId) return;
    const currentOpen = registrationOpen !== false;
    const nextOpen = !currentOpen;
    const confirmed = await confirm({
      title: nextOpen ? '新規参加登録の再開' : '新規参加登録の停止',
      description: nextOpen
        ? '新規プレイヤーの参加登録受付を再開しますか？'
        : '新規プレイヤーの参加登録を停止しますか？（既存プレイヤーの再開ログインは影響を受けません）',
      confirmLabel: nextOpen ? '再開する' : '停止する',
      variant: nextOpen ? 'primary' : 'danger',
    });
    if (!confirmed) return;
    setIsTogglingRegistration(true);
    try {
      const result = await setAdminRegistrationOpen(nextOpen, expectedSessionId);
      if (result.ok) {
        toast.success(nextOpen ? '新規参加登録を再開しました' : '新規参加登録を停止しました');
      } else {
        toast.error(`参加受付状態の更新に失敗しました: ${result.reason}`);
      }
    } finally {
      setIsTogglingRegistration(false);
    }
  };

  const handleCopyInviteUrl = async () => {
    if (!inviteUrl) return;
    try {
      await navigator.clipboard.writeText(inviteUrl);
      setCopiedLink(true);
      if (copiedLinkTimerRef.current) clearTimeout(copiedLinkTimerRef.current);
      copiedLinkTimerRef.current = setTimeout(() => setCopiedLink(false), 2500);
    } catch (error) {
      console.error('Failed to copy invite URL:', error);
      toast.error('URLのコピーに失敗しました。手動で選択してコピーしてください。');
    }
  };

  const handleCopyInviteMessage = async () => {
    if (!inviteUrl) return;
    const joinCodeLine = currentJoinCode ? `\n招待コード: ${currentJoinCode}` : '';
    const msg = `🚆【鉄道鬼ごっこ】ゲームに参加しよう！\nインストール不要！以下のURLを開き、お好きなユーザーIDとパスワードで参加してね：\n${inviteUrl}${joinCodeLine}`;
    try {
      await navigator.clipboard.writeText(msg);
      setCopiedText(true);
      if (copiedTextTimerRef.current) clearTimeout(copiedTextTimerRef.current);
      copiedTextTimerRef.current = setTimeout(() => setCopiedText(false), 2500);
    } catch (error) {
      console.error('Failed to copy invite message:', error);
      toast.error('案内文のコピーに失敗しました。手動でコピーしてください。');
    }
  };

  return {
    copiedLink,
    copiedText,
    currentJoinCode,
    showQrModal,
    setShowQrModal,
    isRotatingJoinCode,
    isTogglingRegistration,
    inviteUrl,
    qrDataUri,
    handleRotateJoinCode,
    handleToggleRegistrationOpen,
    handleCopyInviteUrl,
    handleCopyInviteMessage,
  };
}
