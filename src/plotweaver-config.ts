import type { FetchFunction, WebSocketConstructor } from '@ai-sdk/provider-utils';

export type PlotweaverConfig = {
  provider: string;
  url: (path: string) => string;
  headers: () => Promise<Record<string, string | undefined>>;
  fetch?: FetchFunction;
  webSocket?: WebSocketConstructor;
  _internal?: { currentDate?: () => Date };
};
