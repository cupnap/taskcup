export const noticesFile: string;
export interface NoticeOptions {
  bundle?: string[];
  traverse?: boolean;
  plugin?: boolean;
}
export function dependencyNotices(directory: string, options?: NoticeOptions): string;
export function writeNotices(directory: string, output: string, options?: NoticeOptions): void;
