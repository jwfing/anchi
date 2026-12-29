import type { SandboxPlaceStatus, SkillAddResult } from '@anchi/protocol';

/** The command that signs in to what makes a place's sandboxes. */
export const SIGN_IN: Record<SandboxPlaceStatus['backend'], string> = {
  sbx: 'sbx login',
  instabox: 'instabox login',
};

/** What the window knows about its connection to the daemon on this computer. */
export interface ServerState {
  status: 'connecting' | 'connected' | 'error';
  error?: string;
  /** The connected daemon's Anchi version and how it was installed (older daemons say neither). */
  version?: string;
  install?: 'release' | 'source';
  /** The latest release, when it is newer than the daemon. */
  newer?: string;
  upgrading?: boolean;
}

export interface ReleaseUpdate {
  currentVersion: string;
  version: string;
  url: string;
}

/** The narrow API the preload script gives the page (`window.anchi`). */
export interface AnchiApi {
  call(method: string, params?: object): Promise<unknown>;
  /** Daemon notifications; returns a function that stops listening. */
  onNotify(listener: (name: string, params: unknown) => void): () => void;
  server(): Promise<ServerState>;
  onServer(listener: (state: ServerState) => void): () => void;
  /** Tries the daemon again now instead of in a few seconds. */
  reconnect(): Promise<void>;
  /** Upgrades an idle release install to the latest release, after a native dialog. */
  upgrade(): Promise<boolean>;
  openExternal(url: string): Promise<void>;
  update(): Promise<ReleaseUpdate | null>;
  onUpdate(listener: (update: ReleaseUpdate | null) => void): () => void;
  /** Copies the fixed local upgrade command, never arbitrary renderer-provided text. */
  copyUpdateCommand(): Promise<void>;
  /** Copies the command that renews the AWS login. */
  copyAwsLogin(): Promise<void>;
  /** Copies the backend's fixed sign-in command. */
  copySandboxLogin(backend: SandboxPlaceStatus['backend']): Promise<void>;
  /** Whether the daemon starts at login. */
  loginStartup(): Promise<boolean>;
  /** Installs or removes the login item after a native dialog; returns the resulting state. */
  setLoginStartup(on: boolean): Promise<boolean>;
  /** Picks a folder on this computer and adds the skills in it; null when cancelled. */
  addSkillFolder(): Promise<SkillAddResult | null>;
  /** Picks a Google OAuth client JSON on this computer and imports it; false when cancelled. */
  importGoogleClient(): Promise<boolean>;
}
