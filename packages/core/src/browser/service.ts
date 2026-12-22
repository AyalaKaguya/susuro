import { existsSync, renameSync } from 'node:fs';
import path from 'node:path';
import type { SusuroConfig } from '../infra/config/schema.js';
import { managedScope } from '../infra/config/scope.js';
import { browserAvailable, ScopedBrowser, type BrowserInput } from './driver.js';

export class BrowserService {
  private readonly driver: ScopedBrowser;

  constructor(runDir: string, private readonly config: () => SusuroConfig) {
    const directory = path.join(runDir, 'browser');
    const previous = path.join(runDir, 'social', 'browser');
    if (!existsSync(directory) && existsSync(previous)) renameSync(previous, directory);
    this.driver = new ScopedBrowser(directory);
  }

  get available() { return browserAvailable(); }

  enabled(scope: string) {
    const cfg = this.config();
    const { enabled, allowed_scopes: scopes } = cfg.browser;
    return enabled && managedScope(scope, cfg.qq)
      && (scopes.includes(scope) || scopes.includes(scope.startsWith('private:') ? 'private:*' : '*'))
      && this.available;
  }

  async browse(scope: string, input: BrowserInput, signal: AbortSignal) {
    if (!this.enabled(scope)) throw new Error('当前会话未启用浏览器');
    const output = await this.driver.run(scope, input, signal);
    if (!this.enabled(scope) || signal.aborted) throw new Error('浏览已取消');
    return output;
  }

  clear(scope: string) { return this.driver.clear(scope); }
  stop() { return this.driver.stop(); }
}
