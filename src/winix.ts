import {
  MobileSessionInvalidError,
  RefreshTokenExpiredError,
  WinixAccount,
  WinixAuth,
  WinixAuthResponse,
  WinixAwsCredentials,
  WinixDevice,
  WinixModelGroup,
} from 'winix-api';
import { decrypt, DecryptionFailedError, encrypt } from './encryption';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { WinixPluginAuth } from './config';
import path from 'node:path';

export const STORAGE_DIRECTORY_NAME = 'winix-purifiers';
const TOKEN_FILE_NAME = 'token.json';
const MIN_RELOGIN_INTERVAL_MS = 5 * 60 * 1000;

export class NotConfiguredError extends Error {
  constructor() {
    super('Account not configured');
  }
}

export class UnauthenticatedError extends Error {
  constructor() {
    super('Account not authenticated');
  }
}

export class RejectedLoginError extends Error {
}

const REJECTED_LOGIN_ERRORS = ['NotAuthorizedException', 'UserNotFoundException'];

export class WinixHandler {
  private readonly refreshTokenPath: string;
  private auth?: WinixPluginAuth;
  private winix?: WinixAccount;
  private lastReloginAt = 0;

  constructor(storagePath: string, private readonly encryptionKey: string) {
    this.refreshTokenPath = path.join(storagePath, STORAGE_DIRECTORY_NAME, TOKEN_FILE_NAME);
  }

  /**
   * Refresh the Winix account's auth. If the refresh token is expired or does not exist, the account will be logged in again. If the
   * account is not configured, a NotConfiguredError will be thrown.
   *
   * @param auth The existing auth credentials
   */
  async refresh(auth: WinixPluginAuth): Promise<void> {
    this.ensureConfigured(auth);

    const refreshToken = await this.getRefreshToken();

    if (!refreshToken) {
      await this.login(auth.username, auth.password);
      return;
    }

    let response: WinixAuthResponse | undefined;

    try {
      response = await WinixAuth.refresh(refreshToken, auth.userId);
    } catch (e: unknown) {
      if (!(e instanceof RefreshTokenExpiredError)) {
        const message = getErrorMessage(e);
        throw new Error(message);
      }
    }

    if (!response) {
      await this.login(auth.username, auth.password);
      return;
    }

    await this.setRefreshToken(response.refreshToken);
    this.auth = auth;
    this.winix = await WinixAccount.from(auth.username, response);
  }

  /**
   * Log in to the Winix account.
   *
   * @param email The email address
   * @param password The password
   */
  async login(email: string, password: string): Promise<WinixPluginAuth> {
    let response: WinixAuthResponse;

    try {
      response = await WinixAuth.login(email, password, 3);
    } catch (e: unknown) {
      const message = getErrorMessage(e);
      const rejected = e instanceof Error && REJECTED_LOGIN_ERRORS.includes(e.name);
      throw rejected ? new RejectedLoginError(message) : new Error(message);
    }

    await this.setRefreshToken(response.refreshToken);
    this.winix = await WinixAccount.from(email, response);
    this.auth = { username: email, userId: response.userId, password: password };

    return this.auth;
  }

  async getRefreshToken(): Promise<string> {
    await this.ensureFileExists();
    const encryptedToken = await readFile(this.refreshTokenPath, { encoding: 'utf8' }) ?? '';

    if (!encryptedToken) {
      return '';
    }

    try {
      return await decrypt(encryptedToken, this.encryptionKey);
    } catch (e: unknown) {
      if (!(e instanceof DecryptionFailedError)) {
        throw e;
      }

      // if we can't decrypt the token, return empty refresh token
      return '';
    }
  }

  getIdentityId(): string {
    if (!this.winix) {
      throw new UnauthenticatedError();
    }
    return this.winix.getIdentityId();
  }

  async getDevices(): Promise<WinixDevice[]> {
    if (!this.winix || !this.auth) {
      throw new UnauthenticatedError();
    }

    let devices: WinixDevice[] | undefined;

    try {
      devices = await this.winix.getDevices();
    } catch (e: unknown) {
      if (e instanceof RefreshTokenExpiredError) {
        await this.login(this.auth.username, this.auth.password);
        return await this.winix.getDevices();
      }

      if (!(e instanceof MobileSessionInvalidError)) {
        throw e;
      }

      // Mobile session invalidated (MULTI LOGIN / "user is not valid"). Re-login
      // is throttled to prevent ping-pong with another active session.
      if (Date.now() - this.lastReloginAt < MIN_RELOGIN_INTERVAL_MS) {
        throw e;
      }

      this.lastReloginAt = Date.now();
      await this.login(this.auth.username, this.auth.password);
      return await this.winix.getDevices();
    }

    return devices;
  }

  async getAwsCredentials(): Promise<WinixAwsCredentials> {
    if (!this.winix || !this.auth) {
      throw new UnauthenticatedError();
    }

    try {
      return await this.winix.getAwsCredentials();
    } catch (e: unknown) {
      if (!(e instanceof RefreshTokenExpiredError)) {
        throw e;
      }
      await this.login(this.auth.username, this.auth.password);
      return await this.winix.getAwsCredentials();
    }
  }

  // No re-login on failure: the catalog is only labels, not worth competing with another session for.
  async getModelCatalog(): Promise<WinixModelGroup[]> {
    if (!this.winix) {
      throw new UnauthenticatedError();
    }
    return await this.winix.getModelCatalog();
  }

  private ensureConfigured(auth: WinixPluginAuth): void {
    if (!auth.username || !auth.userId || !auth.password) {
      throw new NotConfiguredError();
    }
  }

  private async setRefreshToken(token: string): Promise<void> {
    await this.ensureDirectoryExists();
    const encryptedToken = await encrypt(token, this.encryptionKey);
    await writeFile(this.refreshTokenPath, encryptedToken, { encoding: 'utf8' });
  }

  private async ensureFileExists(): Promise<void> {
    await this.ensureDirectoryExists();
    await writeFile(this.refreshTokenPath, '', { flag: 'a' });
  }

  private async ensureDirectoryExists(): Promise<void> {
    await mkdir(path.dirname(this.refreshTokenPath), { recursive: true });
  }
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
