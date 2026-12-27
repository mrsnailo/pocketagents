/**
 * Pluggable frame handlers for the bridge. A feature module (e.g. git accounts) owns its
 * frame family without growing Bridge.handleMessage; the bridge only routes.
 */

/** One authenticated client connection, as exposed to an extension. */
export interface BridgeConnection {
  /** Normal frame (sequenced and kept for replay like any other). */
  send(type: string, payload: unknown): void;
  /**
   * Frame carrying a secret: sent to this client only, never kept in the replay buffer,
   * never spilled to disk, never broadcast.
   */
  sendSensitive(type: string, payload: unknown): void;
  onClose(listener: () => void): void;
  isOpen(): boolean;
  /** True for an Admin Gateway upstream (a paired computer), false for the app itself. */
  isGateway?(): boolean;
}

export interface BridgeFrameExtension {
  /** Handle a client frame; return false when the type is not this extension's. */
  handleFrame(conn: BridgeConnection, type: string, payload: unknown): Promise<boolean> | boolean;
  /**
   * `secrets.set` hook: return null for names the extension does not own, otherwise
   * whether the value was accepted (acknowledged to the client).
   */
  setSecret?(name: unknown, value: unknown): { ok: boolean; error?: string } | null;
}
