import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useAPI } from '../contexts/APIContext';
import { SubtitleSearchParams, FeatureSearchParams, Feature, SubtitleLanguage } from '../services/api';
import { storageService } from '../services/storageService';
import SearchForm from './SearchForm';
import SearchResults from './SearchResults';
import FeatureResults from './FeatureResults';
import FileSearchForm from './FileSearchForm';
import { SubtitleSearchResult } from './SubtitleCard';
import SubtitlePreviewModal from './SubtitlePreviewModal';
import DownloadQueueBar from './DownloadQueueBar';
import { saveTextFile } from '../hooks/useFileHandler';
import { logger } from '../utils/errorLogger';
import { track } from '../utils/analytics';
import { isFileSystemAccessSupported, pickDownloadFolder, writeFileToHandle } from '../utils/fileSystemAccess';

interface SearchProps {
  setAppProcessing: (processing: boolean, task?: string) => void;
}

type SearchTab = 'subtitles' | 'features' | 'file';

/** Cached results older than this are discarded and the search re-runs.
 *  Searches are free, so a stale cache is simply re-fetched. */
const SEARCH_RESULTS_TTL_MS = 6 * 60 * 60 * 1000;

function clampPage(page: number, totalPages: number): number {
  const max = Math.max(0, totalPages - 1);
  if (!Number.isFinite(page) || page < 0) return 0;
  return Math.min(page, max);
}

