import { useState, useCallback, useRef, useEffect } from 'react';
import { QualityReport, ReadabilityReport, LanguageInfo } from '../../../services/api';
import { BatchFile, BatchSettings, BatchScreenConfig, BatchStats } from '../types';
import { isVideoFile, isAudioFile } from '../../../utils/fileTypeUtils';
import { resolveLanguageForApi } from '../../../utils/languageMapper';
import { storageService, PendingJob } from '../../../services/storageService';
import { POSSIBLY_SUBMITTED_WARNING } from '../../../utils/networkUtils';
import { track } from '../../../utils/analytics';

interface BatchProcessorApi {
  initiateTranscription: (file: File | Blob, options: any) => Promise<any>;
  checkTranscriptionStatus: (correlationId: string) => Promise<any>;
  initiateTranslation: (file: File | Blob, options: any) => Promise<any>;
  checkTranslationStatus: (correlationId: string) => Promise<any>;
  downloadFile: (url: string) => Promise<any>;
}

type GenerateOutputFileNameFn = (
  originalFileName: string,
  type: 'transcription' | 'translation',
  targetLanguage: string,
  outputFormat: string,
  translationModel: string,
  transcriptionModel: string,
  getTranslationLanguageNameSync: (model: string, code: string) => string | undefined,
  getTranscriptionLanguageNameSync: (model: string, code: string) => string | undefined,
  defaultFilenameFormat?: string,
) => string;

interface ProcessResult {
  content?: string;
  /** Server result URL — persisted so completed outputs stay re-downloadable
   *  across reloads (outputContent itself is not persisted) */
  url?: string;
  quality?: QualityReport;
  readability?: ReadabilityReport;
  qualityRefund?: number;
}

const extractQuality = (data: any): Pick<ProcessResult, 'quality' | 'readability' | 'qualityRefund'> => ({
  quality: data?.quality,
  readability: data?.readability,
  qualityRefund: typeof data?.quality_refund === 'number' ? data.quality_refund : undefined,
});

interface UseBatchProcessorOptions {
  config: BatchScreenConfig;
  setAppProcessing: (processing: boolean, task?: string) => void;
  api: BatchProcessorApi;
  getTranscriptionLanguages: (model: string) => LanguageInfo[];
  getTranslationLanguages: (model: string) => LanguageInfo[];
}

