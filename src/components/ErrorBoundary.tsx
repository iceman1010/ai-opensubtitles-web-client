import React from 'react';
import { logger } from '../utils/errorLogger';
import { storageService } from '../services/storageService';

interface ErrorBoundaryProps {
  children: React.ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
}

/**
 * Catches render errors anywhere below it. Without this, an uncaught error
 * unmounts the whole React tree and the user sees a blank white page — which
 * also silently kills any in-flight job polling.
 */
class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    logger.error('ErrorBoundary', 'Unhandled render error', { error: error.message, stack: info.componentStack });
  }

  handleReload = () => {
    window.location.reload();
  };

  render() {
    if (!this.state.error) return this.props.children;

    const pendingJob = storageService.getPendingJob();

    return (
      <div style={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        minHeight: '100vh',
        backgroundColor: 'var(--bg-primary)',
        color: 'var(--text-primary)',
        padding: '24px',
        textAlign: 'center',
      }}>
        <div style={{
          maxWidth: '520px',
          width: '100%',
          backgroundColor: 'var(--bg-secondary)',
          border: '1px solid var(--border-color)',
          borderRadius: '12px',
          padding: '32px',
        }}>
          <div style={{ fontSize: '48px', marginBottom: '16px', color: 'var(--danger-color)' }}>
            <i className="fas fa-exclamation-triangle"></i>
          </div>
          <h2 style={{ margin: '0 0 12px 0' }}>Something went wrong</h2>
          <p style={{ color: 'var(--text-secondary)', marginBottom: '8px' }}>
            An unexpected error occurred and the app needs to reload.
          </p>
          {pendingJob && (
            <p style={{
              color: 'var(--text-secondary)',
              backgroundColor: 'var(--bg-tertiary)',
              border: '1px solid var(--border-color)',
              borderRadius: '6px',
              padding: '10px 12px',
              fontSize: '14px',
              marginBottom: '8px',
            }}>
              <i className="fas fa-info-circle" style={{ marginRight: '6px' }}></i>
              A {pendingJob.type} of <strong>{pendingJob.fileName}</strong> is still being processed —
              it will resume automatically after reloading.
            </p>
          )}
          <details style={{ margin: '12px 0', color: 'var(--text-muted)', fontSize: '13px', textAlign: 'left' }}>
            <summary style={{ cursor: 'pointer' }}>Technical details</summary>
            <pre style={{
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
              maxHeight: '160px',
              overflow: 'auto',
              backgroundColor: 'var(--bg-tertiary)',
              padding: '8px',
              borderRadius: '6px',
            }}>
              {this.state.error.message}
              {'\n'}
              {this.state.error.stack}
            </pre>
          </details>
          <button
            onClick={this.handleReload}
            className="btn-primary"
            style={{ marginTop: '8px', padding: '10px 24px' }}
          >
            <i className="fas fa-sync-alt" style={{ marginRight: '6px' }}></i>
            Reload App
          </button>
        </div>
      </div>
    );
  }
}

export default ErrorBoundary;
