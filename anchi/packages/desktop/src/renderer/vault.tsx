import type { SetupStatus } from '@anchi/protocol';
import { useCallback } from 'react';
import { useApp } from './App.tsx';

/** The daemon runs on the user's own computer: its tasks run in sandboxes, not in cells. */
export const onHost = (s: Pick<SetupStatus, 'placement'> | undefined): boolean =>
  s?.placement === 'host';

/** What holds the vault and guards the network there: services here, a room on a server. */
export const roomName = (s: SetupStatus | undefined): string =>
  onHost(s) ? 'Anchi’s services' : 'The secure room';

/** Says when the vault on a running, installed guest is locked (it is after a restart). */
export function vaultLocked(s: SetupStatus): boolean {
  return (
    s.vm === 'running' && s.installed && !s.vaultUnlocked && s.vaultKeyPresent !== false && !s.error
  );
}

/**
 * Says when a machine's VM exists but agents cannot run in it: it is stopped (a stopped VM
 * cannot say what is installed in it, so `installed` is not asked), or its parts were installed
 * by another version of Anchi. A machine that was never set up is neither.
 */
export function roomDown(s: SetupStatus): 'stopped' | 'outdated' | undefined {
  if (s.vm === 'stopped') return 'stopped';
  if (s.vm === 'running' && s.installed && s.guestOutdated) return 'outdated';
  return undefined;
}

/** Sent when the vault was unlocked here, so every view that showed it locked asks again. */
const UNLOCKED = 'anchi:vault-unlocked';

/** Tells every view that a vault was unlocked from this window. */
export function vaultUnlocked() {
  window.dispatchEvent(new Event(UNLOCKED));
}

/**
 * Unlocks the vault through setup.prepare, which the main process confirms in a system dialog.
 * With the environment installed and a runtime prepared, unlocking is all it does.
 */
export function useUnlockVault(): (status: SetupStatus) => Promise<boolean> {
  const { act, call } = useApp();
  return useCallback(
    async (status) => {
      const runtime = status.preparedRuntimes?.[0] ?? 'codex';
      const done = await act(
        () => call('setup.prepare', { runtime, confirm: true }),
        'Vault unlocked',
      );
      if (done) vaultUnlocked();
      return Boolean(done);
    },
    [act, call],
  );
}

/** Calls `listener` when the vault was unlocked in this window. */
export function onVaultUnlocked(listener: () => void): () => void {
  window.addEventListener(UNLOCKED, listener);
  return () => window.removeEventListener(UNLOCKED, listener);
}

const EXPLANATION =
  'Your runtimes, connectors and services keep their credentials, but nothing can use them until it is unlocked. A restart of the server or VM locks it.';

/** In place of the credential cards in Settings while the vault is locked. */
export function VaultLockedCard({
  status,
  onUnlocked,
}: {
  status: SetupStatus;
  onUnlocked: () => void;
}) {
  const unlock = useUnlockVault();
  return (
    <section className="card">
      <h2>The vault is locked</h2>
      <p className="small muted">{EXPLANATION}</p>
      <div className="row">
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => void unlock(status).then((ok) => ok && onUnlocked())}
        >
          Unlock the vault
        </button>
      </div>
    </section>
  );
}
