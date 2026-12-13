import { Component, type ReactNode } from 'react';

/**
 * Keeps a rendering error in one piece from taking down the whole interface.
 * `onFail`: what else to do when the piece fails (the dialogs close theirs, so the HUD behind,
 * inert under it, isn't left frozen under a dialog that can't draw).
 */
export class ErrorBoundary extends Component<
  { children: ReactNode; name: string; onFail?: () => void; fallback?: 'card' | 'none' },
  { failed: boolean; gaveUp: boolean }
> {
  state = { failed: false, gaveUp: false };
  private retries = 0;
  private lastError = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: unknown) {
    console.error(`[ui:${this.props.name}]`, error);
    this.props.onFail?.();
    const now = performance.now();
    if (now - this.lastError > 20000) this.retries = 0;
    this.lastError = now;
    // Try once automatically for transient errors; if it fails again immediately, show a calm
    // recovery card rather than looping silently forever.
    if (this.retries >= 1) {
      this.setState({ gaveUp: true });
      return;
    }
    this.retries++;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.setState({ failed: false });
    }, 500);
  }

  componentWillUnmount() {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private retry = () => {
    this.retries = 0;
    this.setState({ failed: false, gaveUp: false });
  };

  render() {
    if (!this.state.failed) return this.props.children;
    if (!this.state.gaveUp || this.props.fallback === 'none') return null;
    return (
      <div className="error-card parchment" role="alert">
        <h3>Something went wrong</h3>
        <p>Part of the interface ran into a problem. Your game is saved.</p>
        <div className="error-card-actions">
          <button type="button" className="btn ghost" onClick={this.retry}>
            Try again
          </button>
          <button type="button" className="btn gold" onClick={() => location.reload()}>
            Reload
          </button>
        </div>
      </div>
    );
  }
}
