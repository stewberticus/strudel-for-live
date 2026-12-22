export declare const CHUNK_SIZE: number;
export declare function codeParts(encoded: string, id?: string, size?: number): [string, number, number, string][];
export declare class CodeAssembler {
  reset(): void;
  add(id: unknown, index: unknown, count: unknown, chunk: unknown): string | null;
}
