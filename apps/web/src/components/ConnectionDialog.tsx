'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Eye, EyeOff, Server, Trash2 } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ScrollArea } from '@/components/ui/scroll-area';
import { setCachedApiData } from '@/lib/api-cache';
import {
  filterMatchingRecords,
  findMatchingRecord,
  getDefaultServerUrl,
  maskToken,
  removeConnectionRecord,
  setActiveConnection,
  useConnectionState,
  verifyConnection,
} from '@/lib/connection';

export function ConnectionDialog({
  open,
  required,
  onClose,
}: {
  readonly open: boolean;
  readonly required: boolean;
  readonly onClose: () => void;
}) {
  const { serverUrl, token, records, authStatus } = useConnectionState();
  const [serverInput, setServerInput] = useState('');
  const [tokenInput, setTokenInput] = useState('');
  const [showToken, setShowToken] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const serverInputRef = useRef<HTMLInputElement>(null);
  const tokenInputRef = useRef<HTMLInputElement>(null);
  const tokenTouchedRef = useRef(false);
  const wasOpenRef = useRef(false);
  const errorId = 'console-connect-error';

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      const initialServer = serverUrl || getDefaultServerUrl();
      const matched = findMatchingRecord(initialServer, records);
      setServerInput(initialServer);
      setTokenInput(token || matched?.token || '');
      setShowToken(false);
      setErrorMsg(null);
      tokenTouchedRef.current = false;
    }
    wasOpenRef.current = open;
  }, [open, serverUrl, token, records]);

  const matchedRecord = useMemo(
    () => findMatchingRecord(serverInput, records),
    [serverInput, records],
  );

  const visibleRecords = useMemo(
    () => filterMatchingRecords(serverInput, records),
    [serverInput, records],
  );

  const handleServerChange = (nextUrl: string) => {
    setServerInput(nextUrl);
    setErrorMsg(null);
    const matched = findMatchingRecord(nextUrl, records);
    if (matched && !tokenTouchedRef.current) {
      setTokenInput(matched.token);
    }
  };

  const handleTokenChange = (nextToken: string) => {
    tokenTouchedRef.current = nextToken.trim().length > 0;
    setTokenInput(nextToken);
    setErrorMsg(null);
  };

  const submitConnection = async (targetServer: string, targetToken: string) => {
    if (submitting) return;
    setSubmitting(true);
    setErrorMsg(null);
    try {
      const res = await verifyConnection(targetServer, targetToken);
      if (!res.ok) {
        setErrorMsg(res.message);
        if (res.reason === 'invalid_url' || res.reason === 'unreachable') {
          serverInputRef.current?.focus();
        } else {
          tokenInputRef.current?.focus();
        }
        return;
      }
      setActiveConnection(res.serverUrl, res.token, {
        authRequired: res.authRequired,
        saveRecord: true,
      });
      setCachedApiData('/api/overview', res.overview);
      onClose();
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void submitConnection(serverInput, tokenInput);
  };

  const isTokenMatched = Boolean(
    matchedRecord &&
      matchedRecord.token &&
      matchedRecord.token === tokenInput.trim(),
  );

  return (
    <Dialog
      open={open}
      disablePointerDismissal={required}
      onOpenChange={next => {
        if (!next && !required) onClose();
      }}
    >
      <DialogContent showCloseButton={!required} className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>连接控制台</DialogTitle>
        </DialogHeader>

        <form noValidate onSubmit={handleSubmit} className="flex flex-col gap-4">
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor="console-server-url">服务器地址</Label>
              {matchedRecord ? <Badge variant="secondary">已匹配</Badge> : null}
            </div>
            <Input
              ref={serverInputRef}
              id="console-server-url"
              name="serverUrl"
              type="url"
              required
              autoComplete="url"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              enterKeyHint="next"
              aria-invalid={errorMsg ? 'true' : 'false'}
              aria-describedby={errorMsg ? errorId : undefined}
              value={serverInput}
              onChange={e => handleServerChange(e.target.value)}
              placeholder="http://127.0.0.1:4000"
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor="console-token">Token</Label>
              {isTokenMatched ? <Badge variant="outline">已填充</Badge> : null}
            </div>
            <div className="relative flex items-center">
              <Input
                ref={tokenInputRef}
                id="console-token"
                name="token"
                type={showToken ? 'text' : 'password'}
                autoFocus
                autoComplete="current-password"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                enterKeyHint="done"
                aria-invalid={errorMsg ? 'true' : 'false'}
                aria-describedby={errorMsg ? errorId : undefined}
                value={tokenInput}
                onChange={e => handleTokenChange(e.target.value)}
                placeholder="Bearer Token"
                className="pr-9"
              />
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-pressed={showToken}
                aria-label={showToken ? '隐藏 Token' : '显示 Token'}
                className="absolute right-1"
                onClick={() => setShowToken(v => !v)}
              >
                {showToken ? (
                  <EyeOff className="size-4" aria-hidden="true" />
                ) : (
                  <Eye className="size-4" aria-hidden="true" />
                )}
              </Button>
            </div>
          </div>

          {errorMsg ? (
            <div id={errorId} role="alert" aria-live="polite" className="text-sm text-destructive">
              {errorMsg}
            </div>
          ) : null}

          {visibleRecords.length > 0 ? (
            <div className="flex flex-col gap-1.5">
              <div className="text-xs font-medium text-muted-foreground">已保存记录</div>
              <ScrollArea className="max-h-40 rounded-lg border border-border">
                <ul className="flex flex-col gap-1 p-1">
                  {visibleRecords.map(rec => {
                    const isCurrent = rec.serverUrl === serverUrl && authStatus === 'authenticated';
                    const isMatch = matchedRecord?.serverUrl === rec.serverUrl;
                    return (
                      <li key={rec.serverUrl} className="flex items-center gap-1">
                        <button
                          type="button"
                          className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors hover:bg-muted"
                          onClick={() => {
                            tokenTouchedRef.current = false;
                            setServerInput(rec.serverUrl);
                            setTokenInput(rec.token);
                            void submitConnection(rec.serverUrl, rec.token);
                          }}
                        >
                          <Server className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                          <span className="truncate font-medium">{rec.serverUrl}</span>
                          <span className="ml-auto shrink-0 font-mono text-[11px] text-muted-foreground">
                            {maskToken(rec.token)}
                          </span>
                          {isCurrent ? (
                            <Badge variant="secondary" className="shrink-0 gap-1 px-1.5 py-0 text-[10px]">
                              <Check className="size-2.5" aria-hidden="true" />
                              当前
                            </Badge>
                          ) : isMatch ? (
                            <Badge variant="outline" className="shrink-0 px-1.5 py-0 text-[10px]">
                              匹配
                            </Badge>
                          ) : null}
                        </button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          aria-label={`删除 ${rec.serverUrl}`}
                          className="shrink-0 text-muted-foreground hover:text-destructive"
                          onClick={() => removeConnectionRecord(rec.serverUrl)}
                        >
                          <Trash2 className="size-3" aria-hidden="true" />
                        </Button>
                      </li>
                    );
                  })}
                </ul>
              </ScrollArea>
            </div>
          ) : null}

          <DialogFooter>
            {!required ? (
              <Button type="button" variant="outline" onClick={onClose}>
                取消
              </Button>
            ) : null}
            <Button type="submit" disabled={submitting}>
              {submitting ? '连接中…' : '连接'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
