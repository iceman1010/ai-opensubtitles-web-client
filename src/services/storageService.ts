import type { SubtitleSearchParams, FeatureSearchParams } from './api/types';

export interface AppConfig {
  username?: string;
  password?: string;
  apiKey?: string;
  lastUsedLanguage?: string;
  debugMode?: boolean;
  debugLevel?: number;
  cacheExpirationHours?: number;
  apiBaseUrl?: string;
  apiUrlParameter?: string;
  userId?: number;
  autoLanguageDetection?: boolean;
  darkMode?: boolean;
  pollingIntervalSeconds?: number;
  pollingTimeoutSeconds?: number;
  hideRecentMediaInfoPanel?: boolean;
  defaultFilenameFormat?: string;
  audio_language_detection_time?: number;
  persistDownloadQueue?: boolean;
  betaMode?: boolean;
  serverDevMode?: boolean;
  preferredTranslationModel?: string;
  preferredTranslationLanguage?: string;
  preferredTranscriptionEngine?: string;
  credits?: {
    used: number;
    remaining: number;
  };
}

const CONFIG_KEY = 'ai_opensubtitles_config';
const TOKEN_KEY = 'ai_opensubtitles_token';
const TOKEN_EXPIRY_KEY = 'ai_opensubtitles_token_expiry';
const REMEMBER_ME_KEY = 'ai_opensubtitles_remember_me';
const PENDING_JOB_KEY = 'ai_opensubtitles_pending_job';
const SINGLE_DRAFT_KEY = 'ai_opensubtitles_single_draft';
const BATCH_SETTINGS_KEY = 'ai_opensubtitles_batch_settings';
const BATCH_QUEUE_KEY = 'ai_opensubtitles_batch_queue';
const SEARCH_SESSION_KEY = 'ai_opensubtitles_search_session';
const SEARCH_RESULTS_KEY = 'ai_opensubtitles_search_results';
const TOKEN_VALIDITY_HOURS = 6;

// A server-side job (transcription/translation) that was submitted but whose
// result has not been delivered yet. Persisted so the client can resume
// polling after a reload, crash, or session expiry instead of orphaning the
// job (which would charge the user on completion without ever showing the result).
export interface PendingJob {
  correlationId: string;
  type: 'transcription' | 'translation';
  fileName: string;
  /** Output language code (transcription language / translation destination) */
  language: string;
  /** Model/API id used, for filename generation */
  model: string;
  /** Output subtitle format (srt/vtt/txt) */
  format: string;
  /** Date.now() at submission — used to discard stale jobs */
  submittedAt: number;
  /** Which screen submitted the job — each screen resumes only its own.
   *  Absent = single-file screen (field added after first release). */
  source?: 'single' | 'batch';
  // ── Display-only fields used to restore the page state on resume.
  //  The media itself is NOT stored: by submission time the server already
  //  has the audio and polling never re-uploads anything.
  fileSize?: number;
  /** Audio/video duration in seconds (transcription jobs) */
  duration?: number;
  /** Subtitle counts (translation jobs) */
  subtitleCounts?: { characterCount: number; wordCount?: number; lineCount?: number };
}

function isValidPendingJob(value: any): value is PendingJob {
  return (
    value &&
    typeof value.correlationId === 'string' && value.correlationId.length > 0 &&
    (value.type === 'transcription' || value.type === 'translation') &&
    typeof value.fileName === 'string' &&
    typeof value.language === 'string' &&
    typeof value.model === 'string' &&
    typeof value.format === 'string' &&
    typeof value.submittedAt === 'number' && !isNaN(value.submittedAt) &&
    (value.source === undefined || value.source === 'single' || value.source === 'batch')
  );
}

// Batch screen settings, persisted so a reload restores the user's selections
// (models, target language, output format, workflow mode).
export interface PersistedBatchSettings {
  transcriptionModel: string;
  translationModel: string;
  targetLanguage: string;
  outputFormat: string;
  workflowMode: 'transcribe-only' | 'transcribe-and-translate';
  abortOnError: boolean;
}

