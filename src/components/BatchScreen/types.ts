import { LanguageInfo, DetectedLanguage, ServicesInfo, QualityReport, ReadabilityReport } from '../../services/api';

export type { LanguageInfo, DetectedLanguage, ServicesInfo };

export interface BatchFile {
  id: string;
  /** Undefined for recovered pending-job entries recreated after a reload */
  file?: File;
  name: string;
  type: 'transcription' | 'translation';
  status: 'pending' | 'detecting' | 'processing' | 'completed' | 'error' | 'skipped';
  /** True for rows restored from a previous session's queue snapshot —
   *  excluded from batch processing (never re-submitted automatically) */
  restored?: boolean;
  detectedLanguage?: DetectedLanguage;
  selectedSourceLanguage?: string;
  progress?: number;
  error?: string;
  outputContent?: string;
  outputFileName?: string;
  /** Server result URL — lets completed rows be re-downloaded after a reload
   *  even when outputContent is gone */
  resultUrl?: string;
  creditsUsed?: number;
  duration?: number;
  characterCount?: number;
  /** Display-only size for rows without a File object (restored rows) */
  fileSize?: number;
  quality?: QualityReport;
  readability?: ReadabilityReport;
  qualityRefund?: number;
}

export type WorkflowMode = 'transcribe-only' | 'transcribe-and-translate';

export interface BatchSettings {
  transcriptionModel: string;
  translationModel: string;
  targetLanguage: string;
  outputFormat: string;
  workflowMode: WorkflowMode;
  abortOnError: boolean;
}

export interface BatchCreditStats {
  totalCreditsUsed: number;
  creditsPerFile: Map<string, number>;
}

export interface BatchStats {
  startTime: Date | null;
  endTime: Date | null;
  totalFilesProcessed: number;
  successfulFiles: number;
}

export interface BatchScreenConfig {
  username?: string;
  debugMode?: boolean;
  debugLevel?: number;
  audio_language_detection_time?: number;
  pollingIntervalSeconds?: number;
  pollingTimeoutSeconds?: number;
  defaultFilenameFormat?: string;
}

export interface BatchScreenProps {
  config: BatchScreenConfig;
  setAppProcessing: (processing: boolean, task?: string) => void;
  onProcessingStateChange?: (isProcessing: boolean) => void;
  onEstimatedCostChange?: (cost: number | null) => void;
}

export interface QueueAnalysis {
  hasTranscriptionFiles: boolean;
  hasTranslationFiles: boolean;
}

export interface UiState {
  transcriptionEnabled: boolean;
  translationEnabled: boolean;
  chainingEnabled: boolean;
  shouldDisableChaining: boolean;
}
