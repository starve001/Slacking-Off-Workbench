'use strict';

/** One request per visible run, including after manual refreshes. Stopping the
 * observer cancels only the HTTP read, never the underlying agent task. */
class RunMonitor {
  constructor({ read, render, onError, visible, signal }) {
    this.read = read;
    this.render = render;
    this.onError = onError;
    this.visible = visible;
    this.stop = this.stop.bind(this);
    this.signal = signal;
    signal.addEventListener('abort', this.stop, { once: true });
  }

  stop() {
    this.signal.removeEventListener('abort', this.stop);
    this.stopped = true;
    clearTimeout(this.timer);
    this.request?.abort();
  }

  async refresh() {
    clearTimeout(this.timer);
    this.request?.abort();
    if (this.stopped || this.signal.aborted || !this.visible()) return;
    const request = new AbortController();
    this.request = request;
    try {
      const status = await this.read(request.signal);
      if (request.signal.aborted || !this.visible()) return;
      if (this.render(status)) return this.stop();
      // 等待用户批准时只需偶尔检查其他窗口的操作。本窗口批准/取消后立即读取。
      const interval = status.status === 'awaiting_approval' ? 15000 : status.preview !== undefined ? 180 : 700;
      this.timer = setTimeout(() => this.refresh(), interval);
    } catch (error) {
      if (!request.signal.aborted) this.onError(error);
    }
  }
}

if (typeof module !== 'undefined') module.exports = RunMonitor;
