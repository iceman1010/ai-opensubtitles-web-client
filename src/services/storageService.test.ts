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

    it('round-trips display metadata (fileSize, duration, subtitleCounts)', () => {
      storageService.savePendingJob({
        ...validJob,
        source: 'batch',
        fileSize: 12345,
        duration: 90,
        subtitleCounts: { characterCount: 4200 },
      });
      const job = storageService.getPendingJob();
      expect(job?.fileSize).toBe(12345);
      expect(job?.duration).toBe(90);
      expect(job?.subtitleCounts?.characterCount).toBe(4200);
    });
  });

  describe('batchSettings', () => {
    const validSettings = {
      transcriptionModel: 'whisper',
      translationModel: 'gpt',
      targetLanguage: 'cs',
      outputFormat: 'srt',
      workflowMode: 'transcribe-only' as const,
      abortOnError: true,
    };

    it('returns null when nothing stored', () => {
      expect(storageService.getBatchSettings()).toBeNull();
    });

    it('saves and retrieves batch settings', () => {
      storageService.saveBatchSettings(validSettings);
      expect(storageService.getBatchSettings()).toEqual(validSettings);
    });

    it('clearBatchSettings removes the stored settings', () => {
      storageService.saveBatchSettings(validSettings);
      storageService.clearBatchSettings();
      expect(storageService.getBatchSettings()).toBeNull();
    });

    it('returns null and clears on invalid JSON', () => {
      localStorage.setItem('ai_opensubtitles_batch_settings', '{not json');
      expect(storageService.getBatchSettings()).toBeNull();
      expect(localStorage.getItem('ai_opensubtitles_batch_settings')).toBeNull();
    });

    it('rejects an unknown workflow mode', () => {
      localStorage.setItem(
        'ai_opensubtitles_batch_settings',
        JSON.stringify({ ...validSettings, workflowMode: 'magic' })
      );
      expect(storageService.getBatchSettings()).toBeNull();
    });
  });

  describe('batchQueueSnapshot', () => {
    const validItem = {
      id: '1699999999999-0.123',
      name: 'video.mp4',
      type: 'transcription' as const,
      status: 'completed' as const,
      outputFileName: 'video.srt',
      resultUrl: 'https://example.com/results/abc.srt',
    };

    it('returns empty array when nothing stored', () => {
      expect(storageService.getBatchQueueSnapshot()).toEqual([]);
    });

    it('saves and retrieves a snapshot', () => {
      storageService.saveBatchQueueSnapshot([
        validItem,
        { id: '2', name: 'sub.srt', type: 'translation', status: 'skipped' },
      ]);
      const snapshot = storageService.getBatchQueueSnapshot();
      expect(snapshot).toHaveLength(2);
      expect(snapshot[0].resultUrl).toBe(validItem.resultUrl);
      expect(snapshot[1].status).toBe('skipped');
    });

    it('saving an empty list clears the snapshot', () => {
      storageService.saveBatchQueueSnapshot([validItem]);
      storageService.saveBatchQueueSnapshot([]);
      expect(localStorage.getItem('ai_opensubtitles_batch_queue')).toBeNull();
    });

    it('clearBatchQueueSnapshot removes the stored snapshot', () => {
      storageService.saveBatchQueueSnapshot([validItem]);
      storageService.clearBatchQueueSnapshot();
      expect(storageService.getBatchQueueSnapshot()).toEqual([]);
    });

    it('returns empty and clears on invalid JSON', () => {
      localStorage.setItem('ai_opensubtitles_batch_queue', '{not json');
      expect(storageService.getBatchQueueSnapshot()).toEqual([]);
      expect(localStorage.getItem('ai_opensubtitles_batch_queue')).toBeNull();
    });

    it('round-trips a detected language', () => {
      storageService.saveBatchQueueSnapshot([
        { ...validItem, detectedLanguage: { name: 'Czech', native: 'čeština', ISO_639_1: 'cs' } },
      ]);
      const snapshot = storageService.getBatchQueueSnapshot();
      expect(snapshot[0].detectedLanguage?.ISO_639_1).toBe('cs');
    });

    it('drops invalid items and keeps valid ones', () => {
      localStorage.setItem(
        'ai_opensubtitles_batch_queue',
        JSON.stringify([
          validItem,
          { id: '', name: 'broken.mp4', type: 'transcription', status: 'pending' },
          { id: '3', name: 'bad-status.mp4', type: 'transcription', status: 'weird' },
        ])
      );
      const snapshot = storageService.getBatchQueueSnapshot();
      expect(snapshot).toHaveLength(1);
      expect(snapshot[0].id).toBe(validItem.id);
      // The cleaned-up remainder is persisted back
      expect(JSON.parse(localStorage.getItem('ai_opensubtitles_batch_queue')!)).toHaveLength(1);
    });
  });

  describe('singleFileDraft', () => {
    const validDraft = {
      fileName: 'video.mp4',
      fileSize: 9999,
      type: 'transcription' as const,
      transcriptionOptions: { language: 'en', model: 'whisper', format: 'srt' },
      duration: 120,
      detectionCorrelationId: 'det-456',
      detectionStartedAt: Date.now() - 5000,
      updatedAt: Date.now(),
    };

    it('returns null when nothing stored', () => {
      expect(storageService.getSingleFileDraft()).toBeNull();
    });

    it('saves and retrieves a draft', () => {
      storageService.saveSingleFileDraft(validDraft);
      const draft = storageService.getSingleFileDraft();
      expect(draft?.fileName).toBe('video.mp4');
      expect(draft?.detectionCorrelationId).toBe('det-456');
      expect(draft?.transcriptionOptions?.model).toBe('whisper');
    });

    it('round-trips a completed detection result', () => {
      storageService.saveSingleFileDraft({
        ...validDraft,
        detectionCorrelationId: undefined,
        detectionStartedAt: undefined,
        detectedLanguage: { name: 'Czech', native: 'čeština', ISO_639_1: 'cs' },
      });
      const draft = storageService.getSingleFileDraft();
      expect(draft?.detectedLanguage?.ISO_639_1).toBe('cs');
      expect(draft?.detectionCorrelationId).toBeUndefined();
    });

    it('clearSingleFileDraft removes the stored draft', () => {
      storageService.saveSingleFileDraft(validDraft);
      storageService.clearSingleFileDraft();
      expect(storageService.getSingleFileDraft()).toBeNull();
    });

    it('returns null and clears on invalid JSON', () => {
      localStorage.setItem('ai_opensubtitles_single_draft', '{not json');
      expect(storageService.getSingleFileDraft()).toBeNull();
      expect(localStorage.getItem('ai_opensubtitles_single_draft')).toBeNull();
    });

    it('rejects a draft without a file name', () => {
      localStorage.setItem(
        'ai_opensubtitles_single_draft',
        JSON.stringify({ ...validDraft, fileName: '' })
      );
      expect(storageService.getSingleFileDraft()).toBeNull();
    });

    it('rejects a malformed detectedLanguage', () => {
      localStorage.setItem(
        'ai_opensubtitles_single_draft',
        JSON.stringify({ ...validDraft, detectedLanguage: { name: 123 } })
      );
      expect(storageService.getSingleFileDraft()).toBeNull();
    });
  });

  describe('searchSession', () => {
    it('returns null when nothing stored', () => {
      expect(storageService.getSearchSession()).toBeNull();
      expect(storageService.getSearchResultsCache()).toBeNull();
    });

    it('saves and merges session fields', () => {
      storageService.saveSearchSession({
        activeTab: 'subtitles',
        lastSearch: {
          kind: 'subtitles',
          params: { query: 'matrix', languages: 'en' },
          page: 0,
          submittedAt: Date.now(),
        },
      });
      storageService.saveSearchSession({
        form: {
          query: 'matrix',
          languages: 'en',
          imdb_id: '',
          parent_imdb_id: '',
          year: '',
          type: '',
          showAdvanced: true,
        },
      });

      const session = storageService.getSearchSession();
      expect(session?.activeTab).toBe('subtitles');
      expect(session?.lastSearch?.kind).toBe('subtitles');
      expect(session?.form?.showAdvanced).toBe(true);
    });

    it('round-trips a file search draft', () => {
      storageService.saveSearchSession({
        activeTab: 'file',
        fileForm: { fileName: 'movie.mkv', fileSize: 1234, hash: 'aabbccdd', language: 'cs' },
        lastSearch: {
          kind: 'file',
          moviehash: 'aabbccdd',
          language: 'cs',
          fileName: 'movie.mkv',
          page: 0,
          submittedAt: Date.now(),
        },
      });
      const session = storageService.getSearchSession();
      expect(session?.fileForm?.hash).toBe('aabbccdd');
      expect(session?.lastSearch?.kind).toBe('file');
    });

    it('allows explicitly clearing a field', () => {
      storageService.saveSearchSession({
        fileForm: { fileName: 'movie.mkv', fileSize: 1, hash: 'h', language: 'en' },
      });
      storageService.saveSearchSession({ fileForm: undefined });
      expect(storageService.getSearchSession()?.fileForm).toBeUndefined();
    });

    it('clears the session on invalid JSON', () => {
      sessionStorage.setItem('ai_opensubtitles_search_session', '{not json');
      expect(storageService.getSearchSession()).toBeNull();
      expect(sessionStorage.getItem('ai_opensubtitles_search_session')).toBeNull();
    });

    it('rejects an invalid lastSearch and clears the session', () => {
      sessionStorage.setItem(
        'ai_opensubtitles_search_session',
        JSON.stringify({
          activeTab: 'subtitles',
          lastSearch: { kind: 'wat', page: 0, submittedAt: Date.now() },
          updatedAt: Date.now(),
        })
      );
      expect(storageService.getSearchSession()).toBeNull();
    });

    it('clearSearchSession removes the stored session', () => {
      storageService.saveSearchSession({ activeTab: 'features' });
      storageService.clearSearchSession();
      expect(storageService.getSearchSession()).toBeNull();
    });
  });

  describe('searchResultsCache', () => {
    it('round-trips cached results', () => {
      storageService.saveSearchResultsCache({
        tab: 'subtitles',
        results: [{ id: 1 }, { id: 2 }],
        totalPages: 1,
        page: 0,
        cachedAt: Date.now(),
      });
      const cache = storageService.getSearchResultsCache();
      expect(cache?.tab).toBe('subtitles');
      expect(cache?.results).toHaveLength(2);
    });

    it('clears invalid JSON', () => {
      sessionStorage.setItem('ai_opensubtitles_search_results', '{not json');
      expect(storageService.getSearchResultsCache()).toBeNull();
      expect(sessionStorage.getItem('ai_opensubtitles_search_results')).toBeNull();
    });

    it('rejects a non-array results payload', () => {
      sessionStorage.setItem(
        'ai_opensubtitles_search_results',
        JSON.stringify({ tab: 'subtitles', results: {}, totalPages: 1, page: 0, cachedAt: Date.now() })
      );
      expect(storageService.getSearchResultsCache()).toBeNull();
    });

    it('clearSearchResultsCache removes the cache', () => {
      storageService.saveSearchResultsCache({
        tab: 'features',
        results: [],
        totalPages: 0,
        page: 0,
        cachedAt: Date.now(),
      });
      storageService.clearSearchResultsCache();
      expect(storageService.getSearchResultsCache()).toBeNull();
    });
  });
});