function isValidBatchSettings(value: any): value is PersistedBatchSettings {
  return (
    value &&
    typeof value.transcriptionModel === 'string' &&
    typeof value.translationModel === 'string' &&
    typeof value.targetLanguage === 'string' &&
    typeof value.outputFormat === 'string' &&
    (value.workflowMode === 'transcribe-only' || value.workflowMode === 'transcribe-and-translate') &&
    typeof value.abortOnError === 'boolean'
  );
}

// Metadata-only mirror of a batch queue entry, persisted on every queue change
// so the queue can be restored after a reload. Media and result CONTENT are
// never stored — completed rows keep only the server result URL, which makes
// them re-downloadable; never-submitted rows come back as reminders to re-add
// the file (the File object itself cannot survive a reload).
export interface BatchQueueSnapshotItem {
  id: string;
  name: string;
  type: 'transcription' | 'translation';
  status: 'pending' | 'detecting' | 'processing' | 'completed' | 'error' | 'skipped';
  fileSize?: number;
  duration?: number;
  characterCount?: number;
  creditsUsed?: number;
  selectedSourceLanguage?: string;
  /** Language detected before the reload — restored rows show it, and re-added
   *  files with the same name inherit it (so detection doesn't have to re-run) */
  detectedLanguage?: { name: string; native?: string; ISO_639_1?: string };
  error?: string;
  outputFileName?: string;
  resultUrl?: string;
}

const BATCH_QUEUE_STATUSES = ['pending', 'detecting', 'processing', 'completed', 'error', 'skipped'];

function isValidBatchQueueItem(value: any): value is BatchQueueSnapshotItem {
  return (
    value &&
    typeof value.id === 'string' && value.id.length > 0 &&
    typeof value.name === 'string' && value.name.length > 0 &&
    (value.type === 'transcription' || value.type === 'translation') &&
    BATCH_QUEUE_STATUSES.includes(value.status) &&
    (value.resultUrl === undefined || typeof value.resultUrl === 'string') &&
    (value.detectedLanguage === undefined || typeof value.detectedLanguage.name === 'string')
  );
}

// Pre-submission state of the Single File screen ("draft"): the file is
// staged, options chosen, and language detection may be running — but nothing
// has been submitted yet (no PendingJob exists). Persisted so a reload during
// file preparation doesn't lose the setup. The media itself is NOT stored —
// the draft restores everything except the File object, which the user must
// re-pick (a same-name re-pick merges seamlessly).
export interface SingleFileDraft {
  fileName: string;
  fileSize?: number;
  type: 'transcription' | 'translation';
  transcriptionOptions?: { language: string; model: string; format: string };
  translationOptions?: { sourceLanguage: string; destinationLanguage: string; model: string; format: string };
  duration?: number;
  subtitleCounts?: { characterCount: number; wordCount?: number; lineCount?: number };
  /** Completed language-detection result (text detection returns instantly;
   *  audio detection after polling) */
  detectedLanguage?: { name: string; native?: string; ISO_639_1: string };
  /** In-flight AUDIO language detection — the server keeps processing after a
   *  reload, so polling can be resumed instead of re-uploading the audio.
   *  Text detection is synchronous and never needs resuming. */
  detectionCorrelationId?: string;
  /** Date.now() when audio language detection was initiated */
  detectionStartedAt?: number;
  updatedAt: number;
}

function isValidSingleFileDraft(value: any): value is SingleFileDraft {
  return (
    value &&
    typeof value.fileName === 'string' && value.fileName.length > 0 &&
    (value.type === 'transcription' || value.type === 'translation') &&
    typeof value.updatedAt === 'number' && !isNaN(value.updatedAt) &&
    (value.detectionCorrelationId === undefined || typeof value.detectionCorrelationId === 'string') &&
    (value.detectedLanguage === undefined ||
      (typeof value.detectedLanguage.name === 'string' &&
        typeof value.detectedLanguage.ISO_639_1 === 'string'))
  );
}

