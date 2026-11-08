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
}

export const storageService = new StorageService();
