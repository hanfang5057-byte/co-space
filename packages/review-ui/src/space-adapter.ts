import type { AdapterBridge } from '../../adapter-contract/src/index.ts';

/** The host's typed Review API request function. */
export type SpaceApi = AdapterBridge['reviewApi']['request'];

/** The adapter slice used by the shared comment send action. */
export type ReviewSendAdapter = Pick<AdapterBridge, 'conversation' | 'clipboard' | 'capabilities'>;

/** The adapter slice used by the React review bridge (send plus change feed). */
export type SpaceReviewAdapter = ReviewSendAdapter & {
  reviewApi?: AdapterBridge['reviewApi'];
  receiveChangesWhileHidden?: boolean;
};

/** Host services and optional capabilities used by the shared review UI. */
export type SpaceAdapter = AdapterBridge & {
  theme?: { tokens?: Record<string, string> };
  prompts?: { mcpReady?: boolean };
  diagnostics?: { host?: string; version?: string };
  /**
   * Host-owned record of whether this local profile has already been offered
   * the disposable first-run sample. The sample itself never enters review
   * storage; only this one-time preference is remembered.
   */
  sampleOnboarding?: {
    sampleOffered(): boolean | Promise<boolean>;
    markSampleOffered(): void | Promise<void>;
  };
  /** Keep pushed document changes up to date while the workbench tab is hidden. */
  receiveChangesWhileHidden?: boolean;
  /** Profile-level data export and restore supplied only by hosts that support backups. */
  profileBackup?: {
    /** Create a validated full-profile JSON backup. */
    export(): Promise<string>;
    /**
     * Restore a backup into an empty profile and report imported counts.
     * `preserved` counts rows the current rules cannot parse; they are kept
     * verbatim so a rescued profile never loses data.
     */
    restore(
      backupText: string,
    ): Promise<{ documents: number; folders: number; preserved?: number }>;
    /** Count stored rows this build cannot read, without exposing them. */
    integrity?(): Promise<{ documents: number; folders: number }>;
    /** Delete unreadable rows after an explicit user confirmation. */
    repair?(): Promise<{ discarded: number }>;
    /**
     * Export the profile as ordered parts, so a profile above the single-file
     * ceiling can still leave the browser. The manifest describes the files.
     */
    exportParts?(): Promise<{
      manifest: Record<string, unknown>;
      partCount: number;
      part(index: number): Promise<string>;
    }>;
    /**
     * Restore parts produced by `exportParts`, in order.
     *
     * `manifestText` is the manifest written beside the parts. When it is
     * supplied the host verifies the part count, sizes and digests before
     * writing anything.
     */
    restoreParts?(
      parts: string[],
      manifestText?: string,
    ): Promise<{ documents: number; folders: number; preserved?: number }>;
  };
  navigation?: AdapterBridge['navigation'] & {
    getDocumentId?(): string | null;
    setDocumentId?(id: string | null, options?: { replace?: boolean }): void;
    subscribeDocumentId?(listener: () => void): () => void;
    openDocumentInPage?(id: string): void;
  };
};
