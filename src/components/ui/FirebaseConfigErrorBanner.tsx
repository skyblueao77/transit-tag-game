import type React from 'react';
import { AlertTriangle } from 'lucide-react';
import { isFirebaseMisconfigured } from '../../infrastructure/firebase/firebaseClient';

/** Shared warning banner rendered when Firebase Vite env variables were missing at build time. */
export const FirebaseConfigErrorBanner: React.FC = () => {
  if (!isFirebaseMisconfigured) return null;

  return (
    <div className="w-full mb-4 p-4 bg-red-600/90 border-2 border-red-400 text-white rounded-2xl text-xs font-bold shadow-2xl flex items-start gap-2.5">
      <AlertTriangle size={20} className="shrink-0 text-amber-300 mt-0.5" />
      <div>
        <div className="font-black text-amber-200 mb-0.5">Firebase環境設定エラー</div>
        ⚠️ Firebaseの環境変数（.env）が設定されないままビルドされています。プロジェクトルートの .env ファイルに VITE_FIREBASE_API_KEY 等を設定し、再度 npm run build && npx firebase deploy を実行してください。
      </div>
    </div>
  );
};

export default FirebaseConfigErrorBanner;
