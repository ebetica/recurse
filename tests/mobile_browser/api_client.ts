import { expect } from "bun:test";
import type { APIRequestContext, APIResponse } from "playwright";

export function apiClient(request: APIRequestContext, base: string) {
  return {
    get: async (path: string) => (await request.get(base + path)).json(),
    async post(path: string, data?: unknown): Promise<APIResponse> {
      const response = await request.post(
        base + path,
        data === undefined ? undefined : { data },
      );
      expect(response.ok()).toBe(true);
      return response;
    },
    async del(path: string): Promise<APIResponse> {
      const response = await request.delete(base + path);
      expect(response.ok()).toBe(true);
      return response;
    },
  };
}

export type ApiClient = ReturnType<typeof apiClient>;
