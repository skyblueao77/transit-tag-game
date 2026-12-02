import type React from 'react';
import { AlertTriangle, Clock, XCircle } from 'lucide-react';
import type { GameConfig, User } from '../../../types';

export const GamePausedOverlay: React.FC<{ onOpenSafetyDialog: () => void }> = ({
  onOpenSafetyDialog,
}) => (
  <div className="absolute inset-0 z-[2000] bg-red-600/95 backdrop-blur-md overflow-y-auto flex flex-col items-center p-8 pt-[max(2rem,env(safe-area-inset-top))] text-center text-white">
    <div className="my-auto flex flex-col items-center">
      <AlertTriangle size={80} className="mb-6 animate-bounce" />
      <h2 className="text-3xl font-black mb-4 uppercase italic">ゲーム一時中断</h2>
      <p className="text-lg font-bold leading-relaxed mb-8">
        現在、ゲームは一時中断しています。<br />再開までしばらくお待ちください。
      </p>
      <div className="bg-white/20 p-4 rounded-2xl text-sm font-bold">
        ゲーム操作は一時停止中です。再開時に待機・無敵・ペナルティ等の残り時間が延長されます。
      </div>
      <button
        type="button"
        onClick={onOpenSafetyDialog}
        className="pointer-events-auto mt-6 rounded-2xl bg-white px-6 py-4 font-black text-red-700 shadow-lg"
      >
        SOS / リタイア
      </button>
    </div>
  </div>
);

export const PreGameWaitingScreen: React.FC = () => (
  <div className="absolute inset-0 z-50 bg-white overflow-y-auto flex flex-col items-center p-6 text-center">
    <div className="my-auto flex flex-col items-center">
      <div className="w-20 h-20 bg-slate-100 rounded-full flex items-center justify-center mb-6 animate-pulse">
        <Clock size={40} className="text-slate-400" />
      </div>
      <h2 className="text-2xl font-black text-slate-900 mb-2 italic">WAITING...</h2>
      <p className="text-slate-500 font-medium">
        管理者の開始合図を待っています。<br />開始までしばらくお待ちください。
      </p>
    </div>
  </div>
);

export const Day1EndedScreen: React.FC<{ user: User; gameConfig: GameConfig }> = ({
  user,
  gameConfig,
}) => (
  <div className="absolute inset-0 z-50 bg-slate-900 overflow-y-auto flex flex-col items-center p-8 text-center text-white">
    <div className="my-auto flex flex-col items-center">
      <XCircle size={64} className="text-slate-500 mb-6" />
      <h2 className="text-2xl font-black mb-2 italic uppercase">DAY 1 FINISHED</h2>
      <p className="text-slate-400 font-bold mb-8 uppercase tracking-widest text-xs leading-relaxed">
        本日の行程はすべて終了しました。<br />各自、宿へ向かってください。
      </p>
      <div className="bg-slate-800 p-6 rounded-3xl border border-slate-700">
        <div className="text-xs text-slate-500 font-black mb-2 uppercase text-center">
          Team {user.team} Total Score
        </div>
        <div className="text-5xl font-black text-center mt-2">
          {user.team === 'A' ? (gameConfig.teamAScore ?? 0) : (gameConfig.teamBScore ?? 0)}
          <span className="text-lg ml-1 text-slate-400 font-bold">pt</span>
        </div>
        <div className="mt-4 pt-4 border-t border-slate-700/50 text-center">
          <span className="text-[10px] font-bold text-slate-500 uppercase tracking-widest">
            Your Individual Contribution: {user.score ?? 0}pt
          </span>
        </div>
      </div>
    </div>
  </div>
);