export const useBatchProcessor = ({
  config,
  setAppProcessing,
  api,
  getTranscriptionLanguages,
  getTranslationLanguages,
}: UseBatchProcessorOptions) => {
  const [isProcessing, setIsProcessing] = useState(false);
  const [currentFileIndex, setCurrentFileIndex] = useState(-1);
  const [overallProgress, setOverallProgress] = useState(0);
  const [showCompletionSummary, setShowCompletionSummary] = useState(false);
  const [showLanguageValidationModal, setShowLanguageValidationModal] = useState(false);
  const [batchStats, setBatchStats] = useState<BatchStats>({
    startTime: null,
    endTime: null,
    totalFilesProcessed: 0,
    successfulFiles: 0,
  });

  const processingRef = useRef(false);
  const shouldStopRef = useRef(false);
  const batchSettingsRef = useRef<BatchSettings | null>(null);
  const pollingIntervalMs = (config.pollingIntervalSeconds || 10) * 1000;
  const pollingTimeoutMs = (config.pollingTimeoutSeconds || 7200) * 1000;

  useEffect(() => {
    if (!isProcessing) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [isProcessing]);

  const pollForCompletion = useCallback(async (
    correlationId: string,
    type: 'transcription' | 'translation',
    fileId: string,
    onUpdateProgress: (progress: number) => void,
    startedAt?: number,
  ): Promise<any> => {
    // startedAt: for resumed jobs, count elapsed time from the original
    // submission so the polling timeout still applies across reloads
    const startTime = startedAt ?? Date.now();

    return new Promise((resolve, reject) => {
      let timerId: ReturnType<typeof setTimeout> | null = null;
      let settled = false;

      const onVisible = () => {
        // Background tabs throttle setTimeout chains heavily — catch up
        // immediately whenever the tab becomes visible again
        if (document.visibilityState === 'visible' && !settled && !shouldStopRef.current) {
          if (timerId !== null) clearTimeout(timerId);
          poll();
        }
      };

      const settle = (fn: () => void) => {
        settled = true;
        if (timerId !== null) clearTimeout(timerId);
        document.removeEventListener('visibilitychange', onVisible);
        fn();
      };

      const scheduleNext = () => {
        if (timerId !== null) clearTimeout(timerId);
        timerId = setTimeout(poll, pollingIntervalMs);
      };

      const poll = async () => {
        if (settled) return;
        if (shouldStopRef.current) {
          // User stopped the batch — the job may still complete server-side and
          // be charged, so KEEP the persisted job for later resume
          settle(() => reject(new Error('Processing stopped by user')));
          return;
        }

        const elapsedMs = Date.now() - startTime;
        const elapsedSeconds = Math.floor(elapsedMs / 1000);

        try {
          const result = type === 'transcription'
            ? await api.checkTranscriptionStatus(correlationId)
            : await api.checkTranslationStatus(correlationId);

          if (settled) return;

          setAppProcessing(true, `${type.charAt(0).toUpperCase() + type.slice(1)} in progress... (${elapsedSeconds}s elapsed)`);

          if (result.status === 'COMPLETED') {
            // Result delivered — stop tracking the job
            storageService.clearPendingJob();
            settle(() => resolve(result));
          } else if (result.status === 'ERROR') {
            // Terminal server-side failure — no result will come
            storageService.clearPendingJob();
            settle(() => reject(new Error(result.errors?.join(', ') || `${type} failed`)));
          } else if (result.status === 'TIMEOUT' || elapsedMs >= pollingTimeoutMs) {
            storageService.clearPendingJob();
            settle(() => reject(new Error(`${type} timed out`)));
          } else {
            const progressBase = type === 'transcription' ? 25 : 50;
            const timeRatio = Math.min(elapsedMs / (5 * 60 * 1000), 1);
            const progressIncrement = timeRatio * 30;
            onUpdateProgress(Math.min(90, progressBase + progressIncrement));
            scheduleNext();
          }
        } catch (error: any) {
          if (settled) return;

          if (error.status === 401 || error.status === 403) {
            // Session expired — KEEP the persisted job; tracking resumes
            // automatically once the user reconnects
            settle(() => reject(error));
            return;
          }

          if (Date.now() - startTime >= pollingTimeoutMs) {
            storageService.clearPendingJob();
            settle(() => reject(new Error(`${type} timed out`)));
            return;
          }

          // Transient error (network glitch, 5xx, rate limit) — keep the job
          // and keep retrying until the overall timeout
          scheduleNext();
        }
      };

      document.addEventListener('visibilitychange', onVisible);

      poll();
    });
  }, [api, setAppProcessing, pollingIntervalMs, pollingTimeoutMs]);

  const processFile = useCallback(async (
    file: BatchFile,
    index: number,
    total: number,
    updateFileCredits: (fileId: string, credits: number) => void,
    generateOutputFileNameFn: (
      originalFileName: string,
      type: 'transcription' | 'translation',
      targetLanguage: string,
      outputFormat: string,
      translationModel: string,
      transcriptionModel: string,
      getTranslationLanguageNameSync: (model: string, code: string) => string | undefined,
      getTranscriptionLanguageNameSync: (model: string, code: string) => string | undefined,
      defaultFilenameFormat?: string,
    ) => string,
    getTranslationLanguageNameSync: (model: string, code: string) => string | undefined,
    getTranscriptionLanguageNameSync: (model: string, code: string) => string | undefined,
  ) => {
    const settings = batchSettingsRef.current;
    if (!settings) return;

    try {
      setAppProcessing(true, `Processing file ${index + 1}/${total}: ${file.name}`);

      const result: ProcessResult | undefined = file.type === 'transcription'
        ? await processTranscriptionFile(
          file, settings, updateFileCredits, generateOutputFileNameFn,
          getTranslationLanguageNameSync, getTranscriptionLanguageNameSync,
        )
        : await processTranslationFile(
          file, settings, updateFileCredits, generateOutputFileNameFn,
          getTranslationLanguageNameSync, getTranscriptionLanguageNameSync,
        );
      return result;
    } catch (error: any) {
      const { logger } = await import('../../../utils/errorLogger');
      logger.error('BatchScreen', `Failed to process file: ${file.name}`, error);
      if (settings.abortOnError) throw error;
    }
  }, [setAppProcessing, api.downloadFile, config.defaultFilenameFormat, pollForCompletion, getTranscriptionLanguages, getTranslationLanguages]);

  const processTranscriptionFile = async (
    file: BatchFile,
    settings: BatchSettings,
    updateFileCredits: (fileId: string, credits: number) => void,
    generateOutputFileNameFn: (
      originalFileName: string,
      type: 'transcription' | 'translation',
      targetLanguage: string,
      outputFormat: string,
      translationModel: string,
      transcriptionModel: string,
      getTranslationLanguageNameSync: (model: string, code: string) => string | undefined,
      getTranscriptionLanguageNameSync: (model: string, code: string) => string | undefined,
      defaultFilenameFormat?: string,
    ) => string,
    getTranslationLanguageNameSync: (model: string, code: string) => string | undefined,
    getTranscriptionLanguageNameSync: (model: string, code: string) => string | undefined,
  ): Promise<ProcessResult> => {
    // Recovered pending-job entries have no File object — they are only ever
    // tracked via resume, never re-submitted
    if (!file.file) {
      throw new Error(`Original file for "${file.name}" is no longer available — cannot re-submit`);
    }

    let fileToProcess: File | Blob = file.file;
    const updateProgress = (pct: number) => {
      // progress updates are handled via setQueue in the main component
    };

    if (isVideoFile(file.name)) {
      setAppProcessing(true, `Extracting audio from video for ${file.name}...`);
      const { ffmpegService } = await import('../../../services/ffmpegService');
      fileToProcess = await ffmpegService.extractAudioFromVideo(file.file);
    } else if (isAudioFile(file.name)) {
      const ext = file.name.toLowerCase().split('.').pop();
      const directFormats = ['mp3', 'wav', 'flac', 'm4a'];
      if (ext && !directFormats.includes(ext)) {
        setAppProcessing(true, `Converting audio format for ${file.name}...`);
        const { ffmpegService } = await import('../../../services/ffmpegService');
        fileToProcess = await ffmpegService.convertAudioToMp3(file.file);
      }
    }

    setAppProcessing(true, `Initiating transcription for ${file.name}...`);

    const transcriptionApiLanguages = getTranscriptionLanguages(settings.transcriptionModel);

    const transcriptionLanguage = resolveLanguageForApi(
      file.selectedSourceLanguage || file.detectedLanguage?.ISO_639_1,
      transcriptionApiLanguages,
    );

    const initResult = await api.initiateTranscription(fileToProcess, {
      language: transcriptionLanguage,
      api: settings.transcriptionModel,
      returnContent: true,
    });

    if (initResult.status === 'ERROR') {
      const initiationError = new Error(initResult.errors?.join(', ') || 'Transcription initiation failed');
      if (initResult.possiblySubmitted) {
        (initiationError as any).possiblySubmitted = true;
      }
      throw initiationError;
    }

    const transcriptionSubmittedAt = Date.now();
    track('job_submitted', {
      job_type: 'transcribe',
      model: settings.transcriptionModel,
      language: transcriptionLanguage || '',
    });

    if (initResult.correlation_id) {
      // Persist so tracking survives reloads, crashes, and session expiry —
      // cleared once the result is delivered (or the job fails). Only display
      // metadata is kept; the media is already on the server.
      storageService.savePendingJob({
        correlationId: initResult.correlation_id,
        type: 'transcription',
        source: 'batch',
        fileName: file.name,
        language: transcriptionLanguage || '',
        model: settings.transcriptionModel,
        format: settings.outputFormat,
        submittedAt: transcriptionSubmittedAt,
        fileSize: file.file.size,
        duration: file.duration,
      });
    }

    let transcriptionResult: any;
    if (initResult.status === 'COMPLETED' && initResult.data) {
      if (typeof initResult.data.total_price === 'number' && initResult.data.total_price > 0) {
        updateFileCredits(file.id, initResult.data.total_price);
      }
      transcriptionResult = initResult;
    } else if (initResult.correlation_id) {
      transcriptionResult = await pollForCompletion(initResult.correlation_id, 'transcription', file.id, updateProgress);
    } else {
      throw new Error('No correlation ID received for transcription');
    }

    track('job_completed', {
      job_type: 'transcribe',
      credits_spent: typeof transcriptionResult.data?.total_price === 'number' ? transcriptionResult.data.total_price : 0,
      duration_s: Math.max(0, Math.round((Date.now() - transcriptionSubmittedAt) / 1000)),
    });

    let outputContent = transcriptionResult.data?.return_content;
    if (!outputContent && transcriptionResult.data?.url) {
      const dl = await api.downloadFile(transcriptionResult.data.url);
      if (dl.success && dl.content) outputContent = dl.content;
    }

    const enableChaining = settings.workflowMode === 'transcribe-and-translate';
    if (enableChaining && outputContent) {
      setAppProcessing(true, `Starting translation chain for ${file.name}...`);

      const subtitleBlob = new Blob([outputContent], { type: 'text/plain' });

      const translationApiLanguages = getTranslationLanguages(settings.translationModel);

      const chainSourceLang = resolveLanguageForApi(
        file.selectedSourceLanguage || file.detectedLanguage?.ISO_639_1,
        translationApiLanguages,
      );

      const translationInitResult = await api.initiateTranslation(subtitleBlob, {
        translateFrom: chainSourceLang,
        translateTo: settings.targetLanguage,
        api: settings.translationModel,
        returnContent: true,
      });

      if (translationInitResult.status === 'ERROR') {
        const initiationError = new Error(translationInitResult.errors?.join(', ') || 'Translation initiation failed');
        if (translationInitResult.possiblySubmitted) {
          (initiationError as any).possiblySubmitted = true;
        }
        throw initiationError;
      }

      const chainSubmittedAt = Date.now();
      track('job_submitted', {
        job_type: 'translate',
        model: settings.translationModel,
        source_lang: chainSourceLang || '',
        target_lang: settings.targetLanguage,
      });

      if (translationInitResult.correlation_id) {
        storageService.savePendingJob({
          correlationId: translationInitResult.correlation_id,
          type: 'translation',
          source: 'batch',
          fileName: file.name,
          language: settings.targetLanguage,
          model: settings.translationModel,
          format: settings.outputFormat,
          submittedAt: chainSubmittedAt,
          fileSize: file.file.size,
          duration: file.duration,
        });
      }

      let translationResult: any;
      if (translationInitResult.status === 'COMPLETED' && translationInitResult.data) {
        if (typeof translationInitResult.data.total_price === 'number' && translationInitResult.data.total_price > 0) {
          updateFileCredits(file.id, translationInitResult.data.total_price);
        }
        translationResult = translationInitResult;
      } else if (translationInitResult.correlation_id) {
        translationResult = await pollForCompletion(translationInitResult.correlation_id, 'translation', file.id, updateProgress);
      } else {
        throw new Error('No correlation ID received for translation');
      }

      track('job_completed', {
        job_type: 'translate',
        credits_spent: typeof translationResult.data?.total_price === 'number' ? translationResult.data.total_price : 0,
        duration_s: Math.max(0, Math.round((Date.now() - chainSubmittedAt) / 1000)),
      });

      outputContent = translationResult.data?.return_content;
      if (!outputContent && translationResult.data?.url) {
        const dl = await api.downloadFile(translationResult.data.url);
        if (dl.success && dl.content) outputContent = dl.content;
      }

      return { content: outputContent, url: translationResult.data?.url, ...extractQuality(translationResult.data) };
    }

    return { content: outputContent, url: transcriptionResult.data?.url, ...extractQuality(transcriptionResult.data) };
  };

  const processTranslationFile = async (
    file: BatchFile,
    settings: BatchSettings,
    updateFileCredits: (fileId: string, credits: number) => void,
    generateOutputFileNameFn: (
      originalFileName: string,
      type: 'transcription' | 'translation',
      targetLanguage: string,
      outputFormat: string,
      translationModel: string,
      transcriptionModel: string,
      getTranslationLanguageNameSync: (model: string, code: string) => string | undefined,
      getTranscriptionLanguageNameSync: (model: string, code: string) => string | undefined,
      defaultFilenameFormat?: string,
    ) => string,
    getTranslationLanguageNameSync: (model: string, code: string) => string | undefined,
    getTranscriptionLanguageNameSync: (model: string, code: string) => string | undefined,
  ): Promise<ProcessResult> => {
    if (!file.file) {
      throw new Error(`Original file for "${file.name}" is no longer available — cannot re-submit`);
    }

    setAppProcessing(true, `Initiating translation for ${file.name}...`);

    const standaloneTranslationApiLanguages = getTranslationLanguages(settings.translationModel);

    const standaloneSourceLang = resolveLanguageForApi(
      file.selectedSourceLanguage || file.detectedLanguage?.ISO_639_1,
      standaloneTranslationApiLanguages,
    );

    const initResult = await api.initiateTranslation(file.file, {
      translateFrom: standaloneSourceLang,
      translateTo: settings.targetLanguage,
      api: settings.translationModel,
      returnContent: true,
    });

    if (initResult.status === 'ERROR') {
      const initiationError = new Error(initResult.errors?.join(', ') || 'Translation initiation failed');
      if (initResult.possiblySubmitted) {
        (initiationError as any).possiblySubmitted = true;
      }
      throw initiationError;
    }

    const translationSubmittedAt = Date.now();
    track('job_submitted', {
      job_type: 'translate',
      model: settings.translationModel,
      source_lang: standaloneSourceLang || '',
      target_lang: settings.targetLanguage,
    });

    if (initResult.correlation_id) {
      storageService.savePendingJob({
        correlationId: initResult.correlation_id,
        type: 'translation',
        source: 'batch',
        fileName: file.name,
        language: settings.targetLanguage,
        model: settings.translationModel,
        format: settings.outputFormat,
        submittedAt: translationSubmittedAt,
        fileSize: file.file.size,
        subtitleCounts: file.characterCount !== undefined
          ? { characterCount: file.characterCount }
          : undefined,
      });
    }

    let translationResult: any;
    if (initResult.status === 'COMPLETED' && initResult.data) {
      if (typeof initResult.data.total_price === 'number' && initResult.data.total_price > 0) {
        updateFileCredits(file.id, initResult.data.total_price);
      }
      translationResult = initResult;
    } else if (initResult.correlation_id) {
      translationResult = await pollForCompletion(
        initResult.correlation_id, 'translation', file.id,
        () => {},
      );
    } else {
      throw new Error('No correlation ID received for translation');
    }

    track('job_completed', {
      job_type: 'translate',
      credits_spent: typeof translationResult.data?.total_price === 'number' ? translationResult.data.total_price : 0,
      duration_s: Math.max(0, Math.round((Date.now() - translationSubmittedAt) / 1000)),
    });

    let outputContent = translationResult.data?.return_content;
    if (!outputContent && translationResult.data?.url) {
      const dl = await api.downloadFile(translationResult.data.url);
      if (dl.success && dl.content) outputContent = dl.content;
    }

    return { content: outputContent, url: translationResult.data?.url, ...extractQuality(translationResult.data) };
  };

  const updateBatchSettingsRef = useCallback((settings: BatchSettings) => {
    batchSettingsRef.current = settings;
  }, []);

  const startBatchProcessing = useCallback(async (
    files: BatchFile[],
    validateLanguageSelectionFn: (queue: BatchFile[]) => { isValid: boolean; missingLanguageFiles: BatchFile[] },
    updateFileCredits: (fileId: string, credits: number) => void,
    resetCreditTracking: () => void,
    setQueue: React.Dispatch<React.SetStateAction<BatchFile[]>>,
    generateOutputFileNameFn: (
      originalFileName: string,
      type: 'transcription' | 'translation',
      targetLanguage: string,
      outputFormat: string,
      translationModel: string,
      transcriptionModel: string,
      getTranslationLanguageNameSync: (model: string, code: string) => string | undefined,
      getTranscriptionLanguageNameSync: (model: string, code: string) => string | undefined,
      defaultFilenameFormat?: string,
    ) => string,
    getTranslationLanguageNameSync: (model: string, code: string) => string | undefined,
    getTranscriptionLanguageNameSync: (model: string, code: string) => string | undefined,
  ) => {
    // Re-entrancy guard: a rapid double-click before the isProcessing state
    // re-renders the controls could launch two concurrent driver loops and
    // submit every file in the queue twice (each submission is charged again).
    if (processingRef.current) {
      const { logger } = await import('../../../utils/errorLogger');
      logger.warn('BatchScreen', 'Batch processing already running, ignoring duplicate start request');
      return;
    }

    if (files.length === 0) return;

    // Rows restored from a previous session's snapshot are display-only —
    // never re-submit them (each submission is charged again)
    const filesToProcess = files.filter(f => !f.restored);
    if (filesToProcess.length === 0) return;

    const validation = validateLanguageSelectionFn(filesToProcess);
    if (!validation.isValid) {
      setShowLanguageValidationModal(true);
      return;
    }

    setIsProcessing(true);
    setCurrentFileIndex(0);
    setOverallProgress(0);
    processingRef.current = true;
    shouldStopRef.current = false;
    resetCreditTracking();
    setBatchStats({ startTime: new Date(), endTime: null, totalFilesProcessed: filesToProcess.length, successfulFiles: 0 });
    setAppProcessing(true, `Starting batch processing of ${filesToProcess.length} files...`);

    const originalQueue = [...filesToProcess];
    const totalFiles = originalQueue.length;
    let successCount = 0;

    try {
      for (let i = 0; i < originalQueue.length; i++) {
        if (shouldStopRef.current) break;
        setCurrentFileIndex(i);

        const file = originalQueue[i];
        setQueue(prev => prev.map(f =>
          f.id === file.id ? { ...f, status: 'processing' as const, progress: 0 } : f,
        ));

        try {
          const result = await processFile(
            file, i, totalFiles, updateFileCredits,
            generateOutputFileNameFn,
            getTranslationLanguageNameSync,
            getTranscriptionLanguageNameSync,
          );

          if (result?.content) {
            const settings = batchSettingsRef.current!;
            const enableChaining = settings.workflowMode === 'transcribe-and-translate';
            const type = enableChaining ? 'translation' : 'transcription';
            const targetLang = enableChaining
              ? settings.targetLanguage
              : (file.selectedSourceLanguage || file.detectedLanguage?.ISO_639_1 || settings.targetLanguage);
            const outputFileName = generateOutputFileNameFn(
              file.name,
              type,
              targetLang,
              settings.outputFormat,
              settings.translationModel,
              settings.transcriptionModel,
              getTranslationLanguageNameSync,
              getTranscriptionLanguageNameSync,
              config.defaultFilenameFormat,
            );

            setQueue(prev => prev.map(f =>
              f.id === file.id ? {
                ...f, status: 'completed' as const, progress: 100,
                outputContent: result.content, outputFileName,
                resultUrl: result.url,
                quality: result.quality, readability: result.readability, qualityRefund: result.qualityRefund,
              } : f,
            ));
            successCount++;
          }
        } catch (error: any) {
          const { logger } = await import('../../../utils/errorLogger');
          logger.error('BatchScreen', `Failed to process file: ${file.name}`, error);

          // Ambiguous initiation failure: the task may still have been created
          // and charged server-side — warn before the user retries the file.
          let fileError = error.message || 'Processing failed';
          if ((error as any).possiblySubmitted) {
            fileError += ` — ${POSSIBLY_SUBMITTED_WARNING}`;
          }

          setQueue(prev => prev.map(f =>
            f.id === file.id ? { ...f, status: 'error' as const, error: fileError } : f,
          ));
          if (batchSettingsRef.current?.abortOnError) throw error;
        }

        const progress = Math.round(((i + 1) / totalFiles) * 100);
        setOverallProgress(progress);
        setAppProcessing(true, `Batch processing: ${i + 1}/${totalFiles} files completed (${progress}%)`);
      }
    } catch (error) {
      const { logger } = await import('../../../utils/errorLogger');
      logger.error('BatchScreen', 'Batch processing failed', error);
    } finally {
      setBatchStats(prev => ({ ...prev, endTime: new Date(), successfulFiles: successCount }));
      setAppProcessing(true, 'Batch processing completed!');
      setShowCompletionSummary(true);
      setIsProcessing(false);
      setCurrentFileIndex(-1);
      processingRef.current = false;
      setTimeout(() => setAppProcessing(false), 3000);
    }
  }, [setAppProcessing, processFile, config.defaultFilenameFormat]);

  const stopBatchProcessing = useCallback(() => {
    shouldStopRef.current = true;
    setIsProcessing(false);
    setCurrentFileIndex(-1);
    processingRef.current = false;
  }, []);

  // ── Resume tracking of a persisted pending job from a previous session ──
  // Called on mount (reload/crash) or after session reconnect. Recreates a
  // queue entry from the persisted metadata (the original File object is gone)
  // and delivers the result when the server-side job completes.
  const resumePendingBatchJob = useCallback(async (
    job: PendingJob,
    setQueue: React.Dispatch<React.SetStateAction<BatchFile[]>>,
    updateFileCredits: (fileId: string, credits: number) => void,
    generateOutputFileNameFn: GenerateOutputFileNameFn,
    getTranslationLanguageNameSync: (model: string, code: string) => string | undefined,
    getTranscriptionLanguageNameSync: (model: string, code: string) => string | undefined,
    onCreditsRefresh?: () => void,
  ) => {
    if (processingRef.current) return;

    processingRef.current = true;
    shouldStopRef.current = false;
    setIsProcessing(true);
    setCurrentFileIndex(0);
    setBatchStats({ startTime: new Date(), endTime: null, totalFilesProcessed: 1, successfulFiles: 0 });
    setAppProcessing(true, `Resuming pending job: ${job.fileName}...`);

    const entryId = `recovered-${job.correlationId}`;

    // Replace any stale recovered entry for the same job (e.g. one left in
    // error state by an earlier session-expired resume attempt)
    setQueue(prev => [
      ...prev.filter(f => f.id !== entryId),
      {
        id: entryId,
        name: job.fileName,
        type: job.type,
        status: 'processing' as const,
        progress: 10,
        restored: true,
        fileSize: job.fileSize,
        duration: job.duration,
        characterCount: job.subtitleCounts?.characterCount,
        selectedSourceLanguage: job.type === 'transcription' ? job.language : undefined,
      },
    ]);

    try {
      const result = await pollForCompletion(job.correlationId, job.type, entryId, () => {}, job.submittedAt);

      let outputContent = result.data?.return_content;
      if (!outputContent && result.data?.url) {
        const dl = await api.downloadFile(result.data.url);
        if (dl.success && dl.content) outputContent = dl.content;
      }

      if (typeof result.data?.total_price === 'number' && result.data.total_price > 0) {
        updateFileCredits(entryId, result.data.total_price);
      }

      const outputFileName = generateOutputFileNameFn(
        job.fileName,
        job.type,
        job.language,
        job.format,
        job.type === 'translation' ? job.model : '',
        job.type === 'transcription' ? job.model : '',
        getTranslationLanguageNameSync,
        getTranscriptionLanguageNameSync,
        config.defaultFilenameFormat,
      );

      setQueue(prev => prev.map(f => f.id === entryId ? {
        ...f,
        status: 'completed' as const,
        progress: 100,
        outputContent,
        outputFileName,
        resultUrl: result.data?.url,
        ...extractQuality(result.data),
      } : f));

      setBatchStats(prev => ({ ...prev, endTime: new Date(), successfulFiles: 1 }));
      onCreditsRefresh?.();
      setShowCompletionSummary(true);
    } catch (error: any) {
      const { logger } = await import('../../../utils/errorLogger');
      logger.error('BatchScreen', `Failed to resume pending job "${job.fileName}"`, error);
      const sessionExpired = error.status === 401 || error.status === 403;
      setQueue(prev => prev.map(f => f.id === entryId ? {
        ...f,
        status: 'error' as const,
        error: sessionExpired
          ? 'Session expired — the job continues on the server and tracking will resume automatically after reconnecting'
          : (error.message || 'Failed to resume pending job'),
      } : f));
      setBatchStats(prev => ({ ...prev, endTime: new Date() }));
    } finally {
      setIsProcessing(false);
      setCurrentFileIndex(-1);
      processingRef.current = false;
      setTimeout(() => setAppProcessing(false), 1500);
    }
  }, [api, setAppProcessing, pollForCompletion, config.defaultFilenameFormat]);

  return {
    isProcessing,
    currentFileIndex,
    overallProgress,
    showCompletionSummary,
    showLanguageValidationModal,
    batchStats,
    setShowCompletionSummary,
    setShowLanguageValidationModal,
    updateBatchSettingsRef,
    startBatchProcessing,
    stopBatchProcessing,
    resumePendingBatchJob,
  };
};
