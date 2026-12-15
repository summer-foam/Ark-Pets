export type AiriState = 'thinking' | 'voicing' | 'silent';
export interface AiriStateClientOptions {
  url: string;
  token: string;
  timeoutMs?: number;
}
export declare function createAiriStateClient(options: AiriStateClientOptions):
  (message: { state: AiriState }) => Promise<void>;