// ── Search screen session state ──
// Kept in sessionStorage (not localStorage): it must survive a reload but not
// leak into new tabs or reappear days later. Searches are free, so the last
// search can simply be re-run when its cached results have expired.
export type SearchTabId = 'subtitles' | 'features' | 'file';

export interface SearchFormSnapshot {
  query: string;
  languages: string;
  imdb_id: string;
  parent_imdb_id: string;
  year: string;
  type: string;
  showAdvanced: boolean;
}

export type SearchLastSearch =
  | { kind: 'subtitles'; params: SubtitleSearchParams; page: number; submittedAt: number }
  | { kind: 'features'; params: FeatureSearchParams; page: number; submittedAt: number }
  | { kind: 'file'; moviehash: string; language: string; fileName: string; page: number; submittedAt: number };

export interface SearchSessionSnapshot {
  activeTab: SearchTabId;
  /** Only set when the user actually submitted a search — drives re-running it */
  lastSearch?: SearchLastSearch;
  /** Form draft, written on every change so a reload never loses typed input */
  form?: SearchFormSnapshot;
  /** File-tab draft: the hash is all a file search needs, so this fully resumes */
  fileForm?: { fileName: string; fileSize: number; hash: string; language: string };
  updatedAt: number;
}

// Cached results of the last search, restored instantly on reload. Short TTL —
// expiring results are simply re-fetched instead of being shown stale.
export interface SearchResultsSnapshot {
  tab: SearchTabId;
  results: unknown[];
  totalPages: number;
  page: number;
  cachedAt: number;
}

const SEARCH_TABS: SearchTabId[] = ['subtitles', 'features', 'file'];

function isValidSearchLastSearch(value: any): value is SearchLastSearch {
  if (!value || typeof value !== 'object') return false;
  if (value.kind !== 'subtitles' && value.kind !== 'features' && value.kind !== 'file') return false;
  if (typeof value.page !== 'number' || isNaN(value.page)) return false;
  if (typeof value.submittedAt !== 'number' || isNaN(value.submittedAt)) return false;
  if (value.kind === 'file') {
    return (
      typeof value.moviehash === 'string' && value.moviehash.length > 0 &&
      typeof value.language === 'string' &&
      typeof value.fileName === 'string'
    );
  }
  return !!value.params && typeof value.params === 'object';
}

function isValidSearchSession(value: any): value is SearchSessionSnapshot {
  return (
    value &&
    SEARCH_TABS.includes(value.activeTab) &&
    typeof value.updatedAt === 'number' && !isNaN(value.updatedAt) &&
    (value.lastSearch === undefined || isValidSearchLastSearch(value.lastSearch)) &&
    (value.form === undefined ||
      (value.form && typeof value.form.query === 'string' && typeof value.form.languages === 'string')) &&
    (value.fileForm === undefined ||
      (value.fileForm &&
        typeof value.fileForm.fileName === 'string' &&
        typeof value.fileForm.hash === 'string'))
  );
}

function isValidSearchResults(value: any): value is SearchResultsSnapshot {
  return (
    value &&
    SEARCH_TABS.includes(value.tab) &&
    Array.isArray(value.results) &&
    typeof value.totalPages === 'number' && !isNaN(value.totalPages) &&
    typeof value.page === 'number' && !isNaN(value.page) &&
    typeof value.cachedAt === 'number' && !isNaN(value.cachedAt)
  );
}

class StorageService {
  getConfig(): AppConfig {
    try {
      const raw = localStorage.getItem(CONFIG_KEY);
      return raw ? JSON.parse(raw) : ({} as AppConfig);
    } catch {
      return {} as AppConfig;
    }
  }

