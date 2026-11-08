import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { storageService } from './storageService';

describe('StorageService', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2025-01-01T00:00:00Z'));
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('config', () => {
    it('getConfig returns empty object when nothing stored', () => {
      expect(storageService.getConfig()).toEqual({});
    });

    it('saveConfig merges with existing config', () => {
      storageService.saveConfig({ username: 'alice' });
      storageService.saveConfig({ debugMode: true });
      const config = storageService.getConfig();
      expect(config.username).toBe('alice');
      expect(config.debugMode).toBe(true);
    });

    it('resetAllSettings clears config and token', () => {
      storageService.saveConfig({ username: 'bob' });
      storageService.saveToken('tok123');
      storageService.resetAllSettings();
      expect(storageService.getConfig()).toEqual({});
      expect(storageService.getValidToken()).toBeNull();
    });
  });

  describe('token', () => {
    it('saves and retrieves a valid token', () => {
      storageService.saveToken('mytoken');
      expect(storageService.getValidToken()).toBe('mytoken');
    });

    it('returns null when token has expired (6h)', () => {
      storageService.saveToken('mytoken');
      vi.advanceTimersByTime(7 * 60 * 60 * 1000); // 7 hours
      expect(storageService.getValidToken()).toBeNull();
    });

    it('returns token before expiry', () => {
      storageService.saveToken('mytoken');
      vi.advanceTimersByTime(5 * 60 * 60 * 1000); // 5 hours
      expect(storageService.getValidToken()).toBe('mytoken');
    });

    it('clearToken removes token', () => {
      storageService.saveToken('mytoken');
      storageService.clearToken();
      expect(storageService.getValidToken()).toBeNull();
    });
  });

  describe('sessionId', () => {
    it('generates and persists a session ID', () => {
      // Mock crypto.randomUUID since happy-dom may not have it
      const mockUUID = '12345678-1234-1234-1234-123456789abc';
      vi.stubGlobal('crypto', { ...crypto, randomUUID: () => mockUUID });

      const id = storageService.getSessionId();
      expect(id).toBe(mockUUID);

      // Second call returns same value from sessionStorage
      expect(storageService.getSessionId()).toBe(mockUUID);

      vi.unstubAllGlobals();
    });

    it('reuses existing sessionStorage value', () => {
      sessionStorage.setItem('session_id', 'existing-id');
      expect(storageService.getSessionId()).toBe('existing-id');
    });
  });

  describe('pendingJob', () => {
    const validJob = {
      correlationId: 'corr-123',
      type: 'transcription' as const,
      fileName: 'video.mp4',
      language: 'en',
      model: 'whisper',
      format: 'srt',
      submittedAt: Date.now(),
    };

    it('returns null when nothing stored', () => {
      expect(storageService.getPendingJob()).toBeNull();
    });

    it('saves and retrieves a pending job', () => {
      storageService.savePendingJob(validJob);
      expect(storageService.getPendingJob()).toEqual(validJob);
    });

    it('clearPendingJob removes the stored job', () => {
      storageService.savePendingJob(validJob);
      storageService.clearPendingJob();
      expect(storageService.getPendingJob()).toBeNull();
    });

    it('returns null and clears on invalid JSON', () => {
      localStorage.setItem('ai_opensubtitles_pending_job', '{not json');
      expect(storageService.getPendingJob()).toBeNull();
      expect(localStorage.getItem('ai_opensubtitles_pending_job')).toBeNull();
    });

    it('returns null and clears on malformed job shape', () => {
      localStorage.setItem(
        'ai_opensubtitles_pending_job',
        JSON.stringify({ correlationId: '', type: 'transcription' })
      );
      expect(storageService.getPendingJob()).toBeNull();
      expect(localStorage.getItem('ai_opensubtitles_pending_job')).toBeNull();
    });

    it('rejects an unknown job type', () => {
      localStorage.setItem(
        'ai_opensubtitles_pending_job',
        JSON.stringify({ ...validJob, type: 'something-else' })
      );
      expect(storageService.getPendingJob()).toBeNull();
    });

    it('accepts a job with source single or batch', () => {
      storageService.savePendingJob({ ...validJob, source: 'batch' });
      expect(storageService.getPendingJob()?.source).toBe('batch');
      storageService.savePendingJob({ ...validJob, source: 'single' });
      expect(storageService.getPendingJob()?.source).toBe('single');
    });

    it('rejects an unknown source', () => {
      localStorage.setItem(
        'ai_opensubtitles_pending_job',
        JSON.stringify({ ...validJob, source: 'other' })
      );
      expect(storageService.getPendingJob()).toBeNull();
    });
  });
});
