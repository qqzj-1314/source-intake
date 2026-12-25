/// <reference types="vite/client" />

import type { SourceIntakeDesktopApi } from '../../shared/ipc';

declare global {
  interface Window {
    sourceIntakeDesktop: SourceIntakeDesktopApi;
  }
}

export {};
