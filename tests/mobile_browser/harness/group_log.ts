import type { FileHandle } from "node:fs/promises";

let coverageGroup = "";
export function browserProgress(step: string): void {
  console.log(`Browser progress: group=${coverageGroup} step=${step}`);
}
type GroupLog = {
  file: FileHandle;
  path: string;
  readers: Promise<void>[];
};
let groupLog: GroupLog | undefined;
export const logBarriers = new Map<string, () => void>();

export const currentGroup = (): string => coverageGroup;
export function setCurrentGroup(label: string): void {
  coverageGroup = label;
}
export const currentGroupLog = (): GroupLog | undefined => groupLog;
export function setCurrentGroupLog(log: GroupLog | undefined): void {
  groupLog = log;
}
