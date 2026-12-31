import {
  MobileSessionInvalidError,
  RefreshTokenExpiredError,
  WinixAccount,
  WinixAuth,
  WinixAuthResponse,
  WinixDevice,
} from 'winix-api';
import { NotConfiguredError, RejectedLoginError, UnauthenticatedError, WinixHandler } from '../src/winix';
import { afterEach, beforeEach, describe, expect, it, Mock, vi } from 'vitest';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { encrypt } from '../src/encryption';
import path from 'node:path';

vi.mock('node:fs/promises');
vi.mock('winix-api');

describe('WinixHandler', () => {
  const mockAuth = {
    username: 'test@example.com',
    password: 'password',
    userId: '12345',
  };

  const mockToken = 'mock-refresh-token';
  const mockDevices = [{} as WinixDevice];
  const storagePath = '/mock/storage';
  const mockEncryptionKey = 'mock-encryption-key';
  const mockEncryptedToken = encrypt(mockToken, mockEncryptionKey);

  let handler: WinixHandler;

  beforeEach(() => {
    handler = new WinixHandler(storagePath, mockEncryptionKey);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('refresh', () => {
    it('should throw NotConfiguredError if account is not configured', async () => {
      await expect(handler.refresh({ username: '', userId: '', password: '' })).rejects.toThrow(NotConfiguredError);
    });

    it('should log in if refresh token does not exist', async () => {
      vi.spyOn(handler as never, 'getRefreshToken').mockResolvedValue(null);
      vi.spyOn(handler, 'login').mockResolvedValue(mockAuth);

      await handler.refresh(mockAuth);

      expect(handler.login).toHaveBeenCalledWith(mockAuth.username, mockAuth.password);
    });

    it('should call WinixAuth.refresh and update token if refresh token exists', async () => {
      const mockResponse = {
        refreshToken: mockToken,
        userId: mockAuth.userId,
      } as WinixAuthResponse;

      vi.spyOn(handler as never, 'getRefreshToken').mockResolvedValue(mockToken);
      vi.spyOn(WinixAuth, 'refresh').mockResolvedValue(mockResponse);
      vi.spyOn(handler as never, 'setRefreshToken').mockResolvedValue(undefined);
      vi.spyOn(WinixAccount, 'from').mockResolvedValue({} as WinixAccount);

      await handler.refresh(mockAuth);

      expect(WinixAuth.refresh).toHaveBeenCalledWith(mockToken, mockAuth.userId);
      expect(handler['setRefreshToken']).toHaveBeenCalledWith(mockToken);
      expect(WinixAccount.from).toHaveBeenCalledWith(mockAuth.username, mockResponse);
    });

    it('should log in again if refresh token is expired', async () => {
      vi.spyOn(handler as never, 'getRefreshToken').mockResolvedValue(mockToken);
      vi.spyOn(WinixAuth, 'refresh').mockRejectedValue(new RefreshTokenExpiredError());
      vi.spyOn(handler, 'login').mockResolvedValue(mockAuth);

      await handler.refresh(mockAuth);

      expect(handler.login).toHaveBeenCalledWith(mockAuth.username, mockAuth.password);
    });

    it('should handle unexpected errors during refresh', async () => {
      vi.spyOn(handler as never, 'getRefreshToken').mockResolvedValue(mockToken);
      vi.spyOn(WinixAuth, 'refresh').mockRejectedValue(new Error('Unexpected error'));

      await expect(handler.refresh(mockAuth)).rejects.toThrow('Unexpected error');
    });
  });

  describe('login', () => {
    it('should log in and set refresh token', async () => {
      const mockResponse = {
        refreshToken: mockToken,
        userId: mockAuth.userId,
      } as WinixAuthResponse;

      vi.spyOn(WinixAuth, 'login').mockResolvedValue(mockResponse);
      vi.spyOn(handler as never, 'setRefreshToken').mockResolvedValue(undefined);
      vi.spyOn(WinixAccount, 'from').mockResolvedValue({} as WinixAccount);

      const result = await handler.login(mockAuth.username, mockAuth.password);

      expect(WinixAuth.login).toHaveBeenCalledWith(mockAuth.username, mockAuth.password, 3);
      expect(handler['setRefreshToken']).toHaveBeenCalledWith(mockToken);
      expect(result).toEqual({
        username: mockAuth.username,
        userId: mockAuth.userId,
        password: mockAuth.password,
      });
    });

    it('should throw an error if login fails', async () => {
      vi.spyOn(WinixAuth, 'login').mockRejectedValue(new Error('Login failed'));
      await expect(handler.login(mockAuth.username, mockAuth.password)).rejects.toThrow('Login failed');
    });

    it.each(['NotAuthorizedException', 'UserNotFoundException'])('should say when Winix rejects the login (%s)', async name => {
      const rejection = Object.assign(new Error('Incorrect username or password.'), { name });
      vi.spyOn(WinixAuth, 'login').mockRejectedValue(rejection);

      const login = handler.login(mockAuth.username, mockAuth.password);

      await expect(login).rejects.toBeInstanceOf(RejectedLoginError);
      await expect(login).rejects.toThrow('Incorrect username or password.');
    });

    it('should not take a failure to reach Winix for a rejected login', async () => {
      vi.spyOn(WinixAuth, 'login').mockRejectedValue(new Error('getaddrinfo ENOTFOUND'));

      await expect(handler.login(mockAuth.username, mockAuth.password)).rejects.not.toBeInstanceOf(RejectedLoginError);
    });
  });

  describe('getRefreshToken', () => {
    it('should read and return the refresh token from file', async () => {
      (readFile as Mock).mockResolvedValue(mockEncryptedToken);

      const token = await handler.getRefreshToken();

      expect(readFile).toHaveBeenCalledWith(handler['refreshTokenPath'], { encoding: 'utf8' });
      expect(token).toBe(mockToken);
    });

    it('should return empty string if the token does not exist', async () => {
      (readFile as Mock).mockResolvedValue(null);

      const token = await handler.getRefreshToken();

      expect(token).toBe('');
    });

    it('should throw an error if there is an unexpected issue reading the token', async () => {
      (readFile as Mock).mockRejectedValue(new Error('Unexpected error'));
      await expect(handler.getRefreshToken()).rejects.toThrow('Unexpected error');
    });
  });

  describe('getIdentityId', () => {
    it('should throw UnauthenticatedError if winix is not authenticated', () => {
      expect(() => handler.getIdentityId()).toThrow(UnauthenticatedError);
    });

    it('should return the identityId from WinixAccount when authenticated', () => {
      handler['winix'] = {
        getIdentityId: vi.fn().mockReturnValue('us-east-1:abc-123'),
      } as unknown as WinixAccount;

      expect(handler.getIdentityId()).toBe('us-east-1:abc-123');
    });
  });

  describe('getDevices', () => {
    it('should throw UnauthenticatedError if winix is not authenticated', async () => {
      await expect(handler.getDevices()).rejects.toThrow(UnauthenticatedError);
    });

    it('should return devices if winix is authenticated', async () => {
      handler['winix'] = {
        getDevices: vi.fn().mockResolvedValue(mockDevices),
      } as unknown as WinixAccount;
      handler['auth'] = mockAuth;

      const devices = await handler.getDevices();

      expect(devices).toEqual(mockDevices);
      expect(handler['winix']?.getDevices).toHaveBeenCalled();
    });

    it('should throw an error if fetching devices fails', async () => {
      handler['winix'] = {
        getDevices: vi.fn().mockRejectedValue(new Error('Failed to fetch devices')),
      } as unknown as WinixAccount;
      handler['auth'] = mockAuth;

      await expect(handler.getDevices()).rejects.toThrow('Failed to fetch devices');
      expect(handler['winix']?.getDevices).toHaveBeenCalled();
    });

    it('should handle RefreshTokenExpiredError during getDevices and re-login', async () => {
      handler['auth'] = mockAuth;
      handler['winix'] = {
        getDevices: vi.fn().mockRejectedValueOnce(new RefreshTokenExpiredError()).mockResolvedValue(mockDevices),
      } as unknown as WinixAccount;

      vi.spyOn(handler, 'login').mockResolvedValue(mockAuth);

      const devices = await handler.getDevices();

      expect(handler.login).toHaveBeenCalledWith(mockAuth.username, mockAuth.password);
      expect(devices).toEqual(mockDevices);
    });

    it('should handle MobileSessionInvalidError and re-login', async () => {
      handler['auth'] = mockAuth;
      const sessionErr = new MobileSessionInvalidError('400', 'The user is not valid.', 400, 'https://example');
      handler['winix'] = {
        getDevices: vi.fn().mockRejectedValueOnce(sessionErr).mockResolvedValue(mockDevices),
      } as unknown as WinixAccount;

      vi.spyOn(handler, 'login').mockResolvedValue(mockAuth);

      const devices = await handler.getDevices();

      expect(handler.login).toHaveBeenCalledWith(mockAuth.username, mockAuth.password);
      expect(devices).toEqual(mockDevices);
    });

    it('should throttle MobileSessionInvalidError re-logins to one per 5 minutes', async () => {
      handler['auth'] = mockAuth;
      const sessionErr = new MobileSessionInvalidError('400', 'The user is not valid.', 400, 'https://example');
      handler['winix'] = {
        getDevices: vi.fn().mockRejectedValue(sessionErr),
      } as unknown as WinixAccount;

      vi.spyOn(handler, 'login').mockResolvedValue(mockAuth);

      // First call: re-login attempted, then second getDevices throws and bubbles
      await expect(handler.getDevices()).rejects.toBeInstanceOf(MobileSessionInvalidError);
      expect(handler.login).toHaveBeenCalledTimes(1);

      // Second call right after: throttled, no additional login attempt
      await expect(handler.getDevices()).rejects.toBeInstanceOf(MobileSessionInvalidError);
      expect(handler.login).toHaveBeenCalledTimes(1);
    });
  });

  describe('getModelCatalog', () => {
    it('should throw UnauthenticatedError if not logged in', async () => {
      await expect(handler.getModelCatalog()).rejects.toThrow(UnauthenticatedError);
    });

    it('should return the catalog from the account', async () => {
      const groups = [{ modelId: 'C710_US', modelInfoList: [] }];
      handler['winix'] = { getModelCatalog: vi.fn().mockResolvedValue(groups) } as unknown as WinixAccount;

      expect(await handler.getModelCatalog()).toEqual(groups);
    });

    it('should not re-login when the session is invalid', async () => {
      handler['auth'] = mockAuth;
      const sessionErr = new MobileSessionInvalidError('400', 'The user is not valid.', 400, 'https://example');
      handler['winix'] = { getModelCatalog: vi.fn().mockRejectedValue(sessionErr) } as unknown as WinixAccount;
      vi.spyOn(handler, 'login').mockResolvedValue(mockAuth);

      await expect(handler.getModelCatalog()).rejects.toBeInstanceOf(MobileSessionInvalidError);
      expect(handler.login).not.toHaveBeenCalled();
    });
  });

  describe('getAwsCredentials', () => {
    const credentials = { accessKeyId: 'key', secretAccessKey: 'secret', sessionToken: 'token', expiresAt: 1 };

    it('should throw UnauthenticatedError if not logged in', async () => {
      await expect(handler.getAwsCredentials()).rejects.toThrow(UnauthenticatedError);
    });

    it('should return the credentials from the account', async () => {
      handler['auth'] = mockAuth;
      handler['winix'] = { getAwsCredentials: vi.fn().mockResolvedValue(credentials) } as unknown as WinixAccount;

      expect(await handler.getAwsCredentials()).toEqual(credentials);
    });

    it('should log in again when the refresh token has expired', async () => {
      handler['auth'] = mockAuth;
      const getAwsCredentials = vi.fn().mockRejectedValueOnce(new RefreshTokenExpiredError()).mockResolvedValue(credentials);
      handler['winix'] = { getAwsCredentials } as unknown as WinixAccount;
      vi.spyOn(handler, 'login').mockResolvedValue(mockAuth);

      expect(await handler.getAwsCredentials()).toEqual(credentials);
      expect(handler.login).toHaveBeenCalledWith(mockAuth.username, mockAuth.password);
    });

    it('should pass on other errors without logging in', async () => {
      handler['auth'] = mockAuth;
      handler['winix'] = { getAwsCredentials: vi.fn().mockRejectedValue(new Error('cognito down')) } as unknown as WinixAccount;
      vi.spyOn(handler, 'login').mockResolvedValue(mockAuth);

      await expect(handler.getAwsCredentials()).rejects.toThrow('cognito down');
      expect(handler.login).not.toHaveBeenCalled();
    });
  });

  describe('setRefreshToken', () => {
    it('should write the refresh token to file', async () => {
      vi.spyOn(handler as never, 'ensureDirectoryExists').mockResolvedValue(undefined);
      await handler['setRefreshToken'](mockToken);

      expect(writeFile).toHaveBeenCalled();
    });

    it('should throw an error if writing the token fails', async () => {
      vi.spyOn(handler as never, 'ensureDirectoryExists').mockResolvedValue(undefined);
      (writeFile as Mock).mockRejectedValue(new Error('Failed to write token'));

      await expect(handler['setRefreshToken'](mockToken)).rejects.toThrow('Failed to write token');
    });
  });

  describe('ensureDirectoryExists', () => {
    it('should create the directory if it does not exist', async () => {
      await handler['ensureDirectoryExists']();

      expect(mkdir).toHaveBeenCalledWith(path.dirname(handler['refreshTokenPath']), { recursive: true });
    });

    it('should throw an error if directory creation fails', async () => {
      (mkdir as Mock).mockRejectedValue(new Error('Failed to create directory'));

      await expect(handler['ensureDirectoryExists']()).rejects.toThrow('Failed to create directory');
    });
  });
});
