import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import FileSelector from './FileSelector';
import { getProcessingType } from '../config/fileFormats';
import { LanguageInfo, TranscriptionInfo, TranslationInfo, DetectedLanguage, LanguageDetectionResult, APIResponse, ServicesInfo, ServiceModel, QualityReport, ReadabilityReport } from '../services/api';
import { logger } from '../utils/errorLogger';
import { parseSubtitleFile, formatDuration, formatCharacterCount, ParsedSubtitle } from '../utils/subtitleParser';
import ImprovedTranscriptionOptions from './ImprovedTranscriptionOptions';
import ImprovedTranslationOptions from './ImprovedTranslationOptions';
import { useAPI } from '../contexts/APIContext';
import { generateFilename } from '../utils/filenameGenerator';
import { ffmpegService, MediaInfo } from '../services/ffmpegService';
import { readTextFile, saveTextFile, formatFileSize } from '../hooks/useFileHandler';
import appConfig from '../config/appConfig.json';
import * as fileFormatsConfig from '../config/fileFormats.json';
import SubtitlePreviewModal from './SubtitlePreviewModal';
import QualityReportModal from './QualityReportModal';
import { isVideoFile, isAudioFile, isSubtitleFile, isAudioVideoFile } from '../utils/fileTypeUtils';
import { consolidateLanguages, getBestVariantForApi } from '../utils/languageMapper';
import { storageService, PendingJob, SingleFileDraft } from '../services/storageService';
import { POSSIBLY_SUBMITTED_WARNING } from '../utils/networkUtils';
import { track, fileExtension } from '../utils/analytics';

interface QualitySummary {
  quality?: QualityReport;
  readability?: ReadabilityReport;
  qualityRefund?: number;
  fileName?: string;
}

interface MainScreenProps {
  config: {
    username?: string;
    debugMode?: boolean;
    debugLevel?: number;
    audio_language_detection_time?: number;
    pollingIntervalSeconds?: number;
    pollingTimeoutSeconds?: number;
    defaultFilenameFormat?: string;
  };
  setAppProcessing: (processing: boolean, task?: string) => void;
  onNavigateToCredits?: () => void;
  onCreditsUpdate?: (credits: { used: number; remaining: number }) => void;
  onProcessingStateChange?: (isProcessing: boolean) => void;
  onEstimatedCostChange?: (cost: number | null) => void;
}

