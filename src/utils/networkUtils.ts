import { logger } from './errorLogger';
import networkConfigManager from './networkConfig';
import { activityTracker } from './activityTracker';

export { activityTracker };

/**
 * Gets a session ID (browser-native, no Electron dependency)
 */
function getSessionId(): string {
  let id = sessionStorage.getItem('session_id');
  if (!id) {
    id = crypto.randomUUID();
    sessionStorage.setItem('session_id', id);
  }
  return id;
}

export enum NetworkErrorType {
  OFFLINE = 'offline',
  TIMEOUT = 'timeout',
  PROXY_ERROR = 'proxy_error',
  CLOUDFLARE_ERROR = 'cloudflare_error',
  SERVER_ERROR = 'server_error',
  AUTH_ERROR = 'auth_error',
  RATE_LIMIT = 'rate_limit',
  UNKNOWN = 'unknown'
}

export interface NetworkError {
  type: NetworkErrorType;
  message: string;
  originalError?: any;
  isRetryable: boolean;
}

export function isNetworkError(error: any): boolean {
  if (!error) return false;
  const errorMessage = error.message?.toLowerCase() || '';
  const networkErrorPatterns = [
    'failed to fetch', 'network error', 'err_internet_disconnected',
    'err_network_changed', 'err_connection_refused', 'err_name_not_resolved',
    'err_connection_timed_out', 'err_connection_reset'
  ];
  return networkErrorPatterns.some(pattern => errorMessage.includes(pattern));
}

export function categorizeNetworkError(error: any): NetworkError {
  if (!error) {
    return { type: NetworkErrorType.UNKNOWN, message: networkConfigManager.getUserMessage('unknown'), isRetryable: false };
  }

  const errorMessage = error.message?.toLowerCase() || '';
  const responseText = error.responseText?.toLowerCase() || '';
  const status = error.status || 0;
  const config = networkConfigManager.getConfig();

  for (const [errorTypeName, errorConfig] of Object.entries(config.errorTypes)) {
    if (!errorConfig.enabled) continue;
    if (errorConfig.statusCodes.length > 0 && errorConfig.statusCodes.includes(status)) {
      return createNetworkError(errorTypeName, error, errorConfig.maxRetries > 0);
    }
    if (errorConfig.keywords.length > 0) {
      const hasKeyword = errorConfig.keywords.some(keyword =>
        errorMessage.includes(keyword.toLowerCase()) || responseText.includes(keyword.toLowerCase())
      );
      if (hasKeyword) {
        return createNetworkError(errorTypeName, error, errorConfig.maxRetries > 0);
      }
    }
  }

  if (!navigator.onLine) {
    return createNetworkError('offlineErrors', error, true);
  }

  return { type: NetworkErrorType.UNKNOWN, message: networkConfigManager.getUserMessage('unknown'), originalError: error, isRetryable: false };
}

function createNetworkError(errorTypeName: string, originalError: any, isRetryable: boolean): NetworkError {
  const typeMapping: { [key: string]: NetworkErrorType } = {
    'rateLimitErrors': NetworkErrorType.RATE_LIMIT,
    'cloudflareErrors': NetworkErrorType.CLOUDFLARE_ERROR,
    'proxyErrors': NetworkErrorType.PROXY_ERROR,
    'serverErrors': NetworkErrorType.SERVER_ERROR,
    'timeoutErrors': NetworkErrorType.TIMEOUT,
    'offlineErrors': NetworkErrorType.OFFLINE,
    'authErrors': NetworkErrorType.AUTH_ERROR
  };
  const messageMapping: { [key: string]: string } = {
    'rateLimitErrors': 'rateLimited', 'cloudflareErrors': 'cloudflare',
    'proxyErrors': 'proxy', 'serverErrors': 'server',
    'timeoutErrors': 'timeout', 'offlineErrors': 'offline', 'authErrors': 'auth'
  };
  return {
    type: typeMapping[errorTypeName] || NetworkErrorType.UNKNOWN,
    message: networkConfigManager.getUserMessage(messageMapping[errorTypeName] || 'unknown'),
    originalError, isRetryable
  };
}

export function getUserFriendlyErrorMessage(error: any): string {
  return categorizeNetworkError(error).message;
}

/**
 * Retry count for non-idempotent task-initiation requests
 * (POST /translate, POST /transcribe, POST /detect_language).
 *
 * The server can accept such a request and create (and charge) a task even
 * when the response never reaches the client (gateway 502/504, CloudFlare
 * 5xx, connection reset mid-response). Automatically re-sending the request
 * would silently submit duplicate paid tasks, so these calls must never be
 * retried at this layer. Retrying is only safe once the API supports
 * idempotency keys.
 */
