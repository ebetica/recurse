// The page can use the typed interface without pulling in the server dispatcher.
import type { Delivered } from "./api/index";
export interface BrowserRequest<Fields = unknown> {
  readonly params: Record<string, string>;
  readonly query: Record<string, string | number | boolean | null>;
  readonly owner: boolean;
  readonly person: string | null;
  readonly guest?: {
    id: string;
    name: string;
    canMessage: boolean;
    artifact?: { id: string; version: string; title: string };
  };
  readonly request: Pick<Request, "url" | "headers" | "arrayBuffer">;
  body(): Promise<Fields>;
  json(failure: Error): Promise<Record<string, unknown>>;
  ready(): void;
  theme(): Promise<{
    css: string;
    themes: { name: string; slideColors: unknown }[];
  }>;
  bytes(
    data: Uint8Array,
    media: string,
    headers: Record<string, string>,
  ): Response;
  mayRead(agent: string): boolean;
  agentExists(agent: string): boolean | null;
  readImage(owner: string, id: string, left: number): Promise<Uint8Array>;
  sendOnce(id: string, send: () => Promise<Delivered>): Promise<Delivered>;
  send(
    agent: string,
    content: string,
    id: string,
    app: { id: string; title: string },
  ): Promise<Delivered>;
  withLock<T>(agent: string, work: () => Promise<T>): Promise<T>;
  reports(agent: string): { after: number | null; reports: Report[] };
  record(agent: string, reports: Report[]): void;
}
interface Report {
  after: number | null;
  errors: string[];
}

export type AddressHandler<Fields = unknown, Reply = unknown> = (
  request: BrowserRequest<Fields>,
) => Promise<Reply | Response>;
