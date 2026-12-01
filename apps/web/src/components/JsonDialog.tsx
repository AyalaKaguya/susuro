'use client';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { ScrollArea } from '@/components/ui/scroll-area';

export function JsonDialog({
  open,
  title,
  payload,
  onClose,
}: {
  readonly open: boolean;
  readonly title: string;
  readonly payload: unknown;
  readonly onClose: () => void;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={next => {
        if (!next) onClose();
      }}
    >
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <ScrollArea className="max-h-[60vh] rounded-lg border border-border">
          <pre className="code-block border-0">{JSON.stringify(payload, null, 2)}</pre>
        </ScrollArea>
        <DialogFooter>
          <Button type="button" onClick={onClose}>
            关闭
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