export const NO_AUTO_RETRY = 0;

/**
 * Advisory shown to users when a task-initiation request failed ambiguously:
 * no definitive rejection was received, so the server may still have created
 * (and charged) the task.
 */
export const POSSIBLY_SUBMITTED_WARNING =
  'Note: the request may have reached the server and may still be processed and charged. Check Recent Media before retrying to avoid a duplicate charge.';

/**
 * Determines whether a failed request may nonetheless have been accepted and
 * processed by the server. True for 5xx responses (the gateway/origin can
 * fail after the request was already committed — e.g. 502/504 after origin
 * acceptance, CloudFlare 524) and for failures where no HTTP response was
 * received at all (connection reset, timeout, generic network failure — the
 * request may have been delivered and only the response was lost). False for
 * explicit 4xx rejections (the server refused the request, nothing was
 * created) and for pre-flight gates thrown locally before sending anything.
 */
export function mayRequestHaveReachedServer(error: any): boolean {
  if (!error) return false;

  const status = error.status || error.originalError?.status || 0;

  // Explicit 4xx rejection: the server refused the request, no task was created.
  if (status >= 400 && status < 500) return false;

  // 5xx responses can occur after the request was already accepted and processed.
  if (status >= 500 && status < 600) return true;

  const message = (error.message || '').toLowerCase();

  // Pre-flight gates thrown locally in executeRequest() before anything was sent.
  if (message.includes('device is offline') || message.includes('api server unreachable')) {
    return false;
  }

  // No HTTP response received: the request may still have been delivered.
  return true;
}

// API connectivity cache
let apiConnectivityCache = {
  connected: true, lastChecked: 0, cacheValidMs: 30000
};

export function isOnline(): boolean { return navigator.onLine; }

export function isFullyOnline(): boolean {
  if (!navigator.onLine) return false;
  const now = Date.now();
  const cacheExpired = (now - apiConnectivityCache.lastChecked) > apiConnectivityCache.cacheValidMs;
  if (!cacheExpired) return apiConnectivityCache.connected;
  return apiConnectivityCache.connected;
}

export function updateAPIConnectivityCache(connected: boolean, cacheValidMs: number = 30000): void {
  apiConnectivityCache = { connected, lastChecked: Date.now(), cacheValidMs };
}

export function invalidateConnectivityCache(): void {
  apiConnectivityCache = { connected: true, lastChecked: 0, cacheValidMs: 30000 };
}

export async function forceConnectivityCheck(apiBaseUrl: string, timeoutMs: number = 5000): Promise<boolean> {
  const result = await checkAPIConnectivity(apiBaseUrl, timeoutMs);
  updateAPIConnectivityCache(result.connected, 30000);
  return result.connected;
}

export function getAPIConnectivityStatus(): { connected: boolean; lastChecked: number; cacheExpired: boolean } {
  const now = Date.now();
  return {
    connected: apiConnectivityCache.connected,
    lastChecked: apiConnectivityCache.lastChecked,
    cacheExpired: (now - apiConnectivityCache.lastChecked) > apiConnectivityCache.cacheValidMs
  };
}

export async function checkAPIConnectivity(
  apiBaseUrl: string, timeoutMs: number = 5000
): Promise<{ connected: boolean; error?: string; responseTime?: number }> {
  if (!navigator.onLine) {
    return { connected: false, error: 'Device is offline (no network adapter connection)' };
  }

  const startTime = Date.now();
  try {
    const sessionId = getSessionId();
    const discoveryUrl = `${apiBaseUrl}/ai/info/discovery?sessionId=${encodeURIComponent(sessionId)}`;
    logger.debug(2, 'NetworkUtils', `Testing connectivity to: ${discoveryUrl}`);

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    const response = await fetch(discoveryUrl, {
      method: 'GET',
      signal: controller.signal,
      cache: 'no-cache',
      headers: { 'Accept': 'application/json' }
    });

    clearTimeout(timeoutId);
    const responseTime = Date.now() - startTime;

    if (response.ok) {
      await response.text();
      return { connected: true, responseTime };
    } else {
      const responseText = await response.text();
      return { connected: false, error: `API server responded with status ${response.status}: ${responseText}`, responseTime };
    }
  } catch (error: any) {
    const responseTime = Date.now() - startTime;
    let errorMessage = 'Unknown connectivity error';
    if (error.name === 'AbortError') errorMessage = `Connection timeout after ${timeoutMs}ms`;
    else if (error.message?.toLowerCase().includes('failed to fetch')) errorMessage = 'Cannot reach API server (DNS resolution or connectivity issue)';
    else if (error.message) errorMessage = error.message;
    return { connected: false, error: errorMessage, responseTime };
  }
}