function MainScreen({ config, setAppProcessing, onNavigateToCredits, onCreditsUpdate, onProcessingStateChange, onEstimatedCostChange }: MainScreenProps) {
  const {
    isAuthenticated,
    sessionExpired,
    credits,
    config: configFromContext,
    transcriptionInfo: contextTranscriptionInfo,
    translationInfo,
    refreshCredits,
    updateCredits,
    getTranslationLanguagesForApi,
    getTranscriptionLanguagesForApi,
    getTranslationLanguageNameSync,
    getTranscriptionLanguageNameSync,
    getTranslationApisForLanguage,
    detectLanguage,
    checkLanguageDetectionStatus,
    initiateTranscription,
    initiateTranslation,
    checkTranscriptionStatus,
    checkTranslationStatus,
    downloadFile,
    getServicesInfo
  } = useAPI();

  // File is a browser File object, not a path string
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [fileType, setFileType] = useState<'transcription' | 'translation' | null>(null);
  const [isProcessing, setIsProcessing] = useState(false);
  const [statusMessage, setStatusMessage] = useState<{ type: 'success' | 'error' | 'info'; message: string } | null>(null);
  const [showPreview, setShowPreview] = useState(false);
  const [previewContent, setPreviewContent] = useState<string>('');
  const [qualitySummary, setQualitySummary] = useState<QualitySummary | null>(null);
  const [showQualityReport, setShowQualityReport] = useState(false);
  const [translationOptions, setTranslationOptions] = useState({
    sourceLanguage: 'auto',
    destinationLanguage: '',
    model: '',
    format: fileFormatsConfig.subtitle[0] || 'srt'
  });
  const [transcriptionOptions, setTranscriptionOptions] = useState({
    language: '',
    model: '',
    format: fileFormatsConfig.subtitle[0] || 'srt'
  });
  const [availableTranslationLanguages, setAvailableTranslationLanguages] = useState<LanguageInfo[]>([]);
  const [availableTranslationApis, setAvailableTranslationApis] = useState<string[]>([]);
  const [availableTranscriptionLanguages, setAvailableTranscriptionLanguages] = useState<LanguageInfo[]>([]);
  const [isLoadingDynamicOptions, setIsLoadingDynamicOptions] = useState(false);
  const [isLoadingOptions, setIsLoadingOptions] = useState(false);
  const [detectedLanguage, setDetectedLanguage] = useState<DetectedLanguage | null>(null);
  const [isDetectingLanguage, setIsDetectingLanguage] = useState(false);
  const [languageDetectionCorrelationId, setLanguageDetectionCorrelationId] = useState<string | null>(null);
  const [showLanguageDetectionResult, setShowLanguageDetectionResult] = useState(false);
  const [compatibleModels, setCompatibleModels] = useState<{
    translation: string[];
    transcription: string[];
  }>({ translation: [], transcription: [] });
  const [creditsAnimating, setCreditsAnimating] = useState(false);
  const [fileInfo, setFileInfo] = useState<{
    duration?: number;
    hasAudio?: boolean;
    hasVideo?: boolean;
    format?: string;
    subtitleInfo?: ParsedSubtitle;
  } | null>(null);
  const [isLoadingFileInfo, setIsLoadingFileInfo] = useState(false);
  const [showCreditModal, setShowCreditModal] = useState(false);
  const [ffmpegProgress, setFfmpegProgress] = useState<number | null>(null);
  const [servicesInfo, setServicesInfo] = useState<ServicesInfo | null>(null);
  const languageDetectionTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pollingTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // ── Pending job tracking (survives reload / crash / session expiry) ──
  // resumedJob holds the persisted job metadata when we're tracking a job that
  // was submitted in a previous page session (selectedFile is gone by then).
  const [resumedJob, setResumedJob] = useState<PendingJob | null>(null);
  // ── Pre-submission draft tracking (file staged / language detection) ──
  // resumedDraft holds the persisted draft when the page was reloaded BEFORE
  // anything was submitted. Restores everything except the File object, which
  // the user must re-pick (a same-name re-pick merges with the draft).
  const [resumedDraft, setResumedDraft] = useState<SingleFileDraft | null>(null);
  // True while polling a language-detection job resumed from a previous
  // session. Distinct from isDetectingLanguage: the file selector must stay
  // usable so the user can re-pick the file while the server finishes.
  const [isResumingDetection, setIsResumingDetection] = useState(false);
  // Cancels stale detection poll chains (bumped on a new detection or when a
  // different file is selected while a resumed poll is still running)
  const detectionPollTokenRef = useRef(0);
  const detectionStartedAtRef = useRef<number | null>(null);
  // Set once a job's result was delivered for the current file — stops the
  // draft writer from re-creating a "re-pick to continue" draft afterwards
  const jobCompletedRef = useRef(false);
  const jobStartedAtRef = useRef<number>(0);
  const isPollingRef = useRef(false);
  const pollInFlightRef = useRef(false);
  // Closes the double-click window before isProcessing state re-renders the
  // Process button into Stop — a second submission would be charged again.
  const isSubmittingRef = useRef(false);
  const visibilityHandlerRef = useRef<(() => void) | null>(null);
  const pollingIntervalMs = (config.pollingIntervalSeconds || 10) * 1000;
  const pollingTimeoutMs = (config.pollingTimeoutSeconds || 7200) * 1000;

  const clearLanguageDetectionTimeout = () => {
    if (languageDetectionTimeoutRef.current) {
      clearTimeout(languageDetectionTimeoutRef.current);
      languageDetectionTimeoutRef.current = null;
    }
  };

  const clearPollingTimeout = () => {
    if (pollingTimeoutRef.current) {
      clearTimeout(pollingTimeoutRef.current);
      pollingTimeoutRef.current = null;
    }
  };

  // Clear the pending-job tracking metadata
  const clearPendingJobTracking = () => {
    storageService.clearPendingJob();
  };

  const removeVisibilityHandler = () => {
    if (visibilityHandlerRef.current) {
      document.removeEventListener('visibilitychange', visibilityHandlerRef.current);
      visibilityHandlerRef.current = null;
    }
  };

  // Stop polling when the component unmounts (navigation). The persisted job
  // is kept so tracking resumes when the user returns to this screen.
  useEffect(() => {
    return () => {
      isPollingRef.current = false;
      clearPollingTimeout();
      removeVisibilityHandler();
    };
  }, []);

  // Fetch ServicesInfo for pricing data
  useEffect(() => {
    if (isAuthenticated) {
      getServicesInfo().then(result => {
        if (result.success && result.data) {
          setServicesInfo(result.data);
        }
      });
    }
  }, [isAuthenticated, getServicesInfo]);

  // Model names may differ between apis endpoint and ServicesInfo
  // e.g. "gemini25-pro" vs "gemini2.5-pro" — normalize by stripping dots and dashes
  const normalizeModelName = useCallback((s: string) => s.replace(/[.\-_]/g, '').toLowerCase(), []);
  const findModelPrice = useCallback((models: ServiceModel[] | undefined, selected: string) =>
    models?.find(m => m.name === selected) ||
    models?.find(m => normalizeModelName(m.name) === normalizeModelName(selected)),
  [normalizeModelName]);

  // Compute estimated cost based on file info, model, and pricing
  const { estimatedCost, matchedModelPrice } = useMemo(() => {
    if (!servicesInfo || !fileInfo || isProcessing) return { estimatedCost: null, matchedModelPrice: null };

    if (fileType === 'transcription' && fileInfo.duration && transcriptionOptions.model) {
      const modelInfo = findModelPrice(servicesInfo.Transcription, transcriptionOptions.model);
      if (modelInfo && typeof modelInfo.price === 'number') {
        return { estimatedCost: fileInfo.duration * modelInfo.price, matchedModelPrice: modelInfo.price };
      }
    }

    if (fileType === 'translation' && fileInfo.subtitleInfo?.characterCount && translationOptions.model) {
      const modelInfo = findModelPrice(servicesInfo.Translation, translationOptions.model);
      if (modelInfo && typeof modelInfo.price === 'number') {
        return { estimatedCost: fileInfo.subtitleInfo.characterCount * modelInfo.price, matchedModelPrice: modelInfo.price };
      }
    }

    return { estimatedCost: null, matchedModelPrice: null };
  }, [servicesInfo, fileInfo, fileType, transcriptionOptions.model, translationOptions.model, isProcessing, findModelPrice]);

  // Propagate estimated cost to parent
  useEffect(() => {
    onEstimatedCostChange?.(estimatedCost);
    return () => { onEstimatedCostChange?.(null); };
  }, [estimatedCost, onEstimatedCostChange]);

  const handleStopProcess = () => {
    logger.info('MainScreen', 'User requested to stop process');
    isPollingRef.current = false;
    clearPollingTimeout();
    removeVisibilityHandler();
    setIsProcessing(false);
    setAppProcessing(false);
    if (storageService.getPendingJob()) {
      // A job was already submitted — it may still complete on the server and be charged.
      // Keep it persisted so tracking (and the result) can be resumed later.
      setStatusMessage({
        type: 'info',
        message: 'Tracking stopped. The job continues on the server and will be charged if it completes — reload the page or start the same file again to resume tracking.'
      });
    } else {
      setStatusMessage({ type: 'info', message: 'Process cancelled by user' });
    }
  };

  useEffect(() => {
    onProcessingStateChange?.(isProcessing);
  }, [isProcessing, onProcessingStateChange]);

  // Default transcription selection from context (preferred engine or first)
  const applyDefaultTranscriptionOptions = () => {
    if (!contextTranscriptionInfo || contextTranscriptionInfo.apis.length === 0) return;
    const preferredEngine = configFromContext?.preferredTranscriptionEngine;
    const defaultModel = preferredEngine && contextTranscriptionInfo.apis.includes(preferredEngine)
      ? preferredEngine
      : contextTranscriptionInfo.apis[0];
    setTranscriptionOptions(prev => ({ ...prev, model: defaultModel }));
    loadTranscriptionLanguages(defaultModel);
  };

  // Initialize transcription options from context
  useEffect(() => {
    // While tracking a resumed job or draft, keep the restored
    // model/language/format — the default selection below would clobber them
    if (resumedJob || resumedDraft) return;
    applyDefaultTranscriptionOptions();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [contextTranscriptionInfo]);

  // Default translation selection from context (preferred model or first,
  // plus the preferred target-language variant)
  const applyDefaultTranslationOptions = () => {
    if (!translationInfo || translationInfo.apis.length === 0) return;
    setAvailableTranslationApis(translationInfo.apis);
    const preferredModel = configFromContext?.preferredTranslationModel;
    const defaultModel = preferredModel && translationInfo.apis.includes(preferredModel)
      ? preferredModel
      : translationInfo.apis[0];
    setTranslationOptions(prev => {
      const next = { ...prev, model: defaultModel };
      if (defaultModel === preferredModel && configFromContext?.preferredTranslationLanguage) {
        const consolidated = consolidateLanguages(translationInfo.languages);
        const lang = consolidated.find(l =>
          l.id === configFromContext.preferredTranslationLanguage && l.id !== 'auto-detect'
        );
        const bestVariant = lang ? getBestVariantForApi(lang, defaultModel) : null;
        if (bestVariant) next.destinationLanguage = bestVariant;
      }
      return next;
    });
    loadLanguagesForTranslationModel(defaultModel, translationInfo);
  };

  useEffect(() => {
    // While tracking a resumed job or draft, keep the restored
    // model/language/format — the default selection below would clobber them
    if (resumedJob || resumedDraft) return;
    applyDefaultTranslationOptions();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [translationInfo]);

  const loadTranscriptionLanguages = async (model: string) => {
    if (!contextTranscriptionInfo) return;
    try {
      let languages: LanguageInfo[] = [];
      if (Array.isArray(contextTranscriptionInfo.languages)) {
        languages = contextTranscriptionInfo.languages;
      } else if (typeof contextTranscriptionInfo.languages === 'object' && contextTranscriptionInfo.languages[model]) {
        languages = contextTranscriptionInfo.languages[model];
      }
      setAvailableTranscriptionLanguages(languages);
      if (languages.length > 0) {
        const defaultLang = languages.find(lang => lang.language_code === 'en') || languages[0];
        setTranscriptionOptions(prev => ({ ...prev, language: defaultLang.language_code }));
      }
    } catch (error) {
      logger.error('MainScreen', 'Failed to load transcription languages:', error);
    }
  };

  // ── Detect language ──
  const detectLanguageForFile = async () => {
    if (!selectedFile || isDetectingLanguage) return;

    // Supersede any resumed detection poll chain from a previous session
    detectionPollTokenRef.current++;
    detectionStartedAtRef.current = Date.now();
    setIsDetectingLanguage(true);
    setDetectedLanguage(null);
    setShowLanguageDetectionResult(false);
    setCompatibleModels({ translation: [], transcription: [] });

    languageDetectionTimeoutRef.current = setTimeout(() => {
      setStatusMessage({ type: 'error', message: 'Language detection timed out. Please try again.' });
      setIsDetectingLanguage(false);
      setAppProcessing(false);
      setLanguageDetectionCorrelationId(null);
      clearLanguageDetectionTimeout();
    }, 60000);

    try {
      let fileToProcess: File | Blob = selectedFile;
      const fileName = selectedFile.name;
      const isAV = isAudioVideoFile(fileName);

      if (isAV) {
        setStatusMessage({ type: 'info', message: 'Extracting audio for language detection...' });
        setAppProcessing(true, 'Extracting audio for language detection...');

        const durationSeconds = config.audio_language_detection_time ?? 240;
        fileToProcess = await ffmpegService.extractAudioFromVideo(
          selectedFile,
          (p) => setFfmpegProgress(p),
          durationSeconds
        );
        setFfmpegProgress(null);
        setStatusMessage({ type: 'info', message: 'Audio extracted, detecting language...' });
        setAppProcessing(true, 'Detecting language...');
      } else {
        setAppProcessing(true, 'Detecting language...');
      }

      const durationSeconds = config.audio_language_detection_time ?? 240;
      const result = await detectLanguage(fileToProcess, durationSeconds);

      if (result.data?.language) {
        await handleDetectedLanguage(result.data.language);
      } else if (result.correlation_id) {
        setLanguageDetectionCorrelationId(result.correlation_id);
        setStatusMessage({ type: 'info', message: 'Processing audio file for language detection...' });
        setAppProcessing(true, 'Processing audio for language detection...');
        pollLanguageDetection(result.correlation_id);
      } else if (result.status === 'ERROR') {
        throw new Error(result.errors?.join(', ') || 'Language detection failed');
      } else {
        throw new Error('Unexpected response from language detection');
      }
    } catch (error) {
      logger.error('MainScreen', 'Language detection failed', error);
      setStatusMessage({
        type: 'error',
        message: `Language detection failed: ${error instanceof Error ? error.message : 'Unknown error'}`
      });
      setIsDetectingLanguage(false);
      setAppProcessing(false);
    } finally {
      clearLanguageDetectionTimeout();
    }
  };

  const pollLanguageDetection = async (correlationId: string, startedAt?: number) => {
    // startedAt: for a detection resumed after a reload, count elapsed time
    // from the original initiation so the same ~60s budget still applies
    const startTime = startedAt ?? Date.now();
    // Resumed polls are cancellable: a newer detection or the selection of a
    // different file bumps the token and this chain stops silently
    const token = detectionPollTokenRef.current;
    const hardLimitMs = startedAt !== undefined ? 60000 : (config.pollingTimeoutSeconds || 7200) * 1000;
    const pollingInterval = (config.pollingIntervalSeconds || 10) * 1000;

    const poll = async () => {
      if (token !== detectionPollTokenRef.current) return;
      try {
        const elapsedMs = Date.now() - startTime;
        const elapsedSeconds = Math.floor(elapsedMs / 1000);
        setStatusMessage({ type: 'info', message: `Processing audio for language detection... (${elapsedSeconds}s elapsed)` });
        setAppProcessing(true, `Processing audio for language detection... (${elapsedSeconds}s elapsed)`);

        const result = await checkLanguageDetectionStatus(correlationId);

        if (token !== detectionPollTokenRef.current) return;
        if (result.status === 'COMPLETED' && result.data?.language) {
          await handleDetectedLanguage(result.data.language);
          setLanguageDetectionCorrelationId(null);
        } else if (result.status === 'ERROR') {
          throw new Error(result.errors?.join(', ') || 'Language detection failed');
        } else if (result.status === 'TIMEOUT') {
          throw new Error('Language detection timed out');
        } else if (elapsedMs >= hardLimitMs) {
          throw new Error(`Language detection timed out after ${Math.floor(hardLimitMs / 60000)} minutes`);
        } else {
          setTimeout(poll, pollingInterval);
        }
      } catch (error: any) {
        if (token !== detectionPollTokenRef.current) return;
        if (error.status === 401 || error.status === 403) {
          // Session expired — reconnect prompt is shown by withAuthRetry
          setIsDetectingLanguage(false);
          setIsResumingDetection(false);
          setLanguageDetectionCorrelationId(null);
          setAppProcessing(false);
          clearLanguageDetectionTimeout();
          return;
        }
        logger.error('MainScreen', 'Language detection polling failed', error);
        setStatusMessage({
          type: 'error',
          message: `Language detection failed: ${error instanceof Error ? error.message : 'Unknown error'}`
        });
        setIsDetectingLanguage(false);
        setIsResumingDetection(false);
        setLanguageDetectionCorrelationId(null);
        setAppProcessing(false);
        clearLanguageDetectionTimeout();
      }
    };

    poll();
  };

  const handleDetectedLanguage = async (language: DetectedLanguage) => {
    setDetectedLanguage(language);
    setShowLanguageDetectionResult(true);
    setIsDetectingLanguage(false);
    setIsResumingDetection(false);
    detectionStartedAtRef.current = null;
    clearLanguageDetectionTimeout();

    // Keep the persisted draft in sync so a later reload doesn't try to
    // resume a detection job that already finished
    const draft = storageService.getSingleFileDraft();
    if (draft) {
      storageService.saveSingleFileDraft({
        ...draft,
        detectedLanguage: { name: language.name, native: language.native, ISO_639_1: language.ISO_639_1 },
        detectionCorrelationId: undefined,
        detectionStartedAt: undefined,
        updatedAt: Date.now(),
      });
    }

    setStatusMessage({ type: 'success', message: `Language detected: ${language.name} (${language.native})` });
    setAppProcessing(true, 'Finding compatible AI models...');

    await findCompatibleModels(language.ISO_639_1);
    setAppProcessing(false);

    if (fileType === 'translation' && translationOptions.sourceLanguage === 'auto') {
      setTranslationOptions(prev => ({ ...prev, sourceLanguage: language.ISO_639_1 }));
    } else if (fileType === 'transcription' && !transcriptionOptions.language) {
      setTranscriptionOptions(prev => ({ ...prev, language: language.ISO_639_1 }));
    }
  };

  const findCompatibleModels = async (languageCode: string) => {
    const compatible: { translation: string[]; transcription: string[] } = { translation: [], transcription: [] };

    const fileName = selectedFile?.name || '';
    const isSub = isSubtitleFile(fileName);
    const isAV = isAudioVideoFile(fileName);

    if (isSub && translationInfo?.apis) {
      for (const apiName of translationInfo.apis) {
        try {
          const result = await getTranslationLanguagesForApi(apiName);
          if (result.success && result.data) {
            const apiLanguages = result.data;
            if (Array.isArray(apiLanguages)) {
              const hasLanguage = apiLanguages.some(lang => {
                const apiLangCode = lang.language_code.toLowerCase();
                const detectedCode = languageCode.toLowerCase();
                if (apiLangCode === detectedCode) return true;
                if (apiLangCode.startsWith(detectedCode + '-') || apiLangCode.startsWith(detectedCode + '_')) return true;
                const baseApiCode = apiLangCode.split(/[-_]/)[0];
                return baseApiCode === detectedCode;
              });
              if (hasLanguage) compatible.translation.push(apiName);
            }
          }
        } catch {
          // skip
        }
      }
    }

    if (isAV && contextTranscriptionInfo?.apis) {
      for (const apiName of contextTranscriptionInfo.apis) {
        try {
          const result = await getTranscriptionLanguagesForApi(apiName);
          if (result.success && result.data) {
            const apiLanguages = result.data;
            if (Array.isArray(apiLanguages)) {
              const hasMatch = apiLanguages.some(lang => {
                const apiLangCode = lang.language_code.toLowerCase();
                const detectedCode = languageCode.toLowerCase();
                if (apiLangCode === detectedCode) return true;
                if (apiLangCode.startsWith(detectedCode + '-') || apiLangCode.startsWith(detectedCode + '_')) return true;
                return apiLangCode.split(/[-_]/)[0] === detectedCode;
              });
              if (hasMatch) compatible.transcription.push(apiName);
            }
          }
        } catch {
          // skip
        }
      }
    }

    setCompatibleModels(compatible);

    // Preferred model/engine preselections that are incompatible with the detected
    // language are demoted to the first compatible model; manual selections are untouched
    if (isSub && configFromContext?.preferredTranslationModel
      && translationOptions.model === configFromContext.preferredTranslationModel
      && compatible.translation.length > 0
      && !compatible.translation.includes(configFromContext.preferredTranslationModel)) {
      const fallbackModel = compatible.translation[0];
      setTranslationOptions(prev => ({ ...prev, model: fallbackModel, destinationLanguage: '' }));
      loadLanguagesForTranslationModel(fallbackModel);
    }

    if (isAV && configFromContext?.preferredTranscriptionEngine
      && transcriptionOptions.model === configFromContext.preferredTranscriptionEngine
      && compatible.transcription.length > 0
      && !compatible.transcription.includes(configFromContext.preferredTranscriptionEngine)) {
      const fallbackEngine = compatible.transcription[0];
      setTranscriptionOptions(prev => ({ ...prev, model: fallbackEngine }));
      loadTranscriptionLanguages(fallbackEngine);
    }
  };

  const triggerCreditsAnimation = () => {
    setCreditsAnimating(true);
    setTimeout(() => setCreditsAnimating(false), 1000);
  };

  const loadLanguagesForTranslationModel = async (modelId: string, translationData?: TranslationInfo) => {
    setIsLoadingDynamicOptions(true);
    try {
      const dataToUse = translationData || translationInfo;
      if (dataToUse?.languages?.[modelId]) {
        setAvailableTranslationLanguages(dataToUse.languages[modelId]);
        setIsLoadingDynamicOptions(false);
        return;
      }

      const result = await getTranslationLanguagesForApi(modelId);
      if (result.success && result.data) {
        const languagesArray = Array.isArray(result.data) ? result.data : [];
        if (languagesArray.length > 0) {
          setAvailableTranslationLanguages(languagesArray);
        }
      }
    } catch (error) {
      logger.error('MainScreen', 'Exception loading languages for model', error);
    } finally {
      setIsLoadingDynamicOptions(false);
    }
  };

  const loadModelsForTranslationLanguage = async (sourceLanguage: string, targetLanguage: string) => {
    setIsLoadingDynamicOptions(true);
    try {
      const result = await getTranslationApisForLanguage(sourceLanguage, targetLanguage);
      if (result.success && result.data) {
        const models = result.data;
        setAvailableTranslationApis(models);
        setTranslationOptions(prev =>
          !models.includes(prev.model) && models.length > 0
            ? { ...prev, model: models[0] }
            : prev
        );
      }
    } catch (error) {
      logger.error('MainScreen', 'Failed to load models for language pair:', error);
    } finally {
      setIsLoadingDynamicOptions(false);
    }
  };

  const handleTranslationModelChange = (newModel: string) => {
    setTranslationOptions(prev => ({ ...prev, model: newModel }));
    loadLanguagesForTranslationModel(newModel);
  };

  const handleTranslationLanguageChange = (field: 'sourceLanguage' | 'destinationLanguage', newLanguage: string) => {
    setTranslationOptions(prev => ({ ...prev, [field]: newLanguage }));

    const updatedSource = field === 'sourceLanguage' ? newLanguage : translationOptions.sourceLanguage;
    const updatedDestination = field === 'destinationLanguage' ? newLanguage : translationOptions.destinationLanguage;
    if (updatedSource && updatedDestination) {
      loadModelsForTranslationLanguage(updatedSource, updatedDestination);
    }
  };

  // ── Analyze selected file using browser APIs ──
  const analyzeSelectedFile = async (file: File) => {
    setIsLoadingFileInfo(true);
    setFileInfo(null);

    try {
      const processingType = getProcessingType(file.name);

      if (processingType === 'transcription') {
        try {
          const sizeCheck = ffmpegService.checkFileSize(file);
          if (!sizeCheck.ok) {
            setStatusMessage({ type: 'error', message: sizeCheck.error! });
            setFileType(null);
            return;
          }
          if (sizeCheck.warning) {
            setStatusMessage({ type: 'info', message: sizeCheck.warning });
          }

          const mediaInfo = await ffmpegService.getMediaInfo(file);
          if (!mediaInfo.hasAudio && !mediaInfo.hasVideo) {
            throw new Error('File does not contain audio or video streams');
          }
          setFileInfo({
            duration: mediaInfo.duration,
            hasAudio: mediaInfo.hasAudio,
            hasVideo: mediaInfo.hasVideo,
            format: mediaInfo.format
          });
        } catch (mediaError: any) {
          logger.error('MainScreen', `Invalid media file: ${file.name}`, mediaError);
          setStatusMessage({ type: 'error', message: `Invalid media file: ${mediaError.message || 'Unknown error'}` });
          setFileType(null);
          return;
        }
      } else if (processingType === 'translation') {
        try {
          const textContent = await readTextFile(file);
          const subtitleInfo = parseSubtitleFile(textContent, file.name);
          if (subtitleInfo.characterCount === 0) {
            throw new Error('Subtitle file appears to be empty or contains no readable text');
          }
          setFileInfo({ subtitleInfo });
        } catch (subtitleError: any) {
          logger.error('MainScreen', 'Invalid subtitle file:', subtitleError);
          setStatusMessage({ type: 'error', message: `Invalid subtitle file: ${subtitleError.message || 'Unknown error'}` });
          setFileType(null);
          return;
        }
      }
    } catch (error: any) {
      logger.error('MainScreen', 'Failed to analyze file:', error);
      setStatusMessage({ type: 'error', message: error.message || 'Failed to analyze file.' });
      setFileType(null);
    } finally {
      setIsLoadingFileInfo(false);
    }
  };

  const handleFileSelect = (file: File) => {
    // Re-picking the same file as the restored draft keeps the detection
    // result from before the reload; a different file cancels any resumed
    // detection poll chain (its result would belong to the old file)
    const matchingDraft = resumedDraft && resumedDraft.fileName.toLowerCase() === file.name.toLowerCase()
      ? resumedDraft
      : null;
    if (!matchingDraft) detectionPollTokenRef.current++;

    setSelectedFile(file);
    // A fresh file selection ends any resumed-job / resumed-draft view
    setResumedJob(null);
    setResumedDraft(null);
    jobCompletedRef.current = false;
    setFileInfo(null);
    const processingType = getProcessingType(file.name);
    setFileType(processingType === 'unknown' ? null : processingType);
    setStatusMessage(null);
    setQualitySummary(null);

    setDetectedLanguage(null);
    setShowLanguageDetectionResult(false);
    setCompatibleModels({ translation: [], transcription: [] });
    setIsDetectingLanguage(false);
    clearLanguageDetectionTimeout();

    // Restore the detection result that belonged to this same file
    if (matchingDraft?.detectedLanguage) {
      setDetectedLanguage(matchingDraft.detectedLanguage as DetectedLanguage);
      setShowLanguageDetectionResult(true);
    }

    if (isDetectingLanguage) {
      setAppProcessing(false);
    }

    if (processingType !== 'unknown') {
      track('file_selected', {
        file_format: fileExtension(file.name),
        job_type: processingType === 'transcription' ? 'transcribe' : 'translate',
      });
      analyzeSelectedFile(file);
    }
  };

  // ── Process file (transcription or translation) ──
  const handleProcess = async () => {
    // Re-entrancy guard: two rapid clicks before the button swaps to Stop
    // would submit the paid job twice.
    if (isSubmittingRef.current) return;
    if (!selectedFile || !fileType) return;

    // ── Re-submission guard ──
    // Never create a duplicate job while one is still pending: each completed
    // job is charged separately, and re-uploading a file whose job is stuck is
    // the main source of "charged but got nothing" reports.
    const pendingJob = storageService.getPendingJob();
    if (pendingJob && !isPollingRef.current) {
      if (Date.now() - pendingJob.submittedAt >= pollingTimeoutMs) {
        // Tracking timed out long ago — drop it so new submissions aren't blocked
        clearPendingJobTracking();
      } else if (pendingJob.source === 'batch') {
        setStatusMessage({
          type: 'error',
          message: `A batch job ("${pendingJob.fileName}") is still in progress — open the Batch screen to resume its tracking before submitting new jobs. Submitting the same media multiple times is charged separately.`
        });
        return;
      } else if (pendingJob.fileName.toLowerCase() === selectedFile.name.toLowerCase()) {
        setStatusMessage({
          type: 'info',
          message: `This file already has a ${pendingJob.type} job in progress — resuming it instead of submitting again. A new upload would be charged separately.`
        });
        resumePendingJob(pendingJob);
        return;
      } else {
        setStatusMessage({
          type: 'error',
          message: `Another job is still in progress ("${pendingJob.fileName}"). Reload the page to resume its tracking before starting a new one — submitting the same media multiple times is charged separately.`
        });
        return;
      }
    }

    if (credits && credits.remaining === 0) {
      setShowCreditModal(true);
      return;
    }

    setIsProcessing(true);
    isSubmittingRef.current = true;
    setAppProcessing(true, fileType === 'transcription' ? 'Transcribing...' : 'Translating...');
    setStatusMessage({ type: 'info', message: 'Processing file...' });
    setQualitySummary(null);

    let isPollingMode = false;

    try {
      let fileToProcess: File | Blob = selectedFile;

      if (fileType === 'transcription') {
        // Check if video → extract audio; or non-mp3 audio → convert
        if (isVideoFile(selectedFile.name)) {
          setStatusMessage({ type: 'info', message: 'Extracting audio from video...' });
          setAppProcessing(true, 'Extracting audio from video...');
          fileToProcess = await ffmpegService.extractAudioFromVideo(
            selectedFile,
            (p) => setFfmpegProgress(p)
          );
          setFfmpegProgress(null);
          setStatusMessage({ type: 'info', message: 'Audio extraction completed. Starting transcription...' });
        } else if (isAudioFile(selectedFile.name)) {
          const ext = selectedFile.name.toLowerCase().split('.').pop();
          const directFormats = ['mp3', 'wav', 'flac', 'm4a'];
          if (ext && !directFormats.includes(ext)) {
            setStatusMessage({ type: 'info', message: 'Converting audio format...' });
            setAppProcessing(true, 'Converting audio...');
            fileToProcess = await ffmpegService.convertAudioToMp3(
              selectedFile,
              (p) => setFfmpegProgress(p)
            );
            setFfmpegProgress(null);
            setStatusMessage({ type: 'info', message: 'Audio conversion completed. Starting transcription...' });
          }
        }
      }

      let result;

      if (fileType === 'transcription') {
        if (!transcriptionOptions.language || !transcriptionOptions.model) {
          throw new Error('Please select both language and model for transcription');
        }
        result = await initiateTranscription(fileToProcess, {
          language: transcriptionOptions.language,
          api: transcriptionOptions.model,
          returnContent: true
        });
      } else {
        setStatusMessage({ type: 'info', message: 'Starting translation...' });
        if (!translationOptions.sourceLanguage || !translationOptions.destinationLanguage || !translationOptions.model) {
          throw new Error('Please select source language, destination language, and model for translation');
        }
        result = await initiateTranslation(fileToProcess, {
          translateFrom: translationOptions.sourceLanguage,
          translateTo: translationOptions.destinationLanguage,
          api: translationOptions.model,
          returnContent: true
        });
      }

      if (result.status === 'ERROR') {
        const errorMessages = result.errors?.map((e: any) =>
          typeof e === 'string' ? e : e.message || e.toString()
        ).join(', ') || `${fileType} failed`;

        // Ambiguous failure (no rejection response): the task may still have
        // been created and charged server-side — warn before the user retries.
        const detail = result.possiblySubmitted
          ? `${errorMessages} — ${POSSIBLY_SUBMITTED_WARNING}`
          : errorMessages;

        throw new Error(detail);
      }

      jobStartedAtRef.current = Date.now();
      if (fileType === 'transcription') {
        track('job_submitted', {
          job_type: 'transcribe',
          model: transcriptionOptions.model,
          language: transcriptionOptions.language,
        });
      } else {
        track('job_submitted', {
          job_type: 'translate',
          model: translationOptions.model,
          source_lang: translationOptions.sourceLanguage,
          target_lang: translationOptions.destinationLanguage,
        });
      }

      if (result.status === 'COMPLETED' && result.data) {
        handleCompletedResult(result);
      } else if (result.correlation_id) {
        // Persist the job so tracking survives reloads, crashes, and session
        // expiry — cleared once the result is delivered (or the job fails).
        // Only lightweight display metadata is kept: the server already has
        // the media at this point and polling never re-uploads anything.
        storageService.savePendingJob({
          correlationId: result.correlation_id,
          type: fileType,
          fileName: selectedFile.name,
          language: fileType === 'transcription'
            ? transcriptionOptions.language
            : translationOptions.destinationLanguage,
          model: fileType === 'transcription'
            ? transcriptionOptions.model
            : translationOptions.model,
          format: fileType === 'transcription'
            ? transcriptionOptions.format
            : translationOptions.format,
          submittedAt: Date.now(),
          fileSize: selectedFile.size,
          duration: fileInfo?.duration,
          subtitleCounts: fileInfo?.subtitleInfo
            ? {
              characterCount: fileInfo.subtitleInfo.characterCount,
              wordCount: fileInfo.subtitleInfo.wordCount,
              lineCount: fileInfo.subtitleInfo.lineCount,
            }
            : undefined,
        });
        // The pending job takes over from the pre-submission draft
        storageService.clearSingleFileDraft();
        setResumedJob(null);
        setStatusMessage({ type: 'info', message: 'Task created, waiting for completion...' });
        isPollingMode = true;
        await pollForCompletion(result.correlation_id, fileType);
        return;
      } else {
        throw new Error('Unexpected response format');
      }
    } catch (error: any) {
      logger.error('MainScreen', `${fileType} error:`, error);
      setStatusMessage({
        type: 'error',
        message: `${fileType === 'transcription' ? 'Transcription' : 'Translation'} failed: ${error.message || 'Processing failed'}`
      });
    } finally {
      isSubmittingRef.current = false;
      if (!isPollingMode) {
        setIsProcessing(false);
        setAppProcessing(false);
      }
    }
  };

  const handleCompletedResult = async (result: any) => {
    // Result delivered — stop tracking the job (resumedJob is kept so the
    // file card stays visible until the user selects a new file)
    clearPendingJobTracking();
    // Result was delivered for this file — don't re-create a "re-pick to
    // continue" draft for it afterwards
    jobCompletedRef.current = true;
    storageService.clearSingleFileDraft();

    const startedAt = jobStartedAtRef.current || resumedJob?.submittedAt || Date.now();
    track('job_completed', {
      job_type: fileType === 'transcription' ? 'transcribe' : 'translate',
      credits_spent: typeof result.data.total_price === 'number' ? result.data.total_price : 0,
      duration_s: Math.max(0, Math.round((Date.now() - startedAt) / 1000)),
    });

    let message = `${fileType === 'transcription' ? 'Transcription' : 'Translation'} completed successfully!`;
    if (typeof result.data.total_price === 'number' && result.data.total_price > 0) {
      message += ` (${result.data.total_price} credits used)`;
    }
    if (typeof result.data.quality_refund === 'number' && result.data.quality_refund > 0) {
      message += ` — quality check failed, ${result.data.quality_refund} credits refunded`;
    }
    setStatusMessage({ type: 'success', message });

    if (typeof result.data.credits_left === 'number') {
      const usedCredits = result.data.total_price || 0;
      onCreditsUpdate?.({ used: usedCredits, remaining: result.data.credits_left });
      triggerCreditsAnimation();
    }

    if (result.data.quality || result.data.readability) {
      setQualitySummary({
        quality: result.data.quality,
        readability: result.data.readability,
        qualityRefund: typeof result.data.quality_refund === 'number' ? result.data.quality_refund : undefined,
        fileName: result.data.file_name,
      });
    }

    if (result.data.url) {
      const downloadResult = await downloadFile(result.data.url);
      if (downloadResult.success && downloadResult.content) {
        setPreviewContent(downloadResult.content);
        setShowPreview(true);
      }
    }
  };

  const pollForCompletion = async (correlationId: string, type: 'transcription' | 'translation', startedAt?: number) => {
    // startedAt: for resumed jobs, count elapsed time from the original
    // submission so the polling timeout still applies across reloads
    const startTime = startedAt ?? Date.now();
    const label = type === 'transcription' ? 'Transcription' : 'Translation';

    const stopTracking = () => {
      isPollingRef.current = false;
      removeVisibilityHandler();
      clearPollingTimeout();
      setIsProcessing(false);
      setAppProcessing(false);
    };

    const failJob = (message: string) => {
      clearPendingJobTracking();
      stopTracking();
      setStatusMessage({ type: 'error', message });
    };

    const poll = async (): Promise<void> => {
      if (!isPollingRef.current || pollInFlightRef.current) return;
      pollInFlightRef.current = true;
      try {
        const elapsedMs = Date.now() - startTime;
        setStatusMessage({
          type: 'info',
          message: `${label} in progress... (${Math.floor(elapsedMs / 1000)}s elapsed)`
        });

        const result = type === 'transcription'
          ? await checkTranscriptionStatus(correlationId)
          : await checkTranslationStatus(correlationId);

        if (!isPollingRef.current) return; // cancelled while the request was in flight

        if (result.status === 'COMPLETED' && result.data) {
          isPollingRef.current = false;
          removeVisibilityHandler();
          clearPollingTimeout();
          await handleCompletedResult(result);
          setIsProcessing(false);
          setAppProcessing(false);
          return;
        }

        if (result.status === 'ERROR') {
          // Terminal server-side failure — no result will come
          failJob(`${label} failed: ${result.errors?.join(', ') || 'server error'}`);
          return;
        }

        if (result.status === 'PENDING' || result.status === 'CREATED') {
          if (elapsedMs >= pollingTimeoutMs) {
            // Give up tracking, but the job may still complete server-side —
            // Recent Media is the safety net for the result
            refreshCredits();
            failJob(`${label} timed out after ${Math.floor(pollingTimeoutMs / 60000)} minutes. The job may still complete — check Recent Media for the result; credits are only charged for completed jobs.`);
            return;
          }
          clearPollingTimeout();
          pollingTimeoutRef.current = setTimeout(poll, pollingIntervalMs);
          return;
        }

        failJob(`${label} failed: unexpected status "${result.status}" from server`);
      } catch (error: any) {
        if (!isPollingRef.current) return; // cancelled — leave state to the canceller

        if (error.status === 401 || error.status === 403) {
          // Session expired mid-poll. Keep the persisted job: the resume effect
          // restarts tracking automatically once the user reconnects.
          stopTracking();
          setStatusMessage({
            type: 'info',
            message: 'Session expired — click Reconnect to resume tracking. Your job continues on the server and is not lost.'
          });
          return;
        }

        const elapsedMs = Date.now() - startTime;
        if (elapsedMs >= pollingTimeoutMs) {
          refreshCredits();
          failJob(`${label} timed out after ${Math.floor(pollingTimeoutMs / 60000)} minutes. The job may still complete — check Recent Media for the result; credits are only charged for completed jobs.`);
          return;
        }

        // Transient error (network glitch, 5xx, rate limit) — keep the job
        // and keep retrying until the overall timeout
        setStatusMessage({
          type: 'info',
          message: `Connection issue while checking status — retrying in ${Math.round(pollingIntervalMs / 1000)}s...`
        });
        clearPollingTimeout();
        pollingTimeoutRef.current = setTimeout(poll, pollingIntervalMs);
      } finally {
        pollInFlightRef.current = false;
      }
    };

    isPollingRef.current = true;

    // Background tabs throttle setTimeout chains heavily, so polling can stall
    // while hidden — catch up immediately whenever the tab becomes visible.
    removeVisibilityHandler();
    visibilityHandlerRef.current = () => {
      if (document.visibilityState === 'visible' && isPollingRef.current) {
        clearPollingTimeout();
        poll();
      }
    };
    document.addEventListener('visibilitychange', visibilityHandlerRef.current);

    poll();
  };

  // ── Resume tracking of a persisted pending job ──
  const resumePendingJob = async (job: PendingJob) => {
    if (isPollingRef.current) return;
    const minutesAgo = Math.max(1, Math.round((Date.now() - job.submittedAt) / 60000));
    setResumedJob(job);
    setFileType(job.type);
    setIsProcessing(true);
    setAppProcessing(true, job.type === 'transcription' ? 'Transcribing...' : 'Translating...');
    setStatusMessage({
      type: 'info',
      message: `Resuming ${job.type} of "${job.fileName}" submitted ${minutesAgo} min ago. Do not re-upload this file — a new job would be charged separately.`
    });
    logger.info('MainScreen', `Resuming pending job ${job.correlationId} (${job.type}, submitted ${minutesAgo} min ago)`);

    // Restore the persisted selections (model / language / format)
    if (job.type === 'transcription') {
      setTranscriptionOptions(prev => ({
        ...prev,
        language: job.language || prev.language,
        model: job.model || prev.model,
        format: job.format || prev.format,
      }));
    } else {
      setTranslationOptions(prev => ({
        ...prev,
        destinationLanguage: job.language || prev.destinationLanguage,
        model: job.model || prev.model,
        format: job.format || prev.format,
      }));
    }

    // Restore as much of the pre-reload page state as possible from the
    // persisted metadata (no media is stored — the server already has it).
    if (job.duration !== undefined || job.subtitleCounts) {
      setFileInfo({
        ...(job.duration !== undefined ? { duration: job.duration } : {}),
        ...(job.subtitleCounts
          ? { subtitleInfo: { text: '', ...job.subtitleCounts } as ParsedSubtitle }
          : {}),
      });
    }

    pollForCompletion(job.correlationId, job.type, job.submittedAt);
  };

  // Resume pending jobs on mount (after reload/crash) and after reconnecting
  // an expired session. This is what guarantees a completed-and-charged job is
  // always delivered to the user, even if the page died mid-poll.
  useEffect(() => {
    if (!isAuthenticated || sessionExpired) return;
    if (isPollingRef.current || isProcessing) return;
    const job = storageService.getPendingJob();
    if (!job || job.source === 'batch') return; // batch jobs resume on the Batch screen
    if (Date.now() - job.submittedAt >= pollingTimeoutMs) {
      // Stale beyond the tracking timeout — drop so new submissions aren't blocked
      clearPendingJobTracking();
      return;
    }
    resumePendingJob(job);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAuthenticated, sessionExpired]);

  // ── Persist the pre-submission draft ──
  // Mirrors the staged file's metadata + selections + detection state so a
  // reload during file preparation restores the page. The media itself is
  // never stored: after a reload the user re-picks the file (a same-name
  // re-pick merges with the restored state).
  useEffect(() => {
    if (isProcessing || jobCompletedRef.current) return;
    if (selectedFile && fileType) {
      storageService.saveSingleFileDraft({
        fileName: selectedFile.name,
        fileSize: selectedFile.size,
        type: fileType,
        transcriptionOptions: fileType === 'transcription'
          ? {
            language: transcriptionOptions.language,
            model: transcriptionOptions.model,
            format: transcriptionOptions.format,
          }
          : undefined,
        translationOptions: fileType === 'translation'
          ? { ...translationOptions }
          : undefined,
        duration: fileInfo?.duration,
        subtitleCounts: fileInfo?.subtitleInfo
          ? {
            characterCount: fileInfo.subtitleInfo.characterCount,
            wordCount: fileInfo.subtitleInfo.wordCount,
            lineCount: fileInfo.subtitleInfo.lineCount,
          }
          : undefined,
        detectedLanguage: detectedLanguage ?? undefined,
        detectionCorrelationId: languageDetectionCorrelationId ?? undefined,
        detectionStartedAt: detectionStartedAtRef.current ?? undefined,
        updatedAt: Date.now(),
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedFile, fileType, fileInfo, transcriptionOptions, translationOptions, detectedLanguage, languageDetectionCorrelationId, isProcessing]);

  // ── Restore the pre-submission draft on mount ──
  // Covers reloads that happened BEFORE anything was submitted (file staged,
  // options chosen, language detection running). The pending-job resume above
  // handles everything after submission; this handles everything before it.
  const draftRestoredRef = useRef(false);
  useEffect(() => {
    if (draftRestoredRef.current) return;
    draftRestoredRef.current = true;

    // A single-file pending job takes priority — its resume restores state
    const pendingJob = storageService.getPendingJob();
    if (pendingJob && pendingJob.source !== 'batch') return;

    const draft = storageService.getSingleFileDraft();
    if (!draft) return;

    setResumedDraft(draft);
    setFileType(draft.type);
    if (draft.type === 'transcription' && draft.transcriptionOptions) {
      setTranscriptionOptions(prev => ({
        ...prev,
        language: draft.transcriptionOptions!.language || prev.language,
        model: draft.transcriptionOptions!.model || prev.model,
        format: draft.transcriptionOptions!.format || prev.format,
      }));
    } else if (draft.type === 'translation' && draft.translationOptions) {
      setTranslationOptions(prev => ({
        ...prev,
        sourceLanguage: draft.translationOptions!.sourceLanguage || prev.sourceLanguage,
        destinationLanguage: draft.translationOptions!.destinationLanguage || prev.destinationLanguage,
        model: draft.translationOptions!.model || prev.model,
        format: draft.translationOptions!.format || prev.format,
      }));
    }
    if (draft.duration !== undefined || draft.subtitleCounts) {
      setFileInfo({
        ...(draft.duration !== undefined ? { duration: draft.duration } : {}),
        ...(draft.subtitleCounts
          ? { subtitleInfo: { text: '', ...draft.subtitleCounts } as ParsedSubtitle }
          : {}),
      });
    }
    if (draft.detectedLanguage) {
      setDetectedLanguage(draft.detectedLanguage as DetectedLanguage);
      setShowLanguageDetectionResult(true);
    }
    // The dismissible banner above the file card explains the state; the
    // detection-resume effect below adds its own live status message
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── Resume an audio language-detection job interrupted by a reload ──
  // Text detection returns instantly and never needs resuming. Audio
  // detection is a server job: the server kept processing, only the polling
  // was lost — so it can be picked back up without re-uploading the audio.
  const detectionResumeAttemptedRef = useRef(false);
  useEffect(() => {
    if (!isAuthenticated || sessionExpired) return;
    if (detectionResumeAttemptedRef.current || !resumedDraft) return;
    detectionResumeAttemptedRef.current = true;

    if (!resumedDraft.detectionCorrelationId) return;
    const startedAt = resumedDraft.detectionStartedAt ?? Date.now();
    if (Date.now() - startedAt >= 60000) {
      // Beyond the ~60s detection budget — resuming is not possible; be
      // explicit about it instead of leaving the user wondering
      setStatusMessage({
        type: 'info',
        message: `Language detection for "${resumedDraft.fileName}" was interrupted by the reload and can no longer be resumed — after re-picking the file, click "Detect Language" again.`,
      });
      return;
    }
    setIsResumingDetection(true);
    setStatusMessage({
      type: 'info',
      message: `Resuming language detection for "${resumedDraft.fileName}" (interrupted by the reload)...`,
    });
    pollLanguageDetection(resumedDraft.detectionCorrelationId, startedAt);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAuthenticated, sessionExpired, resumedDraft]);

  // ── Full reset of the pre-submission state ──
  // "Start over" for the restored-draft banner: cancels everything (resumed
  // detection polls, the persisted draft, restored selections) and returns
  // the screen to its pristine welcome state with default options.
  const resetToFreshState = () => {
    // Cancel any running or resumed detection poll chain
    detectionPollTokenRef.current++;
    detectionStartedAtRef.current = null;
    clearLanguageDetectionTimeout();
    setIsDetectingLanguage(false);
    setIsResumingDetection(false);
    setAppProcessing(false);

    storageService.clearSingleFileDraft();
    jobCompletedRef.current = false;
    setResumedDraft(null);
    setResumedJob(null);
    setSelectedFile(null);
    setFileType(null);
    setFileInfo(null);
    setDetectedLanguage(null);
    setShowLanguageDetectionResult(false);
    setCompatibleModels({ translation: [], transcription: [] });
    setStatusMessage(null);
    setQualitySummary(null);

    // Options back to base defaults, then re-apply the default model/language
    // selection — the context-load init effects don't re-run on their own
    setTranscriptionOptions({ language: '', model: '', format: fileFormatsConfig.subtitle[0] || 'srt' });
    setTranslationOptions({ sourceLanguage: 'auto', destinationLanguage: '', model: '', format: fileFormatsConfig.subtitle[0] || 'srt' });
    applyDefaultTranscriptionOptions();
    applyDefaultTranslationOptions();
  };

  // ── Generate the output filename for the processed result ──
  const generateResultFilename = (): string => {
    if (!fileType) return '';

    // After a resume (reload mid-job) the original File object is gone — fall
    // back to the metadata persisted with the pending job
    const sourceName = selectedFile?.name || resumedJob?.fileName;
    if (!sourceName) return '';

    let languageCode = '';
    let languageName = '';
    let format = '';

    if (fileType === 'translation') {
      languageCode = translationOptions.destinationLanguage || resumedJob?.language || '';
      format = translationOptions.format || resumedJob?.format || 'srt';
      const syncName = getTranslationLanguageNameSync(translationOptions.model, languageCode);
      languageName = syncName || languageCode;
    } else {
      languageCode = transcriptionOptions.language || resumedJob?.language || '';
      format = transcriptionOptions.format || resumedJob?.format || 'srt';
      const syncName = getTranscriptionLanguageNameSync(transcriptionOptions.model, languageCode);
      languageName = syncName || languageCode;
    }

    const filenamePattern = config.defaultFilenameFormat || '{filename}.{language_code}.{type}.{extension}';
    return generateFilename(
      filenamePattern,
      sourceName,
      languageCode,
      languageName,
      fileType,
      format
    );
  };

  // ── Save result file via browser download ──
  const handleSaveFile = (content: string) => {
    const newFileName = generateResultFilename();
    if (!newFileName) return;

    saveTextFile(content, newFileName);
    track('result_downloaded', { source: 'job_preview' });
    setStatusMessage({ type: 'success', message: `File downloaded: ${newFileName}` });
    setShowPreview(false);
  };

  return (
    <div style={{
      display: 'flex',
      flexDirection: 'column',
      height: '100%',
      gap: '20px',
      position: 'relative'
    }}>
      <h1>Single File</h1>
      <p>Select a file to transcribe or translate:</p>

      <FileSelector
        onFileSelect={handleFileSelect}
        disabled={isProcessing || isDetectingLanguage}
      />

      <div className="content-stack">
      {/* Welcome message when no file is selected */}
      {!selectedFile && !resumedJob && !resumedDraft && (
        <div style={{
          textAlign: 'center',
          padding: '60px 20px',
          backgroundColor: 'var(--bg-secondary)',
          borderRadius: '12px',
          border: '2px dashed var(--border-color)'
        }}>
          <div style={{ fontSize: '48px', marginBottom: '20px' }}>
            <i className="fas fa-file-audio" style={{ color: 'var(--text-muted)' }}></i>
          </div>
          <div style={{ fontSize: '28px', color: 'var(--text-muted)', marginBottom: '15px', fontWeight: '500' }}>
            Ready to Process Your Media
          </div>
          <div style={{ fontSize: '16px', color: 'var(--text-secondary)', marginBottom: '25px', lineHeight: '1.5' }}>
            Select an audio, video, or subtitle file to get started
          </div>
          <div style={{ fontSize: '14px', color: 'var(--text-muted)', marginBottom: '20px' }}>
            <div style={{ marginBottom: '8px' }}><strong>Transcription:</strong> Convert audio/video to text</div>
            <div><strong>Translation:</strong> Translate existing subtitles</div>
          </div>
          <div style={{ fontSize: '13px', color: 'var(--text-muted)', fontStyle: 'italic', borderTop: '1px solid var(--border-light)', paddingTop: '20px', marginTop: '20px' }}>
            Supported formats: MP4, MP3, WAV, SRT, VTT, and more
          </div>
        </div>
      )}

      {/* Restored pre-submission draft — never leave the user on a blank page
          after a reload: explain what survived, how to continue, and offer a
          clean "start over" for users who don't want to continue */}
      {resumedDraft && (
        <div
          className="status-message info"
          style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '15px', flexWrap: 'wrap' }}
        >
          <span>
            The page was reloaded while <strong>"{resumedDraft.fileName}"</strong> was being prepared — your
            settings and analysis below were restored. The file itself cannot be kept across a reload:{' '}
            re-pick <strong>"{resumedDraft.fileName}"</strong> to continue where you left off.
          </span>
          <button
            onClick={resetToFreshState}
            className="btn-secondary"
            style={{ padding: '6px 14px', fontSize: '13px', whiteSpace: 'nowrap' }}
            title="Clear the restored state and start fresh"
          >
            <i className="fas fa-redo" style={{ marginRight: '6px' }}></i>
            Start over
          </button>
        </div>
      )}

      {(selectedFile || resumedJob || resumedDraft) && (
        <div className="info-row">
        {(selectedFile || resumedJob || resumedDraft) && fileType && (
        <div className="file-info">
          <div className="file-info-header">
            <h3>Selected File:</h3>
            <span className="file-info-name">
              {selectedFile?.name || resumedJob?.fileName || resumedDraft?.fileName}
              {(selectedFile?.size ?? resumedJob?.fileSize ?? resumedDraft?.fileSize) !== undefined
                ? ` (${formatFileSize((selectedFile?.size ?? resumedJob?.fileSize ?? resumedDraft?.fileSize)!)})`
                : ''}
            </span>
          </div>

          <div className="chip-row">
            <span className="chip">
              <strong>Type:</strong> {fileType === 'transcription' ? 'Audio/Video (Transcription)' : 'Subtitle (Translation)'}
            </span>

            {isLoadingFileInfo ? (
              <span className="chip" style={{ color: 'var(--text-muted)', fontStyle: 'italic' }}>Analyzing file...</span>
            ) : fileInfo ? (
              <>
                {fileInfo.duration !== undefined && (
                  <span className="chip"><strong>Duration:</strong> {formatDuration(fileInfo.duration)}</span>
                )}
                {fileInfo.format && (
                  <span className="chip"><strong>Format:</strong> {fileInfo.format.toUpperCase()}</span>
                )}
                {fileInfo.hasAudio !== undefined && (
                  <span className="chip">
                    <strong>Audio:</strong> <i className={`fas ${fileInfo.hasAudio ? 'fa-check' : 'fa-times'}`} style={{ color: fileInfo.hasAudio ? 'var(--success-color)' : 'var(--danger-color)' }}></i>
                    {fileInfo.hasVideo !== undefined && (
                      <>
                        <strong>Video:</strong> <i className={`fas ${fileInfo.hasVideo ? 'fa-check' : 'fa-times'}`} style={{ color: fileInfo.hasVideo ? 'var(--success-color)' : 'var(--danger-color)' }}></i>
                      </>
                    )}
                  </span>
                )}
                {fileInfo.subtitleInfo && (
                  <>
                    <span className="chip"><strong>Characters:</strong> {formatCharacterCount(fileInfo.subtitleInfo.characterCount)}</span>
                    <span className="chip"><strong>Words:</strong> {formatCharacterCount(fileInfo.subtitleInfo.wordCount)}</span>
                    <span className="chip"><strong>Lines:</strong> {formatCharacterCount(fileInfo.subtitleInfo.lineCount)}</span>
                  </>
                )}
              </>
            ) : null}
          </div>

          {fileType === 'translation' && fileInfo?.subtitleInfo && (
            <div className="file-info-cost">
              {estimatedCost !== null ? (
                estimatedCost === 0 ? (
                  <>
                    <strong style={{ color: 'var(--success-color)' }}>Est. cost:</strong>{' '}
                    Free
                    <span style={{ color: 'var(--text-muted)', marginLeft: '8px' }}>
                      ({translationOptions.model})
                    </span>
                  </>
                ) : (
                  <>
                    <strong style={{ color: credits && estimatedCost > credits.remaining ? 'var(--danger-color)' : undefined }}>
                      Est. cost:
                    </strong>{' '}
                    ~{estimatedCost.toFixed(1)} credits
                    <span style={{ color: 'var(--text-muted)', marginLeft: '8px' }}>
                      ({formatCharacterCount(fileInfo.subtitleInfo.characterCount)} chars × {matchedModelPrice?.toFixed(6)} cr/char · {translationOptions.model})
                    </span>
                    {credits && estimatedCost > credits.remaining && (
                      <div style={{ color: 'var(--danger-color)', marginTop: '4px', fontWeight: '500' }}>
                        <i className="fas fa-exclamation-triangle" style={{ marginRight: '4px' }}></i>
                        Insufficient credits (balance: {credits.remaining})
                      </div>
                    )}
                  </>
                )
              ) : (
                <>
                  <strong>Estimated Cost:</strong> ~{Math.ceil(fileInfo.subtitleInfo.characterCount / 500)} credits
                  <span style={{ color: 'var(--text-muted)', marginLeft: '8px' }}>
                    (based on {formatCharacterCount(fileInfo.subtitleInfo.characterCount)} characters)
                  </span>
                </>
              )}
            </div>
          )}

          {fileType === 'transcription' && fileInfo?.duration && (
            <div className="file-info-cost">
              {estimatedCost !== null ? (
                estimatedCost === 0 ? (
                  <>
                    <strong style={{ color: 'var(--success-color)' }}>Est. cost:</strong>{' '}
                    Free
                    <span style={{ color: 'var(--text-muted)', marginLeft: '8px' }}>
                      ({transcriptionOptions.model})
                    </span>
                  </>
                ) : (
                  <>
                    <strong style={{ color: credits && estimatedCost > credits.remaining ? 'var(--danger-color)' : undefined }}>
                      Est. cost:
                    </strong>{' '}
                    ~{estimatedCost.toFixed(1)} credits
                    <span style={{ color: 'var(--text-muted)', marginLeft: '8px' }}>
                      ({formatDuration(fileInfo.duration)} × {matchedModelPrice?.toFixed(6)} cr/s · {transcriptionOptions.model})
                    </span>
                    {credits && estimatedCost > credits.remaining && (
                      <div style={{ color: 'var(--danger-color)', marginTop: '4px', fontWeight: '500' }}>
                        <i className="fas fa-exclamation-triangle" style={{ marginRight: '4px' }}></i>
                        Insufficient credits (balance: {credits.remaining})
                      </div>
                    )}
                  </>
                )
              ) : (
                <>
                  <strong>Processing Time:</strong> ~{Math.ceil(fileInfo.duration / 60)} minutes of audio
                  <span style={{ color: 'var(--text-muted)', marginLeft: '8px' }}>(cost varies by selected AI model)</span>
                </>
              )}
            </div>
          )}
        </div>
      )}

      {/* Language Detection */}
      {(selectedFile || resumedDraft) && (
        <div style={{ padding: '15px', border: '1px solid var(--border-color)', borderRadius: '6px', backgroundColor: 'var(--bg-tertiary)' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '15px', flexWrap: 'wrap' }}>
            <h4 style={{ margin: 0, color: 'var(--text-primary)' }}>Language Detection</h4>
            <button
              onClick={detectLanguageForFile}
              disabled={isDetectingLanguage || isResumingDetection || isProcessing || !selectedFile}
              className="btn-primary"
              style={{ padding: '8px 16px', fontSize: '14px' }}
              title={selectedFile ? undefined : 'Re-pick the file to run detection'}
            >
              {(isDetectingLanguage || isResumingDetection) ? 'Detecting...' : 'Detect Language'}
            </button>
            <span style={{ color: 'var(--text-muted)', fontSize: '13px' }}>
              {isResumingDetection
                ? 'Resuming detection from before the reload...'
                : 'Optional — auto-fills the source language'}
            </span>
          </div>

          {showLanguageDetectionResult && detectedLanguage && (
            <div style={{ marginTop: '12px', padding: '12px', backgroundColor: 'rgba(40, 167, 69, 0.1)', border: '1px solid rgba(40, 167, 69, 0.3)', borderRadius: '4px' }}>
              <h5 style={{ margin: '0', color: 'var(--success-color)' }}>
                Language Detected: {detectedLanguage.name}
              </h5>
              <div className="chip-row">
                <span className="chip"><strong>Native Name:</strong> {detectedLanguage.native}</span>
                <span className="chip"><strong>ISO Code:</strong> {detectedLanguage.ISO_639_1}</span>
              </div>

              {isSubtitleFile(selectedFile?.name || resumedDraft?.fileName || '') && (
                <div style={{ marginTop: '12px' }}>
                  <h6 style={{ margin: '0 0 6px 0' }}>Compatible Translation Models ({compatibleModels.translation.length})</h6>
                  {compatibleModels.translation.length > 0 ? (
                    <div className="chip-row" style={{ marginTop: 0 }}>
                      {compatibleModels.translation.map(m => <span key={m} className="chip">{m}</span>)}
                    </div>
                  ) : (
                    <p style={{ margin: 0, fontSize: '13px', color: 'var(--text-muted)', fontStyle: 'italic' }}>No translation models support this language</p>
                  )}
                </div>
              )}

              {isAudioVideoFile(selectedFile?.name || resumedDraft?.fileName || '') && (
                <div style={{ marginTop: '12px' }}>
                  <h6 style={{ margin: '0 0 6px 0' }}>Compatible Transcription Models ({compatibleModels.transcription.length})</h6>
                  {compatibleModels.transcription.length > 0 ? (
                    <div className="chip-row" style={{ marginTop: 0 }}>
                      {compatibleModels.transcription.map(m => <span key={m} className="chip">{m}</span>)}
                    </div>
                  ) : (
                    <p style={{ margin: 0, fontSize: '13px', color: 'var(--text-muted)', fontStyle: 'italic' }}>No transcription models support this language</p>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}
        </div>
      )}

      {/* Options */}
      {fileType && (
        <div className="options-section">
          {isLoadingOptions ? (
            <div className="options-container"><p>Loading options...</p></div>
          ) : fileType === 'transcription' ? (
            <ImprovedTranscriptionOptions
              options={transcriptionOptions}
              setOptions={setTranscriptionOptions}
              transcriptionInfo={contextTranscriptionInfo}
              disabled={isProcessing || isDetectingLanguage}
            />
          ) : (
            <ImprovedTranslationOptions
              options={translationOptions}
              translationInfo={translationInfo}
              onModelChange={handleTranslationModelChange}
              onLanguageChange={handleTranslationLanguageChange}
              onFormatChange={(format) => setTranslationOptions(prev => ({ ...prev, format }))}
              disabled={isProcessing || isDetectingLanguage}
            />
          )}
        </div>
      )}

      {statusMessage && (
        <div className={`status-message ${statusMessage.type}`}>
          {statusMessage.message}
        </div>
      )}

      {qualitySummary && (
        <div style={{
          padding: '14px 16px',
          border: '1px solid var(--border-color)',
          borderRadius: '6px',
          backgroundColor: 'var(--bg-secondary)',
          display: 'flex',
          alignItems: 'center',
          gap: '12px',
          flexWrap: 'wrap',
        }}>
          {qualitySummary.quality ? (
            <span style={{
              display: 'flex', alignItems: 'center', gap: '6px',
              fontSize: '14px', fontWeight: '600',
              color: qualitySummary.quality.valid ? 'var(--success-color)' : 'var(--danger-color)',
            }}>
              <i className={qualitySummary.quality.valid ? 'fas fa-check-circle' : 'fas fa-times-circle'}></i>
              Quality: {qualitySummary.quality.valid ? 'Passed' : 'Failed'}
            </span>
          ) : (
            <span style={{ fontSize: '14px', fontWeight: '600', color: 'var(--text-primary)' }}>
              <i className="fas fa-eye" style={{ marginRight: '6px' }}></i>
              Readability
            </span>
          )}
          {typeof qualitySummary.qualityRefund === 'number' && qualitySummary.qualityRefund > 0 && (
            <span className="chip" style={{ color: '#9b59b6' }}>
              <strong>{qualitySummary.qualityRefund} credits refunded</strong>
            </span>
          )}
          {qualitySummary.quality && qualitySummary.quality.warning_count > 0 && (
            <span className="chip"><strong>Warnings:</strong> {qualitySummary.quality.warning_count}</span>
          )}
          {qualitySummary.readability && typeof qualitySummary.readability.avg_cps === 'number' && (
            <span className="chip"><strong>Avg speed:</strong> {qualitySummary.readability.avg_cps.toFixed(1)} cps</span>
          )}
          <div style={{ flex: 1 }}></div>
          <button
            onClick={() => setShowQualityReport(true)}
            className="btn-secondary"
            style={{ padding: '8px 16px', fontSize: '13px' }}
          >
            <i className="fas fa-clipboard-check" style={{ marginRight: '6px' }}></i>
            View Quality Report
          </button>
        </div>
      )}

      {/* FFmpeg progress bar */}
      {ffmpegProgress !== null && (
        <div className="progress-bar">
          <div className="progress-bar-fill" style={{ width: `${ffmpegProgress}%` }}></div>
        </div>
      )}

      {selectedFile && fileType && (
        <div className="action-section">
          <button
            className={`btn-primary ${isProcessing ? 'btn-danger' : ''}`}
            onClick={isProcessing ? handleStopProcess : handleProcess}
            disabled={isDetectingLanguage}
            style={isProcessing ? { backgroundColor: 'var(--danger-color)' } : undefined}
          >
            {isDetectingLanguage
              ? 'Detecting Language...'
              : isProcessing
                ? `Stop ${fileType === 'transcription' ? 'Transcription' : 'Translation'}`
                : `Start ${fileType === 'transcription' ? 'Transcription' : 'Translation'}`}
          </button>
        </div>
      )}

      </div>

      <SubtitlePreviewModal
        isOpen={showPreview}
        onClose={() => setShowPreview(false)}
        content={previewContent}
        fileName={generateResultFilename() || selectedFile?.name || ''}
        onDownload={() => handleSaveFile(previewContent)}
      />

      <QualityReportModal
        isOpen={showQualityReport}
        onClose={() => setShowQualityReport(false)}
        quality={qualitySummary?.quality}
        readability={qualitySummary?.readability}
        qualityRefund={qualitySummary?.qualityRefund}
        fileName={qualitySummary?.fileName}
      />

      {/* Credit Warning Modal */}
      {showCreditModal && (
        <div style={{ position: 'fixed', top: 0, left: 0, width: '100%', height: '100%', backgroundColor: 'rgba(0,0,0,0.6)', display: 'flex', justifyContent: 'center', alignItems: 'center', zIndex: 1000 }}>
          <div style={{ backgroundColor: 'var(--bg-primary)', maxWidth: '500px', width: '90%', borderRadius: '12px', boxShadow: '0 8px 32px rgba(0,0,0,0.3)', overflow: 'hidden' }}>
            <div style={{ padding: '24px', backgroundColor: 'var(--danger-color)', color: 'white', textAlign: 'center' }}>
              <div style={{ fontSize: '48px', marginBottom: '12px' }}><i className="fas fa-exclamation-triangle"></i></div>
              <h2 style={{ margin: 0 }}>Insufficient Credits</h2>
            </div>
            <div style={{ padding: '24px', textAlign: 'center' }}>
              <p style={{ fontSize: '16px', lineHeight: '1.5', marginBottom: '20px' }}>
                You don't have enough credits to process this file.
              </p>
              <div style={{ backgroundColor: 'var(--bg-secondary)', padding: '16px', borderRadius: '8px', marginBottom: '20px' }}>
                <strong style={{ color: 'var(--danger-color)', fontSize: '18px' }}>
                  Current Balance: {credits?.remaining || 0} credits
                </strong>
              </div>
            </div>
            <div style={{ padding: '16px 24px', backgroundColor: 'var(--bg-secondary)', display: 'flex', gap: '12px', justifyContent: 'center' }}>
              <button onClick={() => setShowCreditModal(false)} className="btn-secondary">Cancel</button>
              <button onClick={() => { setShowCreditModal(false); onNavigateToCredits?.(); }} className="btn-primary">Buy Credits</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default MainScreen;
