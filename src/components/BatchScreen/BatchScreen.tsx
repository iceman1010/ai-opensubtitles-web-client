import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import FileSelector from '../FileSelector';
import { LanguageInfo, ServicesInfo } from '../../services/api';
import { logger } from '../../utils/errorLogger';
import { track } from '../../utils/analytics';
import { useAPI } from '../../contexts/APIContext';
import { saveTextFile } from '../../hooks/useFileHandler';
import * as fileFormatsConfig from '../../config/fileFormats.json';
import SubtitlePreviewModal from '../SubtitlePreviewModal';
import QualityReportModal from '../QualityReportModal';
import { BatchScreenProps, BatchFile, BatchSettings } from './types';
import { getLanguagesForModel, autoSelectSourceLanguage, computeEstimatedCost, computeQueueAnalysis, computeUiState, generateOutputFileName, validateLanguageSelection, findModelPrice, findModelsCompatibleWithAllCodes, getPreferredLanguageVariantForModel } from './utils';
import { useQueueManager } from './hooks/useQueueManager';
import { useLanguageDetection } from './hooks/useLanguageDetection';
import { useBatchProcessor } from './hooks/useBatchProcessor';
import { storageService } from '../../services/storageService';
import { FileQueueList } from './components/FileQueueList';
import { BatchSettingsPanel } from './components/BatchSettingsPanel';
import { ProcessingControls } from './components/ProcessingControls';
import { LanguageValidationModal } from './components/LanguageValidationModal';
import { CompletionSummary } from './components/CompletionSummary';