export function setupNetworkListeners(onOnline: () => void, onOffline: () => void): () => void {
  const handleOnline = () => { logger.info('NetworkUtils', 'Network connection restored'); onOnline(); };
  const handleOffline = () => { logger.info('NetworkUtils', 'Network connection lost'); onOffline(); };
  window.addEventListener('online', handleOnline);
  window.addEventListener('offline', handleOffline);
  return () => { window.removeEventListener('online', handleOnline); window.removeEventListener('offline', handleOffline); };
}

export async function retryWithBackoff<T>(fn: () => Promise<T>, maxRetries: number = 3, baseDelay: number = 1000): Promise<T> {
  let lastError: any;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      const networkError = categorizeNetworkError(error);
      if (!networkError.isRetryable) throw error;
      if (attempt === maxRetries) break;
      const delay = calculateRetryDelay(networkError.type, attempt, baseDelay);
      logger.info('NetworkUtils', `Retry attempt ${attempt + 1}/${maxRetries + 1} for ${networkError.type} after ${delay}ms`);
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
  throw lastError;
}

function calculateRetryDelay(errorType: NetworkErrorType, attempt: number, baseDelay: number): number {
  const typeToConfigMap: { [key in NetworkErrorType]: string } = {
    [NetworkErrorType.RATE_LIMIT]: 'rateLimitErrors',
    [NetworkErrorType.CLOUDFLARE_ERROR]: 'cloudflareErrors',
    [NetworkErrorType.PROXY_ERROR]: 'proxyErrors',
    [NetworkErrorType.SERVER_ERROR]: 'serverErrors',
    [NetworkErrorType.TIMEOUT]: 'timeoutErrors',
    [NetworkErrorType.OFFLINE]: 'offlineErrors',
    [NetworkErrorType.AUTH_ERROR]: 'authErrors',
    [NetworkErrorType.UNKNOWN]: 'unknown'
  };
  const configKey = typeToConfigMap[errorType];
  if (configKey && configKey !== 'unknown') {
    return networkConfigManager.getDelayForErrorType(configKey, attempt);
  }
  const delay = baseDelay * Math.pow(2, attempt);
  return networkConfigManager.applyJitter(delay);
}

export async function apiRequestWithRetry<T>(
  requestFn: () => Promise<T>, context: string = 'API Request', maxRetries?: number
): Promise<T> {
  const requestId = activityTracker.generateRequestId();
  activityTracker.startActivity(requestId, context);
  const effectiveMaxRetries = maxRetries ?? networkConfigManager.getMaxRetries();

  try {
    if (!networkConfigManager.isRetryEnabled()) {
      return await executeRequest(requestFn, context);
    }
    return await retryWithBackoff(async () => executeRequest(requestFn, context), effectiveMaxRetries);
  } catch (error: any) {
    const networkError = categorizeNetworkError(error);
    if (networkConfigManager.getConfig().logging.logErrors) {
      logger.error('NetworkUtils', `${context} failed after ${effectiveMaxRetries + 1} attempt${effectiveMaxRetries ? 's' : ''}:`, {
        type: networkError.type, message: networkError.message, originalError: error
      });
    }
    if (error.message && error.message !== 'An unexpected error occurred' && error.message !== networkError.message) {
      const enhancedError = new Error(error.message);
      (enhancedError as any).type = networkError.type;
      (enhancedError as any).isRetryable = networkError.isRetryable;
      (enhancedError as any).originalError = error;
      if (error.status) (enhancedError as any).status = error.status;
      throw enhancedError;
    }
    const enhancedError = new Error(networkError.message);
    (enhancedError as any).type = networkError.type;
    (enhancedError as any).isRetryable = networkError.isRetryable;
    (enhancedError as any).originalError = error;
    if (error.status) (enhancedError as any).status = error.status;
    throw enhancedError;
  } finally {
    activityTracker.endActivity(requestId);
  }
}

async function executeRequest<T>(requestFn: () => Promise<T>, context: string): Promise<T> {
  if (!isFullyOnline()) {
    if (!isOnline()) throw new Error('Device is offline');
    else throw new Error('API server unreachable');
  }
  try {
    const result = await requestFn();
    networkConfigManager.onRequestSuccess();
    if (networkConfigManager.getConfig().logging.logSuccess) {
      logger.info('NetworkUtils', `${context}: Request successful`);
    }
    return result;
  } catch (error: any) {
    if (networkConfigManager.getConfig().logging.logErrors) {
      logger.warn('NetworkUtils', `${context}: Request failed`, { error: error.message, status: error.status });
    }
    throw error;
  }
}