function Search({ setAppProcessing }: SearchProps) {
  const { searchSubtitles, downloadSubtitle, searchForFeatures, getSubtitleSearchLanguages, isAuthenticating, config, updateConfig } = useAPI();

  // Tab state — restored from the per-tab session so a reload stays on the
  // same search screen instead of falling back to the default tab
  const [activeTab, setActiveTab] = useState<SearchTab>(
    () => storageService.getSearchSession()?.activeTab ?? 'features'
  );

  // Language options for all search types
  const [languageOptions, setLanguageOptions] = useState<SubtitleLanguage[]>([]);
  const [languagesLoading, setLanguagesLoading] = useState(true);
  const [savedLanguage, setSavedLanguage] = useState<string>(config?.lastUsedLanguage || 'en');

  // Subtitle search state
  const [searchResults, setSearchResults] = useState<SubtitleSearchResult[]>([]);
  const [isSearching, setIsSearching] = useState(false);
  const [hasSearched, setHasSearched] = useState(false);
  const [currentPage, setCurrentPage] = useState(0);
  const [totalPages, setTotalPages] = useState(0);
  const [downloadingIds, setDownloadingIds] = useState<Set<number>>(new Set());
  const [lastSearchParams, setLastSearchParams] = useState<SubtitleSearchParams | null>(null);

  // Feature search state
  const [featureResults, setFeatureResults] = useState<Feature[]>([]);
  const [isFeatureSearching, setIsFeatureSearching] = useState(false);
  const [hasFeatureSearched, setHasFeatureSearched] = useState(false);
  const [featureCurrentPage, setFeatureCurrentPage] = useState(0);
  const [featureTotalPages, setFeatureTotalPages] = useState(0);
  const [lastFeatureSearchParams, setLastFeatureSearchParams] = useState<FeatureSearchParams | null>(null);

  // Form initial values state
  const [formInitialValues, setFormInitialValues] = useState<any>(undefined);

  // Preview state
  const [previewContent, setPreviewContent] = useState<string | null>(null);
  const [previewFileName, setPreviewFileName] = useState<string>('');
  const [previewLoadingId, setPreviewLoadingId] = useState<number | null>(null);

  // Download queue state
  const [downloadQueue, setDownloadQueue] = useState<SubtitleSearchResult[]>([]);
  const [batchDownloading, setBatchDownloading] = useState(false);
  const [batchProgress, setBatchProgress] = useState({ current: 0, total: 0 });

  // Reload-restore state: an inline error with Retry (no silent blank results)
  // and a one-line notice when the previous search was restored.
  const [searchError, setSearchError] = useState<string | null>(null);
  const [restoredNotice, setRestoredNotice] = useState<string | null>(null);
  const [noticeCountdown, setNoticeCountdown] = useState(10);
  const restoreAttemptedRef = useRef(false);
  const restorePageRef = useRef<number | null>(null);

  const handlePreviewClose = useCallback(() => {
    setPreviewContent(null);
    setPreviewFileName('');
  }, []);

  // Load language options on mount
  useEffect(() => {
    const loadLanguages = async () => {
      try {
        setLanguagesLoading(true);
        const response = await getSubtitleSearchLanguages();
        if (response.success && response.data) {
          setLanguageOptions(response.data);
        }
      } catch (error) {
        console.error('Failed to load languages:', error);
      } finally {
        setLanguagesLoading(false);
      }
    };

    loadLanguages();
  }, [getSubtitleSearchLanguages]);

  const RESULTS_PER_PAGE = 20;

  // Store ALL results from the API, then slice per page for display
  const [allSearchResults, setAllSearchResults] = useState<SubtitleSearchResult[]>([]);
  const [allFeatureResults, setAllFeatureResults] = useState<Feature[]>([]);

  const handleSearch = async (params: SubtitleSearchParams, page: number = 0) => {
    const submittedAt = Date.now();
    setSearchError(null);
    if (page === 0) {
      // A new search supersedes any cached results from the previous one
      storageService.clearSearchResultsCache();
      storageService.saveSearchSession({
        activeTab: 'subtitles',
        lastSearch: { kind: 'subtitles', params, page: 0, submittedAt },
      });
    }
    try {
      setIsSearching(true);
      setHasSearched(true);
      setAppProcessing(true, 'Searching subtitles');
      if (page === 0) maybeClearQueue();

      // Only fetch from API on first page or new search; otherwise just paginate locally
      if (page === 0 || allSearchResults.length === 0) {
        const response = await searchSubtitles(params);

        if (response.success && response.data) {
          const dataArray = Array.isArray(response.data.data) ? response.data.data : [];
          setAllSearchResults(dataArray);

          const totalPagesFromApi = response.data.total_pages;
          let total: number;
          if (totalPagesFromApi && totalPagesFromApi > 0 && dataArray.length <= RESULTS_PER_PAGE) {
            // API actually paginates — use its total_pages
            total = totalPagesFromApi;
          } else {
            // API returned all results — calculate pages client-side
            total = Math.ceil(dataArray.length / RESULTS_PER_PAGE);
          }
          setTotalPages(total);

          // Restore the page the user was on before the reload (clamped)
          const targetPage = clampPage(restorePageRef.current ?? page, total);
          restorePageRef.current = null;

          setSearchResults(dataArray.slice(targetPage * RESULTS_PER_PAGE, (targetPage + 1) * RESULTS_PER_PAGE));
          setCurrentPage(targetPage);
          setLastSearchParams(params);

          storageService.saveSearchResultsCache({
            tab: 'subtitles',
            results: dataArray,
            totalPages: total,
            page: targetPage,
            cachedAt: Date.now(),
          });
          storageService.saveSearchSession({
            lastSearch: { kind: 'subtitles', params, page: targetPage, submittedAt },
          });
          track('search', {
            search_term: params.query || '',
            search_mode: 'subtitles',
            search_language: params.languages || '',
            result_count: response.data.total_count ?? dataArray.length,
          });
        } else {
          console.error('Search failed:', response.error);
          setSearchError(response.error || 'Search failed. Please try again.');
          setAllSearchResults([]);
          setSearchResults([]);
          setTotalPages(0);
          storageService.clearSearchResultsCache();
        }
      } else {
        // Client-side pagination: slice from cached results
        const start = page * RESULTS_PER_PAGE;
        setSearchResults(allSearchResults.slice(start, start + RESULTS_PER_PAGE));
        setCurrentPage(page);
      }
    } catch (error) {
      console.error('Search error:', error);
      setSearchError('Search failed. Please check your connection and try again.');
      setAllSearchResults([]);
      setSearchResults([]);
      setTotalPages(0);
      storageService.clearSearchResultsCache();
    } finally {
      setIsSearching(false);
      setAppProcessing(false);
    }
  };

  const handlePageChange = (page: number) => {
    if (lastSearchParams) {
      // Client-side pagination from cached results
      const start = page * RESULTS_PER_PAGE;
      setSearchResults(allSearchResults.slice(start, start + RESULTS_PER_PAGE));
      setCurrentPage(page);

      const session = storageService.getSearchSession();
      if (session?.lastSearch?.kind === 'subtitles') {
        storageService.saveSearchSession({ lastSearch: { ...session.lastSearch, page } });
      }
      const cache = storageService.getSearchResultsCache();
      if (cache && cache.tab === 'subtitles') {
        storageService.saveSearchResultsCache({ ...cache, page });
      }

      // Scroll to top of results
      document.querySelector('.main-content')?.scrollTo(0, 0);
    }
  };

  const handleFeatureSearch = async (params: FeatureSearchParams, page: number = 0) => {
    const submittedAt = Date.now();
    setSearchError(null);
    if (page === 0) {
      storageService.clearSearchResultsCache();
      storageService.saveSearchSession({
        activeTab: 'features',
        lastSearch: { kind: 'features', params, page: 0, submittedAt },
      });
    }
    try {
      setIsFeatureSearching(true);
      setHasFeatureSearched(true);
      setAppProcessing(true, 'Searching movies and TV shows');
      if (page === 0) maybeClearQueue();

      if (page === 0 || allFeatureResults.length === 0) {
        const response = await searchForFeatures(params);

        if (response.success && response.data) {
          const dataArray = response.data.data || [];
          setAllFeatureResults(dataArray);

          const totalPagesFromApi = response.data.total_pages;
          let total: number;
          if (totalPagesFromApi && totalPagesFromApi > 0 && dataArray.length <= RESULTS_PER_PAGE) {
            total = totalPagesFromApi;
          } else {
            total = Math.ceil(dataArray.length / RESULTS_PER_PAGE);
          }
          setFeatureTotalPages(total);

          const targetPage = clampPage(restorePageRef.current ?? page, total);
          restorePageRef.current = null;

          setFeatureResults(dataArray.slice(targetPage * RESULTS_PER_PAGE, (targetPage + 1) * RESULTS_PER_PAGE));
          setFeatureCurrentPage(targetPage);
          setLastFeatureSearchParams(params);

          storageService.saveSearchResultsCache({
            tab: 'features',
            results: dataArray,
            totalPages: total,
            page: targetPage,
            cachedAt: Date.now(),
          });
          storageService.saveSearchSession({
            lastSearch: { kind: 'features', params, page: targetPage, submittedAt },
          });
          track('search', {
            search_term: params.query || '',
            search_mode: 'features',
            search_language: '',
            result_count: response.data.total_count ?? dataArray.length,
          });
        } else {
          console.error('Feature search failed:', response.error);
          setSearchError(response.error || 'Search failed. Please try again.');
          setAllFeatureResults([]);
          setFeatureResults([]);
          setFeatureTotalPages(0);
          storageService.clearSearchResultsCache();
        }
      } else {
        const start = page * RESULTS_PER_PAGE;
        setFeatureResults(allFeatureResults.slice(start, start + RESULTS_PER_PAGE));
        setFeatureCurrentPage(page);
      }
    } catch (error) {
      console.error('Feature search error:', error);
      setSearchError('Search failed. Please check your connection and try again.');
      setAllFeatureResults([]);
      setFeatureResults([]);
      setFeatureTotalPages(0);
      storageService.clearSearchResultsCache();
    } finally {
      setIsFeatureSearching(false);
      setAppProcessing(false);
    }
  };

  const handleFeaturePageChange = (page: number) => {
    if (lastFeatureSearchParams) {
      const start = page * RESULTS_PER_PAGE;
      setFeatureResults(allFeatureResults.slice(start, start + RESULTS_PER_PAGE));
      setFeatureCurrentPage(page);

      const session = storageService.getSearchSession();
      if (session?.lastSearch?.kind === 'features') {
        storageService.saveSearchSession({ lastSearch: { ...session.lastSearch, page } });
      }
      const cache = storageService.getSearchResultsCache();
      if (cache && cache.tab === 'features') {
        storageService.saveSearchResultsCache({ ...cache, page });
      }

      document.querySelector('.main-content')?.scrollTo(0, 0);
    }
  };

  const handleFindSubtitles = (feature: Feature) => {
    handleTabChange('subtitles');

    // Pre-fill form with IMDb ID and open advanced options
    if (feature.attributes.imdb_id) {
      const imdbId = feature.attributes.imdb_id.toString();
      const isTvshow = feature.attributes.feature_type === 'Tvshow';

      setFormInitialValues({
        query: '',
        imdb_id: isTvshow ? '' : imdbId,
        parent_imdb_id: isTvshow ? imdbId : '',
        showAdvanced: true,
        autoSubmit: true,
      });
    }
  };

  const handleFileSearch = async (moviehash: string, language: string, fileName: string) => {
    const submittedAt = Date.now();
    setSearchError(null);
    storageService.clearSearchResultsCache();
    storageService.saveSearchSession({
      activeTab: 'file',
      lastSearch: { kind: 'file', moviehash, language, fileName, page: 0, submittedAt },
    });
    try {
      setIsSearching(true);
      setHasSearched(true);
      setAppProcessing(true, `Searching for subtitles matching ${fileName}`);
      maybeClearQueue();

      const searchParams: SubtitleSearchParams = {
        moviehash: moviehash,
      };

      if (language) {
        searchParams.languages = language;
      }

      const response = await searchSubtitles(searchParams);

      if (response.success && response.data) {
        const dataArray = Array.isArray(response.data.data) ? response.data.data : [];
        const total = Math.ceil(dataArray.length / RESULTS_PER_PAGE);
        setAllSearchResults(dataArray);
        setTotalPages(total);
        setLastSearchParams(searchParams);

        const targetPage = clampPage(restorePageRef.current ?? 0, total);
        restorePageRef.current = null;
        setSearchResults(dataArray.slice(targetPage * RESULTS_PER_PAGE, (targetPage + 1) * RESULTS_PER_PAGE));
        setCurrentPage(targetPage);

        storageService.saveSearchResultsCache({
          tab: 'file',
          results: dataArray,
          totalPages: total,
          page: targetPage,
          cachedAt: Date.now(),
        });
        storageService.saveSearchSession({
          lastSearch: { kind: 'file', moviehash, language, fileName, page: targetPage, submittedAt },
        });
        track('search', {
          search_term: '',
          search_mode: 'subtitles',
          search_language: language || '',
          result_count: response.data.total_count ?? dataArray.length,
        });
      } else {
        console.error('File search failed:', response.error);
        setSearchError(response.error || 'Search failed. Please try again.');
        setAllSearchResults([]);
        setSearchResults([]);
        setTotalPages(0);
        storageService.clearSearchResultsCache();
      }
    } catch (error) {
      console.error('File search error:', error);
      setSearchError('Search failed. Please check your connection and try again.');
      setAllSearchResults([]);
      setSearchResults([]);
      setTotalPages(0);
      storageService.clearSearchResultsCache();
    } finally {
      setIsSearching(false);
      setAppProcessing(false);
    }
  };

  const handleDownload = async (fileId: number, fileName: string) => {
    try {
      setDownloadingIds(prev => new Set(prev).add(fileId));
      setAppProcessing(true, `Downloading ${fileName}`);

      const response = await downloadSubtitle({ file_id: fileId });

      if (response.success && response.data) {
        let content: string;

        if (response.data.link) {
          const fetchResponse = await fetch(response.data.link);
          content = await fetchResponse.text();
        } else if (response.data.file) {
          content = response.data.file;
        } else {
          logger.error('Search', 'Download failed: No link or file in response');
          return;
        }

        const { remaining } = response.data;
        logger.info('Search', 'Subtitle download quota info:', response.data);

        const defaultFileName = fileName.endsWith('.srt') ? fileName : `${fileName}.srt`;
        saveTextFile(content, defaultFileName);
        const matched = allSearchResults.find(r => r.attributes.files?.some(f => f.file_id === fileId));
        track('subtitle_downloaded', {
          source: 'search_results',
          language: matched?.attributes.language || '',
        });

        if (remaining !== undefined) {
          setAppProcessing(true, `Downloaded - ${remaining} downloads remaining`);
          setTimeout(() => setAppProcessing(false), 5000);
        }
      } else {
        logger.error('Search', 'Download failed:', response.error);
      }
    } catch (error) {
      console.error('Download error:', error);
    } finally {
      setDownloadingIds(prev => {
        const newSet = new Set(prev);
        newSet.delete(fileId);
        return newSet;
      });
      setAppProcessing(false);
    }
  };

  const handlePreview = async (fileId: number, fileName: string) => {
    try {
      setPreviewLoadingId(fileId);
      setAppProcessing(true, `Loading preview for ${fileName}`);

      const response = await downloadSubtitle({ file_id: fileId });

      if (response.success && response.data) {
        let content: string;

        if (response.data.link) {
          const fetchResponse = await fetch(response.data.link);
          content = await fetchResponse.text();
        } else if (response.data.file) {
          content = response.data.file;
        } else {
          logger.error('Search', 'Preview failed: No link or file in response');
          return;
        }

        const defaultFileName = fileName.endsWith('.srt') ? fileName : `${fileName}.srt`;
        setPreviewContent(content);
        setPreviewFileName(defaultFileName);
      } else {
        logger.error('Search', 'Preview failed:', response.error);
      }
    } catch (error) {
      console.error('Preview error:', error);
    } finally {
      setPreviewLoadingId(null);
      setAppProcessing(false);
    }
  };

  const handlePreviewDownload = () => {
    if (previewContent && previewFileName) {
      saveTextFile(previewContent, previewFileName);
      track('subtitle_downloaded', { source: 'search_preview' });
    }
  };

  const maybeClearQueue = useCallback(() => {
    if (!config?.persistDownloadQueue) {
      setDownloadQueue([]);
    }
  }, [config?.persistDownloadQueue]);

  const toggleQueueItem = useCallback((result: SubtitleSearchResult) => {
    setDownloadQueue(prev => {
      const exists = prev.some(q => q.id === result.id);
      return exists ? prev.filter(q => q.id !== result.id) : [...prev, result];
    });
  }, []);

  const clearQueue = useCallback(() => {
    setDownloadQueue([]);
  }, []);

  const selectAllVisible = useCallback(() => {
    setDownloadQueue(prev => {
      const existingIds = new Set(prev.map(q => q.id));
      const newItems = searchResults.filter(r => !existingIds.has(r.id));
      return [...prev, ...newItems];
    });
  }, [searchResults]);

  const deselectAllVisible = useCallback(() => {
    setDownloadQueue(prev => {
      const visibleIds = new Set(searchResults.map(r => r.id));
      return prev.filter(q => !visibleIds.has(q.id));
    });
  }, [searchResults]);

  const handleTabChange = useCallback((tab: SearchTab) => {
    setActiveTab(tab);
    storageService.saveSearchSession({ activeTab: tab });
    maybeClearQueue();
  }, [maybeClearQueue]);

  const fetchSubtitleContent = async (fileId: number): Promise<string | null> => {
    const response = await downloadSubtitle({ file_id: fileId });
    if (!response.success || !response.data) {
      logger.error('Search', `Batch download failed for file_id: ${fileId}`, response.error);
      return null;
    }
    if (response.data.link) {
      const fetchResponse = await fetch(response.data.link);
      return await fetchResponse.text();
    }
    if (response.data.file) {
      return response.data.file;
    }
    return null;
  };

  const handleBatchDownload = useCallback(async () => {
    if (downloadQueue.length === 0 || batchDownloading) return;

    const useFileSystem = isFileSystemAccessSupported();
    let dirHandle: FileSystemDirectoryHandle | null = null;

    if (useFileSystem) {
      dirHandle = await pickDownloadFolder();
      if (!dirHandle) return;
    }

    setBatchDownloading(true);
    const total = downloadQueue.length;
    setBatchProgress({ current: 0, total });
    setAppProcessing(true, `Batch downloading ${total} files...`);

    let completed = 0;

    for (const item of [...downloadQueue]) {
      try {
        const firstFile = item.attributes.files[0];
        if (!firstFile) continue;

        const content = await fetchSubtitleContent(firstFile.file_id);
        if (!content) continue;

        const fileName = firstFile.file_name.endsWith('.srt')
          ? firstFile.file_name
          : `${firstFile.file_name}.srt`;

        if (dirHandle) {
          await writeFileToHandle(dirHandle, fileName, content);
        } else {
          saveTextFile(content, fileName);
          await new Promise(resolve => setTimeout(resolve, 500));
        }

        track('subtitle_downloaded', {
          source: 'search_results',
          language: item.attributes.language || '',
        });

        completed++;
        setBatchProgress({ current: completed, total });
        setDownloadQueue(prev => prev.filter(q => q.id !== item.id));
      } catch (error) {
        logger.error('Search', `Batch download error for item: ${item.id}`, error);
      }
    }

    setBatchDownloading(false);
    setAppProcessing(true, `Batch download complete — ${completed} of ${total} files saved`);
    setTimeout(() => setAppProcessing(false), 4000);
  }, [downloadQueue, batchDownloading, downloadSubtitle, setAppProcessing]);


  // ── Restore the previous search after a reload ──
  // Form drafts are restored by the form components themselves. This restores
  // the active tab, serves cached results when they are still fresh, and
  // otherwise re-runs the last actually-submitted search.
  useEffect(() => {
    if (restoreAttemptedRef.current) return;
    restoreAttemptedRef.current = true;

    const session = storageService.getSearchSession();
    if (!session) return;

    setActiveTab(session.activeTab);

    const last = session.lastSearch;
    // Never auto-run a search that belongs to a different tab (the user may
    // have searched, then switched tabs before reloading)
    if (!last || last.kind !== session.activeTab) return;

    const cache = storageService.getSearchResultsCache();
    const cacheFresh = cache !== null
      && cache.tab === last.kind
      && Date.now() - cache.cachedAt <= SEARCH_RESULTS_TTL_MS;

    if (cacheFresh) {
      if (last.kind === 'features') {
        const results = cache.results as Feature[];
        setHasFeatureSearched(true);
        setAllFeatureResults(results);
        setFeatureTotalPages(cache.totalPages);
        const page = clampPage(cache.page, cache.totalPages);
        setFeatureResults(results.slice(page * RESULTS_PER_PAGE, (page + 1) * RESULTS_PER_PAGE));
        setFeatureCurrentPage(page);
        setLastFeatureSearchParams(last.params);
      } else {
        const results = cache.results as SubtitleSearchResult[];
        setHasSearched(true);
        setAllSearchResults(results);
        setTotalPages(cache.totalPages);
        const page = clampPage(cache.page, cache.totalPages);
        setSearchResults(results.slice(page * RESULTS_PER_PAGE, (page + 1) * RESULTS_PER_PAGE));
        setCurrentPage(page);
        setLastSearchParams(
          last.kind === 'subtitles'
            ? last.params
            : { moviehash: last.moviehash, ...(last.language ? { languages: last.language } : {}) }
        );
      }
      setRestoredNotice('Your previous search was restored.');
      return;
    }

    // Cache expired or missing — re-run the last submitted search
    setRestoredNotice('Your previous search was restored.');
    restorePageRef.current = last.page;
    if (last.kind === 'subtitles') {
      void handleSearch(last.params, 0);
    } else if (last.kind === 'features') {
      void handleFeatureSearch(last.params, 0);
    } else {
      void handleFileSearch(last.moviehash, last.language, last.fileName);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Auto-dismiss the restore notice after 10 seconds, with a live countdown
  // in the button so it never lingers and blocks the page.
  useEffect(() => {
    if (!restoredNotice) return;
    setNoticeCountdown(10);
    const dismissTimer = setTimeout(() => setRestoredNotice(null), 10000);
    const tick = setInterval(() => setNoticeCountdown(prev => Math.max(0, prev - 1)), 1000);
    return () => {
      clearTimeout(dismissTimer);
      clearInterval(tick);
    };
  }, [restoredNotice]);

  // Retry the last submitted search after a failed restore/normal search
  const handleRetrySearch = () => {
    const last = storageService.getSearchSession()?.lastSearch;
    if (!last) return;
    setSearchError(null);
    restorePageRef.current = last.page;
    if (last.kind === 'subtitles') {
      void handleSearch(last.params, 0);
    } else if (last.kind === 'features') {
      void handleFeatureSearch(last.params, 0);
    } else {
      void handleFileSearch(last.moviehash, last.language, last.fileName);
    }
  };


  return (
    <div className="search-container" style={{
      display: 'flex',
      flexDirection: 'column',
      height: '100%',
      overflow: 'auto',
    }}>
      {/* Header */}
      <div style={{
        marginBottom: '20px',
      }}>
        <h1 style={{
          margin: '0 0 8px',
          fontSize: '28px',
          fontWeight: 'bold',
          color: 'var(--text-primary)',
          display: 'flex',
          alignItems: 'center',
          gap: '12px',
        }}>
          Search {
            activeTab === 'subtitles' ? 'Subtitles' :
            activeTab === 'features' ? 'Movies & TV Shows' :
            'by Video File'
          }
        </h1>
        <p style={{
          margin: 0,
          fontSize: '16px',
          color: 'var(--text-secondary)',
        }}>
          {activeTab === 'subtitles' ?
            'Find and download subtitles for movies and TV shows' :
            activeTab === 'features' ?
            'Discover movies and TV shows, then find their subtitles' :
            'Upload your video file to find exact subtitle matches'
          }
        </p>
      </div>

      {/* Tab Navigation */}
      <div style={{ marginBottom: '20px' }}>
        <div className="tab-navigation">
          <button
            className={`tab-button ${activeTab === 'features' ? 'active' : ''}`}
            onClick={() => handleTabChange('features')}
          >
            <i className="fas fa-video"></i> Search Movies
          </button>
          <button
            className={`tab-button ${activeTab === 'subtitles' ? 'active' : ''}`}
            onClick={() => handleTabChange('subtitles')}
          >
            <i className="fas fa-film"></i> Search Subtitles
          </button>
          <button
            className={`tab-button ${activeTab === 'file' ? 'active' : ''}`}
            onClick={() => handleTabChange('file')}
          >
            <i className="fas fa-file-video"></i> Search by File
          </button>
        </div>
      </div>

      {/* Authentication Status Message */}
      {isAuthenticating && (
        <div style={{
          padding: '16px',
          marginBottom: '20px',
          background: 'var(--warning-bg, #fff3cd)',
          border: '1px solid var(--warning-border, #ffc107)',
          borderRadius: '8px',
          display: 'flex',
          alignItems: 'center',
          gap: '12px',
        }}>
          <i className="fas fa-spinner fa-spin" style={{ color: 'var(--warning-text, #856404)' }}></i>
          <span style={{ color: 'var(--warning-text, #856404)', fontSize: '14px' }}>
            Authenticating, please wait...
          </span>
        </div>
      )}

      {/* Restored search notice — explains why results are already present */}
      {restoredNotice && (
        <div
          className="status-message info"
          style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '15px', flexWrap: 'wrap' }}
        >
          <span><i className="fas fa-history" style={{ marginRight: '6px' }}></i>{restoredNotice}</span>
          <button
            onClick={() => setRestoredNotice(null)}
            className="btn-secondary"
            style={{ padding: '6px 14px', fontSize: '13px', whiteSpace: 'nowrap', minWidth: '110px' }}
            title="This notice closes automatically"
          >
            Dismiss ({noticeCountdown}s)
          </button>
        </div>
      )}

      {/* Search error with an explicit retry — never a silent empty page */}
      {searchError && (
        <div
          className="status-message error"
          style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '15px', flexWrap: 'wrap' }}
        >
          <span><i className="fas fa-exclamation-triangle" style={{ marginRight: '6px' }}></i>{searchError}</span>
          <button
            onClick={handleRetrySearch}
            className="btn-secondary"
            style={{ padding: '6px 14px', fontSize: '13px', whiteSpace: 'nowrap' }}
          >
            <i className="fas fa-redo" style={{ marginRight: '6px' }}></i>
            Retry
          </button>
        </div>
      )}

      {/* Search Form */}
      {activeTab === 'file' ? (
        <FileSearchForm
          onSearch={handleFileSearch}
          isLoading={isSearching}
          languageOptions={languageOptions}
          languagesLoading={languagesLoading}
          defaultLanguage={savedLanguage}
        />
      ) : (
        <SearchForm
          activeTab={activeTab}
          onSearch={activeTab === 'subtitles' ?
            (params) => handleSearch(params as SubtitleSearchParams, 0) :
            (params) => handleFeatureSearch(params as FeatureSearchParams, 0)
          }
          isLoading={activeTab === 'subtitles' ? isSearching : isFeatureSearching}
          initialValues={formInitialValues}
        />
      )}

      {/* Results */}
      {(activeTab === 'subtitles' || activeTab === 'file') && (
        <SearchResults
          results={searchResults}
          totalPages={totalPages}
          currentPage={currentPage}
          onPageChange={handlePageChange}
          onDownload={handleDownload}
          onPreview={handlePreview}
          isLoading={isSearching}
          downloadingIds={downloadingIds}
          previewLoadingId={previewLoadingId}
          searchType={activeTab === 'file' ? 'file' : 'subtitles'}
          hasSearched={hasSearched}
          downloadQueue={downloadQueue}
          onToggleQueueItem={toggleQueueItem}
          onSelectAll={selectAllVisible}
          onDeselectAll={deselectAllVisible}
          batchDownloading={batchDownloading}
        />
      )}

      {activeTab === 'features' && (
        <FeatureResults
          results={featureResults}
          totalPages={featureTotalPages}
          currentPage={featureCurrentPage}
          onPageChange={handleFeaturePageChange}
          onFindSubtitles={handleFindSubtitles}
          isLoading={isFeatureSearching}
          hasSearched={hasFeatureSearched}
        />
      )}

      {/* Subtitle Preview Modal */}
      <SubtitlePreviewModal
        isOpen={previewContent !== null}
        onClose={handlePreviewClose}
        content={previewContent || ''}
        fileName={previewFileName}
        onDownload={handlePreviewDownload}
      />

      {/* Download Queue Bar */}
      <DownloadQueueBar
        queueLength={downloadQueue.length}
        onBatchDownload={handleBatchDownload}
        onClear={clearQueue}
        isDownloading={batchDownloading}
        progress={batchProgress}
      />

      <style>{`
        .tab-navigation {
          display: flex;
          gap: 4px;
          padding: 4px;
          background: var(--bg-tertiary);
          border-radius: 8px;
          border: 1px solid var(--border-color);
        }

        .tab-button {
          flex: 1;
          padding: 12px 20px;
          background: transparent;
          color: var(--text-secondary);
          border: none;
          border-radius: 6px;
          font-size: 14px;
          font-weight: 500;
          cursor: pointer;
          transition: all 0.2s ease;
          display: flex;
          align-items: center;
          justify-content: center;
          gap: 8px;
        }

        .tab-button:hover {
          background: var(--bg-secondary);
          color: var(--text-primary);
        }

        .tab-button.active {
          background: var(--primary-color);
          color: var(--button-text);
          font-weight: 600;
        }

        @media (max-width: 600px) {
          .tab-button {
            padding: 10px 16px;
            font-size: 13px;
          }
        }
      `}</style>
    </div>
  );
}

export default Search;
