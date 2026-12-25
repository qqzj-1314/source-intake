import { safeStorage } from 'electron';
import type { SecretCipher } from './settings-store';

export function createSafeStorageCipher(): SecretCipher {
  return {
    isAvailable() {
      try {
        if (!safeStorage.isEncryptionAvailable()) return false;
        if (process.platform === 'linux') return safeStorage.getSelectedStorageBackend() !== 'basic_text';
        return true;
      } catch {
        return false;
      }
    },
    encrypt(plain: string) {
      return safeStorage.encryptString(plain).toString('base64');
    },
    decrypt(encoded: string) {
      return safeStorage.decryptString(Buffer.from(encoded, 'base64'));
    },
  };
}
