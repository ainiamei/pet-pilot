import path from 'node:path';
import type { App } from 'electron';

export const productName = 'Intovo';

// The original profile holds sessions, Chromium cookies and activation data.
// Keep its path and single-instance lock stable across the rename. An explicit
// profile (including packaged acceptance runs) must stay completely separate.
export function configureProductIdentity(app: Pick<App, 'setName' | 'getPath' | 'setPath' | 'commandLine'>) {
  const profile = app.commandLine.getSwitchValue('user-data-dir');
  const directory = profile ? path.resolve(profile) : path.join(app.getPath('appData'), 'PetPilot');
  app.setName(productName);
  app.setPath('userData', directory);
  app.setPath('sessionData', directory);
}