  saveConfig(partialConfig: Partial<AppConfig>): boolean {
    try {
      const current = this.getConfig();
      const merged = { ...current, ...partialConfig };
      localStorage.setItem(CONFIG_KEY, JSON.stringify(merged));
      return true;
    } catch (error) {
      console.error('Failed to save config:', error);
      return false;
    }
  }

  resetAllSettings(): boolean {
    try {
      localStorage.removeItem(CONFIG_KEY);
      this.clearToken();
      return true;
    } catch {
      return false;
    }
  }

  getValidToken(): string | null {
    try {
      const token = localStorage.getItem(TOKEN_KEY);
      const expiry = localStorage.getItem(TOKEN_EXPIRY_KEY);
      if (!token || !expiry) return null;
      if (Date.now() > parseInt(expiry, 10)) {
        this.clearToken();
        return null;
      }
      return token;
    } catch {
      return null;
    }
  }

  saveToken(token: string): void {
    localStorage.setItem(TOKEN_KEY, token);
    localStorage.setItem(
      TOKEN_EXPIRY_KEY,
      String(Date.now() + TOKEN_VALIDITY_HOURS * 3600 * 1000)
    );
  }

  clearToken(): void {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(TOKEN_EXPIRY_KEY);
  }

  clearCredentials(): void {
    try {
      const current = this.getConfig();
      delete current.username;
      delete current.password;
      localStorage.setItem(CONFIG_KEY, JSON.stringify(current));
    } catch {
      // ignore
    }
  }

  getRememberMe(): boolean {
    return localStorage.getItem(REMEMBER_ME_KEY) === 'true';
  }

  setRememberMe(value: boolean): void {
    localStorage.setItem(REMEMBER_ME_KEY, String(value));
  }

  getSessionId(): string {
    let id = sessionStorage.getItem('session_id');
    if (!id) {
      id = crypto.randomUUID();
      sessionStorage.setItem('session_id', id);
    }
    return id;
  }

  savePendingJob(job: PendingJob): void {
    try {
      localStorage.setItem(PENDING_JOB_KEY, JSON.stringify(job));
    } catch (error) {
      console.error('Failed to save pending job:', error);
    }
  }

  getPendingJob(): PendingJob | null {
    try {
      const raw = localStorage.getItem(PENDING_JOB_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!isValidPendingJob(parsed)) {
        this.clearPendingJob();
        return null;
      }
      return parsed;
    } catch {
      this.clearPendingJob();
      return null;
    }
  }

  clearPendingJob(): void {
    try {
      localStorage.removeItem(PENDING_JOB_KEY);
    } catch {
      // ignore
    }
  }

  getBatchSettings(): PersistedBatchSettings | null {
    try {
      const raw = localStorage.getItem(BATCH_SETTINGS_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!isValidBatchSettings(parsed)) {
        this.clearBatchSettings();
        return null;
      }
      return parsed;
    } catch {
      this.clearBatchSettings();
      return null;
    }
  }

  saveBatchSettings(settings: PersistedBatchSettings): void {
    try {
      localStorage.setItem(BATCH_SETTINGS_KEY, JSON.stringify(settings));
    } catch (error) {
      console.error('Failed to save batch settings:', error);
    }
  }

  clearBatchSettings(): void {
    try {
      localStorage.removeItem(BATCH_SETTINGS_KEY);
    } catch {
      // ignore
    }
  }

  getBatchQueueSnapshot(): BatchQueueSnapshotItem[] {
    try {
      const raw = localStorage.getItem(BATCH_QUEUE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        this.clearBatchQueueSnapshot();
        return [];
      }
      const valid = parsed.filter(isValidBatchQueueItem);
      if (valid.length !== parsed.length) {
        // Some entries were invalid — persist the cleaned-up remainder
        this.saveBatchQueueSnapshot(valid);
      }
      return valid;
    } catch {
      this.clearBatchQueueSnapshot();
      return [];
    }
  }

