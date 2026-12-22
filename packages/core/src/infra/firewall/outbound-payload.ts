import type { ForwardNode, QQSendSegment } from '../../onebot/protocol.js';
import { parseMessageContent } from '../../onebot/protocol.js';
import type { OutboundFirewallRequest } from './types.js';

interface OutboundTextPart {
  readonly target: string;
  readonly writable: boolean;
  text: string;
}

export function prepareOutboundPayload(request: OutboundFirewallRequest) {
  const parts: OutboundTextPart[] = [];
  let hasAtAll = false;
  let hasUnknownReference = false;

  const addPart = (target: string, text: string, writable = true) => {
    const part: OutboundTextPart = { target, text, writable };
    parts.push(part);
    return part;
  };

  const prepareSegments = (segments: readonly QQSendSegment[], prefix = '') => {
    const build: (() => readonly QQSendSegment[])[] = [];
    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i]!;
      const target = `${prefix}segment:${i + 1}`;
      if (segment.type !== 'text') {
        hasAtAll ||= segment.type === 'at' && segment.data.qq === 'all';
        if (segment.type === 'image' && /^https?:\/\//iu.test(segment.data.file ?? '')) {
          addPart(`${target}/image_source`, segment.data.file!, false);
        }
        build.push(() => [segment]);
        continue;
      }

      // Adjacent text segments are displayed as a single run by OneBot.
      const run = [segment];
      while (segments[i + 1]?.type === 'text') run.push(segments[++i]!);
      const original = run.map(item => item.data.text ?? '').join('');
      const part = addPart(target, original);
      build.push(() => {
        if (part.text === original) return run;
        return part.text ? [{ ...segment, data: { ...segment.data, text: part.text } }] : [];
      });
    }
    return () => build.flatMap(make => make());
  };

  const isFile = request.action === 'upload_group_file' || request.action === 'upload_private_file';
  const plain = !request.segments && !request.forwardNodes ? addPart(isFile ? 'filename' : 'text', request.text) : undefined;
  // Inspect the bytes' text without rewriting, trimming, or counting it against the chat message limit.
  if (isFile && request.attachmentText) addPart('attachment', request.attachmentText, false);
  const buildSegments = request.segments && prepareSegments(request.segments);
  const buildNodes = request.forwardNodes?.map((node, index): (() => ForwardNode | undefined) => {
    const target = `forward_node:${index + 1}`;
    if ('id' in node.data) {
      const reference = request.forwardReferenceTexts?.[node.data.id];
      hasUnknownReference ||= reference === undefined;
      if (reference !== undefined) addPart(`forward_reference:${index + 1}`, reference, false);
      return () => node;
    }
    const data = node.data;
    const nickname = addPart(`${target}/nickname`, data.nickname);
    const buildContent = prepareSegments(data.content, `${target}/`);
    return () => {
      const content = buildContent();
      return content.length ? { type: 'node', data: { ...data, nickname: nickname.text, content } } : undefined;
    };
  });

  const text = () => plain?.text ?? parts.map(part => part.text).filter(Boolean).join('\n');
  const build = () => {
    const segments = buildSegments?.();
    const forwardNodes = buildNodes?.flatMap(make => {
      const node = make();
      return node ? [node] : [];
    });
    let summary = text();
    if (segments) summary = parseMessageContent(segments, 0).text;
    if (forwardNodes) {
      summary = forwardNodes.map(({ data }) => 'id' in data
        ? request.forwardReferenceTexts?.[data.id] ?? ''
        : `${data.nickname}: ${parseMessageContent(data.content, 0).text}`).join('\n');
    }
    return { text: summary, segments, forwardNodes };
  };

  return { parts, hasAtAll, hasUnknownReference, text, build };
}
