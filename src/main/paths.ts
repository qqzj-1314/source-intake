import { join } from 'node:path';

export interface DesktopLocationOptions {
  isPackaged: boolean;
  appPath: string;
  resourcesPath: string;
}

export function resolveDesktopPaths({ isPackaged, appPath, resourcesPath }: DesktopLocationOptions) {
  const assetRoot = isPackaged ? join(resourcesPath, 'source-intake') : appPath;
  return {
    assetRoot,
    pluginDir: join(assetRoot, 'plugin'),
    skillDir: join(assetRoot, 'skill'),
    engineBinDir: isPackaged ? join(assetRoot, 'engine-bin') : join(appPath, 'build', 'engine-bin'),
  };
}
