import { buildMemoryGraphLayout } from './memory-graph-layout';

type LayoutArguments = Parameters<typeof buildMemoryGraphLayout>;

self.onmessage = ({ data }: MessageEvent<{ key: string; args: LayoutArguments }>) => {
  self.postMessage({ key: data.key, layout: buildMemoryGraphLayout(...data.args) });
};
