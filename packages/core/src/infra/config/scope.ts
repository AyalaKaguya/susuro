import type { QQConfig } from './schema.js';

export function managedScope(scope: string, qq: QQConfig): boolean {
  return /^private:[1-9]\d*$/u.test(scope) ? qq.privateEnabled
    : /^[1-9]\d*$/u.test(scope) && qq.groupIds.includes(Number(scope));
}