  saveBatchQueueSnapshot(items: BatchQueueSnapshotItem[]): void {
    try {
      if (items.length === 0) {
        this.clearBatchQueueSnapshot();
        return;
      }
      localStorage.setItem(BATCH_QUEUE_KEY, JSON.stringify(items));
    } catch (error) {
      console.error('Failed to save batch queue snapshot:', error);
    }
  }

  clearBatchQueueSnapshot(): void {
    try {
      localStorage.removeItem(BATCH_QUEUE_KEY);
    } catch {
      // ignore
    }
  }

  getSingleFileDraft(): SingleFileDraft | null {
    try {
      const raw = localStorage.getItem(SINGLE_DRAFT_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!isValidSingleFileDraft(parsed)) {
        this.clearSingleFileDraft();
        return null;
      }
      return parsed;
    } catch {
      this.clearSingleFileDraft();
      return null;
    }
  }

  saveSingleFileDraft(draft: SingleFileDraft): void {
    try {
      localStorage.setItem(SINGLE_DRAFT_KEY, JSON.stringify(draft));
    } catch (error) {
      console.error('Failed to save single-file draft:', error);
    }
  }

  clearSingleFileDraft(): void {
    try {
      localStorage.removeItem(SINGLE_DRAFT_KEY);
    } catch {
      // ignore
    }
  }

  // ── Search screen session (sessionStorage: survives reloads, not new tabs) ──

  getSearchSession(): SearchSessionSnapshot | null {
    try {
      const raw = sessionStorage.getItem(SEARCH_SESSION_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!isValidSearchSession(parsed)) {
        this.clearSearchSession();
        return null;
      }
      return parsed;
    } catch {
      this.clearSearchSession();
      return null;
    }
  }

  saveSearchSession(partial: Partial<SearchSessionSnapshot>): void {
    try {
      const current = this.getSearchSession();
      // `in` checks let callers explicitly clear a field by passing undefined
      const merged: SearchSessionSnapshot = {
        activeTab: partial.activeTab ?? current?.activeTab ?? 'features',
        lastSearch: 'lastSearch' in partial ? partial.lastSearch : current?.lastSearch,
        form: 'form' in partial ? partial.form : current?.form,
        fileForm: 'fileForm' in partial ? partial.fileForm : current?.fileForm,
        updatedAt: Date.now(),
      };
      sessionStorage.setItem(SEARCH_SESSION_KEY, JSON.stringify(merged));
    } catch (error) {
      console.error('Failed to save search session:', error);
    }
  }

  clearSearchSession(): void {
    try {
      sessionStorage.removeItem(SEARCH_SESSION_KEY);
    } catch {
      // ignore
    }
  }

  getSearchResultsCache(): SearchResultsSnapshot | null {
    try {
      const raw = sessionStorage.getItem(SEARCH_RESULTS_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!isValidSearchResults(parsed)) {
        this.clearSearchResultsCache();
        return null;
      }
      return parsed;
    } catch {
      this.clearSearchResultsCache();
      return null;
    }
  }

  saveSearchResultsCache(snapshot: SearchResultsSnapshot): void {
    try {
      const serialized = JSON.stringify(snapshot);
      // Don't let huge result sets break the session quota — falling back to
      // a fresh search is always possible, so skip the cache instead.
      if (serialized.length > 2 * 1024 * 1024) {
        this.clearSearchResultsCache();
        return;
      }
      sessionStorage.setItem(SEARCH_RESULTS_KEY, serialized);
    } catch (error) {
      console.error('Failed to save search results cache:', error);
      this.clearSearchResultsCache();
    }
  }

  clearSearchResultsCache(): void {
    try {
      sessionStorage.removeItem(SEARCH_RESULTS_KEY);
    } catch {
      // ignore
    }
  }
}

export const storageService = new StorageService();