const BatchScreen: React.FC<BatchScreenProps> = ({ config, setAppProcessing, onProcessingStateChange, onEstimatedCostChange }) => {
  const api = useAPI();

  const isProcessingRef = useRef(false);

  // Once the user manually changes a model in the UI, preferred-model
  // auto-selection and demotion stop touching that selection
  const userSelectedModelsRef = useRef({ transcription: false, translation: false });

  const [batchSettings, setBatchSettings] = useState<BatchSettings>(() => {
    const defaults: BatchSettings = {
      transcriptionModel: '',
      translationModel: '',
      targetLanguage: '',
      outputFormat: fileFormatsConfig.subtitle[0] || 'srt',
      workflowMode: 'transcribe-only',
      abortOnError: true,
    };
    // Restore the previous session's selections (empty values still let the
    // model auto-selection effects run below)
    const persisted = storageService.getBatchSettings();
    return persisted ? { ...defaults, ...persisted } : defaults;
  });

  const [availableTranslationLanguages, setAvailableTranslationLanguages] = useState<LanguageInfo[]>([]);
  const [isLoadingLanguages, setIsLoadingLanguages] = useState(false);
  const [languagesLoaded, setLanguagesLoaded] = useState(false);
  const [previewContent, setPreviewContent] = useState<string | null>(null);
  const [previewFileName, setPreviewFileName] = useState<string>('');
  const [qualityReportFile, setQualityReportFile] = useState<BatchFile | null>(null);
  const [servicesInfo, setServicesInfo] = useState<ServicesInfo | null>(null);
  const [pendingJobNotice, setPendingJobNotice] = useState<string | null>(null);

  const queueManager = useQueueManager({
    config,
    setAppProcessing,
    isProcessingRef,
    onSubtitleFileAdded: (updatedQueue) => {
      langDetection.processLanguageDetectionQueue(
        updatedQueue,
        queueManager.setDetectedLanguageForFile,
        batchSettings.transcriptionModel,
        batchSettings.translationModel,
        api.transcriptionInfo,
        api.translationInfo,
        autoSelectSourceLanguage,
        getLanguagesForModel,
      );
    },
  });

  const langDetection = useLanguageDetection({
    isAuthenticated: api.isAuthenticated,
    setQueue: queueManager.setQueue,
    config,
    setAppProcessing,
    isProcessingRef,
    queue: queueManager.queue,
    detectLanguage: api.detectLanguage,
    checkLanguageDetectionStatus: api.checkLanguageDetectionStatus,
  });

  const processor = useBatchProcessor({
    config,
    setAppProcessing,
    api: {
      initiateTranscription: api.initiateTranscription,
      checkTranscriptionStatus: api.checkTranscriptionStatus,
      initiateTranslation: api.initiateTranslation,
      checkTranslationStatus: api.checkTranslationStatus,
      downloadFile: api.downloadFile,
    },
    getTranscriptionLanguages: (model: string) => getLanguagesForModel(api.transcriptionInfo?.languages, model),
    getTranslationLanguages: (model: string) => getLanguagesForModel(api.translationInfo?.languages, model),
  });

  const { setQueue } = queueManager;

  useEffect(() => { isProcessingRef.current = processor.isProcessing; }, [processor.isProcessing]);
  useEffect(() => { processor.updateBatchSettingsRef(batchSettings); }, [processor, batchSettings]);
  useEffect(() => { onProcessingStateChange?.(processor.isProcessing); }, [processor.isProcessing, onProcessingStateChange]);

  const enableChaining = batchSettings.workflowMode === 'transcribe-and-translate';

  const queueAnalysis = useMemo(() => computeQueueAnalysis(queueManager.queue), [queueManager.queue]);

  const uiState = useMemo(() => computeUiState(queueAnalysis, enableChaining), [queueAnalysis, enableChaining]);

  const estimatedCost = useMemo(() => computeEstimatedCost(
    servicesInfo, queueManager.queue, processor.isProcessing,
    batchSettings.transcriptionModel, batchSettings.translationModel,
    batchSettings.workflowMode, findModelPrice,
  ), [servicesInfo, queueManager.queue, processor.isProcessing, batchSettings.transcriptionModel, batchSettings.translationModel, batchSettings.workflowMode]);

  useEffect(() => {
    onEstimatedCostChange?.(estimatedCost);
    return () => { onEstimatedCostChange?.(null); };
  }, [estimatedCost, onEstimatedCostChange]);

  useEffect(() => {
    if (api.isAuthenticated) {
      api.getServicesInfo().then(result => {
        if (result.success && result.data) setServicesInfo(result.data);
      });
    }
  }, [api.isAuthenticated, api.getServicesInfo]);

  useEffect(() => {
    if (!languagesLoaded && api.transcriptionInfo && api.transcriptionInfo.apis.length > 0) {
      // Keep the restored (persisted) model when the server still offers it
      if (batchSettings.transcriptionModel && api.transcriptionInfo.apis.includes(batchSettings.transcriptionModel)) {
        return;
      }
      const preferredEngine = api.config?.preferredTranscriptionEngine;
      const defaultModel = preferredEngine && api.transcriptionInfo.apis.includes(preferredEngine)
        ? preferredEngine
        : api.transcriptionInfo.apis[0];
      setBatchSettings(prev => ({ ...prev, transcriptionModel: defaultModel }));
    }
  }, [api.transcriptionInfo, api.config?.preferredTranscriptionEngine, languagesLoaded, batchSettings.transcriptionModel]);

  useEffect(() => {
    if (!languagesLoaded && api.translationInfo && api.translationInfo.apis.length > 0) {
      // Keep the restored (persisted) model when the server still offers it —
      // still load its languages so the dropdown populates and the restored
      // target language is validated against it
      if (batchSettings.translationModel && api.translationInfo.apis.includes(batchSettings.translationModel)) {
        loadLanguagesForTranslationModel(batchSettings.translationModel);
        return;
      }
      const preferredModel = api.config?.preferredTranslationModel;
      const defaultModel = preferredModel && api.translationInfo.apis.includes(preferredModel)
        ? preferredModel
        : api.translationInfo.apis[0];
      const preferredLanguageId = defaultModel === preferredModel
        ? api.config?.preferredTranslationLanguage
        : undefined;
      setBatchSettings(prev => ({ ...prev, translationModel: defaultModel }));
      loadLanguagesForTranslationModel(defaultModel, api.translationInfo, preferredLanguageId);
    }
  }, [api.translationInfo, api.config?.preferredTranslationModel, api.config?.preferredTranslationLanguage, languagesLoaded, batchSettings.translationModel]);

  useEffect(() => {
    if (uiState.shouldDisableChaining && enableChaining) {
      setBatchSettings(prev => ({ ...prev, workflowMode: 'transcribe-only' }));
    }
  }, [uiState.shouldDisableChaining, enableChaining]);

  // Persist settings on every change so a reload restores the user's selections
  useEffect(() => {
    storageService.saveBatchSettings(batchSettings);
  }, [batchSettings]);

  // ── Queue snapshot: restore on mount, persist on every change ──
  // Metadata only — media and result content are never stored. Completed rows
  // keep their server result URL (re-downloadable); never-submitted rows come
  // back as "skipped" reminders to re-add the file.
  const snapshotRestoredRef = useRef(false);
  useEffect(() => {
    if (snapshotRestoredRef.current) return;
    snapshotRestoredRef.current = true;

    const snapshot = storageService.getBatchQueueSnapshot();
    if (snapshot.length === 0) return;

    // The in-flight pending job gets its own recovered entry via resume —
    // skip its snapshot row to avoid a duplicate
    const pendingJob = storageService.getPendingJob();
    let inFlightName: string | null = null;
    if (pendingJob?.source === 'batch') {
      const stale = Date.now() - pendingJob.submittedAt >= (config.pollingTimeoutSeconds || 7200) * 1000;
      if (!stale) inFlightName = pendingJob.fileName.toLowerCase();
    }

    const restoredRows: BatchFile[] = [];
    for (const item of snapshot) {
      const nameMatchesInFlight = inFlightName !== null && item.name.toLowerCase() === inFlightName;
      // The resume flow owns this job's row (processing = normal tracking,
      // error = an earlier session-expired attempt it will replace)
      if (nameMatchesInFlight && (item.status === 'processing' || item.status === 'detecting' || item.status === 'error')) continue;

      const base = {
        id: item.id.startsWith('restored-') ? item.id : `restored-${item.id}`,
        name: item.name,
        type: item.type,
        restored: true,
        fileSize: item.fileSize,
        duration: item.duration,
        characterCount: item.characterCount,
        creditsUsed: item.creditsUsed,
        selectedSourceLanguage: item.selectedSourceLanguage,
        detectedLanguage: item.detectedLanguage as BatchFile['detectedLanguage'],
      };

      if (item.status === 'completed') {
        restoredRows.push({
          ...base,
          status: 'completed' as const,
          outputFileName: item.outputFileName,
          resultUrl: item.resultUrl,
        });
      } else if (item.status === 'error') {
        restoredRows.push({
          ...base,
          status: 'error' as const,
          error: item.error || 'Failed before the page reloaded',
        });
      } else {
        // pending / detecting / processing rows were never (fully) submitted —
        // the File object is gone, so remind the user to re-add the file.
        // A same-name re-add inherits language/settings automatically (see
        // addFileToQueue), so re-running detection is not needed.
        restoredRows.push({
          ...base,
          status: 'skipped' as const,
          error: 'Not submitted before the page reloaded — re-add this file (same name) and its language selection is restored automatically',
        });
      }
    }

    if (restoredRows.length > 0) {
      queueManager.setQueue(prev => [...prev, ...restoredRows]);
      logger.info('BatchScreen', `Restored ${restoredRows.length} queue row(s) from the previous session`);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Persist a metadata-only mirror of the queue on every change (cleared when
  // the queue empties) so the batch survives reloads and crashes
  useEffect(() => {
    if (queueManager.queue.length === 0) {
      storageService.clearBatchQueueSnapshot();
      return;
    }
    storageService.saveBatchQueueSnapshot(queueManager.queue.map(f => ({
      id: f.id,
      name: f.name,
      type: f.type,
      status: f.status,
      fileSize: f.file?.size,
      duration: f.duration,
      characterCount: f.characterCount,
      creditsUsed: f.creditsUsed,
      selectedSourceLanguage: f.selectedSourceLanguage,
      detectedLanguage: f.detectedLanguage
        ? { name: f.detectedLanguage.name, native: f.detectedLanguage.native, ISO_639_1: f.detectedLanguage.ISO_639_1 }
        : undefined,
      error: f.error,
      outputFileName: f.outputFileName,
      resultUrl: f.resultUrl,
    })));
  }, [queueManager.queue]);

  const loadLanguagesForTranslationModel = async (modelId: string, translationData?: any, preferredLanguageId?: string) => {
    setIsLoadingLanguages(true);
    try {
      const dataToUse = translationData || api.translationInfo;
      if (dataToUse?.languages?.[modelId]) {
        const modelLanguages = dataToUse.languages[modelId];
        setAvailableTranslationLanguages(Array.isArray(modelLanguages) ? modelLanguages : []);
        setBatchSettings(prev => {
          if (Array.isArray(modelLanguages)) {
            const preferredVariant = getPreferredLanguageVariantForModel(modelLanguages, modelId, preferredLanguageId);
            if (preferredVariant) {
              return { ...prev, targetLanguage: preferredVariant };
            }
          }
          const currentTargetLang = prev.targetLanguage;
          const isCurrentAvailable = Array.isArray(modelLanguages) &&
            modelLanguages.some((lang: LanguageInfo) => lang.language_code === currentTargetLang);
          if (!isCurrentAvailable && Array.isArray(modelLanguages) && modelLanguages.length > 0) {
            const defaultLang = modelLanguages.find((lang: LanguageInfo) => lang.language_code === 'en') || modelLanguages[0];
            return { ...prev, targetLanguage: defaultLang.language_code };
          }
          return prev;
        });
      } else {
        const result = await api.getTranslationLanguagesForApi(modelId);
        if (result?.success && result.data) {
          const languagesArray = Array.isArray(result.data) ? result.data : [];
          setAvailableTranslationLanguages(languagesArray);
          if (languagesArray.length > 0) {
            const preferredVariant = getPreferredLanguageVariantForModel(languagesArray, modelId, preferredLanguageId);
            const fallbackLang = languagesArray.find((lang: LanguageInfo) => lang.language_code === 'en') || languagesArray[0];
            setBatchSettings(prev => ({ ...prev, targetLanguage: preferredVariant || fallbackLang.language_code }));
          }
        }
      }
    } catch (error) {
      logger.error('BatchScreen', 'Exception loading translation languages', error);
    } finally {
      setIsLoadingLanguages(false);
      setLanguagesLoaded(true);
    }
  };

  const handleTranscriptionModelChange = (newModel: string) => {
    setBatchSettings(prev => ({ ...prev, transcriptionModel: newModel }));
    setQueue(prev => prev.map(file => {
      if (file.type === 'transcription') {
        const detectedCode = file.detectedLanguage?.ISO_639_1 || null;
        const apiLangs = getLanguagesForModel(api.transcriptionInfo?.languages, newModel);
        return { ...file, selectedSourceLanguage: autoSelectSourceLanguage(detectedCode, apiLangs) };
      }
      return file;
    }));
  };

  const handleTranslationModelChange = (newModel: string) => {
    setBatchSettings(prev => ({ ...prev, translationModel: newModel }));
    loadLanguagesForTranslationModel(newModel);
    setQueue(prev => prev.map(file => {
      if (file.type === 'translation') {
        const detectedCode = file.detectedLanguage?.ISO_639_1 || null;
        const apiLangs = api.translationInfo?.languages?.[newModel];
        return { ...file, selectedSourceLanguage: autoSelectSourceLanguage(detectedCode, apiLangs || []) };
      }
      return file;
    }));
  };

  const handleManualTranscriptionModelChange = (newModel: string) => {
    userSelectedModelsRef.current.transcription = true;
    handleTranscriptionModelChange(newModel);
  };

  const handleManualTranslationModelChange = (newModel: string) => {
    userSelectedModelsRef.current.translation = true;
    handleTranslationModelChange(newModel);
  };

  // Preferred model/engine preselections that are incompatible with the detected
  // queue languages are demoted to the first model supporting all of them;
  // manual selections are untouched
  useEffect(() => {
    if (processor.isProcessing) return;
    const preferredEngine = api.config?.preferredTranscriptionEngine;
    if (!preferredEngine || userSelectedModelsRef.current.transcription
      || batchSettings.transcriptionModel !== preferredEngine || !api.transcriptionInfo) return;

    const detectedCodes = queueManager.queue
      .filter(f => f.type === 'transcription' && f.status === 'pending' && f.detectedLanguage?.ISO_639_1)
      .map(f => f.detectedLanguage!.ISO_639_1);
    if (detectedCodes.length === 0) return;

    const compatible = findModelsCompatibleWithAllCodes(
      api.transcriptionInfo.apis,
      api.transcriptionInfo.languages,
      detectedCodes,
    );
    if (compatible.length > 0 && !compatible.includes(preferredEngine)) {
      handleTranscriptionModelChange(compatible[0]);
    }
  }, [queueManager.queue, batchSettings.transcriptionModel, api.config?.preferredTranscriptionEngine, api.transcriptionInfo, processor.isProcessing]);

  useEffect(() => {
    if (processor.isProcessing) return;
    const preferredModel = api.config?.preferredTranslationModel;
    if (!preferredModel || userSelectedModelsRef.current.translation
      || batchSettings.translationModel !== preferredModel || !api.translationInfo) return;

    // When chaining is enabled, transcription files feed the translation step,
    // so their detected languages constrain the translation model as well
    const detectedCodes = queueManager.queue
      .filter(f => (f.type === 'translation' || (enableChaining && f.type === 'transcription'))
        && f.status === 'pending' && f.detectedLanguage?.ISO_639_1)
      .map(f => f.detectedLanguage!.ISO_639_1);
    if (detectedCodes.length === 0) return;

    const compatible = findModelsCompatibleWithAllCodes(
      api.translationInfo.apis,
      api.translationInfo.languages,
      detectedCodes,
    );
    if (compatible.length > 0 && !compatible.includes(preferredModel)) {
      handleTranslationModelChange(compatible[0]);
    }
  }, [queueManager.queue, batchSettings.translationModel, enableChaining, api.config?.preferredTranslationModel, api.translationInfo, processor.isProcessing]);

  const completedFiles = useMemo(() =>
    queueManager.queue.filter(f => f.status === 'completed' && (f.outputContent || f.resultUrl)),
  [queueManager.queue]);

  const handlePreviewFile = useCallback((file: BatchFile) => {
    if (file.outputContent && file.outputFileName) {
      setPreviewContent(file.outputContent);
      setPreviewFileName(file.outputFileName);
    }
  }, []);

  const handlePreviewClose = useCallback(() => {
    setPreviewContent(null);
    setPreviewFileName('');
  }, []);

  const handlePreviewDownload = useCallback(() => {
    if (previewContent && previewFileName) {
      saveTextFile(previewContent, previewFileName);
      track('result_downloaded', { source: 'job_preview' });
    }
  }, [previewContent, previewFileName]);

  const handleShowQualityReport = useCallback((file: BatchFile) => {
    setQualityReportFile(file);
  }, []);

  const handleQualityReportClose = useCallback(() => {
    setQualityReportFile(null);
  }, []);

  const downloadSingleFile = useCallback(async (file: BatchFile) => {
    if (!file.outputFileName) return;
    let content = file.outputContent;
    if (!content && file.resultUrl) {
      // Restored completed row — fetch the result from the server URL
      try {
        const dl = await api.downloadFile(file.resultUrl);
        if (dl.success && dl.content) {
          content = dl.content;
          // Cache on the queue row so previews and later downloads don't re-fetch
          queueManager.setQueue(prev => prev.map(f => f.id === file.id ? { ...f, outputContent: content } : f));
        } else {
          setPendingJobNotice(`Could not download "${file.outputFileName}" — the result link may have expired.`);
          return;
        }
      } catch (error) {
        logger.error('BatchScreen', `Failed to download restored result for ${file.name}`, error);
        setPendingJobNotice(`Could not download "${file.outputFileName}" — the result link may have expired.`);
        return;
      }
    }
    if (content) {
      saveTextFile(content, file.outputFileName);
      track('result_downloaded', { source: 'job_page' });
    }
  }, [api, queueManager.setQueue]);

  const downloadAllFiles = useCallback(async () => {
    const completed = queueManager.queue.filter(f =>
      f.status === 'completed' && f.outputFileName && (f.outputContent || f.resultUrl),
    );
    for (let i = 0; i < completed.length; i++) {
      await downloadSingleFile(completed[i]);
      if (i < completed.length - 1) {
        await new Promise(resolve => setTimeout(resolve, 200));
      }
    }
  }, [queueManager.queue, downloadSingleFile]);

  const handleDetectLanguages = useCallback(() => {
    langDetection.processLanguageDetectionQueue(
      undefined,
      queueManager.setDetectedLanguageForFile,
      batchSettings.transcriptionModel,
      batchSettings.translationModel,
      api.transcriptionInfo,
      api.translationInfo,
      autoSelectSourceLanguage,
      getLanguagesForModel,
    );
  }, [langDetection, queueManager.setDetectedLanguageForFile, batchSettings.transcriptionModel, batchSettings.translationModel, api.transcriptionInfo, api.translationInfo]);

  // Clear the rows restored from a previous session (reminder rows and
  // restored results) — one-click fresh start for users who don't want to
  // continue. Newly added real files are kept.
  const handleClearRestoredRows = useCallback(() => {
    if (processor.isProcessing) return;
    queueManager.setQueue(prev => prev.filter(f => !f.restored));
  }, [processor.isProcessing, queueManager.setQueue]);

  const handleStartProcessing = useCallback(() => {
    // ── Re-submission guard ──
    // Never start a new batch while a previous job is still pending: each
    // completed job is charged separately.
    const job = storageService.getPendingJob();
    if (job && job.source === 'batch') {
      if (Date.now() - job.submittedAt >= (config.pollingTimeoutSeconds || 7200) * 1000) {
        // Stale beyond the tracking timeout — drop so new batches aren't blocked
        storageService.clearPendingJob();
      } else if (!processor.isProcessing) {
        setPendingJobNotice(
          `A previous batch job ("${job.fileName}") is still in progress and its tracking will resume automatically — wait for it to finish before starting a new batch. Re-submitting the same media is charged separately.`
        );
        return;
      }
    }
    setPendingJobNotice(null);
    processor.startBatchProcessing(
      queueManager.queue,
      validateLanguageSelection,
      queueManager.updateFileCredits,
      queueManager.resetCreditTracking,
      queueManager.setQueue,
      generateOutputFileName,
      (model, code) => api.getTranslationLanguageNameSync(model, code) ?? undefined,
      (model, code) => api.getTranscriptionLanguageNameSync(model, code) ?? undefined,
    );
  }, [processor, queueManager.queue, queueManager.updateFileCredits, queueManager.resetCreditTracking, queueManager.setQueue, api.getTranslationLanguageNameSync, api.getTranscriptionLanguageNameSync, config.pollingTimeoutSeconds]);

  // Resume tracking of a batch job left pending by a previous session
  // (reload, crash, or session expiry) — delivers the result instead of
  // orphaning a job that will still be charged on completion.
  useEffect(() => {
    if (!api.isAuthenticated || api.sessionExpired) return;
    if (processor.isProcessing) return;
    const job = storageService.getPendingJob();
    if (!job || job.source !== 'batch') return;
    if (Date.now() - job.submittedAt >= (config.pollingTimeoutSeconds || 7200) * 1000) {
      storageService.clearPendingJob();
      return;
    }
    processor.resumePendingBatchJob(
      job,
      queueManager.setQueue,
      queueManager.updateFileCredits,
      generateOutputFileName,
      (model, code) => api.getTranslationLanguageNameSync(model, code) ?? undefined,
      (model, code) => api.getTranscriptionLanguageNameSync(model, code) ?? undefined,
      () => api.refreshCredits(),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api.isAuthenticated, api.sessionExpired, processor.isProcessing]);

  useEffect(() => {
    return () => {
      if (queueManager.detectionTimeoutRef.current) clearTimeout(queueManager.detectionTimeoutRef.current);
    };
  }, [queueManager.detectionTimeoutRef]);

  const hasFilesWithoutLanguage = queueManager.queue.some(file => !file.detectedLanguage);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', gap: '20px', position: 'relative' }}>
      <h1>Batch Processing</h1>
      <p>Select multiple files to transcribe or translate:</p>

      <FileSelector
        onFileSelect={queueManager.handleSingleFileSelect}
        onMultipleFileSelect={queueManager.handleMultipleFileSelect}
        multiple={true}
        disabled={processor.isProcessing}
      />

      {queueManager.queue.length === 0 && (
        <div style={{
          textAlign: 'center', padding: '60px 20px',
          backgroundColor: 'var(--bg-secondary)', borderRadius: '12px',
          border: '2px dashed var(--border-color)',
        }}>
          <div style={{ fontSize: '48px', marginBottom: '20px' }}>
            <i className="fas fa-layer-group" style={{ color: 'var(--text-muted)' }}></i>
          </div>
          <div style={{ fontSize: '28px', color: 'var(--text-muted)', marginBottom: '15px', fontWeight: '500' }}>
            Batch Processing Power
          </div>
          <div style={{ fontSize: '16px', color: 'var(--text-secondary)', marginBottom: '25px', lineHeight: '1.5' }}>
            Process multiple files automatically with advanced workflow control
          </div>
          <div style={{ fontSize: '14px', color: 'var(--text-muted)', marginBottom: '20px' }}>
            <div style={{ marginBottom: '8px' }}><strong>Bulk Transcription:</strong> Convert multiple audio/video files to text</div>
            <div style={{ marginBottom: '8px' }}><strong>Bulk Translation:</strong> Translate multiple subtitle files</div>
            <div><strong>Smart Chaining:</strong> Auto-transcribe then translate in sequence</div>
          </div>
          <div style={{
            fontSize: '13px', color: 'var(--text-muted)', fontStyle: 'italic',
            borderTop: '1px solid var(--border-color)', paddingTop: '20px', marginTop: '20px',
          }}>
            Use the file selector above or drag & drop multiple files to get started
          </div>
        </div>
      )}

      <FileQueueList
        queue={queueManager.queue}
        currentFileIndex={processor.currentFileIndex}
        isProcessing={processor.isProcessing}
        isDetectingLanguages={langDetection.isDetectingLanguages}
        onRemove={queueManager.removeFromQueue}
        onMoveUp={queueManager.moveFileUp}
        onMoveDown={queueManager.moveFileDown}
        onClear={queueManager.clearQueue}
        onDownload={downloadSingleFile}
        onShowQualityReport={handleShowQualityReport}
        onSourceLanguageChange={queueManager.handleSourceLanguageChange}
        batchSettings={batchSettings}
        contextTranscriptionInfo={api.transcriptionInfo}
        contextTranslationInfo={api.translationInfo}
      />

      {queueManager.queue.length > 0 && (
        <BatchSettingsPanel
          batchSettings={batchSettings}
          onChange={setBatchSettings}
          uiState={uiState}
          isProcessing={processor.isProcessing}
          enableChaining={enableChaining}
          transcriptionInfo={api.transcriptionInfo}
          translationInfo={api.translationInfo}
          availableTranslationLanguages={availableTranslationLanguages}
          isLoadingLanguages={isLoadingLanguages}
          onTranscriptionModelChange={handleManualTranscriptionModelChange}
          onTranslationModelChange={handleManualTranslationModelChange}
        />
      )}

      {/* Restored batch session — explain exactly what survived and what to
          do; offer a one-click fresh start for users who don't want to */}
      {queueManager.queue.some(f => f.restored) && !processor.isProcessing && (
        <div
          className="status-message info"
          style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '15px', flexWrap: 'wrap' }}
        >
          <span>
            This batch was restored from before the page reload. Finished results above stay
            downloadable. Files that were still queued were <strong>not submitted</strong> — re-add
            them (same file names) and their detected languages and settings are restored
            automatically, so you can start right away.
          </span>
          <button
            onClick={handleClearRestoredRows}
            className="btn-secondary"
            style={{ padding: '6px 14px', fontSize: '13px', whiteSpace: 'nowrap' }}
            title="Remove the restored rows and start fresh"
          >
            <i className="fas fa-redo" style={{ marginRight: '6px' }}></i>
            Start over
          </button>
        </div>
      )}

      {pendingJobNotice && (
        <div
          className="status-message error"
          style={{ cursor: 'pointer' }}
          onClick={() => setPendingJobNotice(null)}
          title="Click to dismiss"
        >
          {pendingJobNotice}
        </div>
      )}

      <ProcessingControls
        isProcessing={processor.isProcessing}
        overallProgress={processor.overallProgress}
        estimatedCost={estimatedCost}
        creditsUsed={queueManager.batchCreditStats.totalCreditsUsed}
        currentFileIndex={processor.currentFileIndex}
        queue={queueManager.queue}
        batchSettings={batchSettings}
        isAuthenticated={api.isAuthenticated}
        isDetectingLanguages={langDetection.isDetectingLanguages}
        hasFilesWithoutLanguage={hasFilesWithoutLanguage}
        onStart={handleStartProcessing}
        onStop={processor.stopBatchProcessing}
        onDetectLanguages={handleDetectLanguages}
      />

      <LanguageValidationModal
        visible={processor.showLanguageValidationModal}
        missingLanguageFiles={validateLanguageSelection(queueManager.queue).missingLanguageFiles}
        onClose={() => processor.setShowLanguageValidationModal(false)}
      />

      <CompletionSummary
        visible={processor.showCompletionSummary}
        batchStats={processor.batchStats}
        batchCreditStats={queueManager.batchCreditStats}
        completedFiles={completedFiles}
        onDownload={downloadSingleFile}
        onDownloadAll={downloadAllFiles}
        onPreview={handlePreviewFile}
        onShowQualityReport={handleShowQualityReport}
        onClose={() => processor.setShowCompletionSummary(false)}
      />

      <SubtitlePreviewModal
        isOpen={previewContent !== null}
        onClose={handlePreviewClose}
        content={previewContent || ''}
        fileName={previewFileName}
        onDownload={handlePreviewDownload}
      />

      <QualityReportModal
        isOpen={qualityReportFile !== null}
        onClose={handleQualityReportClose}
        quality={qualityReportFile?.quality}
        readability={qualityReportFile?.readability}
        qualityRefund={qualityReportFile?.qualityRefund}
        fileName={qualityReportFile?.outputFileName}
      />
    </div>
  );
};

export default BatchScreen;
