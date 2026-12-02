import type React from 'react';
import { createContext, useContext } from 'react';
import { ConfirmDialog } from '../components/ui/ConfirmDialog';
import { type ConfirmOptions, useConfirmDialog } from '../hooks/useConfirmDialog';

type ConfirmFn = (options: ConfirmOptions) => Promise<boolean>;

const ConfirmDialogContext = createContext<ConfirmFn | null>(null);

/** Mounts a single root ConfirmDialog instance shared across all child views via useConfirm(). */
export const ConfirmDialogProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { confirm, dialogProps } = useConfirmDialog();
  return (
    <ConfirmDialogContext.Provider value={confirm}>
      {children}
      <ConfirmDialog {...dialogProps} />
    </ConfirmDialogContext.Provider>
  );
};

/** Returns the shared confirm dialog trigger; safely resolves false in isolated SSR renders without provider. */
export function useConfirm(): ConfirmFn {
  const contextConfirm = useContext(ConfirmDialogContext);
  return contextConfirm ?? (async () => false);
}
